// The actions of a row on the iPhone: the frame, the call to the Mac, and the
// rows of the paused specs and the archived chats (docs/phone-wire.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { specAddress } from "../src/store/address.js";
import { AGENT_SECRET, connectAgent, sleep, type FakeAgent } from "./helpers.js";
import { eventually, harness, skipWithoutBundled, type Harness } from "./storeHarness.js";
import { bearer, connectPhone, fixture, pairPhone, type FakePhone, type Frame } from "./phoneClient.js";

const skip = skipWithoutBundled();
const REPO = "/Users/me/code/app";
const HELLO = { type: "hello", version: 3, wires: [3], agentVersion: "0.19.0", repos: [REPO] };
const { features: _features, ...OLD_HELLO } = fixture("hello");
const spec = (slug: string) => specAddress(REPO, slug);
const key = (slug: string) => `spec:${spec(slug).repoKey}:${slug}`;
const show = (slug: string, over: Frame = {}) => ({ slug, title: `Title of ${slug}`, stage: "build", status: "working", createdAt: "2026-12-01T00:00:00Z", ...over });
const yours = { turn: "yours", needsYou: true, actions: ["nap", "pause"] };
const paused = { turn: "paused", needsYou: false, actions: ["resume"] };
const PAUSE = { at: "2026-12-21T08:00:00Z", note: "Waits for the domain" };

type Relay = Awaited<ReturnType<Harness["relay"]>>;
async function withRelay(fn: (t: Relay, agent: FakeAgent) => Promise<void>, options: Parameters<Harness["relay"]>[0] = {}): Promise<void> {
  const h = await harness(null);
  const t = await h.relay(options);
  try {
    const agent = await connectAgent(t.base, AGENT_SECRET, HELLO);
    assert.equal((await agent.next("welcome")).phoneActions, true);
    await fn(t, agent);
  } finally {
    await t.close();
    await h.close();
  }
}

async function sync(agent: FakeAgent, slug: string, state: Frame = {}, turn: Frame | null = yours): Promise<void> {
  agent.send({ type: "sync", spec: spec(slug), first: true, lines: [{ line: 1, event: { kind: "status", t: "2026-12-20T09:00:00Z" } }], state: show(slug, state), turn });
  assert.equal((await agent.next("synced", (f) => f.spec.slug === slug)).error, undefined);
}

const chat = (id: string, turn: Frame, more: Frame = {}) => ({ repoKey: `chat-${id}`, name: `Chat ${id}`, kind: "chat", reach: 1, touched: ["app"], open: false, turn, canMessage: true, ...more });

async function open(t: Relay, hello: Frame = fixture("hello")): Promise<{ phone: FakePhone; rows: Frame[]; secret: string; phoneId: string }> {
  const { secret, phoneId } = await pairPhone(t.base);
  const phone = await connectPhone(t.base, secret, hello);
  return { phone, rows: (await phone.next("inbox")).rows, secret, phoneId };
}

const act = (slug: string, action: string, more: Frame = {}) => ({ type: "action", id: `id-${action}`, thread: key(slug), action, ...more });
const summary = async (t: Relay, secret: string) => (await fetch(`${t.base}/phone/summary`, { headers: bearer(secret) })).json() as Promise<Frame>;

test("R2.S1, R5.S1, R9.S7: an action goes to the Mac, and the new row leaves Needs you", { skip }, async () => {
  await withRelay(async (t, agent) => {
    await sync(agent, "s");
    const { phone, rows, secret } = await open(t);
    assert.deepEqual(rows[0].actions, ["nap", "pause"]);
    assert.equal((await summary(t, secret)).needsYou, 1);
    agent.answer = () => ({ ok: true, text: "Paused." });
    phone.send(act("s", "pause", { note: PAUSE.note }));
    assert.deepEqual(await phone.next("action-result"), { type: "action-result", id: "id-pause", ok: true });
    assert.equal(agent.received[0].tool, "row_action");
    assert.deepEqual(agent.received[0].arguments, { action: "pause", spec: { ...spec("s"), repo: REPO }, note: PAUSE.note });

    agent.send({ type: "state", spec: spec("s"), state: show("s", { paused: PAUSE, statusNote: "Review it." }), turn: paused });
    const { row } = await phone.next("row");
    assert.deepEqual([row.group, row.line, row.since, row.actions], ["paused", "Paused: Waits for the domain", PAUSE.at, ["resume"]]);
    assert.equal((await summary(t, secret)).needsYou, 0);

    // The way back.
    agent.send({ type: "state", spec: spec("s"), state: show("s"), turn: yours });
    assert.equal((await phone.next("row")).row.group, "needsYou");
  });
});

test("R9: the paused specs and the archived chats come last, the newest first, and their threads open", { skip }, async () => {
  await withRelay(async (t, agent) => {
    await sync(agent, "old", { paused: { at: "2026-12-01T00:00:00Z" } }, paused);
    await sync(agent, "new", { paused: PAUSE }, paused);
    await sync(agent, "shipped", { stage: "merged", paused: PAUSE }, null);
    await sync(agent, "asks");
    agent.send({ type: "benches", benches: [
      chat("a1", { turn: "asleep", needsYou: false, actions: ["unarchive"] }, { archived: true }),
      chat("b2", { turn: "idle", needsYou: false, actions: ["nap", "archive"] }),
    ] });
    const { phone, secret } = await open(t);
    let rows: Frame[] = [];
    await eventually(async () => {
      phone.send(fixture("hello"));
      rows = (await phone.next("inbox")).rows;
      return rows.length === 5;
    });
    assert.deepEqual(rows.map((r) => [r.thread, r.group, r.line]), [
      [key("asks"), "needsYou", "Over to you"],
      ["chat:chat-b2", "idle", "Claude is idle"],
      [key("new"), "paused", "Paused: Waits for the domain"],
      [key("old"), "paused", "Paused"],
      ["chat:chat-a1", "archived", "Archived"],
    ]);
    phone.send({ type: "open", thread: key("new") });
    assert.equal((await phone.next("thread")).thread, key("new"));
    phone.send({ type: "open", thread: "chat:chat-a1" });
    assert.equal((await phone.next("thread")).thread, "chat:chat-a1");

    // An app from before the actions: the inbox of before (R8.S2).
    const old = await connectPhone(t.base, secret, OLD_HELLO);
    const before = (await old.next("inbox")).rows as Frame[];
    assert.deepEqual(before.map((r) => r.thread), [key("asks"), "chat:chat-b2"]);
    assert.ok(before.every((r) => !("actions" in r)));
    agent.send({ type: "state", spec: spec("asks"), state: show("asks", { paused: PAUSE }), turn: paused });
    assert.deepEqual(await old.next("row-gone"), { type: "row-gone", thread: key("asks"), shipped: false });

    // The Mac leaves an archived chat out of its report: the row goes.
    phone.frames.length = 0;
    agent.send({ type: "benches", benches: [] });
    await phone.next("row-gone", (f) => f.thread === "chat:chat-a1");
  });
});

test("R1.S4, R8.S1: a turn with no actions gives a row with none, and a bad list is cleaned", { skip }, async () => {
  await withRelay(async (t, agent) => {
    await sync(agent, "older", {}, { turn: "yours", needsYou: true });
    await sync(agent, "later", {}, { turn: "idle", needsYou: false, actions: ["snooze", 7, "Not OK", "nap"] });
    // An older Mac app: no group Paused, because the row would have no way back.
    await sync(agent, "put-away", { paused: PAUSE }, { turn: "paused", needsYou: false });
    const { rows } = await open(t);
    assert.deepEqual(rows.map((r) => r.thread), [key("older"), key("later")]);
    assert.equal("actions" in rows[0], false);
    assert.deepEqual(rows[1].actions, ["snooze", "nap"]);
  });
});

test("R2.S3, R6.S2: the Mac's reason and its code reach the phone", { skip }, async () => {
  await withRelay(async (t, agent) => {
    await sync(agent, "s");
    const { phone } = await open(t);
    agent.answer = (call) => (call.arguments.confirmed ? { ok: true, text: "" } : { ok: false, code: "works", text: "Claude is working." });
    phone.send(act("s", "nap"));
    assert.deepEqual(await phone.next("action-result"), { type: "action-result", id: "id-nap", ok: false, code: "works", text: "Claude is working." });
    phone.send(act("s", "nap", { confirmed: true }));
    assert.equal((await phone.next("action-result")).ok, true);
    // The Mac cannot say that it is offline: only the relay knows that.
    agent.answer = () => ({ ok: false, code: "offline", text: "The spec shipped." });
    phone.send(act("s", "pause"));
    assert.deepEqual(await phone.next("action-result"), { type: "action-result", id: "id-pause", ok: false, code: "refused", text: "The spec shipped." });
    agent.answer = () => ({ ok: false, code: "no-answer", text: "Spec Studio did not answer." });
    phone.send(act("s", "pause"));
    assert.equal((await phone.next("action-result")).code, "no-answer");
    phone.send({ ...act("s", "nap"), thread: key("none") });
    assert.equal((await phone.next("action-result")).code, "refused");
    phone.send(act("s", "pause", { note: "x".repeat(2001) }));
    assert.equal((await phone.next("action-result")).code, "refused");
    phone.send(act("s", "Nap now"));
    assert.equal((await phone.next("error")).frame, "action");
    assert.equal(agent.received.length, 4);
  });
});

test("R6.S3: a Mac that does not answer gives no-answer, and the other frames do not wait", { skip }, async () => {
  await withRelay(async (t, agent) => {
    await sync(agent, "s");
    const { phone } = await open(t);
    phone.send(act("s", "nap"));
    await eventually(async () => agent.received.length === 1);
    phone.send({ type: "open", thread: key("s") });
    await phone.next("thread");
    assert.equal(phone.frames.some((f) => f.type === "action-result"), false);
    // The connection drops after the call: the Mac can have done it.
    await agent.close();
    assert.equal((await phone.next("action-result")).code, "no-answer");
  });
});

test("R7.S1: an action for an offline Mac says so at once, and never runs later", { skip }, async () => {
  await withRelay(async (t, agent) => {
    await sync(agent, "s");
    const { phone } = await open(t);
    await agent.close();
    await phone.next("mac", (f) => !f.mac.online);
    phone.send(act("s", "pause"));
    assert.equal((await phone.next("action-result")).code, "offline");
    const back = await connectAgent(t.base, AGENT_SECRET, HELLO);
    await back.next("welcome");
    await sleep(200);
    assert.deepEqual(back.received, []);
    await back.close();
  });
});

test("R6.S2: a store that fails gives an answer with the id, and nothing goes to the Mac", { skip }, async () => {
  const h = await harness(null);
  const t = await h.relay();
  try {
    const agent = await connectAgent(t.base, AGENT_SECRET, HELLO);
    await agent.next("welcome");
    await sync(agent, "s");
    const { phone } = await open(t);
    const update = h.store.phones.update;
    h.store.phones.update = async () => {
      throw new Error("The disk is full.");
    };
    phone.send(act("s", "pause"));
    const { id, ok, code } = await phone.next("action-result");
    h.store.phones.update = update;
    assert.deepEqual([id, ok, code], ["id-pause", false, "refused"]);
    assert.deepEqual(agent.received, []);
  } finally {
    await t.close();
    await h.close();
  }
});

test("R8.S3: a removed phone does nothing", { skip }, async () => {
  await withRelay(async (t, agent) => {
    await sync(agent, "s");
    const { phone, phoneId } = await open(t);
    assert.equal((await fetch(`${t.base}/agent/phones/${phoneId}`, { method: "DELETE", headers: bearer(AGENT_SECRET) })).status, 204);
    if (phone.ws.readyState === phone.ws.OPEN) phone.send(act("s", "pause"));
    await phone.next("unpaired");
    assert.equal((await phone.closed).code, 4001);
    assert.deepEqual(agent.received, []);
  });
});
