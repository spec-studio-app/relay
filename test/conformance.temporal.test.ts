// The phones, threads, cursors and push state on the bundled plugin-temporal
// (RELAY_STORE=temporal), with a Temporal dev server.
import { after, before } from "node:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { loadConfig } from "../src/config.js";
import { openPluginStore } from "../src/store/plugin/index.js";
import { runPhoneConformance } from "./conformance.js";
import { BCRYPT_FOR_CONFIG, newKeysText, startTestServer } from "./oldTemporal.js";
import { freePort } from "./plugin.js";
import { skipWithoutBundled, testPluginDir } from "./storeHarness.js";

const skip = skipWithoutBundled();
let env: TestWorkflowEnvironment | undefined;
let address = "";
before(async () => {
  if (skip) return;
  const port = await freePort();
  address = `127.0.0.1:${port}`;
  env = await startTestServer(port);
});
after(async () => {
  await env?.teardown();
});

runPhoneConformance(
  "bundled plugin-temporal",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-temporal-phone-"));
    const config = loadConfig({
      PUBLIC_URL: "https://relay.example.com",
      OWNER_PASSWORD_HASH: BCRYPT_FOR_CONFIG,
      RELAY_STORE: "temporal",
      TEMPORAL_ADDRESS: address,
      PAYLOAD_KEYS: newKeysText(),
      DEPLOY_ID: `p${randomBytes(4).toString("hex")}`,
      RELAY_DATA_DIR: dir,
      RELAY_PLUGIN_DIR: testPluginDir()!,
    });
    return {
      open: () => openPluginStore(config, { bucket: null, log: () => undefined, handoff: false }),
      clean: async () => rmSync(dir, { recursive: true, force: true }),
    };
  },
  skip,
);
