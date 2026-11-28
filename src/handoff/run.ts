// The one-time move from the relay's old built-in Temporal store to the bundled
// plugin-temporal (plugin-temporal's HANDOFF.md). The relay runs it at start,
// with RELAY_STORE=temporal, in two parts:
//
// 1. Before the plugin starts (moveOpenWorkflows): list the open spec, desk and
//    relay-config workflows of the old relay types for this deploy ID. When
//    there is one or more, run the old worker, send the `handoff` update to
//    each, wait until each run continued as new into the plugin's workflow
//    type, and stop the old worker. The old worker and the plugin never poll
//    one task queue at the same time.
// 2. After the plugin starts (writeClosedSpecs): one time (the document
//    relay/handoff), write a `closed-specs` document for each spec workflow of
//    the old type that closed in the namespace's retention.
//
// serve loads this file with a dynamic import, only with RELAY_STORE=temporal.
// The old workflow code loads only when there is an open old workflow.
import type { Client, WorkflowExecutionInfo } from "@temporalio/client";
import type { Bucket } from "../bucket.js";
import type { PayloadKeys, TemporalSettings } from "../config.js";
import type { Logger } from "../log.js";
import { StartupError } from "../startupCommon.js";
import { relayConfigWorkflowId, type SpecMemo } from "../rules/types.js";
import type { Docs } from "../store/plugin/docs.js";
import { CLOSED_KEEP_MS, CONFIG_COLLECTION, closedDocument } from "../store/plugin/layout.js";
import { connectClient, makeClients } from "./connection.js";

/** The relay types of the old workflows. */
export const OLD_TYPES = { spec: "specWorkflow", desk: "deskWorkflow", config: "relayConfigWorkflow" } as const;
/** The document that says that the closed specs were written. */
export const HANDOFF_KEY = "handoff";
/** How long the relay waits for one workflow to continue as new. */
const MOVE_TIMEOUT_MS = 60_000;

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
}

export interface HandoffOptions {
  temporal: TemporalSettings;
  keys: PayloadKeys;
  deployId: string;
  bucket: Bucket | null;
  log: Logger;
  /** Tests: called after each workflow moved. A throw stops the move there. */
  afterMove?: (w: OpenWorkflow) => void | Promise<void>;
}

async function clientsFor(t: TemporalSettings, keys: PayloadKeys) {
  try {
    const connection = await connectClient(t);
    return { connection, ...makeClients(connection, t.namespace, keys) };
  } catch {
    throw new StartupError(TEMPORAL_UNREACHABLE);
  }
}

/** The open workflows of the old relay types for this deploy ID. */
export async function openOldWorkflows(data: Client, config: Client, deployId: string): Promise<OpenWorkflow[]> {
  const out: OpenWorkflow[] = [];
  const query = `ExecutionStatus = 'Running' AND RelayDeployId = '${deployId}' AND WorkflowType IN ('${OLD_TYPES.spec}', '${OLD_TYPES.desk}')`;
  try {
    for await (const wf of data.workflow.list({ query })) {
      out.push({ workflowId: wf.workflowId, kind: wf.type === OLD_TYPES.spec ? "spec" : "desk" });
    }
  } catch (error) {
    // A namespace with no RelayDeployId search attribute never had the old relay.
    if (!/RelayDeployId/.test(String((error as Error).message))) throw error;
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
    const open = await openOldWorkflows(data, config, o.deployId);
    if (open.length === 0) return null;
    o.log({ event: "handoff_started", workflows: open.length });

    // The old workflow code and its worker load only now.
    const [{ connectNative }, { createWorkers }, { createActivities }, { handoffUpdate }, { boundFor }] = await Promise.all([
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
    const workers = await createWorkers({
      connection: native,
      namespace: o.temporal.namespace,
      taskQueue: o.temporal.taskQueue,
      keys: o.keys,
      activities: createActivities({ bucket: o.bucket, log: o.log }),
    });
    const running = workers.run();
    const result: MoveResult = { specs: 0, desks: 0, configs: 0 };
    const failed: string[] = [];
    try {
      for (const w of open) {
        const client = w.kind === "config" ? config : data;
        try {
          const handle = client.workflow.getHandle(w.workflowId);
          const runId = (await handle.describe()).runId;
          await handle.executeUpdate(handoffUpdate, { args: [boundFor(w.workflowId)] });
          const end = Date.now() + MOVE_TIMEOUT_MS;
          for (;;) {
            const status = (await client.workflow.getHandle(w.workflowId, runId).describe()).status.name;
            if (status === "CONTINUED_AS_NEW") break;
            if (status !== "RUNNING") throw new Error(`the run ended as ${status}`);
            if (Date.now() > end) throw new Error("the run did not continue as new in time");
            await new Promise((r) => setTimeout(r, 100));
          }
          if (w.kind === "spec") result.specs++;
          else if (w.kind === "desk") result.desks++;
          else result.configs++;
          o.log({ event: "handoff_moved", kind: w.kind, workflowId: w.workflowId });
        } catch (error) {
          // The reason has no payload: update and describe errors hold only Temporal's text.
          failed.push(w.workflowId);
          o.log({ event: "handoff_failed", kind: w.kind, workflowId: w.workflowId, reason: (error as Error).message });
        }
        await o.afterMove?.(w);
      }
    } finally {
      // The old worker stops before the plugin starts its own on the same task queues.
      await workers.shutdown();
      await running.catch(() => undefined);
      await native.close();
    }
    o.log({ event: "handoff_moved_all", ...result, failed: failed.length });
    if (failed.length > 0) {
      throw new StartupError(
        `The relay could not move ${failed.length} workflow(s) of its old Temporal store to plugin-temporal: ${failed.join(", ")}. The log has each reason. Start the relay again to try again.`,
      );
    }
    return result;
  } finally {
    await connection.close();
  }
}

/** Part 2: one time, a closed-specs document for each closed spec of the old store. Null when it was done before. */
export async function writeClosedSpecs(o: HandoffOptions & { docs: Docs; now?: () => number }): Promise<{ closedSpecs: number; skipped: number } | null> {
  if (await o.docs.get(CONFIG_COLLECTION, HANDOFF_KEY)) return null;
  const now = o.now ?? Date.now;
  const { connection, data } = await clientsFor(o.temporal, o.keys);
  let closedSpecs = 0;
  let skipped = 0;
  try {
    const query = `ExecutionStatus = 'Completed' AND RelayDeployId = '${o.deployId}' AND WorkflowType = '${OLD_TYPES.spec}'`;
    const runs: WorkflowExecutionInfo[] = [];
    try {
      for await (const wf of data.workflow.list({ query })) runs.push(wf);
    } catch (error) {
      if (!/RelayDeployId/.test(String((error as Error).message))) throw error;
    }
    for (const wf of runs) {
      const closedAt = wf.closeTime?.getTime() ?? now();
      if (now() - closedAt >= CLOSED_KEEP_MS) continue;
      const memo = (wf.memo as { mirror?: SpecMemo } | undefined)?.mirror;
      const prefix = `spec-${o.deployId}-`;
      const match = wf.workflowId.startsWith(prefix) ? /^([0-9a-f]{12})-(.+)$/.exec(wf.workflowId.slice(prefix.length)) : null;
      if (!memo || !match) {
        // A memo that the codec could not decrypt (an old key that is gone), or an ID of another form.
        skipped++;
        o.log({ event: "handoff_closed_skipped", workflowId: wf.workflowId });
        continue;
      }
      const doc = closedDocument({ repoKey: match[1], slug: match[2], closedAt, memo }, o.deployId);
      if (await o.docs.create(doc.collection, doc.key, doc.value, doc.attributes)) closedSpecs++;
    }
  } finally {
    await connection.close();
  }
  await o.docs.create(CONFIG_COLLECTION, HANDOFF_KEY, { version: 1, at: new Date(now()).toISOString(), closedSpecs, skipped }, { deployId: o.deployId });
  o.log({ event: "handoff_closed_specs", closedSpecs, skipped });
  return { closedSpecs, skipped };
}
