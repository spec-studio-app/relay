// The plugin store: the relay's state in a backend plugin (PROTOCOL.md in
// spec-studio-app/plugin-sdk). The relay starts the plugin as a child process
// (RELAY_PLUGIN) or calls a sidecar over HTTP (RELAY_PLUGIN_URL). The relay
// keeps every rule; the plugin only stores.
import type { Config, PayloadKey, PluginSettings } from "../../config.js";
import type { Bucket } from "../../bucket.js";
import type { Logger } from "../../log.js";
import { createActivities } from "../../activities.js";
import { newPairCode, pairCodeHash, PAIR_CODE_TTL_MS } from "../../pairing.js";
import { checkBucket, pairingText, StartupError } from "../../startupCommon.js";
import { RELAY_VERSION } from "../../version.js";
import { PROTOCOL_VERSIONS, PluginClient } from "../../vendor/plugin-sdk/index.js";
import { StoreRefusedError, StoreUnavailableError } from "../errors.js";
import type { RelayStore, StoreIdentity } from "../types.js";
import { Docs } from "./docs.js";
import { repairImported } from "./repair.js";
import { PluginConfigStore } from "./pluginConfigStore.js";
import { PluginBenchStore } from "./pluginBenchStore.js";
import { PluginPhoneStore } from "./pluginPhoneStore.js";
import { PluginSpecStore } from "./pluginSpecStore.js";

export { PluginConfigStore } from "./pluginConfigStore.js";
export { PluginBenchStore } from "./pluginBenchStore.js";
export { PluginPhoneStore } from "./pluginPhoneStore.js";
export { PluginSpecStore } from "./pluginSpecStore.js";

export interface PluginStoreOptions {
  bucket: Bucket | null;
  log: Logger;
  /** How long a finished spec stays after its last call (tests set less). */
  graceMs?: number;
  /** The restart backoff of a stdio plugin (tests set less). */
  restart?: { minMs?: number; maxMs?: number };
  /** The data keys for the codec endpoints (RELAY_STORE=temporal: plugin-temporal uses the same codec). */
  codecDataKeys?: PayloadKey[];
  /**
   * False for the `relay` commands: only the running relay moves the old
   * Temporal store's workflows to the bundled plugin-temporal (src/handoff/).
   */
  handoff?: boolean;
  /** Tests: called after each old workflow moved. */
  afterMove?: (w: { workflowId: string; kind: string }) => void | Promise<void>;
  /** Tests: called before each old workflow moves. A throw is a failed move of that workflow. */
  beforeMove?: (w: { workflowId: string; kind: string }) => void | Promise<void>;
  /** The delays between two moves of the workflows that did not move (tests set less). */
  retry?: { firstMs?: number; maxMs?: number };
  /** Called with the workflow IDs that did not move yet, after each move (src/store/gate.ts). */
  moving?: (workflowIds: string[]) => void;
  /** Stops the first move's retries (serve's close, before the store exists). */
  signal?: AbortSignal;
}

/** The first delay before a retry of the move, and the longest. */
export const RETRY_FIRST_MS = 30_000;
export const RETRY_MAX_MS = 10 * 60_000;

/** The delay before retry number `attempt` (0, 1, 2, ...): it doubles up to the maximum. */
export function retryDelay(attempt: number, retry: { firstMs?: number; maxMs?: number } = {}): number {
  const first = retry.firstMs ?? RETRY_FIRST_MS;
  const max = retry.maxMs ?? RETRY_MAX_MS;
  return Math.min(max, first * 2 ** Math.min(attempt, 30));
}

/** Wait ms, or less when the signal aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });
}

export interface PluginRelayStore extends RelayStore {
  kind: "plugin";
  specs: PluginSpecStore;
  benches: PluginBenchStore;
  config: PluginConfigStore;
  phones: PluginPhoneStore;
  /** The plugin client (tests). */
  client: PluginClient;
  /** The plugin settings that the store uses. */
  plugin: PluginSettings;
  identity(): StoreIdentity | null;
}

/** The client's log entries in the relay's log: a list becomes one string. */
function pluginLog(log: Logger): (entry: { event: string; [key: string]: unknown }) => void {
  return (entry) => {
    const out: Record<string, string | number | boolean | undefined> = {};
    for (const [name, v] of Object.entries(entry)) {
      if (v === null || v === undefined) continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[name] = v;
      else if (Array.isArray(v)) out[name] = v.map(String).join(name === "stderr" ? "\n" : ",");
      else out[name] = JSON.stringify(v);
    }
    log(out);
  };
}

/** The environment of a stdio plugin: only what a program needs to run, no relay secret. */
function childEnv(plugin: PluginSettings): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "HOME", "TMPDIR", "TZ", "LANG", "LC_ALL"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  // A bundled plugin's own variables (plugin-json reads DEPLOY_ID for its import of the old JSON files).
  return { ...env, ...(plugin.env ?? {}) };
}

/** The text with each secret value replaced: a plugin's message could hold one. */
function redact(text: string, plugin: PluginSettings): string {
  const secretValues = plugin.secretSettings
    ? plugin.secretSettings.map((name) => plugin.settings[name])
    : Object.values(plugin.settings);
  const secrets = [...secretValues, plugin.transport === "http" ? plugin.token : undefined];
  let out = text;
  for (const secret of secrets) if (secret && secret.length >= 4) out = out.split(secret).join("[secret]");
  return out;
}

/** The owner's message when the relay cannot start or reach the plugin. */
export function pluginStartText(plugin: PluginSettings, error: unknown): string {
  const reason = redact(error instanceof Error ? error.message : String(error), plugin);
  const where = plugin.bundled
    ? `the bundled plugin-${plugin.bundled} (RELAY_STORE=${plugin.bundled})`
    : plugin.transport === "stdio"
      ? `the plugin from RELAY_PLUGIN (${plugin.command})`
      : "the plugin at RELAY_PLUGIN_URL";
  const check =
    plugin.bundled === "json"
      ? "Check RELAY_DATA_DIR: the relay's user (uid 1000) must be able to write to it."
      : plugin.bundled === "temporal"
        ? "Check TEMPORAL_ADDRESS, TEMPORAL_NAMESPACE, the Temporal auth settings, PAYLOAD_KEYS and the bucket settings."
        : plugin.transport === "stdio"
          ? "Check the command and its arguments in RELAY_PLUGIN, and the RELAY_PLUGIN_ settings."
          : "Check RELAY_PLUGIN_URL, RELAY_PLUGIN_TOKEN and the RELAY_PLUGIN_ settings, and that the plugin runs.";
  return `The relay cannot use ${where}: ${reason} The relay speaks protocol version ${PROTOCOL_VERSIONS.join(", ")}. ${check}`;
}

/** Start or connect to the plugin, with the handshake. A failure is a StartupError for the owner. */
export async function connectPlugin(plugin: PluginSettings, o: Pick<PluginStoreOptions, "log" | "restart">): Promise<PluginClient> {
  const host = { kind: "relay" as const, version: RELAY_VERSION };
  try {
    if (plugin.transport === "stdio") {
      return await PluginClient.startStdio({
        command: plugin.command,
        args: plugin.args,
        env: childEnv(plugin),
        host,
        settings: plugin.settings,
        log: pluginLog(o.log),
        ...(o.restart ? { restart: o.restart } : {}),
      });
    }
    return await PluginClient.connectHttp({ url: plugin.url, ...(plugin.token ? { token: plugin.token } : {}), host, settings: plugin.settings, log: pluginLog(o.log) });
  } catch (error) {
    throw new StartupError(pluginStartText(plugin, error));
  }
}

export async function openPluginStore(
  config: Pick<Config, "deployId" | "publicUrl" | "plugin"> & Partial<Pick<Config, "temporal" | "payloadKeys">>,
  o: PluginStoreOptions,
): Promise<PluginRelayStore> {
  const plugin = config.plugin;
  // The bundled plugin-temporal takes over the old Temporal store: first the
  // open workflows move, with the old worker, before the plugin starts its own.
  const handoff =
    plugin.bundled === "temporal" && o.handoff !== false && config.temporal && config.payloadKeys
      ? {
          temporal: config.temporal,
          keys: config.payloadKeys,
          deployId: config.deployId,
          bucket: o.bucket,
          log: o.log,
          ...(o.afterMove ? { afterMove: o.afterMove } : {}),
          ...(o.beforeMove ? { beforeMove: o.beforeMove } : {}),
        }
      : null;
  const closedDuringMove: Array<{ workflowId: string; runId: string }> = [];
  /** The old workflows that did not move yet: the retry list. */
  let pending: Array<{ workflowId: string; kind: string }> = [];
  const stop = new AbortController();
  if (o.signal?.aborted) stop.abort();
  else o.signal?.addEventListener("abort", () => stop.abort());
  if (handoff) {
    // Until the relay-config workflow moved, the plugin does not start: the old
    // worker and the plugin then never poll one task queue at the same time.
    // HTTP serves meanwhile (src/store/gate.ts), and each call gets the "moving" error.
    // A Temporal error (Temporal does not answer) also waits and tries again: an exit would
    // bring back the restart loop. The log tells the reason at each try.
    const { moveOpenWorkflows, errorChain } = await import("../../handoff/run.js");
    for (let attempt = 0; ; attempt++) {
      let tryAgain: boolean;
      try {
        const result = await moveOpenWorkflows(handoff, pending as Array<{ workflowId: string; kind: "spec" | "desk" | "config" }>);
        closedDuringMove.push(...(result?.closedIds ?? []));
        pending = result?.failed ?? [];
        o.moving?.(pending.map((w) => w.workflowId));
        tryAgain = pending.some((w) => w.kind === "config");
      } catch (error) {
        // Also at the first try: a wrong setting and a short Temporal outage look the same here,
        // and an exit would bring back the restart loop. The log has the reason at each try.
        o.log({ event: "handoff_retry_failed", reason: errorChain(error) });
        tryAgain = true;
      }
      if (!tryAgain) break;
      if (stop.signal.aborted) throw new StartupError("The relay stopped during the move to plugin-temporal.");
      const delayMs = retryDelay(attempt, o.retry);
      o.log({ event: "handoff_retry_scheduled", workflows: pending.length, delayMs, configMoved: false });
      await pause(delayMs, stop.signal);
      if (stop.signal.aborted) throw new StartupError("The relay stopped during the move to plugin-temporal.");
    }
  }
  const client = await connectPlugin(plugin, o);
  o.log({
    event: "plugin_started",
    plugin: client.info.plugin.name,
    version: client.info.plugin.version,
    from: plugin.from,
    ...(plugin.bundled ? { bundled: `plugin-${plugin.bundled}` } : {}),
  });
  const docs = new Docs(client);
  const activities = createActivities({ bucket: o.bucket, log: o.log });
  // The threads of the iPhone app follow the writes of the specs and the benches.
  const phones: PluginPhoneStore = new PluginPhoneStore(docs, {
    deployId: config.deployId,
    log: o.log,
    specs: () => specs,
    benches: () => benches,
  });
  const specs: PluginSpecStore = new PluginSpecStore(docs, {
    deployId: config.deployId,
    changed: (state, messages, was) => phones.specChanged(state, messages, was),
    closed: (spec, shipped) => phones.specClosed(spec, shipped),
    log: o.log,
    removeAttachments: (input) => activities.removeAttachments(input),
    graceMs: o.graceMs,
  });
  const benches: PluginBenchStore = new PluginBenchStore(docs, {
    deployId: config.deployId,
    log: o.log,
    changed: (state, messages) => phones.benchChanged(state, messages),
  });
  const configStore = new PluginConfigStore(docs, { deployId: config.deployId });
  let closed = false;
  /**
   * Retry the specs and benches that did not move, in the background, until none
   * is left. The old worker then runs beside the plugin for the short time of
   * one retry: a task that goes to the worker without its workflow type fails,
   * and Temporal retries it.
   */
  const retryMoves = async (docs: Docs) => {
    const { moveOpenWorkflows, writeClosedSpecs, errorChain } = await import("../../handoff/run.js");
    /** Specs that closed during a retry, whose closed record is not written yet. */
    let unwritten: Array<{ workflowId: string; runId: string }> = [];
    for (let attempt = 0; handoff && (pending.length > 0 || unwritten.length > 0) && !closed; attempt++) {
      const delayMs = retryDelay(attempt, o.retry);
      o.log({ event: "handoff_retry_scheduled", workflows: pending.length, delayMs, configMoved: true });
      await pause(delayMs, stop.signal);
      if (closed) return;
      try {
        if (pending.length > 0) {
          const result = await moveOpenWorkflows(handoff, pending as Array<{ workflowId: string; kind: "spec" | "desk" | "config" }>);
          pending = result?.failed ?? [];
          o.moving?.(pending.map((w) => w.workflowId));
          unwritten.push(...(result?.closedIds ?? []));
        }
        if (unwritten.length > 0) {
          await writeClosedSpecs({ ...handoff, docs, closedDuringMove: unwritten });
          unwritten = [];
        }
      } catch (error) {
        o.log({ event: "handoff_retry_failed", reason: errorChain(error) });
      }
    }
    if (!closed) o.log({ event: "handoff_retry_done" });
  };
  return {
    kind: "plugin",
    client,
    ...(o.codecDataKeys ? { codecDataKeys: o.codecDataKeys } : {}),
    plugin,
    specs,
    benches,
    config: configStore,
    phones,
    identity() {
      // The handshake after a restart can change it, so read it at each call.
      const storeId = client.info.storeId;
      return typeof storeId === "string" && storeId ? { plugin: client.info.plugin.name, storeId } : null;
    },
    async start({ log, print }) {
      await checkBucket({ bucket: o.bucket, log });
      const code = newPairCode();
      let made = false;
      // The specs and benches that did not move retry in the background, once.
      if (handoff && pending.length > 0) void retryMoves(docs);
      for (let attempt = 0; ; attempt++) {
        try {
          // Another deploy's data stops the start before anything is written.
          await configStore.read();
          // The documents of plugin-json's import of the old JSON store get the relay's attributes.
          await repairImported(docs, config.deployId, o.log);
          // The closed specs of the old Temporal store, one time.
          if (handoff) {
            const { writeClosedSpecs } = await import("../../handoff/run.js");
            await writeClosedSpecs({ ...handoff, docs, closedDuringMove });
          }
          // The timers first: a failure there stops the start before a new
          // config makes a pairing code that would never be printed.
          await specs.startTimers();
          made = await configStore.create({ hash: pairCodeHash(code), expiresAt: Date.now() + PAIR_CODE_TTL_MS });
          break;
        } catch (error) {
          // Just after the move, a moved workflow can be slow to answer: the old worker failed
          // its first task, and Temporal waits before it tries the task again (README). The
          // plugin then answers "unavailable": wait and try the start again, do not exit.
          if (handoff && error instanceof StoreUnavailableError && !closed) {
            const delayMs = retryDelay(attempt, { firstMs: 5_000, maxMs: 60_000 });
            log({ event: "store_start_retry", delayMs });
            await pause(delayMs, stop.signal);
            if (!closed) continue;
          }
          if (error instanceof StoreUnavailableError || error instanceof StoreRefusedError) throw new StartupError(pluginStartText(plugin, error));
          throw error;
        }
      }
      if (!made) return { pairCode: null };
      log({ event: "relay_config_started" });
      print(pairingText(config, code));
      return { pairCode: code };
    },
    async close() {
      if (closed) return;
      closed = true;
      stop.abort();
      specs.close();
      benches.close();
      phones.close();
      docs.stop();
      // A stdio plugin is this process's own: stop it. A sidecar is shared: only stop to call it.
      if (plugin.transport === "stdio") await client.shutdown().catch(() => client.close());
      else await client.close();
    },
  };
}
