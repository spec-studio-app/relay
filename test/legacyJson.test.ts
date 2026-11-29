// relay-plugins-only R4: the relay starts the bundled plugin-json on a data
// folder of the old built-in JSON store (test/fixtures/json-0.6/, written by
// relay 0.6's own code). plugin-json imports the files once; the relay repairs
// the attributes; the Mac and Claude AI keep working with their old secrets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { storeAgentBackend, storeOAuthStore } from "../src/store/adapters.js";
import { OfflineTools } from "../src/offline.js";
import { MessageTools } from "../src/messages.js";
import { Attachments } from "../src/attachments.js";
import { MemoryBucket } from "../src/bucket.js";
import { repoKeyOf } from "../src/store/address.js";
import { callTool, connectAgent, startRelay } from "./helpers.js";
import { openBundledJson, skipWithoutBundled } from "./storeHarness.js";

const FIXTURE = fileURLToPath(new URL("../../test/fixtures/json-0.6/", import.meta.url));
/** The raw secrets of test/fixtures/make-json-0.6.mjs. */
const SECRETS = { agent: "old-agent-secret-0001", access: "old-access-token-0001", refresh: "old-refresh-token-0001" };
const REPO = "/Users/me/code/app";

/** A copy of the fixture. The closed spec closed an hour ago, so the relay still keeps its record. */
function oldFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), "relay-legacy-json-"));
  cpSync(FIXTURE, dir, { recursive: true });
  const closedPath = join(dir, "closed.json");
  const closed = JSON.parse(readFileSync(closedPath, "utf8"));
  for (const c of closed.closed) c.closedAt = Date.now() - 3_600_000;
  writeFileSync(closedPath, JSON.stringify(closed));
  return dir;
}

test("relay-plugins-only R4.S1, R4.S2: after plugin-json's import, the Mac and Claude AI keep working with no re-pair and no new sign-in", { skip: skipWithoutBundled() }, async () => {
  const dir = oldFolder();
  const bucket = new MemoryBucket();
  const logs: Array<Record<string, unknown>> = [];
  const store = await openBundledJson(dir, { deployId: "prod", bucket, log: (e) => logs.push(e) });
  const printed: string[] = [];
  const print = (text: string) => printed.push(text);
  const { pairCode } = await store.start({ log: (e) => logs.push(e), print });
  // R4.S2: the imported relay config exists, so no new pairing code.
  assert.equal(pairCode, null);
  assert.deepEqual(printed, []);
  // plugin-json kept a backup of the old files and removed them.
  assert.ok(readdirSync(dir).some((name) => name.startsWith("backup-relay-json-")));
  assert.equal(existsSync(join(dir, "config.json")), false);
  assert.ok(logs.some((e) => e.event === "imported_documents_repaired"));

  const attachments = new Attachments({ bucket, deployId: "prod", maxBytes: 1024 * 1024 });
  const t = await startRelay({
    testAgentPaired: false,
    agentBackend: storeAgentBackend({ specs: store.specs, benches: store.benches, config: store.config, attachments, identity: () => store.identity() }),
    offline: new OfflineTools({ specs: store.specs, benches: store.benches, config: store.config }),
    oauthStore: storeOAuthStore(store.config),
    localTools: (hub) =>
      new MessageTools({
        specs: store.specs,
        benches: store.benches,
        attachments,
        push: (spec, message) => hub.pushMessage(spec, message),
        pushBench: (bench, message) => hub.pushBenchMessage(bench, message),
        waitMs: 500,
        archivedRepos: async () => (await store.config.archivedRepos())?.repos ?? null,
      }),
  });
  try {
    // The Mac connects with its old secret, and gets the message that waited for it.
    const agent = await connectAgent(t.base, SECRETS.agent, { type: "hello", version: 3, repos: [REPO] });
    const welcome = await agent.next("welcome");
    assert.equal(welcome.store.plugin, "json");
    const waiting = await agent.next("message");
    assert.equal(waiting.spec.slug, "busy-spec");
    assert.equal(waiting.message.text, "Waits for the Mac");
    // Claude AI's calls below use the relay's own copy: the Mac is offline.
    await agent.close();

    // Claude AI's old access token works.
    const listed = await callTool(t.base, SECRETS.access, "list_specs", { repo: REPO, all: true });
    assert.notEqual(listed.isError, true, listed.content?.[0]?.text);
    const specs = JSON.parse(listed.content[0].text.split("\n").slice(1).join("\n")).specs as Array<{ slug: string }>;
    const slugs = specs.map((s) => s.slug).sort();
    // The open spec, and the closed spec from closed.json.
    assert.deepEqual(slugs, ["busy-spec", "shipped"]);

    // The reply that Claude AI did not read is still unread.
    const read = await callTool(t.base, SECRETS.access, "read_messages", { repo: REPO, slug: "busy-spec" });
    assert.match(read.content[0].text, /Unread for Claude AI/);

    // The desk keeps its message for the Mac.
    const desk = await store.benches.get({ repoKey: repoKeyOf(REPO) });
    assert.ok(desk);
    assert.ok(JSON.stringify(desk).includes("Desk waits for the Mac"));

    // The old refresh token gives a new token pair, once.
    const refresh = () =>
      fetch(`${t.base}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: SECRETS.refresh, client_id: "client-1" }),
      });
    const refreshed = await refresh();
    assert.equal(refreshed.status, 200);
    const tokens = (await refreshed.json()) as { access_token: string };
    assert.notEqual((await callTool(t.base, tokens.access_token, "list_specs", {})).isError, true);
    assert.equal((await refresh()).status, 400);
  } finally {
    await t.close();
    await store.close();
  }

  // A second start imports nothing and repairs nothing.
  const again = await openBundledJson(dir, { deployId: "prod", log: (e) => logs.push(e) });
  const before = logs.length;
  try {
    assert.equal((await again.start({ log: (e) => logs.push(e), print })).pairCode, null);
    assert.equal(logs.slice(before).some((e) => e.event === "imported_documents_repaired"), false);
  } finally {
    await again.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("relay-plugins-only R4: a bad old spec file stops the start with its name, and no old file changes", { skip: skipWithoutBundled() }, async () => {
  const dir = oldFolder();
  try {
    const specs = join(dir, "specs");
    const file = readdirSync(specs)[0];
    writeFileSync(join(specs, file), "{ not json");
    const before = readFileSync(join(dir, "config.json"), "utf8");
    let message = "";
    try {
      const store = await openBundledJson(dir, { deployId: "prod" });
      await store.start({ log: () => {}, print: () => {} });
      await store.close();
    } catch (error) {
      message = (error as Error).message;
    }
    assert.match(message, new RegExp(file.replace(".", "\\.")));
    assert.equal(readFileSync(join(dir, "config.json"), "utf8"), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
