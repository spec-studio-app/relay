// The notifications of the iPhones (R7, R8, R11.S2), with a clock of the test
// and a local HTTP/2 server in place of Apple's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { createServer, type Http2Server } from "node:http2";
import type { AddressInfo } from "node:net";
import { ApnsClient } from "../src/phone/apns.js";
import type { Clock } from "../src/phone/push.js";
import { specAddress } from "../src/store/address.js";
import { AGENT_SECRET, sleep } from "./helpers.js";
import { eventually, harness, skipWithoutBundled, type Harness } from "./storeHarness.js";
import { bearer, connectPhone, fixture, pairPhone, type FakePhone } from "./phoneClient.js";

const skip = skipWithoutBundled();
const REPO = "/Users/me/code/app";
const START = Date.parse("2026-12-20T12:00:00Z");
const keyPair = generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = keyPair.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const settings = { key: pem, keyId: "KEYID12345", teamId: "TEAMID1234", topic: "io.loomis.specstudio" };

const spec = (slug: string) => specAddress(REPO, slug);
const key = (slug: string) => `spec:${spec(slug).repoKey}:${slug}`;
const show = (slug: string, over = {}) => ({ slug, title: `PRIVATE-TITLE ${slug}`, stage: "build", status: "working", createdAt: "2026-12-01T00:00:00Z", ...over });
const working = { turn: "working", needsYou: false };
const yours = { turn: "yours", needsYou: true };

class TestClock implements Clock {
  time = START;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  private next = 1;
  now = () => this.time;
  setTimeout(fn: () => void, ms: number): number {
    this.timers.set(this.next, { at: this.time + ms, fn });
    return this.next++;
  }
  clearTimeout(id: unknown): void {
    this.timers.delete(id as number);
  }
  advance(ms: number): void {
    this.time += ms;
    for (const [id, timer] of [...this.timers]) {
      if (timer.at > this.time) continue;
      this.timers.delete(id);
      timer.fn();
    }
  }
}

interface Push {
  host: string;
  path: string;
  headers: Record<string, unknown>;
  body: any;
}

/** Apple's two hosts: they keep each request, and answer with `answer`. */
async function fakeApple() {
  const pushes: Push[] = [];
  const state = { answer: (_push: Push): { status: number; reason?: string } => ({ status: 200 }) };
  const servers: Http2Server[] = [];
  const open = async (host: string) => {
    const server = createServer((req, res) => {
      let text = "";
      req.on("data", (chunk) => (text += chunk));
      req.on("end", () => {
        const push = { host, path: req.url, headers: { ...req.headers }, body: JSON.parse(text) };
        pushes.push(push);
        const { status, reason } = state.answer(push);
        res.writeHead(status).end(reason ? JSON.stringify({ reason }) : "");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const hosts = { development: await open("development"), production: await open("production") };
  return { pushes, state, hosts, close: () => servers.forEach((s) => s.close()) };
}

type Relay = Awaited<ReturnType<Harness["relay"]>>;
interface World {
  h: Harness;
  t: Relay;
  clock: TestClock;
  apple: Awaited<ReturnType<typeof fakeApple>>;
  /** Stop the relay and start it again on the same store. */
  restart(): Promise<void>;
  /** Pair a phone, connect it, and give a device token. */
  phone(token: string, environment?: string): Promise<{ phone: FakePhone; secret: string; phoneId: string }>;
  turn(slug: string, turn: object, over?: object): Promise<void>;
  say(slug: string, line: number, text: string, at?: number): Promise<void>;
  /** Wait for this many pushes, and then see that no more come. */
  count(n: number): Promise<Push[]>;
}

async function world(fn: (w: World) => Promise<void>): Promise<void> {
  const h = await harness(null, { graceMs: 60_000 });
  const apple = await fakeApple();
  const clock = new TestClock();
  const open = () => h.relay({ pushes: { apns: new ApnsClient({ settings, hosts: apple.hosts, now: clock.now, retryMs: 1 }), pushClock: clock } });
  const w: World = {
    h,
    t: await open(),
    clock,
    apple,
    async restart() {
      await w.t.close();
      w.t = await open();
    },
    async phone(token, environment = "development") {
      const { secret, phoneId } = await pairPhone(w.t.base);
      const phone = await connectPhone(w.t.base, secret);
      assert.equal((await phone.next("welcome")).pushes, true);
      phone.send({ type: "push-token", token, environment });
      await eventually(async () => (await h.store.phones.phone(phoneId))?.push);
      return { phone, secret, phoneId };
    },
    async turn(slug, turn, over = {}) {
      await h.mirror.refresh(spec(slug), { state: show(slug, over), turn: turn as never });
      const needs = (turn as { needsYou: boolean }).needsYou;
      await eventually(async () => key(slug) in ((await h.store.phones.pushes())?.needs ?? {}) === needs);
    },
    async say(slug, line, text, at = clock.time) {
      await h.mirror.sync(spec(slug), { lines: [{ line, event: { kind: "message", id: `${slug}-${line}`, text, t: new Date(at).toISOString() } }], state: show(slug), turn: null });
    },
    async count(n) {
      await eventually(async () => apple.pushes.length >= n);
      await sleep(150);
      assert.equal(apple.pushes.length, n);
      return apple.pushes;
    },
  };
  try {
    await h.mirror.sync(spec("s"), { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show("s"), turn: working });
    await fn(w);
  } finally {
    await w.t.close();
    apple.close();
    await h.close();
  }
}

test("R7.S1, R7.S4: one push after 60 seconds, with no content; the app gets the title and the note with its ID", { skip }, async () => {
  await world(async (w) => {
    const a = await w.phone("aa".repeat(32));
    const b = await w.phone("bb".repeat(32), "production");
    await w.turn("s", yours, { statusNote: "PRIVATE-NOTE" });
    w.clock.advance(59_000);
    await w.count(0);
    w.clock.advance(1_000);
    const pushes = await w.count(2);
    const push = pushes.find((p) => p.host === "development")!;
    assert.equal(push.path, `/3/device/${"aa".repeat(32)}`);
    assert.equal(pushes.find((p) => p.host === "production")!.path, `/3/device/${"bb".repeat(32)}`);
    const example = fixture("push-payload");
    assert.deepEqual(push.body, { ...example, id: push.body.id, kind: "needs-you", aps: { ...example.aps, alert: { body: "A spec needs you." } } });
    assert.deepEqual(Object.keys(push.body).sort(), ["aps", "id", "kind"]);
    assert.doesNotMatch(JSON.stringify([push.body, push.headers]), /PRIVATE|spec:/);
    assert.equal(push.headers["apns-topic"], "io.loomis.specstudio");
    assert.equal(push.headers["apns-push-type"], "alert");
    const [head, claims, signature] = String(push.headers.authorization).replace("bearer ", "").split(".");
    assert.deepEqual(JSON.parse(Buffer.from(head, "base64url").toString()), { alg: "ES256", kid: "KEYID12345" });
    assert.equal(JSON.parse(Buffer.from(claims, "base64url").toString()).iss, "TEAMID1234");
    assert.ok(verify("sha256", Buffer.from(`${head}.${claims}`), { key: createPublicKey(keyPair.privateKey), dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")));

    const notice = (secret: string, id = push.body.id) => fetch(`${w.t.base}/phone/notice/${id}`, { headers: bearer(secret) });
    const answer = await (await notice(a.secret)).json();
    assert.deepEqual(answer, { thread: key("s"), kind: "needs-you", title: "PRIVATE-TITLE s", body: "PRIVATE-NOTE" });
    assert.deepEqual(Object.keys(answer).sort(), Object.keys(fixture("http-notice")).sort());
    assert.equal((await notice(b.secret)).status, 404, "a notice of another phone");
    assert.equal((await notice("wrong")).status, 401);
    w.clock.advance(10 * 60_000);
    await w.count(2);
    const logs = JSON.stringify([...w.t.logs, ...w.h.logs]);
    for (const word of ["PRIVATE", "aa".repeat(32), a.secret, "BEGIN"]) assert.ok(!logs.includes(word), word);
  });
});

test("R7.S2: the need ends after 50 seconds: no push; a new need starts a new minute", { skip }, async () => {
  await world(async (w) => {
    await w.phone("aa".repeat(32));
    await w.turn("s", yours);
    w.clock.advance(50_000);
    await w.turn("s", working);
    w.clock.advance(60_000);
    await w.count(0);
    await w.turn("s", yours);
    w.clock.advance(59_000);
    await w.count(0);
    w.clock.advance(1_000);
    await w.count(1);
  });
});

test("phone-row-actions R5.S2, R5.S4, R5.S5: a row that the user put away in its minute, and a last message of a paused spec, give no push; a new need does", { skip }, async () => {
  await world(async (w) => {
    const { phone } = await w.phone("aa".repeat(32));
    const pause = { paused: { at: "2026-12-20T12:00:30Z" } };
    const paused = { turn: "paused", needsYou: false, actions: ["resume"] };
    await w.turn("s", yours);
    w.clock.advance(30_000);
    await w.turn("s", paused, pause);
    w.clock.advance(60_000);
    // The turn that ran at the pause ends with a message: the thread has it.
    phone.send({ type: "open", thread: key("s") });
    await phone.next("thread");
    await w.h.mirror.sync(spec("s"), { lines: [{ line: 2, event: { kind: "message", id: "last", text: "The last words", t: new Date(w.clock.time).toISOString() } }], state: show("s", pause), turn: paused });
    assert.equal((await phone.next("message")).message.text, "The last words");
    w.clock.advance(10 * 60_000);
    await w.count(0);
    // A nap in the minute: also quiet. Then the row wakes and needs the user again.
    await w.turn("s", yours);
    w.clock.advance(30_000);
    await w.turn("s", { turn: "asleep", needsYou: false });
    w.clock.advance(60_000);
    await w.count(0);
    await w.turn("s", working);
    await w.turn("s", yours);
    w.clock.advance(60_000);
    await w.count(1);
  });
});

test("R7.S3: a message goes at once, and the need of the same event gives no second push; a message of the user gives none", { skip }, async () => {
  await world(async (w) => {
    const { secret } = await w.phone("aa".repeat(32));
    await w.say("s", 2, `PRIVATE ${"word ".repeat(100)}`);
    const [push] = await w.count(1);
    assert.deepEqual([push.body.kind, push.body.aps.alert.body], ["message", "A session sent a message."]);
    const notice = await (await fetch(`${w.t.base}/phone/notice/${push.body.id}`, { headers: bearer(secret) })).json();
    assert.deepEqual([notice.kind, notice.title], ["message", "PRIVATE-TITLE s"]);
    assert.ok(notice.body.startsWith("PRIVATE word") && notice.body.length <= 201);
    w.clock.advance(30_000);
    await w.turn("s", yours);
    w.clock.advance(60_000);
    await w.count(1);
    // The next need is another event.
    await w.turn("s", working);
    w.clock.advance(5 * 60_000);
    await w.turn("s", yours);
    w.clock.advance(60_000);
    await w.count(2);
    await w.h.mirror.sync(spec("s"), { lines: [{ line: 3, event: { kind: "message", id: "u", from: "user", text: "Mine", t: new Date(w.clock.time).toISOString() } }] });
    await w.h.mirror.send(spec("s"), { text: "From Claude AI" });
    await w.count(2);
    // A spec that comes to the relay with old messages gives no push for them.
    await w.h.mirror.sync(spec("old"), { lines: [{ line: 1, event: { kind: "message", id: "o", text: "Old", t: "2026-12-01T00:00:00Z" } }], first: true, state: show("old"), turn: working });
    await w.count(2);
  });
});

test("R7.S5: the kind and the mute hold for one phone of two; a chat has its own general text", { skip }, async () => {
  await world(async (w) => {
    const a = await w.phone("aa".repeat(32));
    const b = await w.phone("bb".repeat(32));
    a.phone.send({ type: "settings", needsYou: true, messages: false });
    b.phone.send({ type: "mute", thread: key("s"), on: true });
    await eventually(async () => (await w.h.store.phones.phone(a.phoneId))?.settings.messages === false && (await w.h.store.phones.phone(b.phoneId))?.mutes.length);
    await w.say("s", 2, "Hello");
    await w.count(0);
    await w.turn("s", yours);
    w.clock.advance(60_000);
    const [push] = await w.count(1);
    assert.equal(push.path, `/3/device/${"aa".repeat(32)}`);
    assert.equal((await a.phone.next("row", (f) => f.row.unread === 1)).row.unread, 1, "the row still shows its marks");

    a.phone.send({ type: "settings", needsYou: false, messages: false });
    await eventually(async () => (await w.h.store.phones.phone(a.phoneId))?.settings.needsYou === false);
    await w.h.benches.report({ repoKey: "chat-dc33", scope: { name: "Wiring", kind: "chat", reach: 1 }, open: true, turn: yours, canMessage: true, reason: null });
    await eventually(async () => (await w.h.store.phones.pushes())?.needs["chat:chat-dc33"]);
    w.clock.advance(60_000);
    const pushes = await w.count(2);
    assert.equal(pushes[1].path, `/3/device/${"bb".repeat(32)}`);
    assert.equal(pushes[1].body.aps.alert.body, "A chat needs you.");
  });
});

test("a restart of the relay: no second push, the wait goes on, and the first start after the update gives none for an old need", { skip }, async () => {
  await world(async (w) => {
    await w.phone("aa".repeat(32));
    await w.turn("s", yours);
    w.clock.advance(30_000);
    await w.restart();
    await w.count(0);
    w.clock.advance(29_000);
    await w.count(0);
    w.clock.advance(1_000);
    await w.count(1);
    await w.restart();
    await w.h.mirror.refresh(spec("s"), { state: show("s"), turn: yours });
    w.clock.advance(120_000);
    await w.count(1);
    // The relay before the update wrote no record at all.
    await w.t.close();
    const { state } = w.h.store.client;
    const record = await state.get({ collection: "phone-relay", key: "pushes" });
    assert.ok(record.exists);
    await state.delete({ collection: "phone-relay", key: "pushes", expectedVersion: record.version });
    await w.restart();
    await eventually(async () => (await w.h.store.phones.pushes())?.needs[key("s")]?.done);
    w.clock.advance(120_000);
    await w.count(1);
  });
});

test("R7.S1: a spec that starts to need the user during a restart of the relay gives its notification after a minute", { skip }, async () => {
  await world(async (w) => {
    await w.phone("aa".repeat(32));
    // The first start wrote its record, with no need.
    await eventually(async () => w.h.store.phones.pushes());
    await w.t.close();
    await w.h.mirror.refresh(spec("s"), { state: show("s"), turn: yours });
    await w.restart();
    await eventually(async () => (await w.h.store.phones.pushes())?.needs[key("s")]);
    w.clock.advance(59_000);
    await w.count(0);
    w.clock.advance(1_000);
    await w.count(1);
  });
});

test("a spec folder that comes back gives no second push, also after a restart; a new spec with the slug gives its own", { skip }, async () => {
  await world(async (w) => {
    await w.phone("aa".repeat(32));
    await w.say("s", 2, "Hello");
    await w.count(1);
    w.clock.advance(5 * 60_000);
    await w.turn("s", yours);
    w.clock.advance(60_000);
    await w.count(2);
    const hello = { line: 2, event: { kind: "message", id: "s-2", text: "Hello", t: new Date(START).toISOString() } };
    const comeBack = (over = {}, lines: object[] = [hello]) =>
      w.h.mirror.sync(spec("s"), { lines: [{ line: 1, event: { kind: "status" } }, ...lines] as never, first: true, state: show("s", over), turn: yours });
    for (const restart of [false, true]) {
      await w.h.mirror.gone(spec("s"));
      await sleep(50);
      if (restart) await w.restart();
      w.clock.advance(60_000);
      await comeBack();
      await sleep(50);
      w.clock.advance(120_000);
      await w.count(2);
    }
    await w.h.mirror.gone(spec("s"));
    await comeBack({ createdAt: "2026-12-20T00:00:00Z" }, []);
    await eventually(async () => (await w.h.store.phones.pushes())?.needs[key("s")]?.done === false);
    w.clock.advance(60_000);
    await w.count(3);
    // The spec no longer needs the user when it comes back: its next need is a new one.
    await w.h.mirror.gone(spec("s"));
    await w.h.mirror.sync(spec("s"), { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show("s", { createdAt: "2026-12-20T00:00:00Z" }), turn: working });
    await eventually(async () => !(key("s") in ((await w.h.store.phones.pushes())?.needs ?? {})));
    await w.h.mirror.refresh(spec("s"), { state: show("s", { createdAt: "2026-12-20T00:00:00Z" }), turn: yours as never });
    await eventually(async () => key("s") in ((await w.h.store.phones.pushes())?.needs ?? {}));
    w.clock.advance(60_000);
    await w.count(4);
  });
});

test("R11.S2: the test notification, a dead token, an error of Apple, and one more try", { skip }, async () => {
  await world(async (w) => {
    const { phone, secret, phoneId } = await w.phone("aa".repeat(32));
    const tested = async () => {
      phone.send(fixture("push-test"));
      return phone.next("push-tested");
    };
    assert.deepEqual(await tested(), { ...fixture("push-tested"), id: fixture("push-test").id });
    const [push] = await w.count(1);
    assert.deepEqual([push.body.kind, push.body.aps.alert.body], ["test", "This is a test."]);
    const notice = await (await fetch(`${w.t.base}/phone/notice/${push.body.id}`, { headers: bearer(secret) })).json();
    assert.deepEqual(notice, { thread: null, kind: "test", title: "Spec Studio", body: "This is a test." });

    let calls = 0;
    w.apple.state.answer = () => (++calls === 1 ? { status: 503, reason: "ServiceUnavailable" } : { status: 200 });
    assert.equal((await tested()).ok, true, "the second try passed");
    // Apple can have the first one already: with one collapse ID, the iPhone shows the two as one.
    const [one, first, second] = w.apple.pushes.map((p) => p.headers["apns-collapse-id"]);
    assert.ok(first);
    assert.equal(first, second);
    assert.notEqual(one, first, "another notification has another ID");
    w.apple.state.answer = () => ({ status: 400, reason: "TopicDisallowed" });
    assert.equal((await tested()).text, "Apple refused the notification: TopicDisallowed.");
    assert.notEqual((await w.h.store.phones.phone(phoneId))?.push, null);
    w.apple.state.answer = () => ({ status: 410, reason: "Unregistered" });
    assert.match((await tested()).text, /does not accept the device token/);
    const kept = await w.h.store.phones.phone(phoneId);
    assert.equal(kept?.push, null, "the token is gone, and the pairing stays");
    const sent = w.apple.pushes.length;
    assert.match((await tested()).text, /no device token/);
    await w.count(sent);
  });
});

test("R1.S3: a removed phone gets no push; a phone that pairs again gets each push one time", { skip }, async () => {
  await world(async (w) => {
    const old = await w.phone("aa".repeat(32));
    const again = await w.phone("aa".repeat(32));
    await eventually(async () => (await w.h.store.phones.phone(old.phoneId))?.push === null);
    await w.say("s", 2, "One");
    await w.count(1);
    await w.turn("s", working);
    w.clock.advance(5 * 60_000);
    await w.turn("s", yours);
    await fetch(`${w.t.base}/agent/phones/${again.phoneId}`, { method: "DELETE", headers: bearer(AGENT_SECRET) });
    await again.phone.next("unpaired");
    w.clock.advance(60_000);
    await w.say("s", 3, "Two");
    await w.count(1);
  });
});

test("R8.S1, R8.S2: the summary for the widget", { skip }, async () => {
  await world(async (w) => {
    const { secret } = await w.phone("aa".repeat(32));
    const summary = async () => (await fetch(`${w.t.base}/phone/summary`, { headers: bearer(secret) })).json();
    const none = await summary();
    assert.deepEqual(Object.keys(none).sort(), Object.keys(fixture("http-summary")).sort());
    assert.deepEqual([none.needsYou, none.top, none.mac.online], [0, null, false]);
    await w.turn("s", { ...yours, since: "2026-12-20T11:00:00Z" }, { statusNote: "Review the plan." });
    await w.h.mirror.sync(spec("first"), { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show("first"), turn: { ...yours, since: "2026-12-20T10:00:00Z" } });
    await eventually(async () => (await summary()).needsYou === 2);
    const two = await summary();
    assert.equal(two.top.slug, "first");
    assert.deepEqual(Object.keys(two.top).sort(), Object.keys(fixture("http-summary").top).sort());
    assert.equal((await fetch(`${w.t.base}/phone/summary`)).status, 401);
    assert.equal((await fetch(`${w.t.base}/phone/summary`, { headers: bearer(AGENT_SECRET) })).status, 401);
  });
});
