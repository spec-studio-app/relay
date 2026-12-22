// The thread of a spec or a chat (rules/threadRules.ts): what a merge of the
// two inboxes adds, in which order, and what it never adds two times.
import { test } from "node:test";
import assert from "node:assert/strict";
import { THREAD_KEEP, THREAD_MAX_BYTES, mergeThread, threadMark, type ThreadState } from "../src/rules/threadRules.js";
import { applyAck, applyGone, applyPhoneSend, applySend, applySync, applyState, isDone, specMemo } from "../src/rules/specRules.js";
import { hasNewer } from "../src/rules/inboxRules.js";
import { COORDINATOR_KEEP, initialSpecState, type SpecWorkflowState } from "../src/rules/types.js";
import { chatFacts, lineOf, parseThread, readUpTo, initialPhone, rowOf, sortRows, specFacts, unreadOf, type Row } from "../src/rules/phoneRules.js";
import { initialBenchState } from "../src/rules/types.js";
import { threadInfo } from "../src/rules/threadRules.js";

let ids = 0;
const env = { newId: () => `id-${++ids}`, now: () => "2026-12-20T12:00:00Z" };
const where = { deployId: "d", thread: "spec:1a2b3c4d5e6f:s" };
const state = (over = {}) => ({ slug: "s", title: "S", stage: "build", status: "working", createdAt: "2026-11-01T00:00:00Z", ...over });
const spec = () => initialSpecState("d", { repoKey: "1a2b3c4d5e6f", slug: "s", repo: "/Users/me/code/app" });
const merge = (old: ThreadState | null, s: SpecWorkflowState) => mergeThread(old, s, where, env.newId);
const say = (line: number, id: string, t: string, more: Record<string, unknown> = {}) => ({ line, event: { kind: "message", id, text: id, t, ...more } });

test("R3.S1: the messages of the session, of the user and of Claude AI are in time order", () => {
  const s = spec();
  applySend(s, { id: "ai", text: "A still, please.", at: "2026-12-20T10:00:00Z" });
  applySync(s, { lines: [say(1, "session", "2026-12-20T10:01:00Z"), say(2, "terminal", "2026-12-20T10:02:00Z", { from: "user" })], first: true, state: state(), turn: null, at: env.now() }, env);
  const { thread, changed, made } = merge(null, s);
  assert.equal(made, true);
  assert.equal(changed.length, 3);
  assert.deepEqual(thread!.messages.map((m) => [m.seq, m.id, m.from, m.via, m.delivery]), [
    [1, "ai", "claude-ai", null, "waiting"],
    [2, "session", "session", null, null],
    [3, "terminal", "user", "mac", null],
  ]);
});

test("R3.S5: a state from before the update fills the thread, and a second merge adds nothing", () => {
  const s = spec();
  applySync(s, { lines: [say(1, "a", "2026-12-20T10:01:00Z"), say(2, "b", "2026-12-20T10:02:00Z")], first: true, state: state(), turn: null, at: env.now() }, env);
  // An old state has none of the new fields.
  delete s.turnAt;
  const first = merge(null, s);
  assert.deepEqual(first.thread!.messages.map((m) => m.id), ["a", "b"]);
  const second = merge(first.thread, s);
  assert.deepEqual(second.changed, []);
  assert.equal(second.thread, first.thread);
});

test("an ack makes the message delivered; an ack with an error makes it failed, with the reason and no extra message", () => {
  const s = spec();
  applySync(s, { lines: [say(1, "a", "2026-12-20T10:01:00Z")], first: true, state: state(), turn: null, at: env.now() }, env);
  const one = applyPhoneSend(s, { id: "p1", text: "One", at: "2026-12-20T10:03:00Z", phone: {} }).result;
  const two = applyPhoneSend(s, { id: "p2", text: "Two", at: "2026-12-20T10:04:00Z", phone: {} }).result;
  const before = merge(null, s).thread;
  const mark = threadMark(s);
  applyAck(s, { seq: one.seq }, env);
  applyAck(s, { seq: two.seq, error: "The spec is merged." }, env);
  assert.notEqual(threadMark(s), mark);
  const after = merge(before, s);
  assert.deepEqual(after.changed.map((m) => [m.id, m.delivery, m.reason]), [["p1", "delivered", undefined], ["p2", "failed", "The spec is merged."]]);
  assert.deepEqual(after.thread!.messages.map((m) => m.id), ["a", "p1", "p2"]);
  // A merge that a crash prevented gives the same result at the next one.
  assert.deepEqual(merge(null, s).thread!.messages.map((m) => [m.id, m.delivery]), [["a", null], ["p1", "delivered"], ["p2", "failed"]]);
});

test("a merged spec is done when Claude AI did not read what the user wrote on the iPhone, or why the Mac refused it", () => {
  const s = spec();
  applySync(s, { lines: [say(1, "a", "2026-12-20T10:01:00Z")], first: true, state: state(), turn: null, at: env.now() }, env);
  const one = applyPhoneSend(s, { id: "p1", text: "One", at: "2026-12-20T10:03:00Z", phone: {} }).result;
  const two = applyPhoneSend(s, { id: "p2", text: "Two", at: "2026-12-20T10:04:00Z", phone: {} }).result;
  applySync(s, { lines: [{ line: 2, event: { kind: "merged" } }], state: state({ stage: "merged" }), turn: null, at: env.now() }, env);
  applyAck(s, { seq: one.seq }, env);
  assert.equal(isDone(s), false, "a message waits for the Mac");
  applyAck(s, { seq: two.seq, error: "The spec is merged." }, env);
  assert.equal(isDone(s), false, "Claude AI did not read the message of the session");
  s.coordinator.readUpTo = 1;
  assert.equal(isDone(s), true);
  // Claude AI still gets the messages as unread, until the spec closes.
  assert.equal(specMemo(s).unreadForCoordinator, 3);
  // A refused message of Claude AI is still news for it.
  const ai = applySend(s, { id: "ai", text: "Hi", at: "2026-12-20T10:05:00Z" });
  applyAck(s, { seq: ai.seq, error: "The spec is merged." }, env);
  assert.equal(isDone(s), false);
});

test("R3: a message of the session that comes late goes before the newer replies, and the unread count stays correct", () => {
  const s = spec();
  applySync(s, { lines: [say(1, "a", "2026-12-20T10:00:00Z")], first: true, state: state(), turn: null, at: env.now() }, env);
  applyPhoneSend(s, { id: "p0", text: "p0", at: "2026-12-20T10:00:05Z", phone: {} });
  applyPhoneSend(s, { id: "p1", text: "p1", at: "2026-12-20T10:00:20Z", phone: {} });
  applySend(s, { id: "ai", text: "ai", at: "2026-12-20T10:00:30Z" });
  const before = merge(null, s).thread!;
  const phone = initialPhone("d", { id: "p", name: "iPhone", pairedAt: env.now() });
  readUpTo(phone, where.thread, threadInfo(before), 4);
  applySync(s, { lines: [say(2, "late", "2026-12-20T10:00:10Z")], at: "2026-12-20T10:00:40Z" }, env);
  const after = merge(before, s);
  assert.equal(after.reordered, true);
  assert.deepEqual(after.thread!.messages.map((m) => [m.seq, m.id]), [[1, "a"], [2, "p0"], [5, "late"], [6, "p1"], [7, "ai"]]);
  assert.deepEqual(after.changed.map((m) => m.id), ["late"], "a reply with a new place is no new message");
  assert.equal(after.thread!.nextSeq, 8);
  assert.equal(unreadOf(phone, where.thread, threadInfo(after.thread!)), 1);
  // A message of the session keeps its number: with a new one it would be unread again.
  applySync(s, { lines: [say(3, "odd", "2026-12-20T09:00:00Z")], at: "2026-12-20T10:00:50Z" }, env);
  const odd = merge(after.thread, s).thread!;
  assert.deepEqual(odd.messages.map((m) => [m.seq, m.id]), [[1, "a"], [2, "p0"], [5, "late"], [8, "odd"], [9, "p1"], [10, "ai"]]);
  // An answer stays after its question, also when the clock of the Mac is behind.
  applySync(s, { lines: [say(4, "answer", "2026-12-20T10:00:29Z", { replyTo: "ai" })], at: "2026-12-20T10:01:00Z" }, env);
  const answered = merge(odd, s);
  assert.equal(answered.reordered, false);
  assert.deepEqual(answered.thread!.messages.slice(-2).map((m) => [m.seq, m.id]), [[10, "ai"], [11, "answer"]]);
});

test("a spec that is made again starts with an empty thread, and a message for the old spec goes back", () => {
  const again = state({ createdAt: "2026-12-01T00:00:00Z" });
  const news: Record<string, (s: SpecWorkflowState) => void> = {
    "a state frame": (s) => void applyState(s, { state: again, turn: null, at: env.now() }, () => true, env),
    "a sync frame": (s) => void applySync(s, { lines: [], state: again, turn: null, at: env.now() }, env),
  };
  for (const [name, come] of Object.entries(news)) {
    const s = spec();
    applySync(s, { lines: [say(1, "old", "2026-12-20T10:00:00Z")], first: true, state: state(), turn: null, at: env.now() }, env);
    applyPhoneSend(s, { id: "p1", text: "One", at: "2026-12-20T10:01:00Z", phone: {} });
    const old = merge(null, s).thread;
    come(s);
    assert.deepEqual(s.mac.messages, [], name);
    assert.match(s.coordinator.messages.at(-1)!.text, /made again on the Mac/, name);
    assert.equal(merge(old, s).thread, null, name);
    applySync(s, { lines: [say(2, "new", "2026-12-20T10:02:00Z")], at: env.now() }, env);
    assert.deepEqual(merge(old, s).thread!.messages.map((m) => m.id), ["new"], name);
  }
});

test("a spec folder that goes away and comes back is the same spec: its thread and its waiting messages stay", () => {
  const first = (s: SpecWorkflowState, state: Record<string, unknown> | null, more: ReturnType<typeof say>[] = []) =>
    applySync(s, { lines: [say(1, "one", "2026-12-20T10:00:00Z"), ...more], first: true, state, turn: null, at: env.now() }, env);
  const made = (createdAt: string | undefined) => state({ createdAt });
  const at = "2026-11-01T00:00:00Z";
  const cases: [string, Record<string, unknown>, Record<string, unknown> | null, boolean][] = [
    ["the same createdAt", made(at), made(at), true],
    ["no createdAt before", made(undefined), made(at), true],
    ["no createdAt after", made(at), made(undefined), true],
    ["no state after", made(at), null, true],
    ["another createdAt", made(at), made("2026-12-01T00:00:00Z"), false],
  ];
  for (const [name, before, after, same] of cases) {
    const s = spec();
    first(s, before);
    applyPhoneSend(s, { id: "p1", text: "One", at: "2026-12-20T10:01:00Z", phone: {} });
    applySend(s, { id: "ai", text: "Two", at: "2026-12-20T10:02:00Z" });
    const old = merge(null, s).thread!;
    applyGone(s, { at: env.now() }, env);
    assert.equal(s.mac.messages.length, 0, name);
    assert.equal(s.coordinator.messages.filter((m) => /no longer exists/.test(m.text)).length, 2, name);
    first(s, after);
    assert.equal(s.finished || s.dropped, false, name);
    const back = merge(old, s);
    if (!same) {
      assert.deepEqual([s.mac.messages, back.thread], [[], null], name);
      continue;
    }
    assert.deepEqual(s.mac.messages.map((m) => m.id), ["p1", "ai"], name);
    assert.deepEqual([back.changed, back.thread], [[], old], name);
    // Claude AI does not read that a waiting message failed, and its next read waits for a new message.
    assert.ok(!s.coordinator.messages.some((m) => /no longer exists/.test(m.text)), name);
    assert.equal(hasNewer(s, s.coordinator.messages.at(-1)!.seq), false, name);
    applyAck(s, { seq: s.mac.messages[0].seq }, env);
    assert.equal(merge(old, s).thread!.messages.find((m) => m.id === "p1")!.delivery, "delivered", name);
  }
});

test("a spec that comes back adds no old message again: one with no ID, or one that the full inbox dropped", () => {
  const s = spec();
  const lines = Array.from({ length: COORDINATOR_KEEP + 5 }, (_, i) => say(i + 1, `m-${i + 1}`, new Date(Date.parse("2026-12-20T10:00:00Z") + i * 1000).toISOString()));
  delete (lines.at(-1)!.event as Record<string, unknown>).id;
  applySync(s, { lines, first: true, state: state(), turn: null, at: env.now() }, env);
  const old = merge(null, s).thread!;
  applyGone(s, { at: env.now() }, env);
  // The first sync comes in two frames.
  applySync(s, { lines: lines.slice(0, 3), first: true, state: state(), turn: null, at: env.now() }, env);
  const more = say(lines.length + 1, "new", "2026-12-20T11:00:00Z");
  applySync(s, { lines: [...lines.slice(3), more], first: true, state: state(), turn: null, at: env.now() }, env);
  assert.deepEqual(merge(old, s).changed.map((m) => m.id), ["new"]);
});

test("a thread keeps its newest 200 messages and at most 1 MB, and a removed message does not come back", () => {
  const s = spec();
  let thread: ThreadState | null = null;
  for (let n = 1; n <= THREAD_KEEP + 5; n++) {
    applySync(s, { lines: [say(n, `m-${n}`, "2026-12-20T10:00:00Z")], ...(n === 1 ? { first: true, state: state(), turn: null } : {}), at: env.now() }, env);
    if (n % 50 === 0) thread = merge(thread, s).thread;
  }
  thread = merge(thread, s).thread;
  assert.equal(thread!.messages.length, THREAD_KEEP);
  assert.equal(thread!.messages[0].id, "m-6");
  assert.deepEqual(merge(thread, s).changed, []);

  const large = spec();
  const lines = [1, 2, 3].map((n) => say(n, `l-${n}`, "2026-12-20T10:00:00Z", { text: "\u20ac".repeat(150_000) }));
  applySync(large, { lines, first: true, state: state(), turn: null, at: env.now() }, env);
  const cut = merge(null, large).thread!;
  assert.deepEqual(cut.messages.map((m) => m.id), ["l-2", "l-3"]);
  const huge = spec();
  applySync(huge, { lines: [say(1, "h", "2026-12-20T10:00:00Z", { text: "\u20ac".repeat(900_000) })], first: true, state: state(), turn: null, at: env.now() }, env);
  const one = merge(null, huge).thread!;
  assert.equal(one.messages.length, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(one.messages)) <= THREAD_MAX_BYTES + 2);
});

test("the unread count: only the session's messages above the cursor, which never moves back", () => {
  const s = spec();
  applySync(s, { lines: [say(1, "a", "2026-12-20T10:01:00Z"), say(2, "b", "2026-12-20T10:02:00Z", { from: "user" }), say(3, "c", "2026-12-20T10:03:00Z")], first: true, state: state(), turn: null, at: env.now() }, env);
  const info = threadInfo(merge(null, s).thread!);
  const phone = initialPhone("d", { id: "p", name: "iPhone", pairedAt: env.now() });
  assert.equal(unreadOf(phone, where.thread, info), 2);
  assert.equal(readUpTo(phone, where.thread, info, 1), true);
  assert.equal(unreadOf(phone, where.thread, info), 1);
  assert.equal(readUpTo(phone, where.thread, info, 99), true);
  assert.equal(readUpTo(phone, where.thread, info, 1), false);
  assert.deepEqual(phone.cursors[where.thread], { gen: info.gen, seq: 3 });
  assert.equal(unreadOf(phone, where.thread, { ...info, gen: "another start" }), 2);
});

test("a row: the group, the line, the color, and the time when the app sends no since", () => {
  const s = spec();
  const areas = [{ name: "Work", color: "blue", repos: ["/Users/me/code/app"] }];
  applySync(s, { lines: [{ line: 1, event: { kind: "status", t: "2026-12-20T09:00:00Z" } }], first: true, state: state({ statusNote: "Step 2 of 3" }), turn: { turn: "working", needsYou: false }, at: "2026-12-20T10:00:00Z" }, env);
  assert.equal(specFacts(s).since, "2026-12-20T10:00:00Z");
  applyState(s, { state: state({ statusNote: "Step 3 of 3" }), turn: { turn: "working", needsYou: false }, at: "2026-12-20T10:30:00Z" }, () => true);
  assert.equal(specFacts(s).since, "2026-12-20T10:00:00Z", "the turn did not change");
  applyState(s, { state: state(), turn: { turn: "permission", needsYou: true, wait: "permission" }, at: "2026-12-20T11:00:00Z" }, () => true);
  const row = rowOf(specFacts(s), areas, 0);
  assert.equal(row.group, "needsYou");
  assert.equal(row.line, "Claude needs your permission");
  assert.equal(row.since, "2026-12-20T11:00:00Z");
  assert.deepEqual(row.repos, [{ name: "app", color: "blue" }]);

  const bench = { ...initialBenchState("d", { repoKey: "chat-1" }), scope: { name: "Wiring", kind: "chat" as const, reach: 1, touched: ["app", "dex"] }, canMessage: true };
  const chat = chatFacts(bench)!;
  assert.deepEqual(rowOf(chat, areas, 0).repos, [{ name: "app", color: "blue" }, { name: "dex", color: null }]);
  assert.equal(rowOf(chat, areas, 0).group, "napping");
  assert.equal(lineOf(chat), "Claude is napping");
  assert.equal(chatFacts({ ...bench, scope: { name: "V", kind: "view", reach: 1 } }), null);
});

test("the order of the inbox: needs you with the oldest first, the other groups with the newest first", () => {
  const base = rowOf(specFacts(spec()), [], 0);
  const row = (thread: string, group: Row["group"], since: string | null): Row => ({ ...base, thread, group, since });
  const rows = [row("n1", "napping", null), row("w1", "working", "2026-12-20T10:00:00Z"), row("w2", "working", "2026-12-20T11:00:00Z"), row("y2", "needsYou", "2026-12-20T11:00:00Z"), row("y1", "needsYou", "2026-12-20T10:00:00Z"), row("i", "idle", null)];
  assert.deepEqual(sortRows(rows).map((r) => r.thread), ["y1", "y2", "w2", "w1", "i", "n1"]);
});

test("a thread key names one spec or one chat, and nothing else", () => {
  assert.deepEqual(parseThread("spec:1a2b3c4d5e6f:newsletter"), { kind: "spec", repoKey: "1a2b3c4d5e6f", slug: "newsletter" });
  assert.deepEqual(parseThread("chat:chat-dc33"), { kind: "chat", repoKey: "chat-dc33" });
  for (const bad of ["chat:workspace", "chat:view-1", "spec:1a2b3c4d5e6f:../x", "spec:xyz:a", "", null, 3]) assert.equal(parseThread(bad), null);
});
