// relay-plugins-only R5, R6.S2: the one-time handoff from the old Temporal
// store to the bundled plugin-temporal, end to end on a Temporal dev server.
// The old relay's own code (test/old/) makes the old state; then the new
// relay starts with RELAY_STORE=temporal and the same settings.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { loadConfig } from "../src/config.js";
import { MemoryBucket } from "../src/bucket.js";
import type { LogEntry } from "../src/log.js";
import { pairCodeHash } from "../src/pairing.js";
import { specAddress } from "../src/store/address.js";
import { storeAgentBackend, storeOAuthStore } from "../src/store/adapters.js";
import { openPluginStore, type PluginRelayStore } from "../src/store/plugin/index.js";
import { OfflineTools } from "../src/offline.js";
import { MessageTools } from "../src/messages.js";
import { Attachments } from "../src/attachments.js";
import { deskWorkflowId, relayConfigWorkflowId, specWorkflowId } from "../src/rules/types.js";
import { callTool, connectAgent, startRelay } from "./helpers.js";
import { eventually, harness, newKeysText, startTestServer, BCRYPT_FOR_CONFIG, type Harness } from "./oldTemporal.js";
import { whenAnswered } from "./oldTemporal.js";
import { skipWithoutBundled, testPluginDir } from "./storeHarness.js";
import { freePort } from "./plugin.js";

const REPO = "/Users/me/code/app";
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const SECRETS = { agent: "old-agent-secret-0001", access: "old-access-token-0001", refresh: "old-refresh-token-0001" };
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

const show = (slug: string, over: Record<string, unknown> = {}) => ({ slug, title: slug, stage: "build", status: "working", mode: "autopilot", createdAt: "2026-11-01T00:00:00Z", ...over });

/** The old relay's state: the config with a paired Mac and an OAuth client, an open spec with messages both ways, a closed spec, and a desk. */
async function oldRelay(h: Harness): Promise<void> {
  await h.startConfig("ABCD-EFGH");
  assert.ok(await h.configStore.pair(pairCodeHash("ABCD-EFGH"), sha(SECRETS.agent), new Date()));
  await h.configStore.setRepos([REPO], new Date());
  await h.configStore.registerClient({ client_id: "client-1", client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] } as never);
  await h.configStore.markSignedIn("client-1");
  const token = { clientId: "client-1", scopes: ["mcp"], expiresAt: Date.UTC(2099, 0, 1) };
  await h.configStore.issueTokens({ access: { hash: sha(SECRETS.access), token }, refresh: { hash: sha(SECRETS.refresh), token } } as never);

  const busy = specAddress(REPO, "busy-spec");
  await h.mirror.sync(busy, {
    lines: [
      { line: 1, event: { t: "2026-11-24T10:00:00Z", kind: "status" } },
      { line: 2, event: { t: "2026-11-24T10:01:00Z", kind: "message", id: "u1", text: "Unread for Claude AI" } },
    ],
    first: true,
    state: show("busy-spec"),
    turn: { turn: "yours", needsYou: true },
  });
  await h.mirror.send(busy, { text: "Waits for the Mac" });

  // A merged spec with empty inboxes closes after the grace period (300 ms).
  const shipped = specAddress(REPO, "shipped");
  await h.mirror.sync(shipped, { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show("shipped", { stage: "merged", status: "done" }), turn: null });
  await eventually(async () => {
    const d = await h.clients.data.workflow.getHandle(specWorkflowId(h.deployId, shipped.repoKey, "shipped")).describe();
    return d.status.name === "COMPLETED";
  }, 20_000);

  await h.benches.report({ repoKey: busy.repoKey, repo: REPO, open: true, turn: null, canMessage: true, reason: null });
  await h.benches.send({ repoKey: busy.repoKey }, { text: "Desk waits for the Mac" });
}

/** The new relay's store, as serve opens it, on the same namespace, deploy ID, task queue and keys. */
async function newStore(
  h: Harness,
  logs: LogEntry[],
  dataDir: string,
  extra: { afterMove?: (w: { workflowId: string }) => void; retry?: { firstMs?: number; maxMs?: number } } = {},
): Promise<PluginRelayStore> {
  const config = loadConfig({
    PUBLIC_URL: "https://relay.example.com",
    OWNER_PASSWORD_HASH: BCRYPT_FOR_CONFIG,
    RELAY_STORE: "temporal",
    TEMPORAL_ADDRESS: address,
    PAYLOAD_KEYS: h.keysText,
    DEPLOY_ID: h.deployId,
    RELAY_DATA_DIR: dataDir,
    RELAY_PLUGIN_DIR: testPluginDir()!,
  });
  const log = (e: LogEntry) => logs.push(e);
  return openPluginStore(config, { bucket: new MemoryBucket(), log, codecDataKeys: config.payloadKeys!.data, ...extra });
}

async function typeOf(h: Harness, workflowId: string, client: "data" | "config" = "data"): Promise<string> {
  return (await h.clients[client].workflow.getHandle(workflowId).describe()).type;
}

test("relay-plugins-only R5.S1, R5.S2, R5.S3, R5.S5, R6.S2: the handoff moves the old Temporal store to plugin-temporal, and the Mac and Claude AI keep working", { skip }, async () => {
  const h = await harness(env!, { graceMs: 300, keysText: newKeysText() });
  const other = await harness(env!, { graceMs: 60_000, keysText: h.keysText });
  const dataDir = mkdtempSync(join(tmpdir(), "relay-handoff-"));
  const logs: LogEntry[] = [];
  let store: PluginRelayStore | null = null;
  try {
    await oldRelay(h);
    // Another deploy on the same namespace: its workflows must stay as they are.
    const theirs = specAddress(REPO, "theirs");
    await other.mirror.sync(theirs, { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show("theirs"), turn: null });
    // The old relay stops: its workers stop.
    await h.close();

    store = await newStore(h, logs, dataDir);
    const printed: string[] = [];
    const started = await store.start({ log: (e) => logs.push(e), print: (text) => printed.push(text) });
    assert.equal(started.pairCode, null, "the imported config exists: no new pairing code");

    // R5.S1: each open workflow continued as new into the plugin's type, with the same ID.
    const busy = specAddress(REPO, "busy-spec");
    assert.equal(await typeOf(h, specWorkflowId(h.deployId, busy.repoKey, "busy-spec")), "SpecStudioEntity");
    assert.equal(await typeOf(h, deskWorkflowId(h.deployId, busy.repoKey)), "SpecStudioEntity");
    assert.equal(await typeOf(h, relayConfigWorkflowId(h.deployId), "config"), "SpecStudioEntity");
    // Another deploy's workflow stays.
    assert.equal(await typeOf(h, specWorkflowId(other.deployId, theirs.repoKey, "theirs")), "specWorkflow");

    // R5.S5: the log has the counts.
    assert.deepEqual(
      logs.filter((e) => e.event === "handoff_moved_all").map((e) => [e.specs, e.desks, e.configs, e.failed]),
      [[1, 1, 1, 0]],
    );
    assert.deepEqual(logs.filter((e) => e.event === "handoff_closed_specs").map((e) => e.closedSpecs), [1]);

    const bucket = new MemoryBucket();
    const attachments = new Attachments({ bucket, deployId: h.deployId, maxBytes: 1024 * 1024 });
    const s = store;
    const t = await startRelay({
      testAgentPaired: false,
      // The moved runs can take a few seconds to answer the plugin's list: scan again soon.
      pendingScanMs: 500,
      agentBackend: storeAgentBackend({ specs: s.specs, benches: s.benches, config: s.config, attachments, identity: () => s.identity() }),
      offline: new OfflineTools({ specs: s.specs, benches: s.benches, config: s.config }),
      oauthStore: storeOAuthStore(s.config),
      localTools: (hub) =>
        new MessageTools({
          specs: s.specs,
          benches: s.benches,
          attachments,
          push: (spec, message) => hub.pushMessage(spec, message),
          pushBench: (bench, message) => hub.pushBenchMessage(bench, message),
          waitMs: 500,
          archivedRepos: async () => (await s.config.archivedRepos())?.repos ?? null,
        }),
    });
    try {
      // R4.S1 via R5.S1: the Mac connects with its old secret; R6.S2: the welcome's storeId.
      const agent = await connectAgent(t.base, SECRETS.agent, { type: "hello", version: 3, repos: [REPO] });
      const welcome = await agent.next("welcome");
      assert.match(welcome.store.storeId, new RegExp(`^temporal:default/[^/]+/${h.deployId}$`));
      // The moved runs can take some seconds before plugin-temporal lists them (README, the upgrade).
      const waiting = await agent.next("message", undefined, 60_000);
      assert.equal(waiting.message.text, "Waits for the Mac");
      await agent.close();

      // Claude AI's old token works; R5.S2: the closed spec shows.
      const listed = await callTool(t.base, SECRETS.access, "list_specs", { repo: REPO, all: true });
      assert.notEqual(listed.isError, true, listed.content?.[0]?.text);
      const slugs = (JSON.parse(listed.content[0].text.split("\n").slice(1).join("\n")).specs as Array<{ slug: string }>).map((x) => x.slug).sort();
      assert.deepEqual(slugs, ["busy-spec", "shipped"]);
      const read = await callTool(t.base, SECRETS.access, "read_messages", { repo: REPO, slug: "busy-spec" });
      assert.match(read.content[0].text, /Unread for Claude AI/);
      assert.ok(JSON.stringify(await s.benches.get({ repoKey: busy.repoKey })).includes("Desk waits for the Mac"));

      const refreshed = await fetch(`${t.base}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: SECRETS.refresh, client_id: "client-1" }),
      });
      assert.equal(refreshed.status, 200);
    } finally {
      await t.close();
    }
    await store.close();
    store = null;

    // R5.S3: a second start does no handoff and writes no closed spec again.
    const before = logs.length;
    store = await newStore(h, logs, dataDir);
    await store.start({ log: (e) => logs.push(e), print: () => {} });
    const later = logs.slice(before).map((e) => e.event);
    assert.equal(later.includes("handoff_started"), false);
    assert.equal(later.includes("handoff_closed_specs"), false);
  } finally {
    await store?.close();
    await other.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("relay-plugins-only R5.S4, relay-handoff-crashloop R1: a handoff that stops in the middle continues, in the same start", { skip }, async () => {
  const h = await harness(env!, { graceMs: 60_000, keysText: newKeysText() });
  const dataDir = mkdtempSync(join(tmpdir(), "relay-handoff-"));
  const logs: LogEntry[] = [];
  try {
    await h.startConfig("ABCD-EFGH");
    for (const slug of ["one", "two", "three"]) {
      await h.mirror.sync(specAddress(REPO, slug), { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show(slug), turn: null });
    }
    await h.close();
    const types = async () =>
      Promise.all(["one", "two", "three"].map((slug) => typeOf(h, specWorkflowId(h.deployId, specAddress(REPO, slug).repoKey, slug))));

    // The move stops one time, after the first workflow (the relay-config workflow) moved.
    // Since 0.8.1 the relay does not exit: it waits and tries again, and the next try moves the rest.
    let stops = 1;
    const store = await newStore(h, logs, dataDir, {
      retry: { firstMs: 200, maxMs: 500 },
      afterMove: () => {
        if (stops-- > 0) throw new Error("stop here");
      },
    });
    try {
      assert.ok(logs.some((e) => e.event === "handoff_retry_failed" && /stop here/.test(String(e.reason))));
      await store.start({ log: (e) => logs.push(e), print: () => {} });
      assert.equal(await typeOf(h, relayConfigWorkflowId(h.deployId), "config"), "SpecStudioEntity");
      assert.deepEqual(await types(), ["SpecStudioEntity", "SpecStudioEntity", "SpecStudioEntity"]);
      const last = logs.filter((e) => e.event === "handoff_moved_all").at(-1)!;
      assert.equal(Number(last.specs), 3, "the three specs moved at the second try");
      // A moved spec can be slow to answer for some seconds (README): the old worker can take its first task.
      for (const slug of ["one", "two", "three"]) assert.ok(await whenAnswered(() => store.specs.state(specAddress(REPO, slug))));
    } finally {
      await store.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("relay-plugins-only R5: a merged spec in its grace hour still moves to plugin-temporal", { skip }, async () => {
  const h = await harness(env!, { graceMs: 3_600_000, keysText: newKeysText() });
  const dataDir = mkdtempSync(join(tmpdir(), "relay-handoff-"));
  const logs: LogEntry[] = [];
  try {
    await h.startConfig("ABCD-EFGH");
    const merged = specAddress(REPO, "just-merged");
    await h.mirror.sync(merged, { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show("just-merged", { stage: "merged", status: "done" }), turn: null });
    await h.close();
    const store = await newStore(h, logs, dataDir);
    try {
      await store.start({ log: (e) => logs.push(e), print: () => {} });
      assert.equal(await typeOf(h, specWorkflowId(h.deployId, merged.repoKey, "just-merged")), "SpecStudioEntity");
      assert.ok(await store.specs.state(merged), "the merged spec is in the plugin, in its grace period");
      assert.deepEqual(logs.filter((e) => e.event === "handoff_failed"), []);
    } finally {
      await store.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("relay-plugins-only R5: a closed spec whose memo no key decrypts is skipped and logged, and the start works", { skip }, async () => {
  const k = () => randomBytes(32).toString("base64");
  const configKey = `config:c1:${k()}`;
  const h = await harness(env!, { graceMs: 300, keysText: `data:old:${k()},${configKey}` });
  const dataDir = mkdtempSync(join(tmpdir(), "relay-handoff-"));
  const logs: LogEntry[] = [];
  try {
    await h.startConfig("ABCD-EFGH");
    const gone = specAddress(REPO, "old-key");
    await h.mirror.sync(gone, { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show("old-key", { stage: "merged", status: "done" }), turn: null });
    await eventually(async () => (await h.clients.data.workflow.getHandle(specWorkflowId(h.deployId, gone.repoKey, "old-key")).describe()).status.name === "COMPLETED", 20_000);
    await h.close();
    // The owner removed the old data key: only a new data key and the same config key.
    const store = await newStore({ ...h, keysText: `data:new:${k()},${configKey}` }, logs, dataDir);
    try {
      await store.start({ log: (e) => logs.push(e), print: () => {} });
      assert.deepEqual(logs.filter((e) => e.event === "handoff_closed_skipped").map((e) => e.workflowId), [specWorkflowId(h.deployId, gone.repoKey, "old-key")]);
      assert.deepEqual(logs.filter((e) => e.event === "handoff_closed_specs").map((e) => [e.closedSpecs, e.skipped]), [[0, 1]]);
    } finally {
      await store.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("relay-plugins-only R5: a spec that closes by its own rule during the move does not stop the start", { skip }, async () => {
  const h = await harness(env!, { graceMs: 1500, keysText: newKeysText() });
  const dataDir = mkdtempSync(join(tmpdir(), "relay-handoff-"));
  const logs: LogEntry[] = [];
  try {
    await h.startConfig("ABCD-EFGH");
    const ending = specAddress(REPO, "ending");
    await h.mirror.sync(ending, { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show("ending", { stage: "merged", status: "done" }), turn: null });
    // The old relay stops; the grace timer fires while no worker runs, so its task waits for the next worker.
    await h.close();
    await new Promise((r) => setTimeout(r, 2500));
    const store = await newStore(h, logs, dataDir);
    try {
      await store.start({ log: (e) => logs.push(e), print: () => {} });
      assert.deepEqual(logs.filter((e) => e.event === "handoff_failed"), []);
      const closedDuring = logs.some((e) => e.event === "handoff_closed_during_move");
      const moved = logs.some((e) => e.event === "handoff_moved" && e.workflowId === specWorkflowId(h.deployId, ending.repoKey, "ending"));
      assert.ok(closedDuring || moved, "the spec either closed by itself or moved");
      // Either way, the spec is in the list: as a closed spec, or as a moved spec in its grace period.
      // A moved run can appear a moment later: the old worker can fail its first task, and Temporal
      // tries it again after a short delay (relay 0.8.1 moves one workflow at a time; README).
      await eventually(async () => (await store.specs.list({ all: true })).some((x) => x.slug === "ending"), 20_000);
    } finally {
      await store.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("relay-plugins-only R5: a spec that closed during the move gets its closed record from its workflow, also after the one-time list", { skip }, async () => {
  const h = await harness(env!, { graceMs: 300, keysText: newKeysText() });
  const dataDir = mkdtempSync(join(tmpdir(), "relay-handoff-"));
  const logs: LogEntry[] = [];
  try {
    await h.startConfig("ABCD-EFGH");
    const closing = specAddress(REPO, "closed-in-move");
    await h.mirror.sync(closing, { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show("closed-in-move", { stage: "merged", status: "done" }), turn: null });
    const id = specWorkflowId(h.deployId, closing.repoKey, "closed-in-move");
    await eventually(async () => (await h.clients.data.workflow.getHandle(id).describe()).status.name === "COMPLETED", 20_000);
    const runId = (await h.clients.data.workflow.getHandle(id).describe()).runId;
    await h.close();
    const store = await newStore(h, logs, dataDir);
    try {
      await store.start({ log: (e) => logs.push(e), print: () => {} });
      // The one-time list ran and wrote relay/handoff. Remove the record, as if the list had missed this run.
      const docs = (store as unknown as { specs: { docs: import("../src/store/plugin/docs.js").Docs } }).specs.docs;
      await docs.remove("closed-specs", `${closing.repoKey}:closed-in-move`);
      const { writeClosedSpecs } = await import("../src/handoff/run.js");
      const config = loadConfig({
        PUBLIC_URL: "https://relay.example.com", OWNER_PASSWORD_HASH: BCRYPT_FOR_CONFIG, RELAY_STORE: "temporal",
        TEMPORAL_ADDRESS: address, PAYLOAD_KEYS: h.keysText, DEPLOY_ID: h.deployId,
      });
      const out = await writeClosedSpecs({ temporal: config.temporal!, keys: config.payloadKeys!, deployId: h.deployId, bucket: null, log: (e) => logs.push(e), docs, closedDuringMove: [{ workflowId: id, runId }] });
      assert.deepEqual(out, { closedSpecs: 1, skipped: 0 });
      const listed = await store.specs.list({ all: true });
      assert.ok(listed.some((x) => x.slug === "closed-in-move" && !x.running));
    } finally {
      await store.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
