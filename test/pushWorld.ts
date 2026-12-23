// A relay with a clock of the test and a local HTTP/2 server in place of
// Apple's, for the tests of the notifications.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer, type Http2Server } from "node:http2";
import type { AddressInfo } from "node:net";
import { ApnsClient } from "../src/phone/apns.js";
import type { Clock } from "../src/phone/push.js";
import { specAddress } from "../src/store/address.js";
import { AGENT_SECRET, connectAgent, sleep } from "./helpers.js";
import { eventually, harness, type Harness } from "./storeHarness.js";
import { bearer, connectPhone, pairPhone, type FakePhone } from "./phoneClient.js";

export const REPO = "/Users/me/code/app";
export const START = Date.parse("2026-12-20T12:00:00Z");
export const keyPair = generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = keyPair.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
export const settings = { key: pem, keyId: "KEYID12345", teamId: "TEAMID1234", topic: "io.loomis.specstudio" };

export const spec = (slug: string) => specAddress(REPO, slug);
export const key = (slug: string) => `spec:${spec(slug).repoKey}:${slug}`;
export const show = (slug: string, over = {}) => ({ slug, title: `PRIVATE-TITLE ${slug}`, stage: "build", status: "working", createdAt: "2026-12-01T00:00:00Z", ...over });
export const working = { turn: "working", needsYou: false };
export const yours = { turn: "yours", needsYou: true };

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

export interface Push {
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
export interface World {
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
  /** Connect the Mac. Each call sends its frames and waits until the relay took them. */
  mac(): Promise<Mac>;
  /** The title and the text that the phone gets for a push. */
  text(push: Push, secret: string): Promise<{ thread: string | null; kind: string; title: string; body: string }>;
  /** Wait for this many pushes with a sound, and then see that no more come. */
  count(n: number): Promise<Push[]>;
  /** The same for each push, also the quiet ones and the ones that clear. */
  all(n: number): Promise<Push[]>;
}

export interface Mac {
  report(over?: object): Promise<void>;
  seen(slug: string, at?: number): Promise<void>;
  /** The user archives these repos. */
  archive(repos: string[]): Promise<void>;
  close(): Promise<void>;
}

export const MINUTE = 60_000;
export const silent = (push: Push) => push.body.aps.sound === undefined && push.body.aps["interruption-level"] === "passive";

export async function world(fn: (w: World) => Promise<void>): Promise<void> {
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
    async mac() {
      const agent = await connectAgent(w.t.base, AGENT_SECRET, { type: "hello", version: 3, wires: [3], agentVersion: "0.20.0", repos: [REPO] });
      assert.equal((await agent.next("welcome")).presence, true);
      const taken = async (frame: Record<string, unknown>) => {
        agent.send(frame);
        agent.send({ type: "barrier" });
        assert.equal((await agent.next("error")).frame, "barrier");
      };
      return {
        report: (over = {}) => taken({ type: "presence", idleMs: 0, locked: false, asleep: false, awayAfterMs: 5 * MINUTE, ...over }),
        seen: (slug, at = clock.time) => taken({ type: "seen", spec: { repoKey: spec(slug).repoKey, slug }, at: new Date(at).toISOString() }),
        archive: (repos) => taken({ type: "benches", benches: [], archivedRepos: repos }),
        close: async () => void (await agent.close()),
      };
    },
    async text(push, secret) {
      return (await fetch(`${w.t.base}/phone/notice/${push.body.id}`, { headers: bearer(secret) })).json() as never;
    },
    async count(n) {
      const loud = () => apple.pushes.filter((p) => p.body.aps.sound);
      await eventually(async () => loud().length >= n);
      await sleep(150);
      assert.equal(loud().length, n);
      return loud();
    },
    async all(n) {
      await eventually(async () => apple.pushes.length >= n);
      await sleep(150);
      assert.equal(apple.pushes.length, n);
      return [...apple.pushes];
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
