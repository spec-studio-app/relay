// The conformance suite on the bundled plugin-json (RELAY_STORE=json), each scenario in a new data folder.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pairCodeHash } from "../src/pairing.js";
import { runConformance, runPhoneConformance } from "./conformance.js";
import { openBundledJson, skipWithoutBundled } from "./storeHarness.js";

if (!skipWithoutBundled()) {
  runConformance("bundled plugin-json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-json-"));
    const store = await openBundledJson(dir);
    await store.specs.startTimers();
    return {
      specs: store.specs,
      config: store.config,
      async startConfig(code) {
        await store.config.create({ hash: pairCodeHash(code), expiresAt: Date.now() + 3_600_000 });
      },
      async close() {
        await store.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  });

  runPhoneConformance("bundled plugin-json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-json-phone-"));
    return {
      async open() {
        const store = await openBundledJson(dir);
        await store.specs.startTimers();
        return store;
      },
      clean: async () => rmSync(dir, { recursive: true, force: true }),
    };
  });
}
