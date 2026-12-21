// The conformance suite of the relay's stores (pluggable-relay-store R3): the
// same scenarios run against the JSON store (conformance.json.test.ts) and
// the Temporal store (conformance.temporal.test.ts). Each scenario uses only
// the store interfaces, and checks fixed expected values, so both stores must
// give the same results.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { ListedSpec, PhoneChange, RelayConfigStore, SpecStore } from "../src/store/types.js";
import { PluginError } from "../src/vendor/plugin-sdk/index.js";
import type { ListFilter } from "../src/rules/specRules.js";
import type { Message, Turn } from "../src/rules/types.js";
import { readUpTo, threadKey, unreadOf, type ThreadRef } from "../src/rules/phoneRules.js";
import { threadInfo } from "../src/rules/threadRules.js";
import type { PluginRelayStore } from "../src/store/plugin/index.js";
import { SpecDroppedError, SpecNotFoundError } from "../src/store/errors.js";
import { specAddress } from "../src/store/address.js";
import { pairCodeHash } from "../src/pairing.js";
import { DROPPED_TEXT, RECREATED_TEXT } from "../src/rules/types.js";

export interface StoreUnderTest {
  specs: SpecStore;
  config: RelayConfigStore;
  /** Make the relay's config with this pairing code. */
  startConfig(code: string): Promise<void>;
  close(): Promise<void>;
}

/** Wait until the check passes: Temporal lists are eventually consistent. */
async function eventually<T>(check: () => Promise<T | null | undefined | false>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error("The condition did not pass in time.");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function show(slug: string, over: Record<string, unknown> = {}) {
  return { slug, title: `Title of ${slug}`, stage: "build", status: "working", mode: "autopilot", createdAt: "2026-11-01T00:00:00Z", ...over };
}

function lines(from: number, to: number, event: (n: number) => Record<string, unknown> = () => ({ kind: "status" })) {
  const out = [];
  for (let n = from; n <= to; n++) out.push({ line: n, event: event(n) });
  return out;
}

function repo(): string {
  return `/Users/me/code/app-${randomBytes(4).toString("hex")}`;
}

/** The type check of R1.S2: one message type for both stores. */
const sharedMessage: (m: Message) => Pick<Message, "from" | "text" | "replyTo" | "attachments"> = (m) => m;
void sharedMessage;

export function runConformance(label: string, open: () => Promise<StoreUnderTest>, skip: string | false = false): void {
  const scenario = (name: string, fn: (s: StoreUnderTest) => Promise<void>) =>
    test(`${label}: ${name}`, { skip }, async () => {
      const store = await open();
      try {
        await fn(store);
      } finally {
        await store.close();
      }
    });

  scenario("R3.S1: lines it already has are skipped", async ({ specs }) => {
    const spec = specAddress(repo(), "skip");
    assert.deepEqual(await specs.sync(spec, { lines: lines(1, 10), first: true, state: show("skip"), turn: null }), { line: 10, applied: true });
    assert.deepEqual(await specs.sync(spec, { lines: lines(8, 10) }), { line: 10, applied: false });
    assert.deepEqual(await specs.sync(spec, { lines: lines(8, 12) }), { line: 12, applied: true });
    const state = await specs.state(spec);
    assert.equal(state?.line, 12);
    assert.deepEqual(state?.events.map((e) => e.line), lines(1, 12).map((l) => l.line));
    assert.equal(state?.spec.repo, spec.repo);
  });

  scenario("R3.S2: the first-sync rules hold", async ({ specs }) => {
    const r = repo();
    // A merged spec with a message that waits for the Mac.
    const merged = specAddress(r, "again");
    await specs.sync(merged, { lines: lines(1, 2), first: true, state: show("again"), turn: null });
    const waiting = await specs.send(merged, { text: "For the Mac" });
    await specs.sync(merged, { lines: [{ line: 3, event: { kind: "merged" } }], state: show("again", { stage: "merged" }) });
    // The same merged spec's first sync again (same createdAt): no reset.
    assert.deepEqual(
      await specs.sync(merged, { lines: lines(1, 3), first: true, state: show("again", { stage: "merged" }) }),
      { line: 3, applied: false },
    );
    assert.equal((await specs.state(merged))?.finished, true);
    // A new spec with the same slug (another createdAt): it starts again.
    const fresh = show("again", { stage: "spec", createdAt: "2026-11-02T00:00:00Z" });
    assert.deepEqual(await specs.sync(merged, { lines: lines(1, 2), first: true, state: fresh }), { line: 2, applied: true });
    const state = await specs.state(merged);
    assert.equal(state?.finished, false);
    assert.equal(state?.line, 2);
    assert.equal(state?.mac.messages.length, 0);
    const bounce = state?.coordinator.messages.find((m) => m.replyTo === waiting.message.id);
    assert.equal(bounce?.text, `The Mac did not take the message: ${RECREATED_TEXT}`);

    // A first sync to a running spec (a lost cursor on the Mac) does not reset it.
    const running = specAddress(r, "running");
    await specs.sync(running, { lines: lines(1, 5), first: true, state: show("running"), turn: null });
    assert.deepEqual(await specs.sync(running, { lines: lines(1, 2), first: true, state: show("running") }), { line: 5, applied: false });
    assert.equal((await specs.state(running))?.line, 5);
  });

  scenario("R3.S3: messages keep their order and stay until delivered", async ({ specs }) => {
    const spec = specAddress(repo(), "inbox");
    await specs.sync(spec, { lines: lines(1, 1), first: true, state: show("inbox"), turn: null });
    const sent = [];
    for (const text of ["one", "two", "three"]) sent.push(await specs.send(spec, { text, replyTo: text === "two" ? "m-1" : undefined }));
    assert.deepEqual(sent.map((s) => s.seq), [1, 2, 3]);
    let state = await specs.state(spec);
    assert.deepEqual(state?.mac.messages.map((m) => [m.seq, m.text, m.from]), [
      [1, "one", "coordinator"],
      [2, "two", "coordinator"],
      [3, "three", "coordinator"],
    ]);
    assert.equal(state?.mac.messages[1].replyTo, "m-1");
    assert.deepEqual(await specs.ack(spec, 2), { removed: true });
    assert.deepEqual(await specs.ack(spec, 2), { removed: false });
    state = await specs.state(spec);
    assert.deepEqual(state?.mac.messages.map((m) => m.seq), [1, 3]);
    assert.deepEqual(await specs.ack(spec, 1, "The disk is full."), { removed: true });
    state = await specs.state(spec);
    assert.deepEqual(state?.mac.messages.map((m) => m.seq), [3]);
    const bounce = state?.coordinator.messages.at(-1);
    assert.equal(bounce?.text, "The Mac did not take the message: The disk is full.");
    assert.equal(bounce?.replyTo, sent[0].message.id);
    assert.equal(bounce?.from, "session");
  });

  scenario("R3.S4: the coordinator inbox and its unread state", async ({ specs }) => {
    const spec = specAddress(repo(), "coordinator");
    const message = (n: number) => ({ kind: "message", id: `m-${n}`, text: `Message ${n}`, stage: "build", t: "2026-11-01T00:00:00Z" });
    await specs.sync(spec, { lines: lines(1, 3, message), first: true, state: show("coordinator"), turn: null });
    assert.deepEqual((await specs.read(spec, 0, 0)).messages.map((m) => m.id), ["m-1", "m-2", "m-3"]);
    assert.deepEqual((await specs.read(spec, 2, 0)).messages.map((m) => m.id), ["m-3"]);
    assert.deepEqual((await specs.read(spec, undefined, 0, true)).messages, []);
    await specs.sync(spec, { lines: lines(4, 4, message) });
    const unread = await specs.read(spec, undefined, 0, true);
    assert.deepEqual(unread.messages.map((m) => m.id), ["m-4"]);
    assert.equal(unread.stage, "build");
    assert.deepEqual((await specs.read(spec, undefined, 0, true)).messages, []);
    // The inbox keeps the newest 200 messages.
    await specs.sync(spec, { lines: lines(5, 210, message) });
    const all = await specs.read(spec, 0, 0);
    assert.equal(all.messages.length, 200);
    assert.equal(all.messages[0].id, "m-11");
    assert.equal(all.messages.at(-1)?.id, "m-210");
  });

  scenario("R2.S4: a read waits for a new message", async ({ specs }) => {
    const spec = specAddress(repo(), "wait");
    await specs.sync(spec, { lines: lines(1, 1), first: true, state: show("wait"), turn: null });
    const start = Date.now();
    const read = specs.read(spec, 0, 5000);
    setTimeout(() => {
      void specs.sync(spec, { lines: [{ line: 2, event: { kind: "message", id: "late", text: "Late" } }] });
    }, 200);
    const result = await read;
    assert.deepEqual(result.messages.map((m) => m.id), ["late"]);
    assert.ok(Date.now() - start < 2000, "the read returned before its wait ended");
  });

  scenario("R3.S5: a dropped spec refuses messages", async ({ specs }) => {
    const spec = specAddress(repo(), "dropped");
    await specs.sync(spec, { lines: lines(1, 1), first: true, state: show("dropped"), turn: null });
    const waiting = await specs.send(spec, { text: "For the Mac" });
    await specs.gone(spec);
    const state = await specs.state(spec);
    assert.equal(state?.dropped, true);
    assert.equal(state?.mac.messages.length, 0);
    const bounce = state?.coordinator.messages.find((m) => m.replyTo === waiting.message.id);
    assert.equal(bounce?.text, `The Mac did not take the message: ${DROPPED_TEXT}`);
    await assert.rejects(specs.send(spec, { text: "Too late" }), (error) => error instanceof SpecDroppedError);
    // A state frame on a dropped spec changes nothing.
    assert.equal(await specs.refresh(spec, { state: show("dropped", { stage: "plan" }), turn: null }), false);
  });

  scenario("an unknown spec: no state, and a send fails as not found", async ({ specs }) => {
    const spec = specAddress(repo(), "unknown");
    assert.equal(await specs.state(spec), null);
    await assert.rejects(specs.send(spec, { text: "Hello" }), (error) => error instanceof SpecNotFoundError);
    assert.equal(await specs.refresh(spec, { state: show("unknown"), turn: null }), false);
    await specs.gone(spec);
  });

  scenario("R3.S6: lists and filters agree", async ({ specs }) => {
    const a = repo();
    const b = repo();
    await specs.sync(specAddress(a, "one"), { lines: lines(1, 1), first: true, state: show("one", { statusNote: "Note one" }), turn: { turn: "yours", needsYou: true } });
    await specs.sync(specAddress(a, "two"), { lines: lines(1, 2), first: true, state: show("two", { stage: "merged" }), turn: null });
    await specs.send(specAddress(a, "two"), { text: "Waits, so the merged spec stays" });
    await specs.sync(specAddress(b, "three"), {
      lines: [{ line: 1, event: { kind: "message", id: "u", text: "Unread" } }],
      first: true,
      state: show("three", { stage: "plan" }),
      turn: null,
    });
    const keyA = specAddress(a, "x").repoKey;
    const keyB = specAddress(b, "x").repoKey;
    const ours = (l: ListedSpec[]) => l.filter((s) => s.repoKey === keyA || s.repoKey === keyB);
    const slugs = async (filter: ListFilter, expected: string[]) =>
      eventually(async () => {
        const got = ours(await specs.list(filter)).map((s) => s.slug).sort();
        return JSON.stringify(got) === JSON.stringify([...expected].sort()) ? got : null;
      });
    await slugs({}, ["one", "two", "three"]);
    await slugs({ repoKey: keyA }, ["one", "two"]);
    await slugs({ openOnly: true }, ["one", "three"]);
    await slugs({ pendingForMac: true }, ["two"]);
    await slugs({ pendingForCoordinator: true }, ["three"]);
    const listed = await eventually(async () => {
      const l = ours(await specs.list({ repoKey: keyA }));
      return l.find((s) => s.slug === "one" && s.memo?.note === "Note one") ? l : null;
    });
    const one = listed.find((s) => s.slug === "one")!;
    assert.equal(one.running, true);
    assert.equal(one.memo?.title, "Title of one");
    assert.equal(one.memo?.stage, "build");
    assert.equal(one.memo?.repo, a);
    assert.deepEqual(one.memo?.turn, { turn: "yours", needsYou: true });
    assert.equal(one.memo?.line, 1);
    const two = listed.find((s) => s.slug === "two")!;
    assert.equal(two.memo?.waitingForMac, 1);
    assert.equal(two.memo?.stage, "merged");
  });

  scenario("R3.S7: pairing and OAuth agree", async ({ config, startConfig }) => {
    await startConfig("ABCD-EFGH");
    const code = pairCodeHash("ABCD-EFGH");
    const secret = "s".repeat(64);
    assert.equal(await config.pairCodeValid(code), true);
    assert.equal(await config.pairCodeValid(pairCodeHash("WRONG-CODE")), false);
    assert.equal(await config.pair(code, secret, new Date()), true);
    assert.equal(await config.pair(code, "t".repeat(64), new Date()), false, "the code works once");
    assert.equal(await config.verifyAgent(secret), true);
    assert.equal(await config.paired(), 1);

    await config.setRepos(["/a", "/b"], new Date("2026-11-01T00:00:00Z"));
    assert.deepEqual(await config.repos(), { repos: ["/a", "/b"], at: "2026-11-01T00:00:00.000Z" });
    // No archived list until the agent sends one; then the newest list replaces the last.
    assert.equal(await config.archivedRepos(), null);
    await config.setArchivedRepos(["/c"], new Date("2026-11-01T00:00:00Z"));
    await config.setArchivedRepos(["/d"], new Date("2026-11-02T00:00:00Z"));
    assert.deepEqual(await config.archivedRepos(), { repos: ["/d"], at: "2026-11-02T00:00:00.000Z" });
    assert.deepEqual(await config.repos(), { repos: ["/a", "/b"], at: "2026-11-01T00:00:00.000Z" }, "the hello list stays");

    assert.equal(await config.registerClient({ client_id: "c1", redirect_uris: ["https://claude.ai/cb"] }), true);
    assert.equal((await config.getClient("c1"))?.signedIn, false);
    await config.markSignedIn("c1");
    assert.equal((await config.getClient("c1"))?.signedIn, true);
    assert.equal(await config.getClient("c2"), null);

    const hour = Date.now() + 3_600_000;
    const tok = (hash: string, expiresAt = hour) => ({ hash, token: { clientId: "c1", scopes: ["mcp"], resource: "https://r", expiresAt } });
    await config.issueTokens({ access: tok("a1"), refresh: tok("r1") });
    await config.issueTokens({ access: tok("a0", Date.now() - 1000), refresh: tok("r0", Date.now() - 1000) });
    assert.equal((await config.token("access", "a1"))?.clientId, "c1");
    assert.equal(await config.token("access", "a0"), null, "an expired token is not valid");
    const old = await config.rotateRefresh("r1", "c1", { access: tok("a2"), refresh: { hash: "r2", token: { clientId: "c1", scopes: [], expiresAt: hour } }, inherit: { scopes: true, resource: true } });
    assert.equal(old?.clientId, "c1");
    assert.equal(await config.rotateRefresh("r1", "c1", { access: tok("a3"), refresh: tok("r3") }), null, "the old refresh token stops working");
    assert.equal(await config.token("refresh", "r1"), null);
    const r2 = await config.token("refresh", "r2");
    assert.deepEqual(r2?.scopes, ["mcp"], "the rotation keeps the scopes");
    assert.equal(r2?.resource, "https://r");
    await config.revoke("a2", "c1");
    assert.equal(await config.token("access", "a2"), null);

    assert.equal(await config.unpair(secret), true);
    assert.equal(await config.verifyAgent(secret), false);
    assert.equal(await config.unpair(secret), false);

    await config.setPairCode({ hash: pairCodeHash("NEW1-CODE"), expiresAt: hour });
    assert.equal(await config.pairCodeValid(pairCodeHash("NEW1-CODE")), true);
  });

  scenario("relay-threads R3.S2, R2.S3: a local answer is from the user, and it goes only to the coordinator inbox", async ({ specs }) => {
    const spec = specAddress(repo(), "senders");
    await specs.sync(spec, {
      first: true,
      lines: [
        { line: 1, event: { t: "2026-11-24T14:27:00Z", kind: "message", stage: "build", id: "s-1", text: "A question." } },
        { line: 2, event: { t: "2026-11-24T14:30:00Z", kind: "message", from: "user", stage: "build", id: "u-1", text: "Yes.", replyTo: "s-1" } },
        { line: 3, event: { t: "2026-11-24T14:31:00Z", kind: "message", from: "other", stage: "build", id: "x-1", text: "Odd." } },
      ],
      state: show("senders"),
      turn: null,
    });
    const state = await specs.state(spec);
    assert.deepEqual(state?.coordinator.messages.map((m) => [m.id, m.from]), [["s-1", "session"], ["u-1", "user"], ["x-1", "session"]]);
    assert.equal(state?.coordinator.messages[1].replyTo, "s-1");
    assert.deepEqual(state?.mac.messages, []);
  });

  scenario("relay-threads R4.S4: the status change survives the 20-event window; a send is the newest message", async ({ specs }) => {
    const spec = specAddress(repo(), "window");
    await specs.sync(spec, {
      first: true,
      lines: [{ line: 1, event: { t: "2026-11-24T10:00:00Z", kind: "status", from: "draft", to: "working", stage: "build" } }],
      state: show("window", { statusNote: "Building." }),
      turn: null,
    });
    await specs.sync(spec, { lines: lines(2, 26, (n) => ({ t: "2026-11-24T11:00:00Z", kind: "triage-decided", text: `T${n}: fix` })) });
    const read = await specs.read(spec, 0, 0);
    assert.deepEqual(read.changed, { stage: "build", status: "working", note: "Building.", at: "2026-11-24T10:00:00Z" });
    assert.deepEqual(read.turn, { turn: "working", needsYou: false });
    assert.equal(read.lastMessageAt, null);
    const { message } = await specs.send(spec, { text: "How is it going?" });
    assert.equal((await specs.read(spec, 0, 0)).lastMessageAt, message.createdAt);
  });

  scenario("relay-threads R4.S1: the stale rule: same-second order, loop-ended, and a send", async ({ specs }) => {
    const spec = specAddress(repo(), "stale");
    const at = "2026-11-24T14:27:00Z";
    await specs.sync(spec, {
      first: true,
      lines: [
        { line: 1, event: { t: "2026-11-24T14:00:00Z", kind: "status", from: "draft", to: "working", stage: "build" } },
        { line: 2, event: { t: at, kind: "message", stage: "build", id: "s-1", text: "A question." } },
      ],
      state: show("stale"),
      turn: null,
    });
    // A status change before the message, in an earlier second: current.
    assert.equal((await specs.read(spec, 0, 0)).stale, false);
    // A status change after the message in the same second: stale.
    await specs.sync(spec, { lines: [{ line: 3, event: { t: at, kind: "status", from: "working", to: "idle", stage: "build" } }] });
    assert.equal((await specs.read(spec, 0, 0)).stale, true);
    // A message after it in the same second: current again.
    await specs.sync(spec, { lines: [{ line: 4, event: { t: at, kind: "message", stage: "build", id: "s-2", text: "Done." } }] });
    assert.equal((await specs.read(spec, 0, 0)).stale, false);
    // studio loop end moved the stage: it counts as a status change.
    await specs.sync(spec, {
      lines: [{ line: 5, event: { t: "2026-11-24T15:00:00Z", kind: "loop-ended", stage: "build", text: "Back to Build." } }],
      state: show("stale", { stage: "build", status: "working" }),
    });
    const read = await specs.read(spec, 0, 0);
    assert.equal(read.stale, true);
    assert.equal(read.changed?.at, "2026-11-24T15:00:00Z");
    // The coordinator's message after the change: current.
    await specs.send(spec, { text: "How is it going?" });
    assert.equal((await specs.read(spec, 0, 0)).stale, false);
  });
}

/** The relay stores of one storage: `open` gives a new relay on the same data. */
export interface PhoneStorage {
  open(): Promise<PluginRelayStore>;
  clean(): Promise<void>;
}

const turn = (over: Partial<Turn> = {}): Turn => ({ turn: "working", needsYou: false, ...over });

/**
 * The phones, the threads, the cursors and the push state (the phone hub's
 * part of the store), each with a close of the store and a new open.
 */
export function runPhoneConformance(label: string, storage: () => Promise<PhoneStorage>, skip: string | false = false): void {
  const scenario = (name: string, fn: (s: PhoneStorage) => Promise<void>) =>
    test(`${label}: ${name}`, { skip }, async () => {
      const s = await storage();
      try {
        await fn(s);
      } finally {
        await s.clean();
      }
    });
  const code = (text: string, ms = 60_000) => ({ hash: pairCodeHash(text), expiresAt: Date.now() + ms });

  scenario("R10.S3: phones, threads, cursors and push state stay after a restart of the relay", async (s) => {
    const spec = specAddress(repo(), "phone");
    const ref: ThreadRef = { kind: "spec", ...spec };
    const key = threadKey(ref);
    let store = await s.open();
    await store.phones.setCode(code("ABCD-EFGH-JKLM"));
    assert.equal(await store.phones.codeValid(pairCodeHash("ABCD-EFGH-JKLM")), true);
    const phone = await store.phones.pair(pairCodeHash("ABCD-EFGH-JKLM"), { hash: "hash-1", name: "iPhone" }, new Date());
    assert.ok(phone);
    assert.equal(await store.phones.pair(pairCodeHash("ABCD-EFGH-JKLM"), { hash: "hash-2", name: "Other" }, new Date()), null, "the code works once");

    const message = (n: number) => ({ kind: "message", id: `m-${n}`, text: `Message ${n}`, t: `2026-12-20T10:0${n}:00Z` });
    await store.specs.sync(spec, { lines: lines(1, 3, message), first: true, state: show("phone"), turn: turn() });
    const open = await store.phones.thread(ref);
    assert.deepEqual(open?.thread?.messages.map((m) => [m.seq, m.id]), [[1, "m-1"], [2, "m-2"], [3, "m-3"]]);
    const info = threadInfo(open!.thread!);
    await store.phones.update(phone.id, (p) => {
      p.mutes = [key];
      p.settings.messages = false;
      p.push = { token: "aa".repeat(32), environment: "development" };
      return readUpTo(p, key, info, 2);
    });
    await store.phones.setAreas([{ name: "Work", color: "blue", repos: [spec.repo!] }]);
    await store.phones.setMacSeen(new Date("2026-12-20T21:02:00Z"));
    await store.phones.setPushes({ needs: { [key]: { at: 5, done: true } }, messages: {} });
    await store.close();

    store = await s.open();
    assert.equal(await store.phones.phoneOf("hash-1"), phone.id);
    assert.equal(await store.phones.phoneOf("hash-2"), null);
    const kept = (await store.phones.phones())[0];
    assert.equal(kept.name, "iPhone");
    assert.deepEqual(kept.mutes, [key]);
    assert.deepEqual(kept.settings, { needsYou: true, messages: false });
    assert.equal(kept.push?.environment, "development");
    const again = await store.phones.thread(ref);
    assert.deepEqual(again?.thread, open?.thread, "the thread is the same");
    assert.equal(unreadOf(kept, key, threadInfo(again!.thread!)), 1);
    assert.deepEqual((await store.phones.areas()).map((a) => a.name), ["Work"]);
    assert.equal(await store.phones.macSeen(), "2026-12-20T21:02:00.000Z");
    assert.deepEqual((await store.phones.pushes())?.needs, { [key]: { at: 5, done: true } });

    assert.equal(await store.phones.remove(phone.id), true);
    assert.equal(await store.phones.remove(phone.id), false);
    assert.equal(await store.phones.phoneOf("hash-1"), null);
    assert.equal(await store.phones.update(phone.id, () => true), null, "a late write does not make the phone again");
    assert.deepEqual(await store.phones.phones(), []);
    await store.close();
  });

  scenario("R5.S5, R5.S6: the same phone message two times gives one message, also at the same time and after a restart", async (s) => {
    const spec = specAddress(repo(), "twice");
    const ref: ThreadRef = { kind: "spec", ...spec };
    let store = await s.open();
    await store.specs.sync(spec, { lines: lines(1, 1), first: true, state: show("twice"), turn: turn() });
    const send = () => store.specs.send(spec, { text: "Use the second one.", phone: { id: "6f1c2f0e-1f55-4c39-9a53-2d1f6a0f9b11" } });
    const [a, b] = await Promise.all([send(), send()]);
    assert.equal(a.seq, b.seq);
    await store.close();
    store = await s.open();
    await send();
    const state = await store.specs.state(spec);
    assert.deepEqual(state?.mac.messages.map((m) => [m.from, m.via, m.text]), [["coordinator", "iphone", "Use the second one."]]);
    assert.deepEqual(state?.coordinator.messages.map((m) => [m.from, m.text]), [["user", "Use the second one."]]);
    await store.specs.ack(spec, a.seq);
    await send();
    const thread = (await store.phones.thread(ref))?.thread;
    assert.deepEqual(thread?.messages.map((m) => [m.from, m.via, m.delivery]), [["user", "iphone", "delivered"]]);
    await store.close();
  });

  scenario("a thread goes when its spec is made again, and a chat has a thread too", async (s) => {
    const spec = specAddress(repo(), "back");
    const ref: ThreadRef = { kind: "spec", ...spec };
    const store = await s.open();
    const message = (id: string) => () => ({ kind: "message", id, text: id, t: "2026-12-20T10:00:00Z" });
    await store.phones.setCode(code("ABCD-EFGH-JKLM"));
    const phone = (await store.phones.pair(pairCodeHash("ABCD-EFGH-JKLM"), { hash: "hash-1", name: "iPhone" }, new Date()))!;
    await store.specs.sync(spec, { lines: lines(1, 1, message("old")), first: true, state: show("back"), turn: turn() });
    const old = (await store.phones.thread(ref))!.thread!;
    await store.phones.update(phone.id, (p) => {
      p.mutes = [threadKey(ref)];
      return readUpTo(p, threadKey(ref), threadInfo(old), 1);
    });
    await store.specs.gone(spec);
    assert.equal(await store.phones.thread(ref), null);

    // A new spec with the same slug: only its own messages, and no marks of the old one.
    await store.specs.sync(spec, { lines: lines(1, 1, message("new")), first: true, state: show("back", { createdAt: "2026-12-01T00:00:00Z" }), turn: turn() });
    const made = (await store.phones.thread(ref))!.thread!;
    assert.deepEqual(made.messages.map((m) => m.id), ["new"]);
    assert.equal(unreadOf((await store.phones.phone(phone.id))!, threadKey(ref), threadInfo(made)), 1);
    assert.deepEqual((await store.phones.phone(phone.id))?.mutes, []);

    // The same for a spec that had no message: its mute does not go to the new spec.
    const quiet = specAddress(repo(), "quiet");
    const quietKey = threadKey({ kind: "spec", ...quiet });
    await store.specs.sync(quiet, { lines: lines(1, 1), first: true, state: show("quiet"), turn: turn() });
    await store.phones.update(phone.id, (p) => p.mutes.push(quietKey) > 0);
    await store.specs.gone(quiet);
    await store.specs.sync(quiet, { lines: lines(1, 1), first: true, state: show("quiet", { createdAt: "2026-12-01T00:00:00Z" }), turn: turn() });
    assert.deepEqual((await store.phones.phone(phone.id))?.mutes, []);

    // Again another spec, and no gone frame came before it.
    await store.specs.sync(spec, { lines: lines(2, 2, message("third")), first: true, state: show("back", { createdAt: "2026-12-02T00:00:00Z" }), turn: turn() });
    assert.deepEqual((await store.phones.thread(ref))!.thread!.messages.map((m) => m.id), ["third"]);

    const chat = { repoKey: "chat-dc33" };
    await store.benches.report({ ...chat, scope: { name: "Wiring", kind: "chat", reach: 3, touched: ["dex"] }, open: true, turn: turn(), canMessage: true, reason: null });
    await store.benches.sync(chat, [{ line: 1, event: { kind: "message", id: "c-1", text: "Hello" } }]);
    await store.benches.send(chat, { text: "Is this the pin?", phone: { id: "0f1c2f0e-1f55-4c39-9a53-2d1f6a0f9b11" } });
    const open = await store.phones.thread({ kind: "chat", ...chat });
    assert.equal(open?.facts.title, "Wiring");
    assert.deepEqual(open?.thread?.messages.map((m) => [m.id, m.delivery]), [["c-1", null], ["0f1c2f0e-1f55-4c39-9a53-2d1f6a0f9b11", "waiting"]]);
    await store.close();
  });

  scenario("a spec folder that comes back has the same thread, marks and waiting messages, also after a restart", async (s) => {
    const spec = specAddress(repo(), "checkout");
    const ref: ThreadRef = { kind: "spec", ...spec };
    let store = await s.open();
    const message = (n: number) => ({ kind: "message", id: `m-${n}`, text: `Message ${n}`, t: `2026-12-20T10:0${n}:00Z` });
    const first = () => store.specs.sync(spec, { lines: lines(1, 2, message), first: true, state: show("checkout"), turn: turn() });
    await store.phones.setCode(code("ABCD-EFGH-JKLN"));
    const phone = (await store.phones.pair(pairCodeHash("ABCD-EFGH-JKLN"), { hash: "hash-2", name: "iPhone" }, new Date()))!;
    await first();
    await store.specs.send(spec, { text: "Use the second one.", phone: { id: "7f1c2f0e-1f55-4c39-9a53-2d1f6a0f9b11" } });
    const old = (await store.phones.thread(ref))!.thread!;
    await store.phones.update(phone.id, (p) => {
      p.mutes = [threadKey(ref)];
      return readUpTo(p, threadKey(ref), threadInfo(old), 1);
    });
    for (const restart of [false, true]) {
      await store.specs.gone(spec);
      assert.equal(await store.phones.thread(ref), null);
      if (restart) {
        await store.close();
        store = await s.open();
      }
      await first();
      const back: typeof old = (await store.phones.thread(ref))!.thread!;
      assert.deepEqual(back, old);
      const marks = (await store.phones.phone(phone.id))!;
      assert.deepEqual([marks.mutes, unreadOf(marks, threadKey(ref), threadInfo(back))], [[threadKey(ref)], 1]);
      assert.deepEqual((await store.specs.state(spec))?.mac.messages.map((m) => m.text), ["Use the second one."]);
    }
    await store.close();
  });

  scenario("R7.S3: a read of a thread that merges a new message tells it, with the newest facts last", async (s) => {
    const spec = specAddress(repo(), "told");
    const ref: ThreadRef = { kind: "spec", ...spec };
    const store = await s.open();
    const message = (n: number) => ({ kind: "message", id: `m-${n}`, text: `Message ${n}`, t: `2026-12-20T10:0${n}:00Z` });
    await store.specs.sync(spec, { lines: lines(1, 1, message), first: true, state: show("told"), turn: turn() });
    // The merge after the write fails: the next read of the thread takes the message.
    const { state } = store.client;
    const get = state.get;
    state.get = async (params) => {
      if (params.collection === "threads") throw new PluginError("unavailable", "The plugin does not run now.");
      return get.call(state, params);
    };
    await store.specs.sync(spec, { lines: lines(2, 2, message), state: show("told"), turn: turn() });
    state.get = get;
    const changes: PhoneChange[] = [];
    store.phones.watch((change) => changes.push(change));
    await store.phones.thread(ref);
    await store.phones.thread(ref);
    assert.deepEqual(changes.map((c) => c.type === "thread" && [c.messages.map((m) => m.id), c.info?.last, c.made]), [[["m-2"], 2, false]]);

    // A read that began before a change of the state does not tell its older facts after it.
    changes.length = 0;
    state.get = async (params) => {
      if (params.collection === "threads") throw new PluginError("unavailable", "The plugin does not run now.");
      return get.call(state, params);
    };
    await store.specs.sync(spec, { lines: lines(3, 3, message), state: show("told"), turn: turn() });
    changes.length = 0;
    let go = () => {};
    const held = new Promise<void>((resolve) => (go = resolve));
    let reads = () => {};
    const reading = new Promise<void>((resolve) => (reads = resolve));
    state.get = async (params) => {
      if (params.collection === "threads") {
        reads();
        await held;
      }
      return get.call(state, params);
    };
    const read = store.phones.thread(ref);
    await reading;
    const refresh = store.specs.refresh(spec, { state: show("told", { statusNote: "Newer" }), turn: turn({ turn: "yours", needsYou: true }) });
    await new Promise((resolve) => setTimeout(resolve, 200));
    go();
    await Promise.all([read, refresh]);
    state.get = get;
    assert.deepEqual(changes.map((c) => c.type === "thread" && [c.facts?.note, c.messages.map((m) => m.id)]), [[null, ["m-3"]], ["Newer", []]]);
    await store.close();
  });

  scenario("the first fill of 30 specs from before the update", async (s) => {
    const r = repo();
    const store = await s.open();
    const specs = Array.from({ length: 30 }, (_, n) => specAddress(r, `fill-${n}`));
    const message = (n: number) => ({ kind: "message", id: `m-${n}`, text: "x".repeat(2000), t: "2026-12-20T10:00:00Z" });
    await Promise.all(specs.map((spec) => store.specs.sync(spec, { lines: lines(1, 20, message), first: true, state: show(spec.slug), turn: turn() })));
    // The threads go, as if the relay before the update wrote the specs.
    const threads = await store.client.state.listAll({ collection: "threads", filter: {}, withValues: false, pageSize: 100 });
    await Promise.all(threads.map(async ({ key }) => {
      const doc = await store.client.state.get({ collection: "threads", key });
      if (doc.exists) await store.client.state.delete({ collection: "threads", key, expectedVersion: doc.version });
    }));
    const start = Date.now();
    const mine = await eventually(async () => {
      const all = (await store.phones.threads()).filter((t) => t.facts.repos[0] === r);
      return all.length === 30 ? all : null;
    });
    console.log(`# first fill of 30 threads (${label}): ${Date.now() - start} ms`);
    assert.ok(mine.every((t) => t.thread?.messages.length === 20));
    await store.close();
  });
}
