// The one-time move from the relay's old built-in Temporal store to the bundled
// plugin-temporal (plugin-temporal's HANDOFF.md). The relay runs it at start,
// with RELAY_STORE=temporal, in two parts:
//
// 1. Before the plugin starts (moveOpenWorkflows): list the open spec, desk and
//    relay-config workflows of the old relay types for this deploy ID. When
//    there is one or more, run the old worker, send the `handoff` update to
//    each, one at a time, wait until each run continued as new into the
//    plugin's workflow type, and stop the old worker. A workflow that does not
//    move is in the result's `failed` list: the plugin store retries it later
//    (src/store/plugin/index.ts).
//
//    One at a time, and few workflow tasks at a time in the old worker: the
//    worker starts with a cold cache, so each first task replays the whole
//    history. Under a CPU limit (250m on Loomis), parallel replays of large
//    histories each took longer than the 10 s workflow task timeout, and every
//    update failed (relay 0.8.0).
// 2. After the plugin starts (writeClosedSpecs): one time (the document
//    relay/handoff), write a `closed-specs` document for each spec workflow of
//    the old type that closed in the namespace's retention.
//
// serve loads this file with a dynamic import, only with RELAY_STORE=temporal.
// The old workflow code loads only when there is an open old workflow.
import type { Client, Connection } from "@temporalio/client";
import { defaultPayloadConverter } from "@temporalio/common";
import type { temporal } from "@temporalio/proto";
import type { Bucket } from "../bucket.js";
import type { PayloadKeys, TemporalSettings } from "../config.js";
import type { Logger } from "../log.js";
import { StartupError } from "../startupCommon.js";
import { relayConfigWorkflowId, type SpecMemo } from "../rules/types.js";
import type { Docs } from "../store/plugin/docs.js";
import { CLOSED_KEEP_MS, CONFIG_COLLECTION, closedDocument } from "../store/plugin/layout.js";
import { connectClient, makeClients } from "./connection.js";
import { dataCodec } from "../codec.js";

/** The relay types of the old workflows. */
export const OLD_TYPES = { spec: "specWorkflow", desk: "deskWorkflow", config: "relayConfigWorkflow" } as const;
/** The document that says that the closed specs were written. */
export const HANDOFF_KEY = "handoff";
/** How long the relay waits for one workflow to continue as new. */
const MOVE_TIMEOUT_MS = 60_000;
/** How long the relay waits for a spec that closes by its own rule during the move. */
const CLOSE_WAIT_MS = 30_000;
/**
 * How many workflow tasks the old worker runs at the same time during the move.
 * Not 1: the worker's sticky poller then holds the only slot while it waits,
 * and the tasks on the normal task queue never start.
 */
export const MOVE_TASK_SLOTS = 2;

export const TEMPORAL_UNREACHABLE =
  "The relay cannot reach Temporal for the move from its old Temporal store. Check TEMPORAL_ADDRESS and the Temporal auth settings (TEMPORAL_AUTH, TEMPORAL_API_KEY, TEMPORAL_TLS_CERT, TEMPORAL_TLS_KEY).";

export interface OpenWorkflow {
  workflowId: string;
  kind: keyof typeof OLD_TYPES;
}

export interface MoveResult {
  specs: number;
  desks: number;
  configs: number;
  /** Specs that closed by their own rule during the move: the closed-spec records cover them. */
  closed: number;
  /** The workflows that did not move: the caller retries them. */
  failed: OpenWorkflow[];
  /** Their workflow IDs: writeClosedSpecs writes their records from the workflow itself, not from the visibility list (it can lag). */
  closedIds: Array<{ workflowId: string; runId: string }>;
}

export interface HandoffOptions {
  temporal: TemporalSettings;
  keys: PayloadKeys;
  deployId: string;
  bucket: Bucket | null;
  log: Logger;
  /** Tests: called after each workflow moved. A throw stops the move there. */
  afterMove?: (w: OpenWorkflow) => void | Promise<void>;
  /** Tests: called before each workflow moves. A throw is a failed move of that workflow. */
  beforeMove?: (w: OpenWorkflow) => void | Promise<void>;
}

/** The message of an error and of each cause under it: "Workflow Update failed" alone does not tell why. */
export function errorChain(error: unknown): string {
  const parts: string[] = [];
  let e: unknown = error;
  for (let depth = 0; e && depth < 6; depth++) {
    const message = e instanceof Error ? e.message : String(e);
    if (message && !parts.includes(message)) parts.push(message);
    e = e instanceof Error ? (e as Error & { cause?: unknown }).cause : undefined;
  }
  return parts.join(": ") || "unknown error";
}

/** Wait for work, at most ms: a run whose workflow task waits for a long server backoff can hold an update for minutes. */
async function withLimit<T>(work: Promise<T>, ms: number, text: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  work.catch(() => undefined);
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(text)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

async function clientsFor(t: TemporalSettings, keys: PayloadKeys) {
  try {
    const connection = await connectClient(t);
    return { connection, ...makeClients(connection, t.namespace, keys) };
  } catch {
    throw new StartupError(TEMPORAL_UNREACHABLE);
  }
}

type RawExecution = temporal.api.workflow.v1.IWorkflowExecutionInfo;

/**
 * The executions that match a visibility query, with their payloads still
 * encoded. The client's own list decodes every memo with the codec, so one
 * memo of a key that is gone would stop the whole list. A namespace with no
 * RelayDeployId search attribute never had the old relay: no execution.
 */
export async function listRaw(connection: Connection, namespace: string, query: string): Promise<RawExecution[]> {
  const out: RawExecution[] = [];
  let nextPageToken: Uint8Array | undefined;
  try {
    do {
      const page = await connection.workflowService.listWorkflowExecutions({ namespace, query, nextPageToken });
      out.push(...(page.executions ?? []));
      nextPageToken = page.nextPageToken?.length ? page.nextPageToken : undefined;
    } while (nextPageToken);
  } catch (error) {
    if (!/RelayDeployId/.test(String((error as Error).message))) throw error;
  }
  return out;
}

/** The `mirror` memo of a closed spec run, or null when no key of PAYLOAD_KEYS decrypts it. */
export async function decodeMirrorMemo(e: RawExecution, keys: PayloadKeys): Promise<SpecMemo | null> {
  const payload = e.memo?.fields?.mirror;
  if (!payload) return null;
  try {
    const [plain] = await dataCodec(keys).decode([payload as never]);
    return defaultPayloadConverter.fromPayload<SpecMemo>(plain);
  } catch {
    return null;
  }
}

/** The open workflows of the old relay types for this deploy ID. */
export async function openOldWorkflows(connection: Connection, namespace: string, config: Client, deployId: string): Promise<OpenWorkflow[]> {
  const out: OpenWorkflow[] = [];
  const query = `ExecutionStatus = 'Running' AND RelayDeployId = '${deployId}' AND WorkflowType IN ('${OLD_TYPES.spec}', '${OLD_TYPES.desk}')`;
  for (const e of await listRaw(connection, namespace, query)) {
    const workflowId = e.execution?.workflowId;
    if (workflowId) out.push({ workflowId, kind: e.type?.name === OLD_TYPES.spec ? "spec" : "desk" });
  }
  const configId = relayConfigWorkflowId(deployId);
  try {
    const d = await config.workflow.getHandle(configId).describe();
    if (d.type === OLD_TYPES.config && d.status.name === "RUNNING") out.push({ workflowId: configId, kind: "config" });
  } catch (error) {
    if ((error as Error).name !== "WorkflowNotFoundError") throw error;
  }
  return out;
}

/** Part 1: move each open old workflow to the plugin. Null when there was none. */
export async function moveOpenWorkflows(o: HandoffOptions): Promise<MoveResult | null> {
  const { connection, data, config } = await clientsFor(o.temporal, o.keys);
  try {
    const open = await openOldWorkflows(connection, o.temporal.namespace, config, o.deployId);
    if (open.length === 0) return null;
    o.log({ event: "handoff_started", workflows: open.length });

    // The old workflow code and its worker load only now.
    const [{ connectNative }, { createWorkers }, { createActivities }, { handoffUpdate, PLUGIN_WORKFLOW_TYPE }, { boundFor }] = await Promise.all([
      import("./connection.js"),
      import("./worker.js"),
      import("../activities.js"),
      import("./handoff.js"),
      import("./bound.js"),
    ]);
    let native;
    try {
      native = await connectNative(o.temporal);
    } catch {
      throw new StartupError(TEMPORAL_UNREACHABLE);
    }
    let workers;
    try {
      workers = await createWorkers({
      connection: native,
      namespace: o.temporal.namespace,
      taskQueue: o.temporal.taskQueue,
      keys: o.keys,
      activities: createActivities({ bucket: o.bucket, log: o.log }),
      maxConcurrentWorkflowTaskExecutions: MOVE_TASK_SLOTS,
      });
    } catch (error) {
      await native.close().catch(() => undefined);
      throw error;
    }
    const running = workers.run();
    const result: MoveResult = { specs: 0, desks: 0, configs: 0, closed: 0, failed: [], closedIds: [] };
    /** A spec run that completed by its own rule (its grace period ended while the old worker ran). */
    const closedByItself = async (w: OpenWorkflow): Promise<string | null> => {
      if (w.kind !== "spec") return null;
      // A closing spec refuses the handoff while it removes its attachments: wait for its end.
      const end = Date.now() + CLOSE_WAIT_MS;
      for (;;) {
        const latest = await data.workflow.getHandle(w.workflowId).describe().catch(() => null);
        if (!latest || latest.type !== OLD_TYPES.spec) return null;
        if (latest.status.name === "COMPLETED") return latest.runId;
        if (latest.status.name !== "RUNNING" || Date.now() > end) return null;
        await new Promise((r) => setTimeout(r, 200));
      }
    };
    const moveOne = async (w: OpenWorkflow): Promise<void> => {
      const client = w.kind === "config" ? config : data;
      try {
        await o.beforeMove?.(w);
        const handle = client.workflow.getHandle(w.workflowId);
        const end = Date.now() + MOVE_TIMEOUT_MS;
        // A run can continue as new into its old type (its update limit) at the moment of the
        // handoff: then the new run gets the handoff too. The move ends when the newest run
        // is the plugin's type.
        for (let tries = 0; ; tries++) {
          const latest = await handle.describe();
          if (latest.type === PLUGIN_WORKFLOW_TYPE) break;
          if (latest.status.name !== "RUNNING") throw new Error(`the run ended as ${latest.status.name}`);
          if (tries >= 3) throw new Error("the workflow did not continue as the plugin's type");
          await withLimit(
            handle.executeUpdate(handoffUpdate, { args: [boundFor(w.workflowId)] }),
            Math.max(1, end - Date.now()),
            "the handoff update did not complete in time",
          );
          for (;;) {
            const status = (await client.workflow.getHandle(w.workflowId, latest.runId).describe()).status.name;
            if (status === "CONTINUED_AS_NEW") break;
            if (status !== "RUNNING") throw new Error(`the run ended as ${status}`);
            if (Date.now() > end) throw new Error("the run did not continue as new in time");
            await new Promise((r) => setTimeout(r, 100));
          }
        }
        if (w.kind === "spec") result.specs++;
        else if (w.kind === "desk") result.desks++;
        else result.configs++;
        o.log({ event: "handoff_moved", kind: w.kind, workflowId: w.workflowId });
      } catch (error) {
        const closedRun = await closedByItself(w);
        if (closedRun) {
          result.closed++;
          result.closedIds.push({ workflowId: w.workflowId, runId: closedRun });
          o.log({ event: "handoff_closed_during_move", workflowId: w.workflowId });
          return;
        }
        // The reason has no payload: update and describe errors hold only Temporal's text and the validator's.
        result.failed.push(w);
        o.log({ event: "handoff_failed", kind: w.kind, workflowId: w.workflowId, reason: errorChain(error) });
      }
    };
    try {
      // One at a time (see the top of this file). The relay-config workflow first:
      // the plugin starts only after it moved.
      const ordered = [...open.filter((w) => w.kind === "config"), ...open.filter((w) => w.kind !== "config")];
      for (const w of ordered) {
        await moveOne(w);
        await o.afterMove?.(w);
      }
    } finally {
      // The old worker stops before the plugin starts its own on the same task queues.
      await workers.shutdown();
      await running.catch(() => undefined);
      await native.close();
    }
    o.log({ event: "handoff_moved_all", specs: result.specs, desks: result.desks, configs: result.configs, closed: result.closed, failed: result.failed.length });
    return result;
  } finally {
    await connection.close();
  }
}

/** Part 2: one time, a closed-specs document for each closed spec of the old store. Null when it was done before. */
export async function writeClosedSpecs(
  o: HandoffOptions & { docs: Docs; now?: () => number; closedDuringMove?: Array<{ workflowId: string; runId: string }> },
): Promise<{ closedSpecs: number; skipped: number } | null> {
  const done = !!(await o.docs.get(CONFIG_COLLECTION, HANDOFF_KEY));
  const extra = o.closedDuringMove ?? [];
  if (done && extra.length === 0) return null;
  const now = o.now ?? Date.now;
  const { connection } = await clientsFor(o.temporal, o.keys);
  let closedSpecs = 0;
  let skipped = 0;
  try {
    const rows: RawExecution[] = [];
    if (!done) {
      const query = `ExecutionStatus = 'Completed' AND RelayDeployId = '${o.deployId}' AND WorkflowType = '${OLD_TYPES.spec}'`;
      rows.push(...(await listRaw(connection, o.temporal.namespace, query)));
    }
    // The specs that closed during this start's move: from the workflow itself, because visibility can lag.
    // By its run ID: the closed-spec record goes to the same workflow ID, so a later run of the plugin can be the newest.
    for (const { workflowId, runId } of extra) {
      if (rows.some((e) => e.execution?.workflowId === workflowId)) continue;
      const d = await connection.workflowService.describeWorkflowExecution({ namespace: o.temporal.namespace, execution: { workflowId, runId } });
      if (d.workflowExecutionInfo) rows.push(d.workflowExecutionInfo);
    }
    for (const e of rows) {
      const workflowId = e.execution?.workflowId ?? "";
      const seconds = e.closeTime?.seconds;
      const closedAt = seconds != null ? Number(seconds) * 1000 + Math.floor((e.closeTime?.nanos ?? 0) / 1e6) : now();
      if (now() - closedAt >= CLOSED_KEEP_MS) continue;
      const memo = await decodeMirrorMemo(e, o.keys);
      const prefix = `spec-${o.deployId}-`;
      const match = workflowId.startsWith(prefix) ? /^([0-9a-f]{12})-(.+)$/.exec(workflowId.slice(prefix.length)) : null;
      if (!memo || !match) {
        const reason = !match
          ? "The workflow ID does not have the form spec-<deployId>-<repoKey>-<slug>."
          : e.memo?.fields?.mirror
            ? "No key of PAYLOAD_KEYS decrypts its memo: the key that encrypted it is gone."
            : "The run has no memo.";
        skipped++;
        o.log({ event: "handoff_closed_skipped", workflowId, reason });
        continue;
      }
      const doc = closedDocument({ repoKey: match[1], slug: match[2], closedAt, memo }, o.deployId);
      if (await o.docs.create(doc.collection, doc.key, doc.value, doc.attributes)) closedSpecs++;
    }
  } finally {
    await connection.close();
  }
  if (!done) await o.docs.create(CONFIG_COLLECTION, HANDOFF_KEY, { version: 1, at: new Date(now()).toISOString(), closedSpecs, skipped }, { deployId: o.deployId });
  o.log({ event: "handoff_closed_specs", closedSpecs, skipped });
  return { closedSpecs, skipped };
}
