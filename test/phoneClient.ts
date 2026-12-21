// A fake iPhone for the tests: it pairs over HTTP and speaks the phone wire.
import { WebSocket } from "ws";
import { readFileSync } from "node:fs";
import { AGENT_SECRET, sleep } from "./helpers.js";

export type Frame = Record<string, any>;

/** An example frame of docs/phone-wire.md. */
export function fixture(name: string): any {
  return JSON.parse(readFileSync(new URL(`../../test/fixtures/phone/${name}.json`, import.meta.url), "utf8"));
}

export const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

export async function newCode(base: string, secret = AGENT_SECRET): Promise<Frame> {
  const res = await fetch(`${base}/agent/phones/code`, { method: "POST", headers: bearer(secret) });
  if (res.status !== 200) throw new Error(`code: ${res.status}`);
  return res.json();
}

export function pairWith(base: string, code: string, name = "iPhone", ip?: string): Promise<Response> {
  return fetch(`${base}/phone/pair`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(ip ? { "x-forwarded-for": ip } : {}) },
    body: JSON.stringify({ code, name }),
  });
}

/** Pair a new phone with a new code of the Mac. */
export async function pairPhone(base: string, name = "iPhone"): Promise<{ secret: string; phoneId: string; relayVersion: string }> {
  const res = await pairWith(base, (await newCode(base)).code, name);
  if (res.status !== 200) throw new Error(`pair: ${res.status}`);
  return res.json();
}

export interface FakePhone {
  ws: WebSocket;
  frames: Frame[];
  send(frame: Frame): void;
  /** The next frame of this type that passes the check. It leaves the list. */
  next(type: string, check?: (f: Frame) => boolean, ms?: number): Promise<Frame>;
  closed: Promise<{ code: number; reason: string }>;
  close(): Promise<void>;
}

/** Open /phone and send a hello (none with null). */
export async function connectPhone(base: string, secret: string, hello: Frame | null = fixture("hello")): Promise<FakePhone> {
  const ws = new WebSocket(base.replace(/^http/, "ws") + "/phone", { headers: { Authorization: `Bearer ${secret}` } });
  const phone: FakePhone = {
    ws,
    frames: [],
    send: (frame) => ws.send(JSON.stringify(frame)),
    async next(type, check = () => true, ms = 5_000) {
      const end = Date.now() + ms;
      for (;;) {
        const index = phone.frames.findIndex((f) => f.type === type && check(f));
        if (index >= 0) return phone.frames.splice(index, 1)[0];
        if (Date.now() > end) throw new Error(`No ${type} frame in time. The frames: ${phone.frames.map((f) => f.type).join(", ")}`);
        await sleep(5);
      }
    },
    closed: new Promise((resolve) => ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() }))),
    async close() {
      if (ws.readyState !== WebSocket.CLOSED) ws.close();
      await phone.closed;
    },
  };
  ws.on("message", (data) => phone.frames.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("unexpected-response", (_req, res) => reject(Object.assign(new Error("rejected"), { status: res.statusCode })));
    ws.once("error", reject);
  });
  if (hello) phone.send(hello);
  return phone;
}

/** The HTTP status of a refused upgrade on this path. */
export function upgradeStatus(base: string, path: string, secret?: string): Promise<number> {
  const ws = new WebSocket(base.replace(/^http/, "ws") + path, { headers: secret ? { Authorization: `Bearer ${secret}` } : {} });
  return new Promise((resolve, reject) => {
    ws.once("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.once("open", () => {
      ws.close();
      reject(new Error("The relay accepted the connection."));
    });
    ws.once("error", () => {});
  });
}
