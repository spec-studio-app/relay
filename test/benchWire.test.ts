// The two families of bench frames (desk-levels R1.S2). An agent that sends
// `benches` gets bench-* frames. An older agent that sends `desks` gets
// desk-* frames, with `desk` in the frame and in the message.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eventually, harness, startTestServer } from "./storeHarness.js";
import { AGENT_SECRET, connectAgent, sleep } from "./helpers.js";
import { repoKeyOf } from "../src/store/address.js";
import { BENCH_GONE_TEXT, SCOPE_BENCH_GONE_TEXT } from "../src/rules/types.js";

let env: { teardown(): Promise<void> };
before(async () => {
  env = await startTestServer();
});
after(async () => {
  await env?.teardown();
});

const REPO = "/Users/me/code/app";
const SITE = "/Users/me/code/site";
const HELLO = { type: "hello", version: 3, agentVersion: "0.9.0", repos: [REPO, SITE] };
const BENCH = { repoKey: repoKeyOf(REPO), repo: REPO };
const entry = (over: Record<string, unknown> = {}) => ({ ...BENCH, open: true, turn: { turn: "idle", needsYou: false }, canMessage: true, reason: null, ...over });

test("desk-levels R1.S2: the welcome has benches and desks, and an agent that sends benches gets bench-message", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await h.startConfig();
    await h.benches.report(entry({ open: false, turn: null }));
    const waiting = await h.benches.send(BENCH, { text: "Is CI green on main?" });
    const agent = await connectAgent(t.base, AGENT_SECRET, HELLO);
    const welcome = await agent.next("welcome");
    assert.equal(welcome.benches, true);
    assert.equal(welcome.desks, true);
    // No bench frame before the agent's benches frame.
    await sleep(300);
    assert.equal(agent.frames.some((f) => f.type === "bench-message" || f.type === "desk-message"), false);

    agent.send({ type: "benches", benches: [entry(), { repoKey: repoKeyOf(SITE), repo: SITE, open: false, turn: null, canMessage: false, reason: "Sync is off." }] });
    const pushed = await agent.next("bench-message");
    assert.deepEqual(pushed.bench, BENCH);
    assert.equal(pushed.seq, waiting.seq);
    assert.equal(pushed.message.id, waiting.message.id);
    assert.deepEqual(pushed.message.bench, BENCH, "the message has bench in place of desk");
    assert.equal(pushed.message.desk, undefined);
    assert.equal(pushed.desk, undefined);
    assert.equal(agent.frames.some((f) => f.type === "desk-message"), false, "no desk frame for a bench agent");
    assert.equal(h.benches && (await h.benches.get(BENCH))?.open, true);

    // A message that waits goes again after the next benches frame.
    agent.send({ type: "benches", benches: [entry({ turn: { turn: "working", needsYou: false } })] });
    assert.equal((await agent.next("bench-message")).message.id, waiting.message.id);
    // The repo that the frame no longer lists left Spec Studio.
    const left = await eventually(async () => {
      const s = await h.benches.get({ repoKey: repoKeyOf(SITE) });
      return s?.reason === BENCH_GONE_TEXT ? s : null;
    });
    assert.equal(left.open, false);

    // bench-delivered takes the message.
    agent.send({ type: "bench-delivered", bench: BENCH, seq: waiting.seq });
    await eventually(async () => (await h.benches.get(BENCH))?.mac.messages.length === 0);

    // A new message goes at once, as a bench-message.
    const next = await h.benches.send(BENCH, { text: "Thanks." });
    assert.equal(t.relay.hub.pushBenchMessage(BENCH, next.message), true);
    assert.equal((await agent.next("bench-message")).message.text, "Thanks.");
    await agent.close();
  } finally {
    await t.close();
    await h.close();
  }
});

test("desk-levels R1.S2: an agent that sends desks still gets desk-message, with desk in the frame and in the message", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await h.startConfig();
    await h.benches.report(entry({ open: false, turn: null }));
    const waiting = await h.benches.send(BENCH, { text: "Is CI green on main?" });
    const agent = await connectAgent(t.base, AGENT_SECRET, HELLO);
    await agent.next("welcome");
    agent.send({ type: "desks", desks: [entry()] });
    const pushed = await agent.next("desk-message");
    assert.deepEqual(pushed.desk, BENCH);
    assert.equal(pushed.seq, waiting.seq);
    assert.deepEqual(pushed.message.desk, BENCH);
    assert.equal(pushed.message.bench, undefined);
    assert.equal(pushed.bench, undefined);
    assert.equal(agent.frames.some((f) => f.type === "bench-message"), false, "no bench frame for a desk agent");
    agent.send({ type: "desk-delivered", desk: BENCH, seq: waiting.seq });
    await eventually(async () => (await h.benches.get(BENCH))?.mac.messages.length === 0);
    const next = await h.benches.send(BENCH, { text: "Thanks." });
    assert.equal(t.relay.hub.pushBenchMessage(BENCH, next.message), true);
    const second = await agent.next("desk-message");
    assert.equal(second.message.text, "Thanks.");
    assert.deepEqual(second.message.desk, BENCH);
    await agent.close();
  } finally {
    await t.close();
    await h.close();
  }
});

test("desk-levels R1.S2: bench-sync answers bench-synced, and desk-sync answers desk-synced, with the same replies", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await h.startConfig();
    const lines = (id: string, line: number) => [{ line, event: { t: "2026-11-24T10:00:00Z", kind: "message", id, text: `Reply ${id}` } }];

    const bench = await connectAgent(t.base, AGENT_SECRET, HELLO);
    await bench.next("welcome");
    bench.send({ type: "benches", benches: [entry()] });
    bench.send({ type: "bench-sync", bench: BENCH, lines: lines("r1", 1) });
    assert.deepEqual(await bench.next("bench-synced"), { type: "bench-synced", bench: BENCH, line: 1 });
    // The same lines again: one copy only.
    bench.send({ type: "bench-sync", bench: BENCH, lines: lines("r1", 1) });
    assert.deepEqual(await bench.next("bench-synced"), { type: "bench-synced", bench: BENCH, line: 1 });
    // A frame that is not valid gets an error in the same family.
    bench.send({ type: "bench-sync", bench: BENCH, lines: [{ line: 2, event: "not an object" }] });
    const bad = await bench.next("bench-synced", (f) => f.line === 2);
    assert.match(bad.error, /bench-sync frame is not valid/);
    assert.equal(bad.desk, undefined);
    assert.equal(bench.frames.some((f) => f.type === "desk-synced"), false);
    bench.send({ type: "benches", benches: [{ repoKey: "nothex", repo: REPO, open: true, canMessage: true }] });
    const error = await bench.next("error");
    assert.equal(error.frame, "benches");
    await bench.close();

    const desk = await connectAgent(t.base, AGENT_SECRET, HELLO);
    await desk.next("welcome");
    desk.send({ type: "desks", desks: [entry()] });
    desk.send({ type: "desk-sync", desk: BENCH, lines: lines("r2", 2) });
    assert.deepEqual(await desk.next("desk-synced"), { type: "desk-synced", desk: BENCH, line: 2 });
    desk.send({ type: "desks", desks: [{ repoKey: "nothex", repo: REPO, open: true, canMessage: true }] });
    assert.equal((await desk.next("error")).frame, "desks");
    await desk.close();

    const state = await h.benches.get(BENCH);
    assert.deepEqual(state?.coordinator.messages.map((m) => [m.id, m.text]), [
      ["r1", "Reply r1"],
      ["r2", "Reply r2"],
    ]);
  } finally {
    await t.close();
    await h.close();
  }
});

test("desk-levels R1.S2: upload-url takes bench from a new agent and desk from an old agent, with the same object key prefix", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await h.startConfig();
    const agent = await connectAgent(t.base, AGENT_SECRET, HELLO);
    await agent.next("welcome");
    agent.send({ type: "upload-url", id: "u1", bench: BENCH, filename: "build.log", contentType: "text/plain", size: 12, sha256: "ab" });
    const a = await agent.next("upload-url", (f) => f.id === "u1");
    assert.equal(a.ok, true);
    assert.ok(a.objectKey.startsWith(`${h.deployId}/${BENCH.repoKey}/_desk/`), a.objectKey);
    agent.send({ type: "upload-url", id: "u2", desk: BENCH, filename: "build.log", contentType: "text/plain", size: 12, sha256: "ab" });
    const b = await agent.next("upload-url", (f) => f.id === "u2");
    assert.equal(b.ok, true);
    assert.ok(b.objectKey.startsWith(`${h.deployId}/${BENCH.repoKey}/_desk/`), b.objectKey);
    await agent.close();
  } finally {
    await t.close();
    await h.close();
  }
});

test("view-benches R1: a scope bench in the benches frame saves, takes bench messages, syncs and uploads with its scope key", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await h.startConfig();
    const VIEW = { repoKey: "view-3f2a9c1e" };
    const view = { ...VIEW, name: "Plaza", kind: "view", reach: 1, open: false, turn: null, canMessage: true, reason: null };
    const agent = await connectAgent(t.base, AGENT_SECRET, HELLO);
    assert.equal((await agent.next("welcome")).scopeBenches, true);
    agent.send({ type: "benches", benches: [entry(), view] });
    const saved = await eventually(async () => {
      const s = await h.benches.get(VIEW);
      return s?.scope ? s : null;
    });
    assert.deepEqual(saved.scope, { name: "Plaza", kind: "view", reach: 1 });
    assert.deepEqual(saved.bench, VIEW);
    assert.equal(saved.canMessage, true);
    // The repo bench saved as before, with no scope.
    assert.equal((await h.benches.get(BENCH))?.scope, undefined);

    // A message for the scope bench goes out as a bench-message with the scope key and no repo.
    const sent = await h.benches.send(VIEW, { text: "Which specs are left in Plaza?" });
    assert.equal(t.relay.hub.pushBenchMessage(VIEW, sent.message), true);
    const pushed = await agent.next("bench-message", (f) => f.bench?.repoKey === VIEW.repoKey);
    assert.deepEqual(pushed.bench, VIEW);
    assert.deepEqual(pushed.message.bench, VIEW);
    agent.send({ type: "bench-delivered", bench: VIEW, seq: pushed.seq });
    await eventually(async () => (await h.benches.get(VIEW))?.mac.messages.length === 0);

    // The scope bench's replies, and a file for it.
    agent.send({ type: "bench-sync", bench: VIEW, lines: [{ line: 1, event: { kind: "message", id: "p1", text: "Two specs." } }] });
    assert.deepEqual(await agent.next("bench-synced"), { type: "bench-synced", bench: VIEW, line: 1 });
    assert.deepEqual((await h.benches.get(VIEW))?.coordinator.messages.map((m) => m.text), ["Two specs."]);
    agent.send({ type: "upload-url", id: "v1", bench: VIEW, filename: "a.png", contentType: "image/png", size: 3, sha256: "ab" });
    const upload = await agent.next("upload-url", (f) => f.id === "v1");
    assert.equal(upload.ok, true, upload.text);
    assert.ok(upload.objectKey.startsWith(`${h.deployId}/${VIEW.repoKey}/_desk/`), upload.objectKey);

    // A frame that leaves the view out (the user deleted the view): the bench is gone, with its own text.
    agent.send({ type: "benches", benches: [entry()] });
    const gone = await eventually(async () => {
      const s = await h.benches.get(VIEW);
      return s?.reason === SCOPE_BENCH_GONE_TEXT ? s : null;
    });
    assert.equal(gone.canMessage, false);
    assert.deepEqual(gone.scope, { name: "Plaza", kind: "view", reach: 1 });
    assert.equal((await h.benches.get(BENCH))?.canMessage, true);
    await agent.close();
  } finally {
    await t.close();
    await h.close();
  }
});
