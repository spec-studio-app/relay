// Run the relay: the HTTP server, then the store and its startup checks behind a gate.
import { createServer } from "node:http";
import type { Config } from "./config.js";
import { createRelay } from "./server.js";
import { consoleLogger, type Logger } from "./log.js";
import { S3Bucket } from "./bucket.js";
import { OfflineTools, lastSyncAt } from "./offline.js";
import { MessageTools } from "./messages.js";
import { Attachments } from "./attachments.js";
import { openStore, storeReasonText } from "./store/index.js";
import { storeAgentBackend, storeOAuthStore } from "./store/adapters.js";
import { ApnsClient } from "./phone/apns.js";
import { StoreGate } from "./store/gate.js";
import type { PluginStoreOptions } from "./store/plugin/index.js";

/** The /mcp body limit: room for a base64 attachment at the size limit. */
export function mcpBodyLimit(attachmentMaxBytes: number): number {
  return Math.max(1024 * 1024, Math.ceil((attachmentMaxBytes * 4) / 3) * 2 + 1024 * 1024);
}

export interface ServeOptions extends Pick<PluginStoreOptions, "beforeMove" | "afterMove" | "retry"> {
  /** False in tests: no SIGTERM and SIGINT handlers. */
  signals?: boolean;
}

export interface ServingRelay {
  /** The HTTP server listens. */
  listening: Promise<void>;
  /** The store opened and started: the gate lets calls through. */
  ready: Promise<void>;
  gate: StoreGate;
  close(): Promise<void>;
}

/**
 * Start the relay. HTTP opens first, on a gate in front of the store
 * (src/store/gate.ts): /healthz answers at once, and a call that needs the
 * store gets the "moving" error until the store is open. With
 * RELAY_STORE=temporal, the store's opening includes the move of the old
 * Temporal store's workflows, which can take minutes. The returned promise
 * ends when the store is open; a failure there (a configuration error) is the
 * caller's to report.
 */
export async function serve(
  config: Config,
  log: Logger = consoleLogger,
  print: (text: string) => void = (text) => void process.stdout.write(text + "\n"),
  options: ServeOptions = {},
): Promise<ServingRelay> {
  const bucket = config.bucket ? new S3Bucket(config.bucket) : null;
  log({ event: "store_selected", store: config.store, reason: storeReasonText(config) });
  const gate = new StoreGate(config.deployId, config.plugin.bundled === "temporal");
  const stopOpening = new AbortController();

  const attachments = new Attachments({ bucket, deployId: config.deployId, maxBytes: config.attachmentMaxBytes });
  const relay = createRelay({
    publicUrl: config.publicUrl,
    loginPasswordBcrypt: config.ownerPasswordHash,
    callTimeoutMs: config.callTimeoutMs,
    extraRedirectUris: config.extraRedirectUris,
    log,
    mcpBodyLimit: mcpBodyLimit(config.attachmentMaxBytes),
    // The codec endpoints decode Temporal payloads: only RELAY_STORE=temporal (plugin-temporal) has them.
    codecDataKeys: config.plugin.bundled === "temporal" ? config.payloadKeys?.data : undefined,
    uiOrigin: config.uiOrigin,
    agentBackend: storeAgentBackend({
      specs: gate.specs,
      benches: gate.benches,
      config: gate.config,
      attachments,
      identity: () => gate.identity(),
      phones: gate.phones,
      log,
    }),
    offline: new OfflineTools({ specs: gate.specs, benches: gate.benches, config: gate.config }),
    oauthStore: storeOAuthStore(gate.config),
    phones: {
      store: gate.phones,
      specs: gate.specs,
      benches: gate.benches,
      attachments,
      archivedRepos: async () => (await gate.config.archivedRepos())?.repos ?? null,
      apns: config.apns ? new ApnsClient({ settings: config.apns }) : null,
    },
    localTools: (hub) =>
      new MessageTools({
        specs: gate.specs,
        benches: gate.benches,
        attachments,
        push: (spec, message) => hub.pushMessage(spec, message),
        pushBench: (desk, message) => hub.pushBenchMessage(desk, message),
        lastSyncAt: () => lastSyncAt(gate.specs),
        macTakesBenches: () => hub.macTakesBenches(),
        helloRepos: async () => (await gate.config.repos())?.repos ?? null,
        archivedRepos: async () => (await gate.config.archivedRepos())?.repos ?? null,
      }),
  });
  const server = createServer(relay.app);
  relay.attach(server);
  const listening = new Promise<void>((resolve) =>
    server.listen(config.port, () => {
      log({ event: "listening", port: config.port });
      resolve();
    }),
  );

  let closing = false;
  const close = async () => {
    closing = true;
    stopOpening.abort();
    relay.close();
    server.close();
    await gate.close();
  };
  if (options.signals !== false) {
    const shutdown = () => {
      void close().then(() => process.exit(0));
      setTimeout(() => process.exit(0), 10_000).unref();
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  }

  const ready = (async () => {
    const store = await openStore(config, {
      bucket,
      log,
      moving: (ids) => gate.setMoving(ids),
      signal: stopOpening.signal,
      ...(options.beforeMove ? { beforeMove: options.beforeMove } : {}),
      ...(options.afterMove ? { afterMove: options.afterMove } : {}),
      ...(options.retry ? { retry: options.retry } : {}),
    });
    if (closing) {
      await store.close();
      return;
    }
    await store.start({ log, print });
    // close() ran during the start: nothing else closes this store.
    if (closing) {
      await store.close();
      return;
    }
    gate.open(store);
    relay.startPhones();
    log({ event: "store_ready", moving: gate.movingIds().length });
  })();
  ready.catch(() => undefined);
  return { listening, ready, gate, close };
}
