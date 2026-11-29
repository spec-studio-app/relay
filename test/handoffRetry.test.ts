// relay-handoff-crashloop R1, R2, R3.S1, R4: the relay serves while the
// handoff to plugin-temporal retries. End to end on a Temporal dev server:
// the old relay's code (test/old/) makes the old state, then `serve` starts
// with RELAY_STORE=temporal and a test hook that makes one move fail or wait.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import type { LogEntry } from "../src/log.js";
import { pairCodeHash } from "../src/pairing.js";
import { specAddress } from "../src/store/address.js";
import { STORE_MOVING_TEXT, StoreMovingError } from "../src/store/errors.js";
import { deskWorkflowId, relayConfigWorkflowId, specWorkflowId } from "../src/rules/types.js";
import { serve, type ServingRelay } from "../src/serve.js";
import { eventually, harness, newKeysText, startTestServer, whenAnswered, BCRYPT_FOR_CONFIG, type Harness } from "./oldTemporal.js";
import { skipWithoutBundled, testPluginDir } from "./storeHarness.js";
import { freePort } from "./plugin.js";

const REPO = "/Users/me/code/app";
const OTHER_REPO = "/Users/me/code/other";
const AGENT_SECRET = "old-agent-secret-0001";
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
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

const show = (slug: string) => ({ slug, title: slug, stage: "build", status: "working", mode: "autopilot", createdAt: "2026-11-01T00:00:00Z" });

/** The old relay: a paired Mac, a spec, and the desks of two repos. */
async function oldRelay(h: Harness): Promise<void> {
  await h.startConfig("ABCD-EFGH");
  assert.ok(await h.configStore.pair(pairCodeHash("ABCD-EFGH"), sha(AGENT_SECRET), new Date()));
  const busy = specAddress(REPO, "busy-spec");
  await h.mirror.sync(busy, { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show("busy-spec"), turn: null });
  for (const repo of [REPO, OTHER_REPO]) {
    const { repoKey } = specAddress(repo, "x");
    await h.benches.report({ repoKey, repo, open: true, turn: null, canMessage: true, reason: null });
  }
  await h.close();
}

async function start(
  h: Harness,
  logs: LogEntry[],
  dataDir: string,
  beforeMove: (w: { workflowId: string; kind: string }) => void | Promise<void>,
  afterMove?: (w: { workflowId: string; kind: string }) => void | Promise<void>,
): Promise<{ relay: ServingRelay; port: number; printed: string[] }> {
  const port = await freePort();
  const config = loadConfig({
    PORT: String(port),
    PUBLIC_URL: "https://relay.example.com",
    OWNER_PASSWORD_HASH: BCRYPT_FOR_CONFIG,
    RELAY_STORE: "temporal",
    TEMPORAL_ADDRESS: address,
    PAYLOAD_KEYS: h.keysText,
    DEPLOY_ID: h.deployId,
    RELAY_DATA_DIR: dataDir,
    RELAY_PLUGIN_DIR: testPluginDir()!,
  });
  const printed: string[] = [];
  const relay = await serve(config, (e) => logs.push(e), (text) => void printed.push(text), {
    signals: false,
    beforeMove,
    ...(afterMove ? { afterMove } : {}),
    retry: { firstMs: 300, maxMs: 1_000 },
  });
  await relay.listening;
  return { relay, port, printed };
}

async function typeOf(h: Harness, workflowId: string, client: "data" | "config" = "data"): Promise<string> {
  return (await h.clients[client].workflow.getHandle(workflowId).describe()).type;
}

test("relay-handoff-crashloop R1.S2, R2.S2, R2.S3, R3.S1, R4.S1: a desk that fails to move does not stop the relay, and it moves at a later retry", { skip }, async () => {
  const h = await harness(env!, { keysText: newKeysText() });
  const dataDir = mkdtempSync(join(tmpdir(), "relay-retry-"));
  const logs: LogEntry[] = [];
  let relay: ServingRelay | null = null;
  try {
    await oldRelay(h);
    const other = specAddress(OTHER_REPO, "x").repoKey;
    const busy = specAddress(REPO, "busy-spec");
    let inFlight = 0;
    let most = 0;
    let failures = 1;
    ({ relay } = await start(h, logs, dataDir, async (w) => {
      inFlight++;
      most = Math.max(most, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 20));
        if (w.workflowId === deskWorkflowId(h.deployId, other) && failures-- > 0) throw new Error("the desk is too slow");
      } finally {
        inFlight--;
      }
    }));
    await relay.ready;

    // R1.S2: the relay serves, and the log tells why and what comes next.
    const failed = logs.find((e) => e.event === "handoff_failed");
    assert.equal(failed?.workflowId, deskWorkflowId(h.deployId, other));
    assert.match(String(failed?.reason), /the desk is too slow/);
    assert.ok(logs.some((e) => e.event === "handoff_retry_scheduled" && e.configMoved === true));

    // R2.S2: the spec that moved works at once.
    // A moved spec can be slow to answer for some seconds (README): the old worker can take its first task.
    assert.equal((await whenAnswered(() => relay!.gate.specs.state(busy)))?.spec.slug, "busy-spec");
    assert.ok(await relay.gate.config.verifyAgent(sha(AGENT_SECRET)), "the paired Mac stays paired");

    // R4.S1: the desk moves at the next retry, and then works. (R2.S3 is in test/gate.test.ts too:
    // the window before the retry is short here.)
    await eventually(async () => (await typeOf(h, deskWorkflowId(h.deployId, other))) === "SpecStudioEntity", 30_000);
    await eventually(async () => logs.some((e) => e.event === "handoff_retry_done"), 30_000);
    assert.ok(logs.some((e) => e.event === "handoff_moved" && e.workflowId === deskWorkflowId(h.deployId, other)));
    // A desk that moved at a retry can be "not available" for about two minutes. During the retry,
    // the plugin's worker runs the new run's first task at once, and the task schedules the plugin's
    // activity ExportRun on the shared task queue. The old worker still runs for some milliseconds
    // and can take that activity. It does not have the activity, and its shutdown loses the result.
    // Temporal then waits for the activity's heartbeat timeout (120 s) before the plugin gets it.
    // So wait until the bench answers, for longer than that timeout. Other errors and a missing
    // bench still fail. The test must end before --test-timeout (180 s).
    assert.ok(await whenAnswered(() => relay!.gate.benches.get({ repoKey: other }), 150_000));

    // R3.S1: one move at a time.
    assert.equal(most, 1);
  } finally {
    await relay?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("relay-handoff-crashloop R1.S1, R2.S1, R2.S3, R4.S2: HTTP serves while the relay config moves slowly; the plugin starts after it moved", { skip }, async () => {
  const h = await harness(env!, { keysText: newKeysText() });
  const dataDir = mkdtempSync(join(tmpdir(), "relay-retry-"));
  const logs: LogEntry[] = [];
  let relay: ServingRelay | null = null;
  try {
    await oldRelay(h);
    const other = specAddress(OTHER_REPO, "x").repoKey;
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    let configTries = 0;
    let deskTries = 0;
    let port: number;
    let printed: string[];
    ({ relay, port, printed } = await start(h, logs, dataDir, async (w) => {
      if (w.kind === "config" && configTries++ === 0) {
        // The first move of the config is slow, then fails.
        await slow;
        throw new Error("the config task timed out");
      }
      // The desk of the other repo fails until the test lets it go.
      if (w.workflowId === deskWorkflowId(h.deployId, other) && deskTries++ < 3) throw new Error("the desk is too slow");
    }));

    // R1.S1: /healthz answers while the move waits.
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
    // R2.S1: a call gets the moving error, and no new relay config or pairing code is made.
    await assert.rejects(relay.gate.config.paired(), (e: Error) => e instanceof StoreMovingError && e.message === STORE_MOVING_TEXT);
    const mcp = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer some-token", "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_specs", arguments: {} } }),
    });
    const answer = (await mcp.json()) as { result?: { content: Array<{ text: string }> } };
    assert.equal(answer.result?.content[0].text, STORE_MOVING_TEXT);

    release();
    // R4.S2: the config moves at the retry; the plugin starts with the old config.
    await relay.ready;
    assert.equal(configTries, 2);
    assert.ok(logs.some((e) => e.event === "handoff_retry_scheduled" && e.configMoved === false));
    assert.equal(await typeOf(h, relayConfigWorkflowId(h.deployId), "config"), "SpecStudioEntity");
    assert.deepEqual(printed, [], "no new pairing code");
    assert.ok(await relay.gate.config.verifyAgent(sha(AGENT_SECRET)), "the paired Mac stays paired");

    // R2.S3: the desk that did not move yet gets the moving error with its repo key.
    if (deskTries <= 3 && relay.gate.movingIds().includes(deskWorkflowId(h.deployId, other))) {
      await assert.rejects(relay.gate.benches.get({ repoKey: other }), new RegExp(`bench of the repo ${other}`));
    }
    await eventually(async () => (await typeOf(h, deskWorkflowId(h.deployId, other))) === "SpecStudioEntity", 30_000);
    await eventually(async () => !!(await relay!.gate.benches.get({ repoKey: other }).catch(() => null)), 10_000);
  } finally {
    await relay?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("relay-handoff-crashloop review: an error of the whole move (Temporal does not answer) waits and tries again; the relay does not exit", { skip }, async () => {
  const h = await harness(env!, { keysText: newKeysText() });
  const dataDir = mkdtempSync(join(tmpdir(), "relay-retry-"));
  const logs: LogEntry[] = [];
  let relay: ServingRelay | null = null;
  try {
    await oldRelay(h);
    let throws = 1;
    ({ relay } = await start(
      h,
      logs,
      dataDir,
      () => {},
      () => {
        if (throws-- > 0) throw new Error("Temporal does not answer");
      },
    ));
    await relay.ready;
    assert.ok(logs.some((e) => e.event === "handoff_retry_failed" && /Temporal does not answer/.test(String(e.reason))));
    assert.equal(await typeOf(h, relayConfigWorkflowId(h.deployId), "config"), "SpecStudioEntity");
    assert.ok(await relay.gate.config.verifyAgent(sha(AGENT_SECRET)));
  } finally {
    await relay?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("relay-stuck-desks R2.S1, R2.S2: a stuck desk that the owner terminates leaves the retry list, and the Mac's next desks frame rebuilds it", { skip }, async () => {
  const h = await harness(env!, { keysText: newKeysText() });
  const dataDir = mkdtempSync(join(tmpdir(), "relay-retry-"));
  const logs: LogEntry[] = [];
  let relay: ServingRelay | null = null;
  try {
    await oldRelay(h);
    const other = specAddress(OTHER_REPO, "x").repoKey;
    const stuckId = deskWorkflowId(h.deployId, other);
    // The desk never moves: as on Loomis, where its workflow task stays in a failed state.
    ({ relay } = await start(h, logs, dataDir, async (w) => {
      if (w.workflowId === stuckId) throw new Error("Workflow Update failed: 9 FAILED_PRECONDITION: Unable to perform workflow execution update due to Workflow Task in failed state.");
    }));
    await relay.ready;
    const failed = logs.find((e) => e.event === "handoff_failed" && e.workflowId === stuckId);
    assert.equal(failed?.stuck, true, "the line says that the move cannot succeed");
    assert.ok(relay.gate.movingIds().includes(stuckId));
    await assert.rejects(relay.gate.benches.get({ repoKey: other }), new RegExp(`bench of the repo ${other}`));

    // The owner terminates the old desk's run.
    await h.clients.data.workflow.getHandle(stuckId).terminate("relay-stuck-desks test: rebuild from the Mac");

    // R2.S1: the next retry logs handoff_closed, and the gate releases the desk.
    await eventually(async () => logs.some((e) => e.event === "handoff_closed" && e.workflowId === stuckId), 30_000);
    await eventually(async () => !relay!.gate.movingIds().includes(stuckId), 10_000);
    // R2.S2: the retries end.
    await eventually(async () => logs.some((e) => e.event === "handoff_retry_done"), 30_000);
    const done = logs.findIndex((e) => e.event === "handoff_retry_done");
    assert.ok(!logs.slice(done).some((e) => e.event === "handoff_retry_scheduled"), "no retry after handoff_retry_done");

    // The Mac's next desks frame saves the desk in the plugin, and Claude AI reads it.
    await relay.gate.benches.report({ repoKey: other, repo: OTHER_REPO, open: true, turn: null, canMessage: true, reason: null });
    const desk = await relay.gate.benches.get({ repoKey: other });
    assert.equal(desk?.bench.repo, OTHER_REPO);
    assert.equal(desk?.canMessage, true);
    // The plugin saves the bench in `benches`: it is a new document, and it does not use the terminated desk workflow.
    assert.ok(!logs.some((e) => e.event === "handoff_failed" && e.workflowId === stuckId && logs.indexOf(e) > logs.findIndex((x) => x.event === "handoff_closed")));
  } finally {
    await relay?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("relay-stuck-desks R4.S1: another worker on the task queue that fails the old tasks does not stop the move", { skip }, async () => {
  const h = await harness(env!, { keysText: newKeysText() });
  const dataDir = mkdtempSync(join(tmpdir(), "relay-retry-"));
  const logs: LogEntry[] = [];
  let relay: ServingRelay | null = null;
  let foreign: Worker | null = null;
  let foreignRun: Promise<void> = Promise.resolve();
  try {
    await oldRelay(h);
    // A worker with no old workflow type, as the plugin's Go worker during a retry. Its own
    // build ID: one process cannot run two unversioned workers on one task queue.
    foreign = await Worker.create({
      connection: env!.nativeConnection,
      namespace: "default",
      taskQueue: h.taskQueue,
      buildId: "foreign-worker",
      workflowsPath: fileURLToPath(new URL("./foreignWorkflows.js", import.meta.url)),
    });
    foreignRun = foreign.run();
    const busy = specAddress(REPO, "busy-spec");
    const busyId = specWorkflowId(h.deployId, busy.repoKey, busy.slug);
    ({ relay } = await start(h, logs, dataDir, () => {}));
    await relay.ready;
    await eventually(async () => (await typeOf(h, busyId)) === "SpecStudioEntity", 60_000);
    assert.ok(!logs.some((e) => e.event === "handoff_failed" && e.workflowId === busyId), JSON.stringify(logs.filter((e) => e.event === "handoff_failed")));
  } finally {
    if (foreign?.getState() === "RUNNING") foreign.shutdown();
    await foreignRun.catch(() => undefined);
    await relay?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
