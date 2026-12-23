// The notifications of the iPhones. A phone shows one notification at most: it
// holds each spec and chat that needs the user, and each one with a message
// that they did not see. A row goes into it one minute after its event, when the
// user is away from the Mac (src/rules/pushRules.ts), and leaves it when the
// user sees the row on the Mac or on the phone. The payload has no content: the
// app gets the text with the notice ID (docs/phone-wire.md).
//
// What went out is in the store, so a restart of the relay repeats nothing.
import { randomUUID } from "node:crypto";
import type { Logger } from "../log.js";
import { NOTICES_KEEP, groupOf, noticeBody, type Notice, type PhoneState } from "../rules/phoneRules.js";
import { NEED_WAIT_MS, awayAt, generalText, groupText, presenceOf, type GroupRow, type Presence, type PresenceReport } from "../rules/pushRules.js";
import type { PhoneStore, PushNeed, PushNews, PushRecord } from "../store/types.js";
import type { ApnsClient, ApnsSend } from "./apns.js";
import type { Board, Entry, ThreadChange } from "./board.js";
import { NO_PUSHES_TEXT, type PhonePushes } from "./hub.js";

/** A thread that starts with old messages: only a message of the last minutes is news. */
const NEW_MESSAGE_MS = 10 * 60_000;
const MESSAGE_START = 200;
const RETRY_MS = 30_000;
/** Nobody can open a spec that is gone: its unseen message stays for a day. */
const GONE_KEEP_MS = 24 * 60 * 60_000;
/** Each push of the rows has this ID, so that the iPhone shows one notification. */
export const ROWS_COLLAPSE_ID = "rows";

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

type PushKind = Notice["kind"];

/** The payload of a notification: exactly these keys, and only a general text. A quiet one makes no sound and lights no screen. */
export function pushPayload(id: string, kind: PushKind, text: string, quiet = false): object {
  const how = quiet ? { "interruption-level": "passive" } : { sound: "default" };
  return { aps: { alert: { body: text }, ...how, "mutable-content": 1 }, id, kind };
}

/** The payload that removes the notification with this ID from the iPhone. */
export function clearPayload(id: string): object {
  return { aps: { "content-available": 1 }, id, kind: "clear" };
}

function sameRows(a: GroupRow[], b: GroupRow[]): boolean {
  const key = (rows: GroupRow[]) => JSON.stringify(rows.map((row) => [row.thread, row.kind]));
  return key(a) === key(b);
}

/** The session sent the message and then needed the user: the message can have waited its minute before the need came. */
function sameEvent(need: PushNeed | undefined, item: PushNews): boolean {
  return !need || item.cameAt >= need.at - 2 * NEED_WAIT_MS;
}

/** What is new in a thread now. `told`: its need came with a message that went out already. */
interface Due {
  need: boolean;
  news: boolean;
  told: boolean;
}

export interface PushesOptions {
  store: PhoneStore;
  board: Board;
  apns: Pick<ApnsClient, "send">;
  log: Logger;
  clock?: Clock;
}

type OpenRecord = PushRecord & Required<Pick<PushRecord, "news" | "out">>;

export class Pushes implements PhonePushes {
  readonly enabled = true;
  private readonly clock: Clock;
  private record: OpenRecord = { needs: {}, news: {}, out: {} };
  private presenceNow: Presence | null = null;
  /** When the user last looked at each thread on the Mac, by the Mac's clock. */
  private readonly looked = new Map<string, number>();
  private timer: unknown = null;
  private startTimer: unknown = null;
  private started = false;
  private closed = false;
  /** The changes from before the start. */
  private early: ThreadChange[] = [];
  private earlyOpened = new Set<string>();
  /** The folder of these specs came back (a git checkout): their rows go back into the notification with no sound. */
  private readonly returned = new Set<string>();
  private saves: Promise<void> = Promise.resolve();
  /** The rounds go one after the other: two of them never send for the same row. */
  private rounds: Promise<void> = Promise.resolve();
  private roundWaits = false;

  constructor(private readonly o: PushesOptions) {
    this.clock = o.clock ?? systemClock;
    o.board.listen({
      loaded: () => void this.start(),
      thread: (change) => {
        if (this.started) this.changed(change);
        else if (change.messages.length > 0) this.early.push(change);
      },
      all: () => {
        if (!this.started) return;
        for (const thread of o.board.threads()) this.need(thread);
        this.dropHiddenNews();
        this.keep();
      },
      // A mute or a setting can take a row out of the notification.
      phone: () => this.round(),
      phoneGone: (id) => {
        if (!this.record.out[id]) return;
        delete this.record.out[id];
        this.keep();
      },
    });
  }

  close(): void {
    this.closed = true;
    for (const timer of [this.timer, this.startTimer]) if (timer) this.clock.clearTimeout(timer);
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
    const now = this.clock.now();
    const awayAfterMs = this.record.awayAfterMs ?? record?.awayAfterMs;
    this.record = { needs: { ...record?.needs }, news: { ...record?.news }, out: { ...record?.out }, ...(awayAfterMs ? { awayAfterMs } : {}) };
    // The Mac reported before the restart: wait for its next report before the user counts as away.
    if (awayAfterMs) this.presenceNow ??= { lastInputAt: now, reportedAt: now, gone: false, awayAfterMs };
    for (const thread of new Set([...Object.keys(this.record.needs), ...this.o.board.threads()])) {
      const known = this.record.needs[thread];
      if (known?.dropped && !this.o.board.get(thread)) continue;
      // No record at all: the first start of the notifications. What needed the user before it gives none.
      // A record with no such need: the need started while the relay did not listen, and its minute starts now.
      if (!known && !record && this.needsYou(thread)) this.record.needs[thread] = { at: now, done: true };
      else this.need(thread);
    }
    this.dropHiddenNews();
    this.started = true;
    for (const change of this.early.splice(0)) this.changed(change);
    // What the user saw while the relay started.
    for (const thread of this.looked.keys()) this.see(thread);
    for (const thread of this.earlyOpened) this.opened(thread);
    this.earlyOpened.clear();
    this.keep();
  }

  // ---- what the Mac and the phones tell ----

  /** The Mac reported if the user is there. */
  presence(report: PresenceReport): void {
    this.presenceNow = presenceOf(report, this.clock.now());
    if (this.record.awayAfterMs !== report.awayAfterMs) {
      this.record.awayAfterMs = report.awayAfterMs;
      if (this.started) this.save().catch(() => undefined);
    }
    this.round();
  }

  /** The user looked at the thread on the Mac, at this time of the Mac's clock. */
  seen(thread: string, at: number): void {
    if (at <= (this.looked.get(thread) ?? 0)) return;
    this.looked.set(thread, at);
    if (this.started && this.see(thread)) this.keep();
  }

  /** The user has the thread on the screen of a phone: they know what it says now. */
  opened(thread: string): void {
    if (!this.started) {
      this.earlyOpened.add(thread);
      return;
    }
    const known = this.record.needs[thread];
    const news = this.record.news[thread];
    if (!news && (!known || known.seen !== undefined)) return;
    if (known) known.seen = Math.max(this.since(thread), known.seen ?? 0);
    delete this.record.news[thread];
    this.keep();
  }

  /** The notice that this phone shows now, or null. Undefined: the relay does not know it yet. */
  noticeId(phoneId: string): string | null | undefined {
    return this.started ? (this.record.out[phoneId]?.id ?? null) : undefined;
  }

  // ---- the events ----

  private needsYou(thread: string): boolean {
    const entry = this.o.board.get(thread);
    return this.o.board.isShown(entry) && groupOf(entry.facts.turn) === "needsYou";
  }

  /** True when the user can know the spec or the chat of this message. A shipped spec leaves the inbox, and its last message still counts. */
  private tellsNews(entry: Entry): boolean {
    return !this.o.board.isArchived(entry.facts) && (entry.facts.shipped || this.o.board.isShown(entry));
  }

  /** Forget each message of a repo that the user archived, or of a row that left the inbox. */
  private dropHiddenNews(): void {
    for (const [thread, item] of Object.entries(this.record.news)) {
      const entry = this.o.board.get(thread);
      if (entry ? !this.tellsNews(entry) : !item.gone) delete this.record.news[thread];
    }
  }

  /** When the need of the thread started, by the Mac's clock. */
  private since(thread: string): number {
    const since = Date.parse(this.o.board.get(thread)?.facts.since ?? "");
    return Number.isFinite(since) ? since : (this.record.needs[thread]?.at ?? 0);
  }

  /** Apply the last look at the Mac. True: something changed. */
  private see(thread: string): boolean {
    const at = this.looked.get(thread);
    if (at === undefined) return false;
    let changed = false;
    const known = this.record.needs[thread];
    if (known && known.seen === undefined && at > this.since(thread)) {
      known.seen = at;
      changed = true;
    }
    if (this.record.news[thread] && at > this.record.news[thread].sentAt) {
      delete this.record.news[thread];
      changed = true;
    }
    return changed;
  }

  private changed(change: ThreadChange): void {
    const { thread } = change;
    this.message(change);
    const known = this.record.needs[thread];
    // The folder of a spec can come back: the user then knows this need already.
    if (change.dropped && known?.done) known.dropped = true;
    else {
      // The need of the old spec with this slug says nothing about the new one.
      if (change.again) delete this.record.needs[thread];
      this.need(thread);
    }
    this.see(thread);
    this.keep();
  }

  private need(thread: string): void {
    const known = this.record.needs[thread];
    if (!this.needsYou(thread)) {
      delete this.record.needs[thread];
      return;
    }
    if (known?.dropped) {
      delete known.dropped;
      if (known.told) this.returned.add(thread);
    }
    // They saw the old need, and the session asks the next thing: that is a new need. Only a time
    // of the Mac app can say so: when the app quits, the row has a time of the relay, which is later.
    if (known && (known.seen === undefined || !(Date.parse(this.o.board.get(thread)?.facts.turnSince ?? "") > known.seen))) return;
    this.record.needs[thread] = { at: this.clock.now(), done: false };
    this.see(thread);
  }

  private message(change: ThreadChange): void {
    const { thread, entry, shipped, messages } = change;
    const old = this.record.news[thread];
    if (!entry) {
      // No one saw the message: it stays when the shipped spec closes, and it comes back with a folder that comes back.
      const gone = change.dropped ? "dropped" : shipped ? "shipped" : null;
      if (old && gone) old.gone = gone;
      else delete this.record.news[thread];
      return;
    }
    if (change.again || !this.tellsNews(entry)) delete this.record.news[thread];
    else if (old?.gone) {
      delete old.gone;
      this.returned.add(thread);
    }
    if (!this.tellsNews(entry)) return;
    const now = this.clock.now();
    for (const message of messages) {
      const sentAt = Date.parse(message.at) || now;
      if (message.from !== "session") {
        // They answered: they know what the session said before. A new `delivery` of an old answer says nothing.
        if (message.from === "user" && this.record.news[thread] && sentAt >= this.record.news[thread].sentAt) delete this.record.news[thread];
        continue;
      }
      if (change.made && now - sentAt > NEW_MESSAGE_MS) continue;
      const text = message.text.replace(/\s+/g, " ").trim();
      const body = text.length > MESSAGE_START ? `${text.slice(0, MESSAGE_START).trimEnd()}…` : text || (message.attachments?.[0]?.filename ?? "");
      const waiting = this.record.news[thread];
      this.record.news[thread] = { at: waiting && !waiting.done ? waiting.at : now, cameAt: now, done: false, ...(waiting?.toldAt ? { toldAt: waiting.toldAt } : {}), sentAt, title: entry.facts.title, body };
    }
  }

  // ---- the rounds ----

  /** Save the record, and see what must go out. */
  private keep(): void {
    this.save().catch(() => undefined);
    this.round();
  }

  private round(): void {
    if (this.roundWaits || !this.started || this.closed) return;
    this.roundWaits = true;
    this.rounds = this.rounds
      .then(() => {
        this.roundWaits = false;
        return this.send();
      })
      .catch(() => this.o.log({ event: "phone_push_failed", reason: "store" }));
  }

  private wake(ms: number): void {
    if (this.timer) this.clock.clearTimeout(this.timer);
    this.timer = Number.isFinite(ms) && !this.closed ? this.clock.setTimeout(() => this.round(), Math.max(ms, 0)) : null;
  }

  /** Take what is due now, and bring the notification of each phone up to date. */
  private async send(): Promise<void> {
    if (this.closed) return;
    const now = this.clock.now();
    const away = awayAt(this.presenceNow);
    const { needs, news } = this.record;
    let next = Infinity;
    for (const [thread, item] of Object.entries(news)) {
      if (!item.gone) continue;
      if (item.at + GONE_KEEP_MS <= now) delete news[thread];
      else next = Math.min(next, item.at + GONE_KEEP_MS);
    }
    const waiting = [
      ...Object.entries(needs).filter(([thread, need]) => !need.done && need.seen === undefined && this.needsYou(thread)),
      ...Object.entries(news).filter(([, item]) => !item.done && item.gone !== "dropped"),
    ];
    const due = new Map<string, Due>();
    for (const [thread, item] of waiting) {
      const at = Math.max(item.at + NEED_WAIT_MS, away);
      if (at <= now) due.set(thread, { need: false, news: false, told: false });
      else next = Math.min(next, at);
    }
    this.wake(next - now);
    /** How to undo each change, when the store does not take it. */
    const undo: Array<() => void> = [];
    for (const [thread, what] of due) {
      const [need, item] = [needs[thread], news[thread]];
      what.told = Boolean(need && !need.done && item?.done && sameEvent(need, item));
      // A need and a message of one row are one notification.
      if (need && !need.done && need.seen === undefined) {
        what.need = need.done = true;
        need.told = true;
        undo.push(() => (need.done = false));
      }
      if (item && !item.done) {
        what.news = item.done = true;
        undo.push(() => (item.done = false));
      }
      if (item && !what.told) {
        const { toldAt } = item;
        item.toldAt = now;
        undo.push(() => (toldAt === undefined ? delete item.toldAt : (item.toldAt = toldAt)));
      }
    }
    if (undo.length > 0) {
      // The store has it first: a restart must not send it again.
      try {
        await this.save();
      } catch {
        for (const back of undo) back();
        this.wake(RETRY_MS);
        return;
      }
    }
    const returned = [...this.returned];
    this.returned.clear();
    const phones = [...this.o.board.phones.values()].filter((phone) => phone.push);
    await Promise.all(phones.map((phone) => this.bring(phone, due, returned).catch(() => this.o.log({ event: "phone_push_failed", reason: "store" }))));
  }

  /** The unseen message of the thread, when a notification told the user of it or of an older one. */
  private toldNews(thread: string): PushNews | null {
    const item = this.record.news[thread];
    return item && item.gone !== "dropped" && (item.done || item.toldAt !== undefined) ? item : null;
  }

  /** The row of the thread for this phone, or null when it does not belong in its notification. */
  private rowFor(phone: PhoneState, thread: string): GroupRow | null {
    if (phone.mutes.includes(thread)) return null;
    const need = this.record.needs[thread];
    if (phone.settings.needsYou && need?.done && need.seen === undefined && this.needsYou(thread)) return { thread, kind: "needs-you" };
    return phone.settings.messages && this.toldNews(thread) ? { thread, kind: "message" } : null;
  }

  /** Bring the notification of one phone up to date. */
  private async bring(phone: PhoneState, due: Map<string, Due>, returned: string[]): Promise<void> {
    const old = this.record.out[phone.id];
    const threads = new Set([...(old?.rows.map((row) => row.thread) ?? []), ...returned, ...due.keys()]);
    const all = [...threads].flatMap((thread) => this.rowFor(phone, thread) ?? []);
    const rows = [...all.filter((row) => row.kind === "needs-you"), ...all.filter((row) => row.kind === "message")];
    const { needsYou, messages } = phone.settings;
    // Only an event of a kind that this phone shows makes a sound.
    const sound = rows.some(({ thread }) => {
      const what = due.get(thread);
      return what && ((what.need && needsYou && !(what.told && messages)) || (what.news && messages));
    });
    if (!sound && sameRows(rows, old?.rows ?? [])) return;
    if (rows.length === 0) {
      delete this.record.out[phone.id];
      // Also with no save: the phone must not keep the notification.
      await this.save().catch(() => undefined);
      await this.push(phone.id, phone.push!, clearPayload(old!.id), "clear", { background: true });
      return;
    }
    const content = this.content(rows, phone);
    const shown = old && phone.notices.find((notice) => notice.id === old.id);
    if (!sound && shown && shown.title === content.title && shown.body === content.body) {
      old.rows = rows;
      return;
    }
    await this.deliver(phone.id, content, generalText(rows), sound ? {} : { quiet: true }, rows);
  }

  private content(rows: GroupRow[], phone: PhoneState): Omit<Notice, "id" | "at"> {
    const title = (row: GroupRow) => this.o.board.get(row.thread)?.facts.title ?? this.record.news[row.thread]?.title ?? "";
    if (rows.length > 1) return { thread: null, kind: "group", ...groupText(rows.map((row) => ({ ...row, title: title(row) }))) };
    const [row] = rows;
    const news = phone.settings.messages ? this.toldNews(row.thread) : null;
    // A message that came with the need says more than the state of the row. An older one says nothing about the need.
    const withNeed = news && sameEvent(this.record.needs[row.thread], news);
    const body = news && (row.kind === "message" || withNeed) ? news.body : noticeBody(this.o.board.get(row.thread)!.facts);
    return { thread: row.thread, kind: row.kind, title: title(row), body };
  }

  // ---- the send ----

  /** Keep the notice for this phone, and send its push. Null: Apple took it. Else the reason. */
  private async deliver(phoneId: string, content: Omit<Notice, "id" | "at">, text: string, options: ApnsSend = {}, rows?: GroupRow[]): Promise<string | null> {
    const notice: Notice = { ...content, id: randomUUID(), at: new Date(this.clock.now()).toISOString() };
    // The phone comes back as the store has it now: a removed phone gets nothing.
    const phone = await this.o.store.update(phoneId, (p) => {
      if (!p.push) return false;
      p.notices = [...p.notices, notice].slice(-NOTICES_KEEP);
      return true;
    });
    if (!phone?.push) return "The app gave no device token. Allow notifications for the app in Settings.";
    if (rows) {
      this.record.out[phoneId] = { id: notice.id, rows };
      // A lost record can only give one more update of the same notification.
      await this.save().catch(() => undefined);
    }
    return this.push(phoneId, phone.push, pushPayload(notice.id, notice.kind, text, options.quiet), notice.kind, rows ? { ...options, collapseId: ROWS_COLLAPSE_ID } : options);
  }

  private async push(phoneId: string, device: NonNullable<PhoneState["push"]>, payload: object, kind: string, options: ApnsSend): Promise<string | null> {
    const { token } = device;
    const result = await this.o.apns.send(device, payload, options);
    if (result.ok) {
      this.o.log({ event: "phone_push_sent", kind });
      return null;
    }
    this.o.log({ event: "phone_push_failed", kind, status: result.status, reason: result.reason });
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
    return this.deliver(phoneId, { thread: null, kind: "test", title: "Spec Studio", body: "This is a test." }, "This is a test.");
  }

  /** Write the record. The writes go in order, and each has the newest record. */
  private save(): Promise<void> {
    const save = this.saves.then(() => this.o.store.setPushes(structuredClone(this.record)));
    this.saves = save.catch(() => this.o.log({ event: "phone_pushes_save_failed" }));
    return save;
  }
}

/** A relay with no APNs key. */
export const NO_PUSHES: PhonePushes = { enabled: false, test: async () => NO_PUSHES_TEXT, noticeId: () => undefined, opened: () => undefined };
