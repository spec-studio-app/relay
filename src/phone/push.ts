// The notifications of the iPhones (R7). A spec or a chat that starts to need
// the user gives one notification after one minute, when it still needs him.
// A message of a session gives one at once. The payload has no content: the
// app gets the text with the notice ID (docs/phone-wire.md).
//
// What went out is in the store, so a restart of the relay repeats nothing.
import { randomUUID } from "node:crypto";
import type { Logger } from "../log.js";
import { NOTICES_KEEP, groupOf, noticeBody, type Notice, type PhoneState } from "../rules/phoneRules.js";
import type { ThreadMessage } from "../rules/threadRules.js";
import type { PhoneStore, PushRecord } from "../store/types.js";
import type { ApnsClient } from "./apns.js";
import type { Board, ThreadChange } from "./board.js";
import { NO_PUSHES_TEXT, type PhonePushes } from "./hub.js";

/** How long a spec must need the user before its notification. */
export const NEED_WAIT_MS = 60_000;
/** A thread that starts with old messages: only a message of the last minutes is news. */
const NEW_MESSAGE_MS = 10 * 60_000;
const MESSAGE_START = 200;
const RETRY_MS = 30_000;
/** The record of a message notification stays this long. Only the minute before a need matters. */
const MESSAGE_KEEP_MS = 60 * 60_000;

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
  clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

/** The payload of a notification: exactly these keys, and only a general text. */
export function pushPayload(id: string, kind: Notice["kind"], thread: string | null): object {
  const body =
    kind === "test" ? "This is a test." : kind === "message" ? "A session sent a message." : thread?.startsWith("chat:") ? "A chat needs you." : "A spec needs you.";
  return { aps: { alert: { body }, sound: "default", "mutable-content": 1 }, id, kind };
}

export interface PushesOptions {
  store: PhoneStore;
  board: Board;
  apns: Pick<ApnsClient, "send">;
  log: Logger;
  clock?: Clock;
}

export class Pushes implements PhonePushes {
  readonly enabled = true;
  private readonly clock: Clock;
  private record: PushRecord = { needs: {}, messages: {} };
  private readonly timers = new Map<string, unknown>();
  private started = false;
  private closed = false;
  /** The changes from before the start. */
  private early: ThreadChange[] = [];
  private saves: Promise<void> = Promise.resolve();
  private startTimer: unknown = null;

  constructor(private readonly o: PushesOptions) {
    this.clock = o.clock ?? systemClock;
    o.board.listen({
      loaded: () => void this.start(),
      thread: (change) => {
        if (this.started) this.changed(change);
        else if (change.messages.length > 0) this.early.push(change);
      },
      all: () => {
        if (this.started) for (const thread of o.board.threads()) this.need(thread);
      },
    });
  }

  close(): void {
    this.closed = true;
    for (const timer of [...this.timers.values(), this.startTimer]) if (timer) this.clock.clearTimeout(timer);
    this.timers.clear();
  }

  /** Read what went out before the restart, and go on with each wait. */
  private async start(): Promise<void> {
    let record: PushRecord | null;
    try {
      record = await this.o.store.pushes();
    } catch {
      this.o.log({ event: "phone_pushes_load_failed" });
      if (!this.closed) this.startTimer = this.clock.setTimeout(() => void this.start(), RETRY_MS);
      return;
    }
    if (this.closed) return;
    this.record = { needs: { ...record?.needs }, messages: { ...record?.messages } };
    for (const thread of new Set([...Object.keys(this.record.needs), ...this.o.board.threads()])) {
      const known = this.record.needs[thread];
      if (known?.dropped && !this.o.board.get(thread)) continue;
      if (!this.needsYou(thread)) delete this.record.needs[thread];
      else if (!known) {
        // No record at all: the first start of the notifications. What needed the user before it gives none.
        // A record with no such need: the need started while the relay did not listen, and its minute starts now.
        if (record) this.need(thread);
        else this.record.needs[thread] = { at: this.clock.now(), done: true };
      }
      else if (!known.done) this.wait(thread, known.at + NEED_WAIT_MS - this.clock.now());
    }
    this.started = true;
    this.save().catch(() => undefined);
    for (const change of this.early.splice(0)) this.changed(change);
  }

  private needsYou(thread: string): boolean {
    const entry = this.o.board.get(thread);
    return this.o.board.isShown(entry) && groupOf(entry.facts.turn) === "needsYou";
  }

  private changed(change: ThreadChange): void {
    const news = change.messages.filter((m) => m.from === "session" && (!change.made || this.clock.now() - Date.parse(m.at) <= NEW_MESSAGE_MS));
    if (news.length > 0) void this.message(change, news[news.length - 1]).catch(() => this.o.log({ event: "phone_push_failed", reason: "store" }));
    const known = this.record.needs[change.thread];
    // The folder of a spec can come back: the user then knows this need already.
    if (change.dropped && known?.done) {
      known.dropped = true;
      this.save().catch(() => undefined);
      return;
    }
    // The need of the old spec with this slug says nothing about the new one.
    if (change.again) this.forget(change.thread);
    this.need(change.thread);
  }

  // ---- a need ----

  private need(thread: string): void {
    const known = this.record.needs[thread];
    if (this.needsYou(thread)) {
      if (known) {
        if (!known.dropped) return;
        delete known.dropped;
        this.save().catch(() => undefined);
        return;
      }
      this.record.needs[thread] = { at: this.clock.now(), done: false };
      this.wait(thread, NEED_WAIT_MS);
    } else {
      if (!known) return;
      this.forget(thread);
    }
    this.save().catch(() => undefined);
  }

  private forget(thread: string): void {
    delete this.record.needs[thread];
    this.clock.clearTimeout(this.timers.get(thread));
    this.timers.delete(thread);
  }

  private wait(thread: string, ms: number): void {
    this.timers.set(
      thread,
      this.clock.setTimeout(() => {
        this.timers.delete(thread);
        void this.fire(thread).catch(() => this.o.log({ event: "phone_push_failed", reason: "store" }));
      }, Math.max(ms, 0)),
    );
  }

  private async fire(thread: string): Promise<void> {
    const known = this.record.needs[thread];
    const entry = this.o.board.get(thread);
    if (!known || known.done || !entry || !this.needsYou(thread)) return;
    // The store has it first: a restart must not send it again.
    known.done = true;
    try {
      await this.save();
    } catch {
      known.done = false;
      if (!this.closed && this.record.needs[thread] === known) this.wait(thread, RETRY_MS);
      return;
    }
    const notice = { thread, kind: "needs-you" as const, title: entry.facts.title, body: noticeBody(entry.facts) };
    await this.toEach((phone) => {
      // The message of the same event told him already.
      const told = this.record.messages[`${phone.id} ${thread}`];
      return phone.settings.needsYou && !phone.mutes.includes(thread) && !(told !== undefined && told >= known.at - NEED_WAIT_MS);
    }, notice);
  }

  // ---- a message ----

  private async message(change: ThreadChange, message: ThreadMessage): Promise<void> {
    const { thread, entry, shipped } = change;
    if (!entry || !(this.o.board.isShown(entry) || shipped)) return;
    const wants = (phone: PhoneState) => phone.push !== null && phone.settings.messages && !phone.mutes.includes(thread);
    const phones = [...this.o.board.phones.values()].filter(wants).map((phone) => phone.id);
    if (phones.length === 0) return;
    const now = this.clock.now();
    for (const [key, at] of Object.entries(this.record.messages)) if (now - at > MESSAGE_KEEP_MS) delete this.record.messages[key];
    for (const id of phones) this.record.messages[`${id} ${thread}`] = now;
    // A lost record can only give one more notification for the need of the same event.
    await this.save().catch(() => undefined);
    const text = message.text.replace(/\s+/g, " ").trim();
    const body = text.length > MESSAGE_START ? `${text.slice(0, MESSAGE_START).trimEnd()}…` : text || (message.attachments?.[0]?.filename ?? "");
    await this.toEach((phone) => phones.includes(phone.id), { thread, kind: "message", title: entry.facts.title, body });
  }

  // ---- the send ----

  private async toEach(wants: (phone: PhoneState) => boolean, notice: Omit<Notice, "id" | "at">): Promise<void> {
    const phones = [...this.o.board.phones.values()].filter((phone) => phone.push && wants(phone));
    await Promise.all(phones.map((phone) => this.deliver(phone.id, notice).catch(() => this.o.log({ event: "phone_push_failed", reason: "store" }))));
  }

  /** Keep the notice for this phone, and send its push. Null: Apple took it. Else the reason. */
  private async deliver(phoneId: string, content: Omit<Notice, "id" | "at">): Promise<string | null> {
    const notice: Notice = { ...content, id: randomUUID(), at: new Date(this.clock.now()).toISOString() };
    // The phone comes back as the store has it now: a removed phone gets nothing.
    const phone = await this.o.store.update(phoneId, (p) => {
      if (!p.push) return false;
      p.notices = [...p.notices, notice].slice(-NOTICES_KEEP);
      return true;
    });
    if (!phone?.push) return "The app gave no device token. Allow notifications for the app in Settings.";
    const { token } = phone.push;
    const result = await this.o.apns.send(phone.push, pushPayload(notice.id, notice.kind, notice.thread));
    if (result.ok) {
      this.o.log({ event: "phone_push_sent", kind: notice.kind });
      return null;
    }
    this.o.log({ event: "phone_push_failed", kind: notice.kind, status: result.status, reason: result.reason });
    if (result.gone) {
      await this.o.store.update(phoneId, (p) => {
        if (p.push?.token !== token) return false;
        p.push = null;
        return true;
      });
      return "Apple does not accept the device token. Open the app again.";
    }
    if (result.status === 0) return "The relay cannot reach Apple's push service.";
    return `Apple refused the notification: ${result.reason || result.status}.`;
  }

  test(phoneId: string): Promise<string | null> {
    return this.deliver(phoneId, { thread: null, kind: "test", title: "Spec Studio", body: "This is a test." });
  }

  /** Write the record. The writes go in order, and each has the newest record. */
  private save(): Promise<void> {
    const save = this.saves.then(() => this.o.store.setPushes(structuredClone(this.record)));
    this.saves = save.catch(() => this.o.log({ event: "phone_pushes_save_failed" }));
    return save;
  }
}

/** A relay with no APNs key. */
export const NO_PUSHES: PhonePushes = { enabled: false, test: async () => NO_PUSHES_TEXT };
