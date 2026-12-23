// The hub of the iPhones (docs/phone-wire.md): the inbox, the threads, the
// read marks, the live updates, and the versions (R1.S3, R2, R3, R6, R9).
import { test } from "node:test";
import assert from "node:assert/strict";
import { specAddress } from "../src/store/address.js";
import { AGENT_SECRET, callTool, connectAgent, rejectedStatus, signIn, sleep, startRelay, type FakeAgent } from "./helpers.js";
import { eventually, harness, openBundledJson, skipWithoutBundled, type Harness } from "./storeHarness.js";
import { bearer, connectPhone, fixture, newCode, pairPhone, pairWith, upgradeStatus, type FakePhone, type Frame } from "./phoneClient.js";
import { storeAgentBackend } from "../src/store/adapters.js";
import { Attachments } from "../src/attachments.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Board } from "../src/phone/board.js";
import { MAX_PHONES, initialPhone } from "../src/rules/phoneRules.js";
import type { PhoneStore } from "../src/store/types.js";
import { PluginError } from "../src/vendor/plugin-sdk/index.js";

const skip = skipWithoutBundled();
const REPO = "/Users/me/code/app";
const OLD = "/Users/me/code/old";
const HELLO = { type: "hello", version: 3, wires: [3], agentVersion: "0.19.0", repos: [REPO] };
const show = (slug: string, over: Record<string, unknown> = {}) => ({ slug, title: `Title of ${slug}`, stage: "build", status: "working", mode: "autopilot", createdAt: "2026-12-01T00:00:00Z", ...over });
const key = (slug: string, repo = REPO) => `spec:${specAddress(repo, slug).repoKey}:${slug}`;
const say = (line: number, id: string, more: Record<string, unknown> = {}) => ({ line, event: { kind: "message", id, text: `Text of ${id}`, t: `2026-12-20T10:0${line}:00Z`, ...more } });
const working = { turn: "working", needsYou: false };

type Relay = Awaited<ReturnType<Harness["relay"]>>;
async function withRelay(fn: (x: { h: Harness; t: Relay }) => Promise<void>, options: Parameters<Harness["relay"]>[0] = {}, harnessOptions = {}): Promise<void> {
  const h = await harness(null, harnessOptions);
  const t = await h.relay(options);
  try {
    await fn({ h, t });
  } finally {
    await t.close();
    await h.close();
  }
}

/** A spec from the Mac, over the agent's wire. */
async function syncSpec(agent: FakeAgent, slug: string, frame: Record<string, unknown> = {}, repo = REPO): Promise<void> {
  agent.send({ type: "sync", spec: specAddress(repo, slug), first: true, lines: [{ line: 1, event: { kind: "status", t: "2026-12-20T09:00:00Z" } }], state: show(slug), turn: working, ...frame });
  assert.equal((await agent.next("synced", (f) => f.spec.slug === slug)).error, undefined);
}

async function mac(base: string): Promise<FakeAgent> {
  const agent = await connectAgent(base, AGENT_SECRET, HELLO);
  await agent.next("welcome");
  return agent;
}

async function openPhone(base: string): Promise<{ phone: FakePhone; inbox: Frame; secret: string; phoneId: string }> {
  const { secret, phoneId } = await pairPhone(base);
  const phone = await connectPhone(base, secret);
  return { phone, inbox: await phone.next("inbox"), secret, phoneId };
}

test("R2.S1, R2.S4: the inbox has each open spec and chat in its group, and no paused, shipped or archived one", { skip }, async () => {
  await withRelay(async ({ t }) => {
    const agent = await mac(t.base);
    await syncSpec(agent, "asks", { state: show("asks", { status: "awaiting-approval", statusNote: "Review the concept." }), turn: { turn: "yours", needsYou: true, since: "2026-12-20T19:41:00Z" } });
    await syncSpec(agent, "asks-first", { turn: { turn: "yours", needsYou: true, since: "2026-12-20T18:00:00Z" } });
    await syncSpec(agent, "works");
    await syncSpec(agent, "sleeps", { turn: { turn: "asleep", needsYou: false } });
    await syncSpec(agent, "paused", { state: show("paused", { paused: { at: "2026-12-20T00:00:00Z" } }), turn: null });
    await syncSpec(agent, "shipped", { state: show("shipped", { stage: "merged", status: "done" }), turn: null });
    await syncSpec(agent, "archived", {}, OLD);
    agent.send({
      type: "benches",
      archivedRepos: [OLD],
      benches: [
        { repoKey: "chat-dc33", name: "Wiring", kind: "chat", reach: [REPO], touched: ["app"], open: true, turn: { turn: "idle", needsYou: false }, canMessage: true },
        { repoKey: "view-1", name: "A view", kind: "view", reach: 2, open: true, turn: working, canMessage: true },
        { repoKey: specAddress(REPO, "x").repoKey, repo: REPO, open: true, turn: working, canMessage: true },
      ],
    });
    await eventually(async () => t.relay.phoneHub !== null && (await fetch(`${t.base}/healthz`)).ok);
    const { phone, inbox } = await openPhone(t.base);
    // The benches frame has no answer: its rows come with the inbox or after it.
    const rows = new Map<string, Frame>(inbox.rows.map((r: Frame) => [r.thread, r]));
    await eventually(async () => {
      for (const f of phone.frames.splice(0)) {
        if (f.type === "row") rows.set(f.row.thread, f.row);
        if (f.type === "row-gone") rows.delete(f.thread);
      }
      return rows.has("chat:chat-dc33") && !rows.has(key("archived", OLD));
    });
    phone.send({ ...fixture("hello"), features: [] });
    const again = await phone.next("inbox");
    assert.deepEqual(again.rows.map((r: Frame) => [r.thread, r.group]), [
      [key("asks-first"), "needsYou"],
      [key("asks"), "needsYou"],
      [key("works"), "working"],
      ["chat:chat-dc33", "idle"],
      [key("sleeps"), "napping"],
    ]);
    const asks = again.rows[1];
    assert.deepEqual(asks, { thread: key("asks"), kind: "spec", slug: "asks", title: "Title of asks", group: "needsYou", repos: [{ name: "app", color: null }], stage: "build", status: "awaiting-approval", note: "Review the concept.", line: "Review the concept.", since: "2026-12-20T19:41:00Z", unread: 0, critter: "asks" });
    assert.equal(again.rows[3].critter, "chat-dc33");
    assert.deepEqual(again.mac.online, true);

    // The areas come: each row of the repo gets its color.
    agent.send({ type: "areas", areas: [{ name: "Work", color: "blue", repos: [REPO] }] });
    assert.deepEqual((await phone.next("row", (f) => f.row.thread === key("works"))).row.repos, [{ name: "app", color: "blue" }]);
    assert.deepEqual((await phone.next("row", (f) => f.row.kind === "chat")).row.repos, [{ name: "app", color: "blue" }]);
    // The repo is active again: its spec comes back.
    agent.send({ type: "benches", archivedRepos: [], benches: [] });
    await phone.next("row", (f) => f.row.thread === key("archived", OLD));
    await phone.next("row-gone", (f) => f.thread === "chat:chat-dc33");
    await phone.close();
    await agent.close();
  });
});

test("R2.S2, R6.S1: a state frame changes the row and the question of the open thread at once; a merge gives row-gone", { skip }, async () => {
  await withRelay(async ({ t }) => {
    const agent = await mac(t.base);
    await syncSpec(agent, "s");
    const { phone } = await openPhone(t.base);
    phone.send({ type: "open", thread: key("s") });
    const thread = await phone.next("thread");
    assert.deepEqual(thread, { type: "thread", thread: key("s"), messages: [], wait: null, question: null, shipped: false });
    const { repoKey } = specAddress(REPO, "s");
    const start = Date.now();
    // A question with several parts.
    const turn = fixture("agent-turn");
    turn.question.questions.push({ header: "Name", question: "Which name?", multiSelect: true, options: [] });
    agent.send({ type: "state", spec: { repoKey, slug: "s" }, state: show("s"), turn });
    assert.equal((await phone.next("row")).row.group, "needsYou");
    const question = await phone.next("question");
    assert.ok(Date.now() - start < 5000);
    assert.deepEqual(question, { type: "question", thread: key("s"), wait: "question", question: turn.question });
    // The answer on the Mac: the question leaves the thread.
    agent.send({ type: "state", spec: { repoKey, slug: "s" }, state: show("s"), turn: working });
    assert.deepEqual(await phone.next("question"), { ...fixture("question"), thread: key("s") });
    agent.send({ type: "sync", spec: { repoKey, slug: "s" }, lines: [{ line: 2, event: { kind: "merged", t: "2026-12-20T11:00:00Z" } }], state: show("s", { stage: "merged" }), turn: null });
    assert.deepEqual(await phone.next("row-gone"), { type: "row-gone", thread: key("s"), shipped: true });
    await phone.close();
    await agent.close();
  }, {}, { graceMs: 60_000 });
});

test("R2.S3, R3.S1, R3.S2: unread counts, the thread, a live message, and two phones with their own cursors", { skip }, async () => {
  await withRelay(async ({ t }) => {
    const agent = await mac(t.base);
    await syncSpec(agent, "s", { lines: [say(1, "before")] });
    const a = await openPhone(t.base);
    const b = await openPhone(t.base);
    assert.equal(a.inbox.rows[0].unread, 0, "what came before the pairing is not unread");
    const spec = { repoKey: specAddress(REPO, "s").repoKey, slug: "s" };
    agent.send({ type: "sync", spec, lines: [say(2, "one"), say(3, "two")] });
    assert.equal((await a.phone.next("row")).row.unread, 2);
    assert.equal((await b.phone.next("row")).row.unread, 2);
    a.phone.send({ type: "open", thread: key("s") });
    const thread = await a.phone.next("thread");
    assert.deepEqual(thread.messages.map((m: Frame) => [m.seq, m.id, m.from, m.via, m.delivery]), [[1, "before", "session", null, null], [2, "one", "session", null, null], [3, "two", "session", null, null]]);
    a.phone.send({ type: "read", thread: key("s"), upTo: 3 });
    assert.equal((await a.phone.next("row")).row.unread, 0);
    a.phone.send({ type: "read", thread: key("s"), upTo: 1 });
    agent.send({ type: "sync", spec, lines: [say(4, "three")] });
    const live = await a.phone.next("message");
    assert.equal(live.message.id, "three");
    assert.equal(live.message.seq, 4);
    assert.equal((await a.phone.next("row")).row.unread, 1, "the cursor did not go back");
    assert.equal((await b.phone.next("row", (f) => f.row.unread === 3)).row.unread, 3, "the other phone has its own cursor");
    assert.equal(b.phone.frames.some((f) => f.type === "message"), false, "a message goes only to a phone with the thread open");
    a.phone.send({ type: "close", thread: key("s") });
    agent.send({ type: "sync", spec, lines: [say(5, "four")] });
    await a.phone.next("row", (f) => f.row.unread === 2);
    assert.equal(a.phone.frames.some((f) => f.type === "message"), false);
    // The cursor stays after a new connection.
    await a.phone.close();
    const again = await connectPhone(t.base, a.secret);
    assert.equal((await again.next("inbox")).rows[0].unread, 2);
    await again.close();
    await b.phone.close();
    await agent.close();
  });
});

test("R3: a message of the session that comes late has its place in the open thread at once", { skip }, async () => {
  await withRelay(async ({ h, t }) => {
    const spec = specAddress(REPO, "s");
    await h.mirror.sync(spec, { lines: [say(1, "one")], first: true, state: show("s"), turn: working });
    const { phone } = await openPhone(t.base);
    phone.send({ type: "open", thread: key("s") });
    await phone.next("thread");
    const id = randomUUID();
    phone.send({ type: "send", id, thread: key("s"), text: "A reply" });
    await phone.next("sent");
    await h.mirror.sync(spec, { lines: [say(2, "late")] });
    const { messages } = await phone.next("thread");
    assert.deepEqual(messages.map((m: Frame) => m.id), ["one", "late", id]);
    assert.deepEqual([...messages].sort((x: Frame, y: Frame) => x.seq - y.seq), messages, "the app orders by seq");
    await phone.next("row", (f) => f.row.unread === 1);
    await phone.close();
  });
});

test("R2.S3: two state changes during the load of the relay do not hide the unread messages", { skip }, async () => {
  const h = await harness(null);
  try {
    const spec = specAddress(REPO, "s");
    await h.mirror.sync(spec, { lines: [say(1, "one"), say(2, "two")], first: true, state: show("s"), turn: working });
    // The load read the threads, and the changes come before it ends.
    const store: PhoneStore = Object.create(h.store.phones, {
      threads: {
        value: async () => {
          const threads = await h.store.phones.threads();
          await h.mirror.refresh(spec, { state: show("s"), turn: working });
          await h.mirror.refresh(spec, { state: show("s", { statusNote: "Step 2" }), turn: working });
          return threads;
        },
      },
    });
    const board = new Board({ store, archivedRepos: async () => null, log: () => {} });
    await board.ready();
    const row = board.row(key("s"), initialPhone(h.deployId, { id: "p", name: "iPhone", pairedAt: "2026-12-20T09:00:00Z" }));
    assert.deepEqual([row?.unread, row?.note], [2, "Step 2"]);
    board.close();
  } finally {
    await h.close();
  }
});

test("a spec that is made again with the same slug clears the open thread, also before its first message", { skip }, async () => {
  await withRelay(async ({ h, t }) => {
    const agent = await mac(t.base);
    await syncSpec(agent, "s", { lines: [say(1, "old")] });
    const { phone } = await openPhone(t.base);
    phone.send({ type: "open", thread: key("s") });
    assert.equal((await phone.next("thread")).messages.length, 1);
    phone.send({ type: "send", id: randomUUID(), thread: key("s"), text: "For the old spec" });
    await phone.next("sent");
    const spec = { repoKey: specAddress(REPO, "s").repoKey, slug: "s" };
    // The state frame is the first news of the new spec: no gone frame came.
    const second = show("s", { createdAt: "2026-12-02T00:00:00Z" });
    agent.send({ type: "state", spec, state: second, turn: working });
    assert.deepEqual((await phone.next("thread")).messages, []);
    assert.equal((await h.mirror.state(spec))?.mac.messages.length, 0, "the new spec does not get a message for the old one");
    agent.send({ type: "sync", spec, lines: [say(2, "second")], state: second, turn: working });
    assert.equal((await phone.next("message", (f) => f.message.from === "session")).message.id, "second");

    // The old spec goes, and a new one comes.
    agent.send({ type: "gone", spec });
    await phone.next("row-gone");
    await syncSpec(agent, "s", { lines: [say(1, "third")], state: show("s", { createdAt: "2026-12-03T00:00:00Z" }) });
    assert.deepEqual((await phone.next("thread")).messages.map((m: Frame) => m.id), ["third"]);
    await phone.close();
    await agent.close();
  });
});

test("a spec folder that goes away and comes back: the open thread has its messages again, and the Mac gets the one that waits", { skip }, async () => {
  const h = await harness(null, { graceMs: 60_000 });
  let t = await h.relay();
  try {
    const spec = { repoKey: specAddress(REPO, "s").repoKey, slug: "s" };
    const lines = [say(1, "one"), say(2, "two")];
    let agent = await mac(t.base);
    await syncSpec(agent, "s", { lines: lines.slice(0, 1) });
    let { phone, secret, phoneId } = await openPhone(t.base);
    phone.send({ type: "open", thread: key("s") });
    await phone.next("thread");
    await syncSpec(agent, "s", { lines: lines.slice(1), first: false });
    const id = randomUUID();
    phone.send({ type: "send", id, thread: key("s"), text: "Go on" });
    await phone.next("sent");
    phone.send({ type: "read", thread: key("s"), upTo: 1 });
    phone.send({ type: "mute", thread: key("s"), on: true });
    await eventually(async () => (await h.store.phones.phone(phoneId))?.mutes.length);
    const all = ["one", "two", id];

    agent.send({ type: "gone", spec });
    await phone.next("row-gone");
    phone.frames.length = 0;
    await syncSpec(agent, "s", { lines });
    const back = await phone.next("thread");
    assert.deepEqual(back.messages.map((m: Frame) => m.id), all);
    assert.equal(back.messages[2].delivery, "waiting");
    assert.equal((await phone.next("row")).row.unread, 1);

    // Again, and the relay restarts before the folder comes back.
    agent.send({ type: "gone", spec });
    await phone.next("row-gone");
    await t.close();
    t = await h.relay();
    agent = await mac(t.base);
    phone = await connectPhone(t.base, secret);
    assert.deepEqual((await phone.next("welcome")).mutes, [key("s")]);
    assert.deepEqual((await phone.next("inbox")).rows, []);
    await syncSpec(agent, "s", { lines });
    assert.equal((await phone.next("row")).row.unread, 1);
    phone.send({ type: "open", thread: key("s") });
    assert.deepEqual((await phone.next("thread")).messages.map((m: Frame) => m.id), all);
    await agent.close();
    agent = await mac(t.base);
    assert.equal((await agent.next("message")).message.id, id);
    await phone.close();
    await agent.close();
  } finally {
    await t.close();
    await h.close();
  }
});

test("R3.S3: a read on the phone changes nothing for Claude AI", { skip }, async () => {
  await withRelay(async ({ h, t }) => {
    const { phone } = await openPhone(t.base);
    await h.mirror.sync(specAddress(REPO, "s"), { lines: [say(1, "m")], first: true, state: show("s"), turn: working });
    assert.equal((await phone.next("row")).row.unread, 1);
    phone.send({ type: "open", thread: key("s") });
    await phone.next("thread");
    phone.send({ type: "read", thread: key("s"), upTo: 1 });
    assert.equal((await phone.next("row")).row.unread, 0);
    assert.equal((await h.mirror.state(specAddress(REPO, "s")))?.coordinator.readUpTo, 0);
    const { accessToken } = await signIn(t.base);
    const read = (await callTool(t.base, accessToken, "read_messages")).content[0].text;
    assert.match(read, /Text of m/);
    await phone.close();
  });
});

test("R1.S3: the Mac removes a phone: its socket closes with 4001, and its secret stops", { skip }, async () => {
  await withRelay(async ({ t }) => {
    const { phone, secret, phoneId } = await openPhone(t.base);
    // The relay writes the time of the connection in the background.
    const listed = await eventually(async () => {
      const list = await (await fetch(`${t.base}/agent/phones`, { headers: bearer(AGENT_SECRET) })).json();
      return list.phones[0].lastSeenAt ? list : null;
    });
    assert.equal(listed.phones[0].connected, true);
    assert.match(listed.phones[0].lastSeenAt, /^20/);
    assert.equal((await fetch(`${t.base}/agent/phones/${phoneId}`, { method: "DELETE", headers: bearer(AGENT_SECRET) })).status, 204);
    assert.deepEqual(await phone.next("unpaired"), fixture("unpaired"));
    assert.equal((await phone.closed).code, 4001);
    assert.equal(await upgradeStatus(t.base, "/phone", secret), 401);
    assert.equal(await upgradeStatus(t.base, "/phone"), 401);
    assert.equal(await upgradeStatus(t.base, "/phone", AGENT_SECRET), 401);
    assert.equal(await rejectedStatus(t.base, secret), 401);
    assert.equal(await upgradeStatus(t.base, "/other", secret), 404);
  });
});

/** The store commits the next write of the paired phones, and its answer gets lost. */
function loseNextRegistryAnswer(h: Harness): void {
  const { state } = h.store.client;
  const put = state.put;
  state.put = async (params) => {
    if (params.key !== "registry") return put.call(state, params);
    state.put = put;
    await put.call(state, params);
    throw new PluginError("unavailable", "The plugin exited during the call.");
  };
}

test("R1.S3: the store's answer to a removal gets lost: the phone's socket closes, and a second removal finds no phone", { skip }, async () => {
  await withRelay(async ({ h, t }) => {
    const remove = (id: string) => fetch(`${t.base}/agent/phones/${id}`, { method: "DELETE", headers: bearer(AGENT_SECRET) });
    const a = await openPhone(t.base);
    loseNextRegistryAnswer(h);
    assert.equal((await remove(a.phoneId)).status, 503);
    assert.deepEqual(await a.phone.next("unpaired"), fixture("unpaired"));
    assert.equal((await a.phone.closed).code, 4001);
    assert.equal((await remove(a.phoneId)).status, 404);
    assert.equal(await upgradeStatus(t.base, "/phone", a.secret), 401);

    // The phone removes itself.
    const b = await openPhone(t.base);
    loseNextRegistryAnswer(h);
    assert.equal((await fetch(`${t.base}/phone/unpair`, { method: "POST", headers: bearer(b.secret) })).status, 503);
    assert.equal((await b.phone.closed).code, 4001);

    // A removal that the store did not do leaves the phone as it is.
    const c = await openPhone(t.base);
    const { state } = h.store.client;
    const put = state.put;
    state.put = async (params) => {
      if (params.key !== "registry") return put.call(state, params);
      state.put = put;
      throw new PluginError("unavailable", "The plugin does not run now.");
    };
    assert.equal((await remove(c.phoneId)).status, 503);
    await sleep(300);
    c.phone.send({ type: "open", thread: "chat:chat-none" });
    await c.phone.next("error");
    await c.phone.close();
  });
});

test("the maximum of phones pushes the oldest one out, also when the store's answer to the pairing gets lost", { skip }, async () => {
  await withRelay(async ({ h, t }) => {
    const oldest = await openPhone(t.base);
    for (let n = 1; n < MAX_PHONES; n++) await pairPhone(t.base);
    const { code } = await newCode(t.base);
    loseNextRegistryAnswer(h);
    assert.equal((await pairWith(t.base, code)).status, 503);
    assert.equal((await oldest.phone.closed).code, 4001);
  });
});

test("R1.S3: a phone that the store does not have sends no message, also when its socket is still open", { skip }, async () => {
  await withRelay(async ({ h, t }) => {
    await h.mirror.sync(specAddress(REPO, "s"), { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show("s"), turn: working });
    const { phone } = await openPhone(t.base);
    // The removal is in the store, and no event of it came to the hub.
    const { state } = h.store.client;
    const doc = await state.get({ collection: "phone-relay", key: "registry" });
    assert.ok(doc.exists);
    const value = structuredClone(doc.value) as any;
    value.state.phones = [];
    await state.put({ collection: "phone-relay", key: "registry", value, attributes: doc.attributes, expectedVersion: doc.version });
    phone.send({ type: "send", id: randomUUID(), thread: key("s"), text: "Approve" });
    assert.equal((await phone.closed).code, 4001);
    assert.equal((await h.mirror.state(specAddress(REPO, "s")))?.mac.messages.length, 0);
  });
});

test("R9.S3: an app that is too old or too new gets incompatible and close 4002", { skip }, async () => {
  await withRelay(async ({ t }) => {
    const { secret } = await pairPhone(t.base);
    for (const [wires, tooOld, text] of [[[0], "app", "Update the iPhone app."], [[], "app", "Update the iPhone app."], [[2, 3], "relay", "Update the relay."]] as const) {
      const phone = await connectPhone(t.base, secret, { ...fixture("hello"), wires });
      const frame = await phone.next("incompatible");
      assert.deepEqual(Object.keys(frame).sort(), Object.keys(fixture("incompatible")).sort());
      assert.deepEqual([frame.tooOld, frame.wires, frame.text], [tooOld, [1], text]);
      assert.equal((await phone.closed).code, 4002);
    }
    const newer = await connectPhone(t.base, secret, { ...fixture("hello"), wires: [1, 2] });
    assert.equal((await newer.next("welcome")).version, 1);
    await newer.close();
  });
});

test("R7.S7 and the frames: pushes is false with no APNs key; a frame that is not valid gets an error, and the connection stays", { skip }, async () => {
  await withRelay(async ({ t }) => {
    const { secret } = await pairPhone(t.base);
    const phone = await connectPhone(t.base, secret, null);
    phone.send({ type: "open", thread: key("s") });
    assert.equal((await phone.next("error")).frame, "open", "no hello yet");
    phone.send(fixture("hello"));
    const welcome = await phone.next("welcome");
    assert.equal(welcome.pushes, false);
    assert.deepEqual(welcome.settings, { needsYou: true, messages: true });
    phone.send({ type: "dance" });
    assert.equal((await phone.next("error")).frame, "dance");
    phone.ws.send("no json");
    await phone.next("error", (f) => f.frame === "unknown");
    phone.send({ type: "open", thread: key("s") });
    assert.deepEqual(await phone.next("error"), fixture("error"));
    phone.send(fixture("push-test"));
    const tested = await phone.next("push-tested");
    assert.deepEqual([tested.ok, tested.text], [false, "This relay sends no notifications. Add an APNs key to the relay."]);
    // The settings and the mutes stay.
    phone.send({ type: "settings", needsYou: true, messages: false });
    phone.send({ type: "mute", thread: key("s"), on: true });
    phone.send({ type: "mute", thread: key("s"), on: true });
    phone.send(fixture("hello"));
    const again = await phone.next("welcome");
    assert.deepEqual(again.settings, { needsYou: true, messages: false });
    assert.deepEqual(again.mutes, [key("s")]);
    await phone.close();
  });
});

test("R9.S2: the Mac's last contact comes with a disconnect, and stays after a restart of the relay", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-mac-seen-"));
  const open = async () => {
    const store = await openBundledJson(dir);
    const attachments = new Attachments({ bucket: null, deployId: "default", maxBytes: 1000 });
    const t = await startRelay({
      agentBackend: storeAgentBackend({ specs: store.specs, benches: store.benches, config: store.config, attachments, phones: store.phones }),
      phones: { store: store.phones, specs: store.specs, benches: store.benches, attachments, archivedRepos: async () => null },
    });
    t.relay.startPhones();
    return { store, t };
  };
  try {
    let { store, t } = await open();
    const { secret } = await pairPhone(t.base);
    let phone = await connectPhone(t.base, secret);
    assert.deepEqual((await phone.next("inbox")).mac, { online: false, lastSeenAt: null });
    const agent = await connectAgent(t.base, AGENT_SECRET, HELLO);
    assert.equal((await phone.next("mac")).mac.online, true);
    await agent.close();
    const gone = await phone.next("mac");
    assert.equal(gone.mac.online, false);
    assert.match(gone.mac.lastSeenAt, /^20/);
    await eventually(async () => (await store.phones.macSeen()) === gone.mac.lastSeenAt);
    await t.close();
    await store.close();

    ({ store, t } = await open());
    phone = await connectPhone(t.base, secret);
    assert.deepEqual((await phone.next("inbox")).mac, gone.mac);
    await t.close();
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a store that is down: the upgrade gets 503, so the app keeps its data", { skip }, async () => {
  const h = await harness(null);
  const t = await h.relay();
  const { secret } = await pairPhone(t.base);
  await h.store.close();
  assert.equal(await upgradeStatus(t.base, "/phone", secret), 503);
  assert.equal((await fetch(`${t.base}/phone/unpair`, { method: "POST", headers: bearer(secret) })).status, 503);
  await t.close();
  await sleep(10);
  await h.close();
});
