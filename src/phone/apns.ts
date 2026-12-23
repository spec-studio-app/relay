// The Apple Push Notification service over HTTP/2, with a .p8 key and an ES256
// token. No dependency: Node's http2 and crypto do the work. Nothing here logs
// a device token or the key.
import { connect } from "node:http2";
import { createPrivateKey, randomUUID, sign, type KeyObject } from "node:crypto";
import type { ApnsSettings } from "../config.js";

export type ApnsEnvironment = "development" | "production";

export const APNS_HOSTS: Record<ApnsEnvironment, string> = {
  development: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

/** Apple wants a token that is 20 to 60 minutes old at most. */
const TOKEN_MS = 50 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const RETRY_MS = 1_000;

/** `gone`: Apple says that the device token is dead. A status of 0 means no answer. */
export type ApnsResult = { ok: true } | { ok: false; gone: boolean; status: number; reason: string };

export interface ApnsSend {
  collapseId?: string;
  /** An update with no sound: iOS can hold it back to save power. */
  quiet?: boolean;
  /** No alert: iOS wakes the app, which removes its notification. */
  background?: boolean;
}

export interface ApnsOptions {
  settings: ApnsSettings;
  /** The APNs hosts. The tests give a local server. */
  hosts?: Record<ApnsEnvironment, string>;
  now?: () => number;
  retryMs?: number;
}

export class ApnsClient {
  private readonly key: KeyObject;
  private token = { at: 0, value: "" };

  constructor(private readonly o: ApnsOptions) {
    this.key = createPrivateKey(o.settings.key);
  }

  private bearer(): string {
    const now = (this.o.now ?? Date.now)();
    if (this.token.value && now - this.token.at < TOKEN_MS) return this.token.value;
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const text = `${part({ alg: "ES256", kid: this.o.settings.keyId })}.${part({ iss: this.o.settings.teamId, iat: Math.floor(now / 1000) })}`;
    const signature = sign("sha256", Buffer.from(text), { key: this.key, dsaEncoding: "ieee-p1363" });
    this.token = { at: now, value: `${text}.${signature.toString("base64url")}` };
    return this.token.value;
  }

  /**
   * Send one push. It tries a second time after no answer, an error of Apple's server, or an old token.
   * A push with the collapse ID of an earlier one takes its place on the iPhone.
   */
  async send(device: { token: string; environment: ApnsEnvironment }, payload: object, options: ApnsSend = {}): Promise<ApnsResult> {
    // With no answer, Apple can have the first alert: one collapse ID lets the iPhone show the two as one.
    const headers = {
      "apns-push-type": options.background ? "background" : "alert",
      // Apple refuses a background push with the priority 10.
      "apns-priority": options.background || options.quiet ? "5" : "10",
      ...(options.background ? {} : { "apns-collapse-id": options.collapseId ?? randomUUID() }),
    };
    const first = await this.post(device, payload, headers);
    if (first.ok) return first;
    const expired = first.reason === "ExpiredProviderToken";
    if (first.status !== 0 && first.status < 500 && !expired) return first;
    if (expired) this.token = { at: 0, value: "" };
    await new Promise((resolve) => setTimeout(resolve, this.o.retryMs ?? RETRY_MS));
    return this.post(device, payload, headers);
  }

  private post(device: { token: string; environment: ApnsEnvironment }, payload: object, headers: Record<string, string>): Promise<ApnsResult> {
    return new Promise((resolve) => {
      const session = connect((this.o.hosts ?? APNS_HOSTS)[device.environment]);
      let status = 0;
      let body = "";
      const end = (status: number, reason: string) => {
        session.destroy();
        const gone = status === 410 || reason === "BadDeviceToken" || reason === "Unregistered";
        resolve(status === 200 ? { ok: true } : { ok: false, gone, status, reason });
      };
      session.on("error", () => end(0, "NoConnection"));
      const req = session.request({
        ":method": "POST",
        ":path": `/3/device/${device.token}`,
        authorization: `bearer ${this.bearer()}`,
        "apns-topic": this.o.settings.topic,
        ...headers,
        "content-type": "application/json",
      });
      req.setTimeout(REQUEST_TIMEOUT_MS, () => end(0, "Timeout"));
      req.on("response", (headers) => (status = Number(headers[":status"] ?? 0)));
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("error", () => end(0, "NoConnection"));
      req.on("end", () => {
        let reason = "";
        try {
          reason = String((JSON.parse(body) as { reason?: unknown }).reason ?? "");
        } catch {
          // An empty body is a success.
        }
        // Only a plain word goes into a log or a text.
        end(status, /^\w{1,60}$/.test(reason) ? reason : "");
      });
      req.end(JSON.stringify(payload));
    });
  }
}
