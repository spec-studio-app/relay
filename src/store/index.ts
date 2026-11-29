// Open the relay's store: always a backend plugin. RELAY_STORE=json and
// RELAY_STORE=temporal start the bundled plugin-json and plugin-temporal;
// RELAY_PLUGIN and RELAY_PLUGIN_URL give another plugin.
import type { PluginStoreOptions } from "./plugin/index.js";
import type { Config } from "../config.js";
import type { Bucket } from "../bucket.js";
import type { Logger } from "../log.js";
import type { RelayStore } from "./types.js";

export type { RelayStore, SpecStore, BenchStore, RelayConfigStore, ListedSpec, ListedBench, SpecRef, StoreKind } from "./types.js";

/** Why the relay uses its store, for the log. */
export function storeReasonText(config: Pick<Config, "store" | "storeReason" | "plugin">): string {
  if (config.storeReason === "plugin") return `${config.plugin.from} is set`;
  if (config.storeReason === "set") return `RELAY_STORE is ${config.store}`;
  if (config.storeReason === "temporal-address") return "RELAY_STORE is not set and TEMPORAL_ADDRESS is set";
  return "RELAY_STORE is not set";
}

/**
 * Open the plugin store. `handoff: false` is for the `relay` commands: only
 * the running relay moves the old Temporal store's workflows.
 */
export async function openStore(
  config: Config,
  deps: { bucket: Bucket | null; log: Logger; handoff?: boolean } & Pick<PluginStoreOptions, "moving" | "retry" | "beforeMove" | "afterMove" | "signal">,
): Promise<RelayStore> {
  const { openPluginStore } = await import("./plugin/index.js");
  const { bucket, log, handoff, ...rest } = deps;
  return openPluginStore(config, { bucket, log, codecDataKeys: config.payloadKeys?.data, handoff, ...rest });
}
