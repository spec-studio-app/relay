// The hub of the iPhones: the WebSocket path /phone with its own wire version
// (docs/phone-wire.md). It takes many phones, and it never gives a frame to
// the agent hub: a message goes to the Mac through the store, as each other
// message does. What a phone reads moves only its own cursor.
//
// The log has no text, title, secret or token: only events and the names of
// frame types.
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket } from "ws";
import { AgentHub, failureReason } from "../agent.js";
import { NO_BUCKET_TEXT, limitText, safeFilename, type AttachmentOwner, type Attachments } from "../attachments.js";
import type { Logger } from "../log.js";
import { MAX_MUTES, parseThread, readUpTo, type PhoneState, type ThreadRef } from "../rules/phoneRules.js";
import type { SpecDocument } from "../rules/documentRules.js";
import type { ThreadMessage } from "../rules/threadRules.js";
import { FINISHED_TEXT } from "../rules/specRules.js";
import { SendRefused } from "../rules/inboxRules.js";
import type { Attachment, BenchAddress, BenchMessage, Message, SpecAddress } from "../rules/types.js";
import { BenchNotFoundError, SpecClosingError, SpecNotFoundError, StoreRefusedError, StoreUnavailableError } from "../store/errors.js";
import type { PhoneStore, StoreSend } from "../store/types.js";
import { RELAY_VERSION } from "../version.js";
import type { Board, Entry, ThreadChange } from "./board.js";
import { phoneName } from "./routes.js";

export const PHONE_PATH = "/phone";
export const PHONE_WIRES: readonly number[] = [1];
export const UNPAIRED_CLOSE_CODE = 4001;
export const PHONE_INCOMPATIBLE_CLOSE_CODE = 4002;
/** The store does not answer: the app connects again, and sends again what has no answer. */
export const TRY_AGAIN_CLOSE_CODE = 1013;

/** The longest text of one message, as send_message has it. */
export const MAX_TEXT = 20_000;
export const MAX_ATTACHMENTS = 10;
const MAX_FRAME_BYTES = 1024 * 1024;
const NO_THREAD_TEXT = "There is no such thread.";
/** The actions that take a row out of the user's way. */
const PUT_AWAY: ReadonlySet<string> = new Set(["nap", "pause", "archive"]);
/** What the app says when the relay itself fails. */
const failureText = (error: unknown): string => (error instanceof StoreUnavailableError ? error.message : "The relay cannot do this now.");
const NO_FILE_TEXT = "The relay does not have this file.";
/** The text of a test notification on a relay with no APNs key (R7.S7). */
export const NO_PUSHES_TEXT = "This relay sends no notifications. Add an APNs key to the relay.";
const BUCKET_DOWN_TEXT = "The relay cannot reach the bucket now.";
/** How often the relay keeps the time of the Mac's last contact while the Mac is online. */
const MAC_SEEN_MS = 60_000;
/** The limit of the Mac's answer to an action. It is shorter than the 30 seconds of the app, so the app gets the answer. */
export const ACTION_TIMEOUT_MS = 25_000;
/** The longest note of a Pause. */
export const MAX_NOTE = 2000;
/** What the app says in `features` of its hello when it knows the actions of a row. */
const ACTIONS_FEATURE = "actions";

type Frame = Record<string, unknown>;

/** What the hub needs from the notifications (push.ts). */
export interface PhonePushes {
  readonly enabled: boolean;
  /** Send the test notification. Null: Apple took it. Else the reason for the user. */
  test(phoneId: string): Promise<string | null>;
  /** The notice that the phone shows now, or null. Undefined: the relay does not know it. */
  noticeId(phoneId: string): string | null | undefined;
  /** The user saw this thread up to its last message on a phone. An open thread is not enough: it can show its documents. */
  opened(thread: string): void;
}

export interface PhoneHubOptions {
  store: PhoneStore;
  board: Board;
  attachments: Attachments;
  specs: { send(spec: { repoKey: string; slug: string }, input: StoreSend): Promise<{ seq: number; message: Message }> };
  benches: { send(bench: { repoKey: string }, input: StoreSend): Promise<{ seq: number; message: BenchMessage }> };
  agent: Pick<AgentHub, "connected" | "lastSeenAt" | "listen" | "pushMessage" | "pushBenchMessage" | "call">;
  pushes: PhonePushes;
  now: () => Date;
  log: Logger;
  pingIntervalMs: number;
  authTimeoutMs?: number;
  relayVersion?: string;
  actionTimeoutMs?: number;
}

/** One connection of a phone. */
interface Session {
  ws: WebSocket;
  phoneId: string;
  /** True after the inbox went out: from here on, each change goes out too. */
  ready: boolean;
  /** True when the app knows the actions of a row, and the groups Paused and Archived. */
  actions: boolean;
  /** The rows as they went out last, by thread. */
  rows: Map<string, string>;
  /**
   * The thread on the screen. `sent`: the thread frame went out. `wait`: the
   * wait that went out last. `details`: the PRs and the references that went
   * out last. `documents`: the list of a spec, null for a chat. `gone`: the
   * spec left the relay after that.
   */
  open: { thread: string; sent: boolean; wait: string; details: string; documents: SpecDocument[] | null; gone?: boolean } | null;
  /** The frames of one phone apply in order. */
  chain: Promise<void>;
}

export class PhoneHub {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  private readonly sessions = new Set<Session>();
  private readonly macTimer: NodeJS.Timeout;

  constructor(private readonly o: PhoneHubOptions) {
    o.board.listen({
      thread: (change) => this.threadChanged(change),
      all: () => this.allRows(),
      documents: (thread, documents) => this.documentsChanged(thread, documents),
      phoneGone: (id) => this.unpaired(id),
    });
    o.agent.listen({
      mac: () => {
        this.keepMacSeen();
        this.broadcast({ type: "mac", mac: this.mac() });
      },
      archived: (repos) => o.board.setArchived(repos),
    });
    this.macTimer = setInterval(() => {
      if (o.agent.connected) this.keepMacSeen();
    }, MAC_SEEN_MS);
    this.macTimer.unref();
  }

  close(): void {
    clearInterval(this.macTimer);
    this.keepMacSeen();
    for (const s of this.sessions) s.ws.terminate();
    this.wss.close();
  }

  connected(phoneId: string): boolean {
    return [...this.sessions].some((s) => s.phoneId === phoneId && s.ws.readyState === WebSocket.OPEN);
  }

  /** The Mac's connection, and its last contact, also from before a restart of the relay. */
  mac(): { online: boolean; lastSeenAt: string | null } {
    return { online: this.o.agent.connected, lastSeenAt: this.o.agent.lastSeenAt?.toISOString() ?? this.o.board.macSeen };
  }

  /** What the widget shows: how many rows need the user, and the first of them. */
  async summary(phoneId: string): Promise<object> {
    await this.o.board.ready();
    const phone = this.o.board.phones.get(phoneId);
    const rows = phone ? this.o.board.rows(phone).filter((row) => row.group === "needsYou") : [];
    return { at: this.o.now().toISOString(), needsYou: rows.length, top: rows[0] ?? null, mac: this.mac() };
  }

  private keepMacSeen(): void {
    const at = this.o.agent.lastSeenAt;
    if (at) this.o.store.setMacSeen(at).catch(() => this.o.log({ event: "mac_seen_failed" }));
  }

  // ---- the connection ----

  /** Handle an HTTP upgrade. Returns false when the path is not the phone path. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if ((req.url ?? "").split("?")[0] !== PHONE_PATH) return false;
    // As in the agent hub: a reset during the secret check must not crash the relay.
    const onError = () => void socket.destroy();
    socket.on("error", onError);
    const refuse = (status: string) => {
      this.o.log({ event: "phone_rejected", status: Number(status.slice(0, 3)) });
      if (socket.destroyed) return;
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const hash = AgentHub.secretHash(req.headers.authorization);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new StoreUnavailableError()), this.o.authTimeoutMs ?? 10_000);
    });
    Promise.race([hash ? this.o.store.phoneOf(hash) : Promise.resolve(null), timeout])
      .then(
        (phoneId) => {
          if (!phoneId) return refuse("401 Unauthorized");
          if (socket.destroyed) return;
          socket.off("error", onError);
          this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, phoneId));
        },
        () => refuse("503 Service Unavailable"),
      )
      .finally(() => clearTimeout(timer));
    return true;
  }

  private accept(ws: WebSocket, phoneId: string): void {
    const s: Session = { ws, phoneId, ready: false, actions: false, rows: new Map(), open: null, chain: Promise.resolve() };
    this.sessions.add(s);
    this.o.log({ event: "phone_connected" });
    this.seen(phoneId);
    let alive = true;
    const pinger = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, this.o.pingIntervalMs);
    pinger.unref();
    ws.on("pong", () => (alive = true));
    ws.on("message", (data) => {
      alive = true;
      this.receive(s, data.toString());
    });
    ws.on("error", () => this.o.log({ event: "phone_socket_error" }));
    ws.on("close", () => {
      clearInterval(pinger);
      this.sessions.delete(s);
      this.o.log({ event: "phone_disconnected" });
      this.seen(phoneId);
    });
  }

  /** Keep the time of the phone's last connection. */
  private seen(phoneId: string): void {
    const at = this.o.now().toISOString();
    this.o.store
      .update(phoneId, (phone) => {
        phone.lastSeenAt = at;
        return true;
      })
      .catch(() => this.o.log({ event: "phone_seen_failed" }));
  }

  /** The phone is not paired any more: its sockets close, and the app deletes its data. */
  private unpaired(phoneId: string): void {
    for (const s of this.sessions) if (s.phoneId === phoneId) this.endUnpaired(s);
  }

  private endUnpaired(s: Session): void {
    s.ready = false;
    this.send(s, { type: "unpaired" });
    s.ws.close(UNPAIRED_CLOSE_CODE, "unpaired");
  }

  private send(s: Session, frame: Frame): void {
    if (s.ws.readyState === WebSocket.OPEN) s.ws.send(JSON.stringify(frame));
  }

  private broadcast(frame: Frame): void {
    for (const s of this.sessions) if (s.ready) this.send(s, frame);
  }

  private refuse(s: Session, frame: string, text: string): void {
    this.o.log({ event: "phone_frame_refused", frame });
    this.send(s, { type: "error", frame, text });
  }

  // ---- the frames of the phone ----

  private receive(s: Session, raw: string): void {
    let m: Frame;
    try {
      const value = JSON.parse(raw) as unknown;
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
      m = value as Frame;
    } catch {
      return this.refuse(s, "unknown", "The frame is not a JSON object.");
    }
    const type = typeof m.type === "string" ? m.type.slice(0, 40) : "unknown";
    // A signed URL, a test notification and an action of the Mac take time: the next frames do not wait for them.
    const slow = type === "upload" || type === "download" || type === "push-test" || type === "action";
    const work = async () => {
      if (s.ws.readyState !== WebSocket.OPEN) return;
      try {
        await this.frame(s, type, m);
      } catch (error) {
        this.o.log({ event: "phone_frame_failed", frame: type, reason: failureReason(error) });
        this.send(s, { type: "error", frame: type, text: failureText(error) });
        // A lost message or a lost inbox: the app connects again and sends again what has no answer.
        if (type === "send" || type === "hello") s.ws.close(TRY_AGAIN_CLOSE_CODE, "try again later");
      }
    };
    if (slow && s.ready) void work();
    else s.chain = s.chain.then(work);
  }

  private async frame(s: Session, type: string, m: Frame): Promise<void> {
    if (type === "hello") return this.hello(s, m);
    if (!s.ready) return this.refuse(s, type, "Send a hello first.");
    switch (type) {
      case "open":
        return this.open(s, m);
      case "close":
        if (s.open?.thread === m.thread) s.open = null;
        return;
      case "read":
        return this.read(s, m);
      case "send":
        return this.message(s, m);
      case "action":
        return this.action(s, m);
      case "upload":
        return this.upload(s, m);
      case "download":
        return this.download(s, m);
      case "mute":
        return this.mute(s, m);
      case "settings":
        return this.settings(s, m);
      case "push-token":
        return this.pushToken(s, m);
      case "push-test":
        return this.pushTest(s, m);
      default:
        return this.refuse(s, type, `The relay does not know the frame type "${type}".`);
    }
  }

  private async hello(s: Session, m: Frame): Promise<void> {
    const relayVersion = this.o.relayVersion ?? RELAY_VERSION;
    const wires = Array.isArray(m.wires) ? m.wires.filter((w): w is number => Number.isInteger(w)) : [];
    if (!wires.some((w) => PHONE_WIRES.includes(w))) {
      const tooOld = wires.length > 0 && Math.min(...wires) > Math.max(...PHONE_WIRES) ? "relay" : "app";
      this.o.log({ event: "phone_incompatible", tooOld });
      const text = tooOld === "app" ? "Update the iPhone app." : "Update the relay.";
      this.send(s, { type: "incompatible", tooOld, wires: [...PHONE_WIRES], relayVersion, text });
      s.ws.close(PHONE_INCOMPATIBLE_CLOSE_CODE, "incompatible");
      return;
    }
    await this.o.board.ready();
    const name = phoneName(m.name);
    const phone = await this.o.store.update(s.phoneId, (p) => {
      if (!name || p.name === name) return false;
      p.name = name;
      return true;
    });
    if (!phone) return this.endUnpaired(s);
    this.o.log({ event: "phone_hello", appVersion: typeof m.appVersion === "string" ? m.appVersion.slice(0, 40) : undefined });
    const noticeId = this.o.pushes.noticeId(s.phoneId);
    this.send(s, {
      type: "welcome",
      version: Math.max(...PHONE_WIRES),
      wires: [...PHONE_WIRES],
      relayVersion,
      phoneId: s.phoneId,
      pushes: this.o.pushes.enabled,
      attachments: this.o.attachments.enabled,
      attachmentMaxBytes: this.o.attachments.maxBytes,
      documents: true,
      settings: phone.settings,
      mutes: phone.mutes,
      ...(noticeId === undefined ? {} : { noticeId }),
    });
    s.actions = Array.isArray(m.features) && m.features.includes(ACTIONS_FEATURE);
    const rows = this.o.board.rows(phone, s.actions);
    s.rows = new Map(rows.map((row) => [row.thread, JSON.stringify(row)]));
    this.send(s, { type: "inbox", at: this.o.now().toISOString(), mac: this.mac(), rows });
    s.ready = true;
  }

  private phone(s: Session): PhoneState | null {
    return this.o.board.phones.get(s.phoneId) ?? null;
  }

  private async open(s: Session, m: Frame): Promise<void> {
    const ref = parseThread(m.thread);
    const thread = String(m.thread);
    s.open = ref ? { thread, sent: false, wait: "", details: "", documents: null } : null;
    // Both reads are next to each other in the thread's queue: no change comes between them and is lost.
    const [opened, record] = await Promise.all([ref ? this.o.store.thread(ref) : null, ref?.kind === "spec" ? this.o.store.documents(ref) : null]);
    if (!opened) {
      s.open = null;
      return this.refuse(s, "open", NO_THREAD_TEXT);
    }
    this.thread(s, this.o.board.put(opened), opened.thread?.messages ?? [], ref?.kind === "spec" ? (record?.documents ?? []) : null);
  }

  /** Send the full thread, with the details and the documents after it. It replaces what the phone has. */
  private thread(s: Session, entry: Entry, messages: ThreadMessage[], documents: SpecDocument[] | null): void {
    const { facts } = entry;
    const wait = { wait: facts.wait, question: facts.question };
    const open = { thread: facts.thread, sent: true, wait: JSON.stringify(wait), details: "", documents };
    s.open = open;
    this.send(s, { type: "thread", thread: facts.thread, messages, ...wait, shipped: facts.shipped });
    this.details(s, open, entry);
    if (documents) this.send(s, { type: "documents", thread: facts.thread, documents });
  }

  private async read(s: Session, m: Frame): Promise<void> {
    const thread = String(m.thread);
    const entry = this.o.board.get(thread);
    if (typeof m.upTo !== "number" || !Number.isInteger(m.upTo) || m.upTo < 0) return this.refuse(s, "read", "The read frame is not valid.");
    if (!entry) return;
    const { info } = entry;
    // A thread that never had a message: the user saw all of it, for example its first question.
    if (!info) return this.o.pushes.opened(thread);
    const upTo = m.upTo;
    await this.o.store.update(s.phoneId, (phone) => readUpTo(phone, thread, info, upTo));
    if (upTo >= info.last) this.o.pushes.opened(thread);
    for (const other of this.sessions) if (other.phoneId === s.phoneId) this.row(other, thread, false);
  }

  private async message(s: Session, m: Frame): Promise<void> {
    const ref = parseThread(m.thread);
    const id = m.id;
    if (typeof id !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return this.refuse(s, "send", "The send frame needs a UUID as its id.");
    const notSent = (text: string) => {
      this.o.log({ event: "phone_message_refused" });
      this.send(s, { type: "not-sent", id, text });
    };
    if (!ref) return notSent(NO_THREAD_TEXT);
    const text = typeof m.text === "string" ? m.text : "";
    const files = m.attachments === undefined ? [] : m.attachments;
    if (!Array.isArray(files) || files.length > MAX_ATTACHMENTS) return notSent(`A message can have ${MAX_ATTACHMENTS} attachments or fewer.`);
    if (text.trim() === "" && files.length === 0) return notSent("The message has no text.");
    if (text.length > MAX_TEXT) return notSent(`The text is longer than ${MAX_TEXT} characters.`);
    const attachments: Attachment[] = [];
    for (const file of files as unknown[]) {
      const found = await this.attachment(ref, file);
      if (typeof found === "string") return notSent(found);
      attachments.push(found);
    }
    // The secret was checked at the upgrade only: a phone that was removed since then sends nothing.
    if (!(await this.o.store.update(s.phoneId, () => false))) return this.endUnpaired(s);
    const input: StoreSend = {
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      phone: { id, ...(typeof m.answers === "string" && m.answers && m.answers.length <= 200 ? { answers: m.answers } : {}) },
    };
    try {
      if (ref.kind === "spec") {
        const sent = await this.o.specs.send(ref, input);
        // A seq of 0: the Mac has the message already.
        if (sent.seq > 0) this.o.agent.pushMessage(this.address(ref, m.thread as string), sent.message);
      } else {
        const sent = await this.o.benches.send(ref, input);
        if (sent.seq > 0) this.o.agent.pushBenchMessage(sent.message.bench ?? ({ repoKey: ref.repoKey } satisfies BenchAddress), sent.message);
      }
    } catch (error) {
      if (error instanceof SendRefused || error instanceof StoreRefusedError) return notSent(error.message);
      if (error instanceof SpecClosingError) return notSent(FINISHED_TEXT);
      if (error instanceof SpecNotFoundError || error instanceof BenchNotFoundError) return notSent(NO_THREAD_TEXT);
      throw error;
    }
    const thread = (await this.o.store.thread(ref))?.thread;
    const message = thread?.messages.find((x) => x.id === id);
    this.o.log({ event: "phone_message_sent" });
    // An old message that is sent again can be past the end of the thread: it is on the Mac.
    const known: ThreadMessage = message ?? { id, seq: 0, from: "user", via: "iphone", text, at: this.o.now().toISOString(), delivery: "delivered" };
    this.send(s, { type: "sent", id, message: known });
  }

  /**
   * An action of a row (Nap, Pause, Archive and the ways back). The Mac does it
   * and checks it again. The relay keeps nothing: an action for a Mac that is
   * offline never runs later. The log has the name of the action only.
   */
  private async action(s: Session, m: Frame): Promise<void> {
    const { id, action, note } = m;
    if (typeof id !== "string" || !id || id.length > 100 || typeof action !== "string" || !/^[a-z-]{1,40}$/.test(action)) {
      return this.refuse(s, "action", "The action frame is not valid.");
    }
    const answer = (a: { ok: true } | { ok: false; code: string; text: string }) => {
      this.o.log({ event: "phone_action", action, ok: a.ok, ...(a.ok ? {} : { code: a.code }) });
      this.send(s, { type: "action-result", id, ...a });
    };
    const ref = parseThread(m.thread);
    if (!ref || !this.o.board.get(String(m.thread))) return answer({ ok: false, code: "refused", text: NO_THREAD_TEXT });
    if (note !== undefined && (typeof note !== "string" || note.length > MAX_NOTE)) {
      return answer({ ok: false, code: "refused", text: `The note is longer than ${MAX_NOTE} characters.` });
    }
    // As for a message: a phone that was removed since the upgrade does nothing.
    let paired;
    try {
      paired = await this.o.store.update(s.phoneId, () => false);
    } catch (error) {
      // An answer with the id: the app must not wait for the Mac, which got nothing.
      this.o.log({ event: "phone_frame_failed", frame: "action", reason: failureReason(error) });
      return answer({ ok: false, code: "refused", text: failureText(error) });
    }
    if (!paired) return this.endUnpaired(s);
    const result = await this.o.agent.call(
      "row_action",
      {
        action,
        ...(ref.kind === "spec" ? { spec: this.address(ref, String(m.thread)) } : { chat: ref.repoKey }),
        ...(note ? { note } : {}),
        ...(m.confirmed === true ? { confirmed: true } : {}),
      },
      this.o.actionTimeoutMs ?? ACTION_TIMEOUT_MS,
    );
    if (result.ok) {
      // They put the row away: they know what it says, as for an open thread. A nap does not hide the row.
      if (PUT_AWAY.has(action)) this.o.pushes.opened(String(m.thread));
      return answer({ ok: true });
    }
    // The agent answers for the app: "no-answer" is an app that did not answer it.
    const known = result.code === "works" || result.code === "no-answer" ? result.code : "refused";
    const code = result.offline ? "offline" : result.answered ? known : "no-answer";
    answer({ ok: false, code, text: result.text });
  }

  /** The address of a spec for the agent, with its repo path. */
  private address(ref: ThreadRef & { kind: "spec" }, thread: string): SpecAddress {
    const repo = this.o.board.get(thread)?.facts.repos[0];
    return { repoKey: ref.repoKey, slug: ref.slug, ...(repo ? { repo } : {}) };
  }

  // ---- files ----

  /** The file of a send frame, or the text of its refusal. */
  private async attachment(ref: ThreadRef, value: unknown): Promise<Attachment | string> {
    const file = (typeof value === "object" && value !== null ? value : {}) as Frame;
    const { attachments } = this.o;
    if (!attachments.enabled) return NO_BUCKET_TEXT;
    const objectKey = typeof file.objectKey === "string" ? file.objectKey : "";
    if (!objectKey || !(attachments.belongsTo(objectKey, owner(ref)) || (await this.inThread(ref, objectKey)))) return NO_FILE_TEXT;
    const stored = await attachments.describe(objectKey);
    if (!stored) return NO_FILE_TEXT;
    if (stored.size > attachments.maxBytes) return `The file is ${stored.size} bytes. ${limitText(attachments.maxBytes)}`;
    // A file from a signed URL has no name and no hash in the bucket: the phone knows them.
    return {
      objectKey,
      filename: typeof file.filename === "string" ? safeFilename(file.filename) : stored.filename,
      contentType: stored.contentType,
      size: stored.size,
      sha256: stored.sha256 || (typeof file.sha256 === "string" && /^[0-9a-f]{64}$/i.test(file.sha256) ? file.sha256.toLowerCase() : ""),
    };
  }

  private async inThread(ref: ThreadRef, objectKey: string): Promise<boolean> {
    const thread = (await this.o.store.thread(ref))?.thread;
    return thread?.messages.some((x) => x.attachments?.some((a) => a.objectKey === objectKey)) ?? false;
  }

  private async upload(s: Session, m: Frame): Promise<void> {
    const id = String(m.id ?? "").slice(0, 100);
    const answer = (a: Frame) => this.send(s, { type: "upload-url", id, ...a });
    const ref = parseThread(m.thread);
    if (!ref || !this.o.board.get(String(m.thread))) return answer({ ok: false, text: NO_THREAD_TEXT });
    if (typeof m.filename !== "string" || typeof m.size !== "number") return answer({ ok: false, text: "The upload frame is not valid." });
    const contentType = typeof m.contentType === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(m.contentType) ? m.contentType : "application/octet-stream";
    try {
      answer(await this.o.attachments.uploadUrl(owner(ref), m.filename, contentType, m.size));
    } catch {
      this.o.log({ event: "phone_signed_url_failed" });
      answer({ ok: false, text: BUCKET_DOWN_TEXT });
    }
  }

  private async download(s: Session, m: Frame): Promise<void> {
    const id = String(m.id ?? "").slice(0, 100);
    const answer = (a: Frame) => this.send(s, { type: "download-url", id, ...a });
    const objectKey = typeof m.objectKey === "string" ? m.objectKey : "";
    try {
      const url = objectKey && (await this.mayDownload(s, objectKey)) && (await this.o.attachments.describe(objectKey)) ? await this.o.attachments.downloadUrl(objectKey) : null;
      answer(url ? { ok: true, url } : { ok: false, text: NO_FILE_TEXT });
    } catch {
      this.o.log({ event: "phone_signed_url_failed" });
      answer({ ok: false, text: BUCKET_DOWN_TEXT });
    }
  }

  /** A phone gets only the files of a spec or a chat that has a thread, or a file in the thread on its screen. */
  private async mayDownload(s: Session, objectKey: string): Promise<boolean> {
    const { board, attachments } = this.o;
    if (!attachments.enabled) return false;
    if (board.threads().some((thread) => attachments.belongsTo(objectKey, owner(board.get(thread)!.facts.ref)))) return true;
    const ref = parseThread(s.open?.thread);
    return ref !== null && this.inThread(ref, objectKey);
  }

  // ---- the settings of the phone ----

  private async mute(s: Session, m: Frame): Promise<void> {
    if (!parseThread(m.thread) || typeof m.on !== "boolean") return this.refuse(s, "mute", "The mute frame is not valid.");
    const thread = m.thread as string;
    await this.o.store.update(s.phoneId, (phone) => {
      if (phone.mutes.includes(thread) === m.on) return false;
      phone.mutes = phone.mutes.filter((t) => t !== thread);
      if (m.on) phone.mutes = [...phone.mutes, thread].slice(-MAX_MUTES);
      return true;
    });
  }

  private async settings(s: Session, m: Frame): Promise<void> {
    const { needsYou, messages } = m;
    if (typeof needsYou !== "boolean" || typeof messages !== "boolean") return this.refuse(s, "settings", "The settings frame is not valid.");
    await this.o.store.update(s.phoneId, (phone) => {
      phone.settings = { needsYou, messages };
      return true;
    });
  }

  private async pushToken(s: Session, m: Frame): Promise<void> {
    const { token, environment } = m;
    if (token !== null && (typeof token !== "string" || !/^[0-9a-f]{16,400}$/i.test(token) || (environment !== "development" && environment !== "production"))) {
      return this.refuse(s, "push-token", "The push-token frame is not valid.");
    }
    const push = token === null ? null : { token: token.toLowerCase(), environment: environment as "development" | "production" };
    await this.o.store.update(s.phoneId, (phone) => {
      phone.push = push;
      return true;
    });
    if (!push) return;
    // The same iPhone paired again: its old entry must not send each notification a second time.
    for (const other of [...this.o.board.phones.values()]) {
      if (other.id === s.phoneId || other.push?.token !== push.token) continue;
      await this.o.store.update(other.id, (phone) => {
        if (phone.push?.token !== push.token) return false;
        phone.push = null;
        return true;
      });
    }
  }

  private async pushTest(s: Session, m: Frame): Promise<void> {
    const text = await this.o.pushes.test(s.phoneId);
    this.send(s, { type: "push-tested", id: String(m.id ?? "").slice(0, 100), ok: text === null, ...(text !== null ? { text } : {}) });
  }

  // ---- live updates ----

  /** Send the row of a thread when it is another one than the phone has. */
  private row(s: Session, thread: string, shipped: boolean): void {
    const phone = this.phone(s);
    if (!s.ready || !phone) return;
    const row = this.o.board.row(thread, phone, s.actions);
    if (!row) {
      if (s.rows.delete(thread)) this.send(s, { type: "row-gone", thread, shipped });
      return;
    }
    const text = JSON.stringify(row);
    if (s.rows.get(thread) === text) return;
    s.rows.set(thread, text);
    this.send(s, { type: "row", row });
  }

  private threadChanged(change: ThreadChange): void {
    for (const s of this.sessions) {
      if (!s.ready) continue;
      this.row(s, change.thread, change.shipped);
      if (s.open?.thread !== change.thread || !s.open.sent) continue;
      // The spec ended, or it is another one now: the documents of the old one are gone.
      const emptied = !!s.open.documents?.length && (change.again || (!change.entry && !change.dropped));
      if (emptied) s.open.documents = [];
      if (!change.entry) s.open.gone = true;
      else if (change.all || s.open.gone) {
        // The messages on the screen have another order, or they are from an old spec with this slug.
        this.thread(s, change.entry, change.all ?? change.messages, s.open.documents);
        continue;
      }
      for (const message of change.messages) this.send(s, { type: "message", thread: change.thread, message });
      if (change.entry) {
        this.question(s, s.open, change.entry);
        this.details(s, s.open, change.entry);
        if (emptied) this.send(s, { type: "documents", thread: change.thread, documents: [] });
      }
    }
  }

  /** The wait of the open thread changed. */
  private question(s: Session, open: NonNullable<Session["open"]>, { facts }: Entry): void {
    const wait = { wait: facts.wait, question: facts.question };
    const text = JSON.stringify(wait);
    if (open.wait === text) return;
    open.wait = text;
    this.send(s, { type: "question", thread: open.thread, ...wait });
  }

  /** Send the PRs and the references of the open thread when they are other ones than the phone has. */
  private details(s: Session, open: NonNullable<Session["open"]>, { facts }: Entry): void {
    const text = JSON.stringify(facts.details);
    if (open.details === text) return;
    open.details = text;
    this.send(s, { type: "details", thread: open.thread, ...facts.details });
  }

  /** The store tells only a list that is another one. */
  private documentsChanged(thread: string, documents: SpecDocument[]): void {
    for (const s of this.sessions) {
      if (!s.ready || s.open?.thread !== thread || !s.open.sent) continue;
      s.open.documents = documents;
      this.send(s, { type: "documents", thread, documents });
    }
  }

  private allRows(): void {
    for (const s of this.sessions) for (const thread of new Set([...this.o.board.threads(), ...s.rows.keys()])) this.row(s, thread, false);
  }
}

function owner(ref: ThreadRef): AttachmentOwner {
  return ref.kind === "spec" ? { repoKey: ref.repoKey, slug: ref.slug } : { repoKey: ref.repoKey, bench: true };
}
