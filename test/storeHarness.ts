// The relay's behavior tests run on the plugin store with the bundled
// plugin-json (the default store), on a new data folder for each harness.
// The binary comes from RELAY_PLUGIN_DIR, else from .plugins/ in the repo
// (scripts/fetch-plugins.sh <os>/<arch> .plugins). With neither, the tests
// skip with a note; CI sets RELAY_REQUIRE_PLUGIN, so they never skip there.
import type { PhoneDeps } from "../src/server.js";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { bundledPlugin, loadConfig, parsePayloadKeys, type Config, type PayloadKeys } from "../src/config.js";
import { MemoryBucket } from "../src/bucket.js";
import type { LogEntry } from "../src/log.js";
import { openPluginStore, type PluginRelayStore } from "../src/store/plugin/index.js";
import type { PluginConfigStore, PluginBenchStore, PluginSpecStore } from "../src/store/plugin/index.js";
import { storeAgentBackend, storeOAuthStore } from "../src/store/adapters.js";
import { newPairCodeIn } from "../src/startupCommon.js";
import { pairCodeHash } from "../src/pairing.js";
import { OfflineTools, lastSyncAt } from "../src/offline.js";
import { MessageTools } from "../src/messages.js";
import { Attachments } from "../src/attachments.js";
import { mcpBodyLimit } from "../src/serve.js";
import { AGENT_SECRET_SHA256, startRelay, type TestRelay } from "./helpers.js";

export const BCRYPT_FOR_CONFIG = "$2b$12$" + "a".repeat(53);

export function newKeysText(): string {
  const k = () => randomBytes(32).toString("base64");
  return `data:d1:${k()},config:c1:${k()}`;
}

/** A valid configuration of the JSON store with these overrides. */
export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({ PUBLIC_URL: "https://relay.example.com", OWNER_PASSWORD_HASH: BCRYPT_FOR_CONFIG, ...overrides });
}

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

/** The folder of the bundled plugins for the tests, or null. */
export function testPluginDir(): string | null {
  const dirs = [process.env.RELAY_PLUGIN_DIR, join(repoRoot, ".plugins")];
  return dirs.find((d): d is string => !!d && existsSync(join(d, "plugin-json")) && existsSync(join(d, "plugin-temporal"))) ?? null;
}

/** The reason for a skip, or false when the bundled plugins are there. */
export function skipWithoutBundled(): string | false {
  if (testPluginDir()) return false;
  if (process.env.RELAY_REQUIRE_PLUGIN) throw new Error("RELAY_REQUIRE_PLUGIN is set, but the tests cannot find the bundled plugins (RELAY_PLUGIN_DIR).");
  return "Run scripts/fetch-plugins.sh <os>/<arch> .plugins (or set RELAY_PLUGIN_DIR) to run the tests on the bundled plugins.";
}

/** Kept for the tests' setup: the plugin store needs no shared server. */
export async function startTestServer(): Promise<{ teardown(): Promise<void> }> {
  return { teardown: async () => undefined };
}

export interface Harness {
  keys: PayloadKeys;
  keysText: string;
  deployId: string;
  bucket: MemoryBucket;
  store: PluginRelayStore;
  mirror: PluginSpecStore;
  benches: PluginBenchStore;
  configStore: PluginConfigStore;
  dataDir: string;
  logs: LogEntry[];
  /** Make the relay config (if there is none), with this pairing code. */
  startConfig(pairCode?: string): Promise<void>;
  /** A relay (HTTP server and agent hub) on this harness. */
  relay(options?: Parameters<typeof startRelay>[0] & { pushes?: Pick<PhoneDeps, "apns" | "pushClock"> }): Promise<TestRelay>;
  close(): Promise<void>;
}

/** A plugin store on the bundled plugin-json, with a fresh data folder and deploy ID. */
export async function harness(
  _server: unknown,
  options: {
    deployId?: string;
    /** The grace period of a finished spec (300 ms when not given). */
    graceMs?: number;
    keysText?: string;
    readWaitMs?: number;
    attachmentMaxBytes?: number;
    noBucket?: boolean;
  } = {},
): Promise<Harness> {
  const pluginDir = testPluginDir();
  if (!pluginDir) throw new Error(String(skipWithoutBundled()));
  const keysText = options.keysText ?? newKeysText();
  const keys = parsePayloadKeys(keysText);
  const deployId = options.deployId ?? `t${randomBytes(4).toString("hex")}`;
  const dataDir = mkdtempSync(join(tmpdir(), "relay-harness-"));
  const bucket = new MemoryBucket();
  const logs: LogEntry[] = [];
  const log = (e: LogEntry) => logs.push(e);
  const plugin = bundledPlugin("json", { pluginDir, dataDir, deployId, temporal: null, payloadKeys: null, bucket: null });
  const store = await openPluginStore({ deployId, publicUrl: "https://relay.example.com", plugin }, { bucket, log, graceMs: options.graceMs ?? 300 });
  await store.specs.startTimers();
  const maxBytes = options.attachmentMaxBytes ?? 5 * 1024 * 1024;
  const attachments = new Attachments({ bucket: options.noBucket ? null : bucket, deployId, maxBytes });
  let testAgentPaired = false;
  const startConfig = async (pairCode?: string) => {
    const code = pairCode ? { hash: pairCodeHash(pairCode), expiresAt: Date.now() + 3_600_000 } : null;
    const made = await store.config.create(code ?? { hash: pairCodeHash(randomBytes(16).toString("hex")), expiresAt: Date.now() + 3_600_000 });
    if (!made && code) await store.config.setPairCode(code);
  };
  return {
    keys,
    keysText,
    deployId,
    bucket,
    store,
    mirror: store.specs,
    benches: store.benches,
    configStore: store.config,
    dataDir,
    logs,
    startConfig,
    async relay({ pushes, ...relayOptions } = {}) {
      await startConfig();
      // Pair the test agent's secret once, as a Mac pairs (unless the test pairs its own).
      if (relayOptions.testAgentPaired !== false && !testAgentPaired) {
        const code = await newPairCodeIn(store.config);
        if (!(await store.config.pair(pairCodeHash(code), AGENT_SECRET_SHA256, new Date()))) throw new Error("The test agent did not pair.");
        testAgentPaired = true;
      }
      const relay = await startRelay({
        agentBackend: storeAgentBackend({ specs: store.specs, benches: store.benches, config: store.config, attachments, identity: () => store.identity(), phones: store.phones, log }),
        offline: new OfflineTools({ specs: store.specs, benches: store.benches, config: store.config }),
        oauthStore: storeOAuthStore(store.config),
        mcpBodyLimit: mcpBodyLimit(maxBytes),
        codecDataKeys: keys.data,
        phones: {
          store: store.phones,
          specs: store.specs,
          benches: store.benches,
          attachments,
          archivedRepos: async () => (await store.config.archivedRepos())?.repos ?? null,
          ...pushes,
        },
        localTools: (hub) =>
          new MessageTools({
            specs: store.specs,
            benches: store.benches,
            attachments,
            push: (spec, message) => hub.pushMessage(spec, message),
            pushBench: (bench, message) => hub.pushBenchMessage(bench, message),
            waitMs: options.readWaitMs ?? 1500,
            lastSyncAt: () => lastSyncAt(store.specs),
            archivedRepos: async () => (await store.config.archivedRepos())?.repos ?? null,
          }),
        ...relayOptions,
        testAgentPaired: false,
      });
      relay.relay.startPhones();
      return relay;
    },
    async close() {
      await store.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** Wait until the check passes. */
export async function eventually<T>(check: () => Promise<T | undefined | null | false>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error("The condition did not pass in time.");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** A plugin store on the bundled plugin-json in this data folder (not started). */
export async function openBundledJson(
  dataDir: string,
  o: { deployId?: string; bucket?: MemoryBucket | null; log?: (e: LogEntry) => void; graceMs?: number } = {},
): Promise<PluginRelayStore> {
  const pluginDir = testPluginDir();
  if (!pluginDir) throw new Error(String(skipWithoutBundled()));
  const deployId = o.deployId ?? "default";
  const plugin = bundledPlugin("json", { pluginDir, dataDir, deployId, temporal: null, payloadKeys: null, bucket: null });
  return openPluginStore(
    { deployId, publicUrl: "https://relay.example.com", plugin },
    { bucket: o.bucket === undefined ? new MemoryBucket() : o.bucket, log: o.log ?? (() => {}), graceMs: o.graceMs ?? 60_000 },
  );
}
