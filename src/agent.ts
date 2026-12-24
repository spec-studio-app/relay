// The hub for the one agent connection from the user's Mac.
//
// Wire protocol (the Swift agent implements the other side). Version 1:
//   relay -> agent: {"type":"call","id":"<uuid>","tool":"<name>","arguments":{...}}
//   agent -> relay: {"type":"result","id":"<same>","ok":true|false,"text":"<string>"}
//   agent -> relay: {"type":"hello","version":1}   (optional, after connect)
// The handshake (wire version 3): the hello has "version", "agentVersion" and
// "wires" (the wire versions that the agent speaks; a hello with no list
// counts as [version]). The relay picks the highest common wire version and
// sends a welcome with "version", "relayVersion" and its own "wires". With no
// common version it sends
//   relay -> agent: {"type":"incompatible","tooOld":"app"|"relay","relayVersion":"...","wires":[...],"minAppVersion":"...","text":"..."}
// and closes the connection with close code 4002.
// A frame that the relay refuses gets an answer: a sync frame gets "synced"
// with an "error", another frame gets
//   relay -> agent: {"type":"error","frame":"<type of the refused frame>","text":"<reason>"}
// Version 3 (wire.md in the app's specs/studio-relay): hello with repos,
// welcome, sync and synced, message and delivered, upload-url and
// download-url, gone and gone-ok. An agent of an older version gets tool
// calls only.
//   agent -> relay: {"type":"sync","spec":{...},"first":true,"lines":[{"line":<n>,"event":{...}},...],"state":{...},"turn":{...}|null}
//     The new activity lines of a spec from one drain, in ascending order.
//     "first" only when the agent had no cursor for the spec (a short first
//     sync: the last 20 lines and the earlier messages). "state" and "turn"
//     only when they changed since the last frame on this connection; a frame
//     without them keeps the mirror's. The workflow applies the frame as one
//     update.
//   relay -> agent: {"type":"synced","spec":{...},"line":<last line of the frame>}
//     With an "error" field when the relay did not apply the lines.
//   agent -> relay: {"type":"gone","spec":{"repoKey":"<12 hex>","slug":"<slug>"}}
//     A spec that the agent synced no longer exists on the Mac.
//   relay -> agent: {"type":"gone-ok","spec":{"repoKey":"...","slug":"..."}}
//     The relay marked the spec dropped: the agent may drop its cursor. With an
//     "error" field, the relay could not apply it: send it again later.
//   agent -> relay: {"type":"state","spec":{"repoKey":"...","slug":"..."},"state":{...},"turn":{...}|null}
//     The state (`studio show --json`) or the turn changed with no new activity
//     line. The relay replaces the mirror's state and turn of a spec whose
//     workflow runs and is not dropped, after the earlier sync frames of that
//     spec. No answer frame.
// Benches (a bench is the session of a repo with no spec; its old name was
// desk). The wire version stays 3. The welcome says "benches": true when the
// relay has a bench store. An agent sends no bench frame to a relay without
// it. A connection gets bench-message frames after it sent a benches frame.
//   agent -> relay: {"type":"benches","benches":[{"repoKey","repo","open","turn","canMessage","reason"}]}
//     The state of each bench. The relay saves each one and pushes every bench
//     message that waits for the Mac. No answer, or an "error" frame.
//   relay -> agent: {"type":"bench-message","bench":{"repoKey","repo"},"seq":<n>,"message":{...}}
//     The message has "bench" in place of "spec", and no stage.
//   agent -> relay: {"type":"bench-delivered","bench":{...},"seq":<n>,"error":"<text>"?}
//     With an error, the message goes back to Claude AI with the reason.
//   agent -> relay: {"type":"bench-sync","bench":{...},"lines":[{"line":<n>,"event":{...}}]}
//   relay -> agent: {"type":"bench-synced","bench":{...},"line":<n>,"error"?}
//   agent -> relay: upload-url with "bench" in place of "spec".
// Chats (a chat replaces the bench; the wire version stays 3). The welcome also
// says "chats": true. An app that sees it sends entries like
//   {"repoKey":"chat-<id>","name":<title>,"kind":"chat","reach":[...],"touched":["repo",...]?,"open","turn","canMessage"}
// "touched" is optional. A chat key is a scope key, like view-<id>. Older kinds still parse.
// Scope benches (the app's specs/view-benches; the wire version stays 3): a
// view, area or Workspace bench is a bench with no repo. The welcome also says
// "scopeBenches": true when the relay has a bench store; an agent sends scope
// entries only to such a relay. A scope entry has the scope key in "repoKey"
// ("view-<id>", "area-<id>" or "workspace"), no "repo", and
//   {"repoKey","name","kind":"view"|"area"|"workspace","reach":<n>,"open","turn","canMessage","reason"}
// The other bench frames (message, delivered, sync, upload-url) carry
// {"repoKey":"<scope key>"} with no "repo".
// The old desk-* frames of an older agent ("desks", "desk-message",
// "desk-delivered", "desk-sync", "desk-synced", and upload-url with "desk") are
// removed. The relay answers each with an error frame (upload-url: ok false).
// The shared store (the app's specs/plugins-are-the-backend, contract 4; the
// wire version stays 3). When the relay's plugin gave a storeId in its
// handshake, the welcome has "store": {"plugin":"<name>","storeId":"<id>"}.
// When the app's store has the same storeId, the agent sends sync frames with
// no lines and no state:
//   agent -> relay: {"type":"sync","spec":{...},"linesInStore":true,"first":true?,"turn":{...}|null?,
//                    "toLine":<n>?,"attachments":[{"line":<n>,"attachments":[...]}]?}
//     The relay reads the Mac's state from document app-specs/<repoKey>:<slug>
//     and the Mac's activity events from stream spec:<repoKey>:<slug> after
//     its cursor, and applies them as a sync. It does not append them again.
//     The rules of the normal sync hold: no line after "toLine" (the archive
//     cut, or the line before a message whose files wait; an older app sends
//     none: then, for a repo in the archived list, no line logged after that
//     list's time), the short first sync, and no line that is not JSON.
//     "attachments" gives, for a message line, its files as the Mac uploaded
//     them (objectKey or error). A message file with neither gets an error.
//     When the kept cursor no longer fits the stream (the plugin refuses it,
//     or the Mac's state has another createdAt), the relay reads from the
//     stream's start as a first sync.
//   relay -> agent: {"type":"synced","spec":{...},"linesInStore":true,"line":<last line>}
//     With an "error" field when the relay did not apply them. A relay with
//     no "store" in its welcome refuses such a frame.
// Archived repos (the app's specs/pause-and-archive; the wire version stays 3).
// The benches frame, which the agent sends again on
// each change, and the hello may carry "archivedRepos": the paths of the repos
// that the user archived.
//   agent -> relay: {"type":"benches","benches":[...],"archivedRepos":["/Users/me/code/old"]}
//     The relay keeps the list and its time, and replaces it with each newer
//     list. A frame with no "archivedRepos" keeps the last list. With no list
//     (an older app), the relay counts no repo as archived.
// The iPhone app (docs/phone-wire.md; the wire version stays 3). The welcome
// says "phones": true when the relay has a phone store. Only then the agent
// sends "wait", "question" and "since" in each turn, and
//   agent -> relay: {"type":"areas","areas":[{"name","color","repos":["<path>",...]}]}
//     after the welcome and at each change. No answer, or an "error" frame.
// The documents of a spec (docs/phone-wire.md; the wire version stays 3). The
// welcome says "documents": true when the relay has a phone store and a bucket.
//   agent -> relay: {"type":"documents","id","spec":{...},"documents":[{"path","contentType","size","sha256","modifiedAt"}]}
//     The full list of a spec, at most 200. "path" is relative to its documents folder.
//   relay -> agent: {"type":"documents-ok","id","ok":true,"missing":["<sha256>",...]} or {"type":"documents-ok","id","ok":false,"text"}
//     The agent uploads each missing one, and sends the list again.
//   agent -> relay: upload-url with "document":true and the "sha256".
// The presence of the user at the Mac (docs/phone-wire.md; the wire version
// stays 3). The welcome says "presence": true when the relay has a phone
// store. Only then the agent sends
//   agent -> relay: {"type":"presence","idleMs":<n>,"locked":false,"asleep":false,"awayAfterMs":<n>}
//     after the welcome, at each change, and at least every 30 seconds.
//   agent -> relay: {"type":"seen","spec":{"repoKey","slug"},"at":"<time of the Mac>"}
//     or with "bench":{"repoKey"} for a chat: the user looked at the row.
//     No answer for the two, or an "error" frame.
// A message that the user wrote on the iPhone is a normal message (or
// bench-message) from "coordinator", with "via":"iphone" and, for an answer to
// a question, "answers":"<question ID>" and "answersText":"<its text>".
import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket } from "ws";
import type { Logger } from "./log.js";
import type { AgentBackend } from "./backend.js";
import { INCOMPATIBLE_CLOSE_CODE, MIN_APP_VERSION_FOR_WIRE, RELAY_VERSION, SUPPORTED_WIRES, WIRE_VERSION } from "./version.js";
import type { BenchAddress, BenchMessage, BenchReport, Message, OpenQuestion, SpecAddress, Turn } from "./rules/types.js";
import { AREA_COLORS, parseThread, threadKey, type Area } from "./rules/phoneRules.js";
import { DOCUMENTS_FRAME_TEXT, isDocumentHash, parseDocuments } from "./rules/documentRules.js";
import { parsePresence, type PresenceReport } from "./rules/pushRules.js";
import type { DocumentsAnswer } from "./documents.js";
import { BENCH_ARCHIVED_TEXT, BENCH_GONE_TEXT, SCOPE_BENCH_GONE_TEXT } from "./rules/types.js";
import { repoKeyOf, scopeKindOf } from "./store/address.js";
import { StoreUnavailableError } from "./store/errors.js";

/** The text of a failed store call for a frame: the store's own text when it is down or moves. */
function storeText(error: unknown, fallback: string): string {
  return error instanceof StoreUnavailableError ? error.message : fallback;
}

/** The text for a documents frame that the relay cannot take: its welcome has no "documents". */
const NO_DOCUMENTS_TEXT = "This relay takes no documents. It needs a bucket.";

/** The longest reason in a log line. */
const REASON_MAX = 500;

/**
 * The reason of a failed store call for the log: the error's message, the
 * store's own reason (the plugin's text) and the causes. Store and plugin
 * errors hold no payload: no spec text and no message text.
 */
export function failureReason(error: unknown): string {
  const parts: string[] = [];
  let e: unknown = error;
  for (let depth = 0; e && depth < 6; depth++) {
    const message = e instanceof Error ? e.message : String(e);
    if (message && !parts.includes(message)) parts.push(message);
    const reason = (e as { reason?: unknown }).reason;
    if (typeof reason === "string" && reason && !parts.includes(reason)) parts.push(reason);
    e = e instanceof Error ? (e as Error & { cause?: unknown }).cause : undefined;
  }
  return (parts.join(": ") || "unknown error").slice(0, REASON_MAX);
}

/**
 * The benches error for the Mac: the benches that did not save, with the text
 * that the Mac shows for each.
 */
export function benchesErrorText(failed: Array<{ repoKey: string; error: unknown }>): string {
  const which = failed.length === 1 ? "the bench of 1 repo" : `the benches of ${failed.length} repos`;
  const items = failed.map((f) => `${f.repoKey}: ${storeText(f.error, "The store did not save it.")}`);
  return `The relay cannot save ${which} now. ${items.join("; ")}`.slice(0, 2000);
}

export interface CallResult {
  ok: boolean;
  text: string;
  /** True when the call did not reach the Mac because it is offline. */
  offline?: boolean;
  /** True when the text is the answer of the Mac. Missing: no answer came. */
  answered?: boolean;
  /** The Mac's code for the reason, for a program (row_action). */
  code?: string;
}

export interface AgentHubOptions {
  callTimeoutMs: number;
  pingIntervalMs: number;
  /**
   * Before a call, the relay pings the agent when it heard nothing from it in
   * this time. A sleeping Mac does not close its socket, so without the probe a
   * call would wait for the ping timer (up to two ping intervals).
   */
  probeTimeoutMs: number;
  now: () => Date;
  log: Logger;
  /** The store: the paired secrets and the wire version of the sync. Without it no agent can connect. */
  backend?: AgentBackend;
  relayVersion?: string;
  /** The longest wait for the secret check of an upgrade (10 seconds when not given). */
  authTimeoutMs?: number;
  /**
   * While a current agent is connected, look for messages that wait for the
   * Mac this often (60 seconds when not given). Visibility is eventually
   * consistent, so the scan at the welcome can miss a message.
   */
  pendingScanMs?: number;
  /** A scan pushes again a message that still waits this long after its push (60 seconds when not given). */
  resendAfterMs?: number;
  /** Try a state frame that failed on a Temporal error again after this time (30 seconds when not given). */
  stateRetryMs?: number;
  /**
   * After an incompatible hello, the relay keeps the socket open this long
   * before the close (60 seconds when not given). An app older than v0.1.1
   * connects again 1 second after a close, so the wait limits its tries.
   */
  incompatibleCloseMs?: number;
}

export const DEFAULT_INCOMPATIBLE_CLOSE_MS = 60_000;

/** The most wire versions that the relay reads from a hello. */
export const MAX_HELLO_WIRES = 16;

export const DEFAULT_STATE_RETRY_MS = 30_000;

interface StateEntry {
  ws: WebSocket;
  spec: SpecAddress;
  state: Record<string, unknown>;
  turn: Turn | null;
  timer?: NodeJS.Timeout;
}

function specKey(spec: { repoKey: string; slug: string }): string {
  return `${spec.repoKey}/${spec.slug}`;
}

export const DEFAULT_PENDING_SCAN_MS = 60_000;
/** How long after a welcome a current app has sent its benches frame. */
export const BENCHES_FRAME_WAIT_MS = 15_000;

export const DEFAULT_AGENT_AUTH_TIMEOUT_MS = 10_000;

interface PendingCall {
  socket: WebSocket;
  resolve: (result: CallResult) => void;
  timer: NodeJS.Timeout;
}

export const AGENT_PATH = "/agent";

/** The last hello of an agent: its versions, the time, and whether it got a welcome. */
export interface AgentRecord {
  /** The app version from the hello, or null when the hello has none. */
  appVersion: string | null;
  /** The wire versions that the agent speaks. */
  wires: number[];
  at: Date;
  compatible: boolean;
  /** Which side is too old, when the handshake failed. */
  tooOld?: "app" | "relay";
}

/** The wire versions of a hello: its "wires" list, or [version] when it has no list. */
export function agentWires(m: Record<string, unknown>): number[] {
  if (Array.isArray(m.wires)) {
    const wires = m.wires
      .slice(0, MAX_HELLO_WIRES)
      .filter((w): w is number => typeof w === "number" && Number.isInteger(w) && w > 0 && w < 1000);
    if (wires.length > 0) return [...new Set(wires)].sort((a, b) => a - b);
  }
  return typeof m.version === "number" && Number.isInteger(m.version) ? [m.version] : [];
}

/** "v0.1.0" for a version that starts with a digit, else the text as it is. */
function shownVersion(version: string | null): string {
  if (!version) return "of an unknown version";
  return /^\d/.test(version) ? `v${version}` : version;
}

/** What the phone hub hears from the agent hub. */
export interface AgentListener {
  /** The Mac connected or disconnected. A new connection in place of an old one is no change. */
  mac(online: boolean): void;
  /** The relay kept a new list of archived repos. */
  archived(repos: string[]): void;
  /** The Mac reported if the user is there. */
  presence?(report: PresenceReport): void;
  /** The user looked at the thread on the Mac, at this time of the Mac's clock. */
  seen?(thread: string, at: number): void;
}

export class AgentHub {
  private readonly agentListeners = new Set<AgentListener>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  private readonly startedAt: Date;
  private socket: WebSocket | null = null;
  private lastSeen: Date | null = null;
  /** Monotonic time (ms) of the last frame from the agent. */
  private lastHeardMs = 0;
  private readonly pending = new Map<string, PendingCall>();
  /** The wire version of each socket (1 until a hello of the current version). */
  private readonly versions = new WeakMap<WebSocket, number>();
  /** Sync lines of one spec apply in order: one promise chain per spec. */
  private readonly syncChains = new Map<string, Promise<void>>();
  /** The secret hash of each socket, so an unpair can close it. */
  private readonly hashes = new WeakMap<WebSocket, string>();
  /** The newest state frame of each spec while it applies or waits for a retry. */
  private readonly latestStates = new Map<string, StateEntry>();
  /** The timer of each current socket that looks for waiting messages again. */
  private readonly scanners = new WeakMap<WebSocket, NodeJS.Timeout>();
  /**
   * The messages pushed on each socket (message ID -> monotonic time in ms), so
   * a push goes once, until a scan finds it still waiting after resendAfterMs.
   */
  private readonly pushed = new WeakMap<WebSocket, Map<string, number>>();
  private lastHello: AgentRecord | null = null;
  /** The sockets that sent a benches frame: only these sockets get bench messages. */
  private readonly benchSockets = new WeakSet<WebSocket>();
  /** When each connection got its welcome (ms). */
  private readonly welcomedAt = new WeakMap<WebSocket, number>();
  /** The repo keys of the newest benches frame. A gone write of an older frame checks it, so it cannot undo a newer frame. */
  private lastBenchesListed = new Set<string>();
  /** The repo keys of the newest archivedRepos list. A bench that a benches frame leaves out is archived when its repo is in it. */
  private lastArchivedKeys = new Set<string>();

  constructor(private readonly options: AgentHubOptions) {
    this.startedAt = options.now();
  }

  get connected(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN;
  }

  /** The time of the Mac's last contact since the relay started, or null. */
  get lastSeenAt(): Date | null {
    return this.lastSeen;
  }

  listen(listener: AgentListener): void {
    this.agentListeners.add(listener);
  }

  /** The text for a call that cannot reach the Mac. */
  offlineText(): string {
    if (this.lastSeen) {
      return `The Mac is offline. The relay last saw it at ${this.lastSeen.toISOString()}.`;
    }
    return `The Mac is offline. The relay did not see the Mac since it started at ${this.startedAt.toISOString()}.`;
  }

  /** The SHA-256 (hex) of the bearer secret in the header, or null. */
  static secretHash(header: string | string[] | undefined): string | null {
    if (typeof header !== "string") return null;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) return null;
    return createHash("sha256").update(match[1], "utf8").digest("hex");
  }

  /** True when the secret is a paired secret. Pairing is the only way to get one. */
  async authorizedHash(hash: string | null): Promise<boolean | { unavailable: string }> {
    if (hash === null || !this.options.backend) return false;
    try {
      return await this.options.backend.verifyAgent(hash);
    } catch (error) {
      this.options.log({ event: "agent_verify_failed" });
      // The store is down or moves to plugin-temporal: a 503, so that the Mac retries and keeps its pairing.
      if (error instanceof StoreUnavailableError) return { unavailable: error.message };
      return false;
    }
  }

  /** Handle an HTTP upgrade. Returns false when the path is not the agent path. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const path = (req.url ?? "").split("?")[0];
    if (path !== AGENT_PATH) return false;

    // Node removes its own error listener before it emits 'upgrade'. During the
    // secret check (a Temporal query) a reset of the socket must not crash the relay.
    const onError = () => {
      this.options.log({ event: "agent_upgrade_socket_error" });
      socket.destroy();
    };
    socket.on("error", onError);
    const refuse = (status: string, text?: string) => {
      if (!socket.destroyed) {
        // The store's text (for example "moving"), as JSON like the other agent routes.
        const body = text ? JSON.stringify({ error: text }) : "";
        const type = text ? "Content-Type: application/json\r\n" : "";
        socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n${type}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
        socket.destroy();
      }
    };
    const hash = AgentHub.secretHash(req.headers.authorization);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.options.authTimeoutMs ?? DEFAULT_AGENT_AUTH_TIMEOUT_MS);
    });
    void Promise.race([this.authorizedHash(hash), timeout]).then((ok) => {
      clearTimeout(timer);
      if (ok === "timeout" || typeof ok === "object") {
        this.options.log({ event: "agent_rejected", status: 503 });
        refuse("503 Service Unavailable", typeof ok === "object" ? ok.unavailable : undefined);
        return;
      }
      if (!ok) {
        this.options.log({ event: "agent_rejected", status: 401 });
        refuse("401 Unauthorized");
        return;
      }
      if (socket.destroyed) return;
      // ws adds its own error listener in handleUpgrade.
      socket.off("error", onError);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        if (hash) this.hashes.set(ws, hash);
        this.accept(ws);
      });
    });
    return true;
  }

  private accept(ws: WebSocket): void {
    const previous = this.socket;
    this.socket = ws;
    this.touch();
    this.options.log({ event: "agent_connected", replaced: previous !== null });
    if (!previous) for (const listener of this.agentListeners) listener.mac(true);
    if (previous) {
      previous.close(4000, "replaced by a new agent connection");
    }

    let alive = true;
    const pinger = setInterval(() => {
      if (!alive) {
        this.options.log({ event: "agent_ping_timeout" });
        ws.terminate();
        return;
      }
      alive = false;
      ws.ping();
    }, this.options.pingIntervalMs);
    pinger.unref();

    ws.on("pong", () => {
      alive = true;
      this.touch();
    });

    ws.on("message", (data) => {
      alive = true;
      this.touch();
      this.receive(ws, data.toString());
    });

    ws.on("close", () => {
      clearInterval(pinger);
      for (const [key, entry] of this.latestStates) if (entry.ws === ws) this.forgetState(key);
      if (this.socket === ws) {
        this.socket = null;
        this.options.log({ event: "agent_disconnected" });
        for (const listener of this.agentListeners) listener.mac(false);
      }
      this.failPending(ws);
    });

    ws.on("error", () => {
      this.options.log({ event: "agent_socket_error" });
    });
  }

  private touch(): void {
    this.lastSeen = this.options.now();
    this.lastHeardMs = performance.now();
  }

  /**
   * True when the socket answers. When the agent was quiet for longer than the
   * probe time, send a ping and wait for a pong or a message. No answer in time:
   * the socket is dead (for example, the Mac sleeps), so close it.
   */
  private probe(ws: WebSocket): Promise<boolean> {
    const timeout = this.options.probeTimeoutMs;
    if (performance.now() - this.lastHeardMs < timeout) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const finish = (alive: boolean) => {
        clearTimeout(timer);
        ws.off("pong", onAnswer);
        ws.off("message", onAnswer);
        ws.off("close", onClose);
        resolve(alive);
      };
      const onAnswer = () => finish(true);
      const onClose = () => finish(false);
      const timer = setTimeout(() => {
        this.options.log({ event: "agent_probe_timeout" });
        ws.terminate();
        finish(false);
      }, timeout);
      ws.on("pong", onAnswer);
      ws.on("message", onAnswer);
      ws.on("close", onClose);
      try {
        ws.ping();
      } catch {
        finish(false);
      }
    });
  }

  private receive(ws: WebSocket, raw: string): void {
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      this.refuse(ws, "unknown", "The frame is not JSON.");
      return;
    }
    if (!isObject(message)) {
      this.refuse(ws, "unknown", "The frame is not a JSON object.");
      return;
    }
    const m = message;
    if (m.type === "hello") {
      this.hello(ws, m);
      return;
    }
    if (m.type === "sync") {
      this.sync(ws, m);
      return;
    }
    if (m.type === "state") {
      this.stateFrame(ws, m);
      return;
    }
    if (m.type === "gone") {
      this.gone(ws, m);
      return;
    }
    if (m.type === "delivered") {
      this.delivered(ws, m);
      return;
    }
    if (m.type === "benches") {
      this.benchesFrame(ws, m);
      return;
    }
    if (m.type === "areas") {
      this.areasFrame(ws, m);
      return;
    }
    if (m.type === "documents") {
      this.documentsFrame(ws, m);
      return;
    }
    if (m.type === "presence" || m.type === "seen") {
      this.presenceFrame(ws, m.type, m);
      return;
    }
    if (m.type === "bench-delivered") {
      this.benchDelivered(ws, m);
      return;
    }
    if (m.type === "bench-sync") {
      this.benchSync(ws, m);
      return;
    }
    if (m.type === "upload-url" || m.type === "download-url") {
      void this.signedUrl(ws, m);
      return;
    }
    if (m.type !== "result") {
      const type = typeof m.type === "string" ? m.type.slice(0, 40) : "unknown";
      this.refuse(ws, type, `The relay does not know the frame type "${type}".`);
      return;
    }
    if (typeof m.id !== "string") {
      this.refuse(ws, "result", "The result frame has no call ID.");
      return;
    }
    const call = this.pending.get(m.id);
    if (!call || call.socket !== ws) {
      // A result after its call timed out or its connection dropped: the caller already has an answer.
      this.options.log({ event: "agent_late_result" });
      return;
    }
    this.pending.delete(m.id);
    clearTimeout(call.timer);
    call.resolve({
      ok: m.ok === true,
      text: typeof m.text === "string" ? m.text : "",
      answered: true,
      ...(typeof m.code === "string" ? { code: m.code.slice(0, 40) } : {}),
    });
  }

  /** Close the agent connection that uses this secret hash (after an unpair). */
  disconnect(hash: string): void {
    const ws = this.socket;
    if (ws && this.hashes.get(ws) === hash) ws.close(4001, "unpaired");
  }

  /** The last hello of an agent since the relay started, or null. */
  get lastAgent(): AgentRecord | null {
    return this.lastHello;
  }

  /**
   * The notice for the MCP tools while the last agent hello failed the
   * handshake, or null. lastSync is the time of the newest sync of any spec:
   * null when no spec synced, undefined when the relay cannot read it now.
   */
  mismatchNotice(lastSync: string | null | undefined): string | null {
    const agent = this.lastHello;
    if (!agent || agent.compatible) return null;
    const relayVersion = this.options.relayVersion ?? RELAY_VERSION;
    const synced =
      lastSync === undefined
        ? ""
        : ` Nothing has synced since ${lastSync ?? `the relay started at ${this.startedAt.toISOString()}`}.`;
    const ask = agent.tooOld === "relay" ? "Ask the user to update the relay." : "Ask the user to update the app.";
    return (
      `The Mac app (${shownVersion(agent.appVersion)}, wire ${agent.wires.join(", ")}) is not compatible with this relay ` +
      `(${relayVersion}, wire ${SUPPORTED_WIRES.join(", ")}).${synced} ${ask} ` +
      `The Mac last tried to connect at ${agent.at.toISOString()}.`
    );
  }

  /** The wire version of the current agent socket (0 when no agent). */
  get wireVersion(): number {
    return this.socket ? (this.versions.get(this.socket) ?? 1) : 0;
  }

  private send(ws: WebSocket, frame: Record<string, unknown>): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(frame));
  }

  /** Answer a refused frame with an error frame, and log the refusal. */
  private refuse(ws: WebSocket, frame: string, text: string): void {
    this.options.log({ event: "agent_frame_refused", frame, reason: text });
    this.send(ws, { type: "error", frame, text });
  }

  /** The reason for a frame that needs a welcome, from an agent that has none. */
  private notWelcomed(ws: WebSocket): string | null {
    if (!this.options.backend) return "The relay has no backend, so it takes tool results only.";
    if (this.versions.get(ws) === WIRE_VERSION) return null;
    return `The relay did not welcome this agent, so it does not take this frame. Send a hello of wire version ${WIRE_VERSION} first.`;
  }

  private hello(ws: WebSocket, m: Record<string, unknown>): void {
    const backend = this.options.backend;
    // A version 1 hello (no list of wire versions) keeps tool calls only.
    if (!backend || typeof m.version !== "number" || (m.version < 2 && !Array.isArray(m.wires))) return;
    const wires = agentWires(m);
    const appVersion = typeof m.agentVersion === "string" && m.agentVersion ? m.agentVersion.slice(0, 40) : null;
    const common = wires.filter((w) => SUPPORTED_WIRES.includes(w));
    if (common.length === 0) {
      this.incompatible(ws, appVersion, wires);
      return;
    }
    const version = Math.max(...common);
    this.lastHello = { appVersion, wires, at: this.options.now(), compatible: true };
    this.versions.set(ws, version);
    this.welcomedAt.set(ws, this.options.now().getTime());
    this.send(ws, {
      type: "welcome",
      version,
      relayVersion: this.options.relayVersion ?? RELAY_VERSION,
      wires: [...SUPPORTED_WIRES],
      ...(backend.benches ? { benches: true, scopeBenches: true, chats: true } : {}),
      ...(backend.areas ? { phones: true, phoneActions: true, presence: true } : {}),
      ...(backend.documents ? { documents: true } : {}),
      ...(this.storeOf(backend) ? { store: this.storeOf(backend) } : {}),
    });
    const repos = Array.isArray(m.repos) ? m.repos.filter((r): r is string => typeof r === "string") : [];
    this.options.log({ event: "agent_hello", version, appVersion: appVersion ?? undefined, repos: repos.length });
    backend.hello(repos, this.options.now()).catch(() => this.options.log({ event: "agent_hello_failed" }));
    this.archivedRepos(m);
    void this.afterWelcome(ws);
    if (!this.scanners.has(ws)) {
      const scanner = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        void this.afterWelcome(ws);
      }, this.options.pendingScanMs ?? DEFAULT_PENDING_SCAN_MS);
      scanner.unref();
      this.scanners.set(ws, scanner);
      ws.once("close", () => clearInterval(scanner));
    }
  }

  /**
   * No common wire version: tell the agent which side is too old, then close
   * the connection with INCOMPATIBLE_CLOSE_CODE. The relay keeps the record,
   * so the MCP tools can tell Claude AI.
   */
  private incompatible(ws: WebSocket, appVersion: string | null, wires: number[]): void {
    const relayVersion = this.options.relayVersion ?? RELAY_VERSION;
    // agentWires sorts the list and keeps at most MAX_HELLO_WIRES entries.
    const highest = wires.length > 0 ? wires[wires.length - 1] : 0;
    const tooOld: "app" | "relay" = highest < SUPPORTED_WIRES[0] ? "app" : "relay";
    const minAppVersion = MIN_APP_VERSION_FOR_WIRE[SUPPORTED_WIRES[0]];
    const head =
      `The relay ${relayVersion} speaks wire version ${SUPPORTED_WIRES.join(", ")}. ` +
      `This app (${shownVersion(appVersion)}) speaks wire version ${wires.join(", ") || "unknown"}.`;
    const text =
      tooOld === "app"
        ? `${head} The relay needs app v${minAppVersion} or later. Update the app.`
        : `${head} Update the relay to a version that speaks wire version ${highest}.`;
    this.lastHello = { appVersion, wires, at: this.options.now(), compatible: false, tooOld };
    this.options.log({ event: "agent_incompatible", appVersion: appVersion ?? undefined, wires: wires.join(","), tooOld });
    this.send(ws, {
      type: "incompatible",
      tooOld,
      relayVersion,
      wires: [...SUPPORTED_WIRES],
      ...(minAppVersion ? { minAppVersion } : {}),
      text,
    });
    // A close reason has at most 123 bytes: the frame carries the full text.
    const reason =
      tooOld === "app"
        ? `incompatible: update the app to v${minAppVersion} or later`
        : `incompatible: update the relay to wire version ${highest}`;
    // An old app ignores the frame and connects again 1 second after a close.
    // Until the close, its tool calls still work, and the tools carry the notice.
    const delay = this.options.incompatibleCloseMs ?? DEFAULT_INCOMPATIBLE_CLOSE_MS;
    const timer = setTimeout(() => {
      if (ws.readyState === WebSocket.OPEN) ws.close(INCOMPATIBLE_CLOSE_CODE, reason);
    }, delay);
    timer.unref();
    ws.once("close", () => clearTimeout(timer));
  }

  /**
   * After a welcome, and again every pendingScanMs: push every message that
   * waits for the Mac, in seq order per spec. Each message goes once per connection.
   */
  private async afterWelcome(ws: WebSocket): Promise<void> {
    const backend = this.options.backend;
    if (!backend) return;
    try {
      const waiting = await backend.pendingForMac();
      // A message that still waits long after its push (for example, the ack of
      // its delivered failed) goes again. The agent answers delivered again for
      // a message that it already has.
      const resendAfter = this.options.resendAfterMs ?? DEFAULT_PENDING_SCAN_MS;
      for (const { spec, message } of waiting) this.pushTo(ws, spec, message, resendAfter);
    } catch {
      this.options.log({ event: "push_pending_failed" });
    }
    if (this.benchSockets.has(ws)) await this.pushPendingBenches(ws, this.options.resendAfterMs ?? DEFAULT_PENDING_SCAN_MS);
  }

  /**
   * Push every bench message that waits for the Mac, in seq order per bench.
   * With resendAfterMs 0 (after a benches frame) each one goes again.
   */
  private async pushPendingBenches(ws: WebSocket, resendAfterMs: number): Promise<void> {
    const benches = this.options.backend?.benches;
    if (!benches) return;
    try {
      const waiting = await benches.pendingForMac();
      for (const { bench, message } of waiting) this.pushBenchTo(ws, bench, message, resendAfterMs);
    } catch {
      this.options.log({ event: "push_pending_benches_failed" });
    }
  }

  private pushBenchTo(ws: WebSocket, bench: BenchAddress, message: BenchMessage, resendAfterMs?: number): void {
    if (this.versions.get(ws) !== WIRE_VERSION || !this.benchSockets.has(ws)) return;
    let pushed = this.pushed.get(ws);
    if (!pushed) {
      pushed = new Map();
      this.pushed.set(ws, pushed);
    }
    const at = pushed.get(message.id);
    const now = performance.now();
    if (at !== undefined && (resendAfterMs === undefined || now - at < resendAfterMs)) return;
    pushed.set(message.id, now);
    this.send(ws, { type: "bench-message", bench: wireBench(bench), seq: message.seq, message });
  }

  /** Push a new bench message to the Mac when an agent that takes bench messages is connected. */
  pushBenchMessage(bench: BenchAddress, message: BenchMessage): boolean {
    const ws = this.socket;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.versions.get(ws) !== WIRE_VERSION || !this.benchSockets.has(ws)) return false;
    this.pushBenchTo(ws, bench, message);
    return true;
  }

  /** True when the agent is connected and takes bench messages. */
  get benchesConnected(): boolean {
    const ws = this.socket;
    return !!ws && ws.readyState === WebSocket.OPEN && this.benchSockets.has(ws);
  }

  /**
   * True when the connected Mac takes bench messages, false when its app does
   * not (a welcome more than BENCHES_FRAME_WAIT_MS ago and no benches frame
   * since), null when it cannot tell yet or no Mac is connected. A current app
   * sends its benches frame within seconds of the welcome.
   */
  macTakesBenches(): boolean | null {
    const ws = this.socket;
    if (!ws || ws.readyState !== WebSocket.OPEN) return null;
    if (this.benchSockets.has(ws)) return true;
    const welcomed = this.welcomedAt.get(ws);
    if (welcomed === undefined) return null;
    return this.options.now().getTime() - welcomed > BENCHES_FRAME_WAIT_MS ? false : null;
  }

  /**
   * The "archivedRepos" of a hello or a benches frame: keep the list. A frame
   * without the field keeps the last list. The writes apply in frame order.
   */
  private archivedRepos(m: Record<string, unknown>): void {
    const backend = this.options.backend;
    if (!backend?.archivedRepos || m.archivedRepos === undefined) return;
    const repos = parseArchivedRepos(m.archivedRepos);
    if (!repos) {
      this.options.log({ event: "agent_bad_archived_repos" });
      return;
    }
    this.lastArchivedKeys = new Set(repos.map((path) => repoKeyOf(path)));
    const at = this.options.now();
    this.chain(ARCHIVED_CHAIN_KEY, async () => {
      try {
        await backend.archivedRepos!(repos, at);
        for (const listener of this.agentListeners) listener.archived(repos);
      } catch {
        this.options.log({ event: "archived_repos_failed" });
      }
    });
  }

  /** The agent's presence and seen frames: the notifications of the iPhones follow them. */
  private presenceFrame(ws: WebSocket, type: "presence" | "seen", m: Record<string, unknown>): void {
    const refused = this.notWelcomed(ws) ?? (!this.options.backend?.areas ? "The relay has no phone hub." : null);
    if (refused !== null) return this.refuse(ws, type, refused);
    if (type === "presence") {
      const report = parsePresence(m);
      if (!report) return this.refuse(ws, type, "The presence frame is not valid.");
      for (const listener of this.agentListeners) listener.presence?.(report);
      return;
    }
    const spec = parseSpec(m.spec);
    const thread = spec ? threadKey({ kind: "spec", repoKey: spec.repoKey, slug: spec.slug }) : `chat:${parseBench(m.bench)?.repoKey ?? ""}`;
    const at = typeof m.at === "string" ? Date.parse(m.at) : NaN;
    if (!parseThread(thread) || !Number.isFinite(at)) return this.refuse(ws, type, "The seen frame is not valid.");
    for (const listener of this.agentListeners) listener.seen?.(thread, at);
  }

  /** The agent's areas frame: keep the areas, for the colors on the iPhone. The writes apply in frame order. */
  private areasFrame(ws: WebSocket, m: Record<string, unknown>): void {
    const save = this.options.backend?.areas;
    const areas = parseAreas(m.areas);
    const refused = this.notWelcomed(ws) ?? (!save ? "The relay has no phone hub." : !areas ? "The areas frame is not valid." : null);
    if (!save || !areas || refused !== null) {
      this.refuse(ws, "areas", refused ?? "The areas frame is not valid.");
      return;
    }
    this.chain(AREAS_CHAIN_KEY, async () => {
      try {
        await save(areas);
      } catch {
        this.options.log({ event: "areas_failed" });
        this.send(ws, { type: "error", frame: "areas", text: "The relay cannot save the areas now." });
      }
    });
  }

  /** The agent's documents frame: keep the list, and answer with the hashes that the bucket does not have. */
  private documentsFrame(ws: WebSocket, m: Record<string, unknown>): void {
    if (typeof m.id !== "string") {
      this.refuse(ws, "documents", "The documents frame has no ID.");
      return;
    }
    const id = m.id;
    const answer = (a: DocumentsAnswer) => this.send(ws, { type: "documents-ok", id, ...a });
    const documents = this.options.backend?.documents;
    const spec = parseSpec(m.spec);
    const list = parseDocuments(m.documents);
    const refused =
      this.notWelcomed(ws) ?? (!documents ? NO_DOCUMENTS_TEXT : !spec ? DOCUMENTS_FRAME_TEXT : typeof list === "string" ? list : null);
    if (!documents || !spec || typeof list === "string" || refused !== null) {
      const text = refused ?? DOCUMENTS_FRAME_TEXT;
      this.options.log({ event: "agent_frame_refused", frame: "documents", reason: text });
      answer({ ok: false, text });
      return;
    }
    // The frames of the spec before this one apply first, for example its first sync. The later ones do not wait for the bucket.
    const before = this.syncChains.get(specKey(spec));
    this.chain(`documents:${specKey(spec)}`, async () => {
      await before;
      try {
        const result = await documents.list(spec, list);
        this.options.log({ event: "agent_documents", ok: result.ok, documents: list.length, ...(result.ok ? { missing: result.missing.length } : {}) });
        answer(result);
      } catch (error) {
        this.options.log({ event: "documents_failed", reason: error instanceof Error ? error.name : "unknown error" });
        answer({ ok: false, text: storeText(error, "The relay cannot save the documents now.") });
      }
    });
  }

  /**
   * The reason of a bench that the newest benches frame leaves out: archived
   * when its repo is in the newest archivedRepos list, else gone.
   */
  private leftOutReason(repoKey: string): string {
    if (scopeKindOf(repoKey)) return SCOPE_BENCH_GONE_TEXT;
    return this.lastArchivedKeys.has(repoKey) ? BENCH_ARCHIVED_TEXT : BENCH_GONE_TEXT;
  }

  /** The agent's benches frame: save each bench, then push the waiting bench messages. */
  private benchesFrame(ws: WebSocket, m: Record<string, unknown>): void {
    const benches = this.options.backend?.benches;
    if (!benches || this.versions.get(ws) !== WIRE_VERSION) {
      this.options.log({ event: "agent_bad_message" });
      return;
    }
    const reports = parseBenchReports(m.benches);
    if (!reports) {
      this.options.log({ event: "agent_bad_benches", frame: "benches" });
      this.send(ws, { type: "error", frame: "benches", text: "The benches frame is not valid." });
      return;
    }
    this.benchSockets.add(ws);
    this.options.log({ event: "agent_benches", frame: "benches", benches: reports.length });
    this.archivedRepos(m);
    // Each bench's frames apply in order (the benches frame and bench-sync).
    const saved = reports.map(
      (report) =>
        new Promise<{ repoKey: string; error: unknown } | null>((resolve) =>
          this.chain(benchChainKey(report), async () => {
            try {
              // A newer benches frame left the repo out: the bench is gone or archived, not open.
              const listed = this.lastBenchesListed.has(report.repoKey);
              await benches.report([
                listed
                  ? report
                  : { ...report, open: false, turn: null, canMessage: false, reason: this.leftOutReason(report.repoKey) },
              ]);
              resolve(null);
            } catch (error) {
              resolve({ repoKey: report.repoKey, error });
            }
          }),
        ),
    );
    // A bench record that the frame does not list belongs to a repo that left
    // Spec Studio or moved: it takes no more messages, and a name does not find it.
    // When the repo is in the frame's archivedRepos, the bench is archived, not gone.
    const listed = new Set(reports.map((report) => report.repoKey));
    this.lastBenchesListed = listed;
    const gone = (benches.list ? benches.list() : Promise.resolve([]))
      .then((all) => all.filter((d) => !listed.has(d.repoKey) && d.reason !== this.leftOutReason(d.repoKey)))
      .catch(() => [])
      .then((stale) =>
        Promise.all(
          stale.map(
            (d) =>
              new Promise<{ repoKey: string; error: unknown } | null>((resolve) =>
                this.chain(benchChainKey({ repoKey: d.repoKey }), async () => {
                  // A newer benches frame listed the repo again: the bench is not gone.
                  if (this.lastBenchesListed.has(d.repoKey)) {
                    resolve(null);
                    return;
                  }
                  const reason = this.leftOutReason(d.repoKey);
                  if (d.reason === reason) {
                    resolve(null);
                    return;
                  }
                  try {
                    await benches.report([{ repoKey: d.repoKey, repo: d.repo ?? "", open: false, turn: null, canMessage: false, reason }]);
                    resolve(null);
                  } catch (error) {
                    resolve({ repoKey: d.repoKey, error });
                  }
                }),
              ),
          ),
        ),
      );
    void Promise.all([Promise.all(saved), gone]).then(async ([results, goneResults]) => {
      // Each bench saved on its own chain: only the benches that failed are in the error.
      const failed = [...results, ...goneResults].filter((r): r is { repoKey: string; error: unknown } => r !== null);
      if (failed.length > 0) {
        const items = failed.map((f) => `${f.repoKey}: ${failureReason(f.error)}`);
        this.options.log({ event: "benches_failed", failed: failed.length, benches: items.join("; ").slice(0, 4 * REASON_MAX) });
        this.send(ws, { type: "error", frame: "benches", text: benchesErrorText(failed) });
      }
      if (ws.readyState === WebSocket.OPEN) await this.pushPendingBenches(ws, 0);
    });
  }

  private benchDelivered(ws: WebSocket, m: Record<string, unknown>): void {
    const benches = this.options.backend?.benches;
    const bench = parseBench(m.bench);
    if (!benches || this.versions.get(ws) !== WIRE_VERSION || !bench || typeof m.seq !== "number") {
      this.options.log({ event: "agent_bad_message" });
      return;
    }
    const error = typeof m.error === "string" && m.error ? m.error.slice(0, 500) : undefined;
    this.options.log({ event: "bench_message_delivered", ok: error === undefined });
    const seq = m.seq;
    this.chain(benchChainKey(bench), async () => {
      try {
        await benches.ack(bench, seq, error);
      } catch {
        this.options.log({ event: "bench_ack_failed" });
      }
    });
  }

  private benchSync(ws: WebSocket, m: Record<string, unknown>): void {
    const benches = this.options.backend?.benches;
    if (!benches || this.versions.get(ws) !== WIRE_VERSION) {
      this.options.log({ event: "agent_bad_message" });
      return;
    }
    const bench = parseBench(m.bench);
    const lines = parseLines(m.lines);
    const synced = (extra: { line: number; error?: string }) =>
      this.send(ws, { type: "bench-synced", bench: wireBench(bench!), ...extra });
    if (!bench || !lines) {
      this.options.log({ event: "agent_bad_bench_sync" });
      const last = lastLineNumber(m.lines);
      if (bench && last !== null) synced({ line: last, error: "The bench-sync frame is not valid." });
      return;
    }
    const line = lines[lines.length - 1].line;
    this.chain(benchChainKey(bench), async () => {
      try {
        await benches.sync(bench, lines);
        synced({ line });
      } catch (error) {
        this.options.log({ event: "bench_sync_failed", repoKey: bench.repoKey, reason: failureReason(error) });
        synced({ line, error: storeText(error, "The relay cannot apply the lines now.") });
      }
    });
  }

  private pushTo(ws: WebSocket, spec: SpecAddress, message: Message, resendAfterMs?: number): void {
    if (this.versions.get(ws) !== WIRE_VERSION) return;
    let pushed = this.pushed.get(ws);
    if (!pushed) {
      pushed = new Map();
      this.pushed.set(ws, pushed);
    }
    // The message ID: a new run of the same slug starts its seqs at 1 again.
    const key = message.id;
    const at = pushed.get(key);
    const now = performance.now();
    if (at !== undefined && (resendAfterMs === undefined || now - at < resendAfterMs)) return;
    pushed.set(key, now);
    this.send(ws, { type: "message", spec: wireSpec(spec, true), seq: message.seq, message });
  }

  /** Push a new message to the Mac when a current agent is connected. */
  pushMessage(spec: SpecAddress, message: Message): boolean {
    const ws = this.socket;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.versions.get(ws) !== WIRE_VERSION) return false;
    this.pushTo(ws, spec, message);
    return true;
  }

  /** The agent asks for a signed URL to upload or download an attachment. */
  private async signedUrl(ws: WebSocket, m: Record<string, unknown>): Promise<void> {
    const backend = this.options.backend;
    const type = m.type as string;
    const refused = this.notWelcomed(ws) ?? (typeof m.id !== "string" ? `The ${type} frame has no ID.` : null);
    if (!backend || refused !== null || typeof m.id !== "string") {
      const text = refused ?? `The ${type} frame is not valid.`;
      if (typeof m.id !== "string") {
        this.refuse(ws, type, text);
        return;
      }
      // The agent waits for the answer with this ID.
      this.options.log({ event: "agent_frame_refused", frame: type, reason: text });
      this.send(ws, { type, id: m.id, ok: false, text });
      return;
    }
    const id = m.id;
    try {
      if (m.type === "upload-url") {
        // A bench's file has "bench" in place of "spec".
        const bench = m.spec === undefined && backend.benches ? parseBench(m.bench) : null;
        const spec = bench ? null : parseSpec(m.spec);
        if ((!spec && !bench) || typeof m.filename !== "string" || typeof m.size !== "number") {
          this.options.log({ event: "agent_frame_refused", frame: "upload-url", reason: "The upload-url frame is not valid." });
          this.send(ws, { type: "upload-url", id, ok: false, text: "The upload-url frame is not valid." });
          return;
        }
        const contentType = typeof m.contentType === "string" && m.contentType ? m.contentType : "application/octet-stream";
        const document = m.document === true;
        if (document && (!spec || !backend.documents || !isDocumentHash(m.sha256))) {
          const text = backend.documents ? "The upload-url frame is not valid." : NO_DOCUMENTS_TEXT;
          this.options.log({ event: "agent_frame_refused", frame: "upload-url", reason: text });
          this.send(ws, { type: "upload-url", id, ok: false, text });
          return;
        }
        const answer = document
          ? await backend.documents!.uploadUrl(spec!, m.sha256 as string, m.filename, contentType, m.size)
          : bench
            ? await backend.benches!.uploadUrl(bench, m.filename, contentType, m.size)
            : await backend.uploadUrl(spec!, m.filename, contentType, m.size);
        if (!answer.ok) this.options.log({ event: "agent_frame_refused", frame: "upload-url", reason: answer.text });
        this.send(ws, { type: "upload-url", id, ...answer });
        return;
      }
      const objectKey = typeof m.objectKey === "string" ? m.objectKey : "";
      const url = objectKey ? await backend.downloadUrl(objectKey) : null;
      if (!url) {
        const text = objectKey ? "The relay has no such attachment." : "The download-url frame has no objectKey.";
        this.options.log({ event: "agent_frame_refused", frame: "download-url", reason: text });
        this.send(ws, { type: "download-url", id, ok: false, text });
        return;
      }
      this.send(ws, { type: "download-url", id, ok: true, url });
    } catch {
      this.options.log({ event: "signed_url_failed" });
      this.send(ws, { type: m.type, id, ok: false, text: "The relay cannot reach the bucket now." });
    }
  }

  private delivered(ws: WebSocket, m: Record<string, unknown>): void {
    const backend = this.options.backend;
    const spec = parseSpec(m.spec);
    const refused = this.notWelcomed(ws) ?? (!spec || typeof m.seq !== "number" ? "The delivered frame needs a spec and a seq." : null);
    if (!backend || !spec || typeof m.seq !== "number" || refused !== null) {
      this.refuse(ws, "delivered", refused ?? "The delivered frame is not valid.");
      return;
    }
    const error = typeof m.error === "string" && m.error ? m.error.slice(0, 500) : undefined;
    this.options.log({ event: "message_delivered", ok: error === undefined });
    backend.ack(spec, m.seq, error).catch(() => this.options.log({ event: "ack_failed" }));
  }

  /** The store for the welcome, or null. A failed read counts as none. */
  private storeOf(backend: AgentBackend): { plugin: string; storeId: string } | null {
    try {
      const store = backend.store?.() ?? null;
      return store ? { plugin: store.plugin, storeId: store.storeId } : null;
    } catch {
      return null;
    }
  }

  /** A sync frame with "linesInStore": the relay reads the state and the lines from its store. */
  private syncFromStore(ws: WebSocket, m: Record<string, unknown>): void {
    const backend = this.options.backend;
    const spec = parseSpec(m.spec);
    const toLine = m.toLine === undefined ? undefined : parseToLine(m.toLine);
    const uploads = m.attachments === undefined ? undefined : parseUploads(m.attachments);
    const refused =
      this.notWelcomed(ws) ??
      (!spec || toLine === null || uploads === null
        ? "The sync frame is not valid."
        : "lines" in m || "state" in m
          ? "A sync frame with linesInStore has no lines and no state."
          : !backend?.syncFromStore || !this.storeOf(backend)
            ? "This relay does not read the Mac's lines from a shared store (its welcome has no store). Send the sync frame with its lines."
            : null);
    if (!backend?.syncFromStore || !spec || refused !== null) {
      const text = refused ?? "The sync frame is not valid.";
      this.options.log({ event: "agent_frame_refused", frame: "sync", reason: text });
      if (spec) this.send(ws, { type: "synced", spec: wireSpec(spec), linesInStore: true, line: 0, error: text });
      else this.send(ws, { type: "error", frame: "sync", text });
      return;
    }
    const syncFromStore = backend.syncFromStore.bind(backend);
    // The store's state is the newest: a failed state frame before it is old now.
    this.forgetState(specKey(spec));
    this.chain(spec, async () => {
      try {
        const result = await syncFromStore(spec, {
          ...(m.first === true ? { first: true } : {}),
          ...("turn" in m ? { turn: parseTurn(m.turn) } : {}),
          ...(toLine !== undefined && toLine !== null ? { toLine } : {}),
          ...(uploads ? { attachments: uploads } : {}),
        });
        this.send(ws, { type: "synced", spec: wireSpec(spec), linesInStore: true, line: result.line });
      } catch (error) {
        this.options.log({ event: "sync_failed", repoKey: spec.repoKey, slug: spec.slug, linesInStore: true, reason: failureReason(error) });
        this.send(ws, { type: "synced", spec: wireSpec(spec), linesInStore: true, line: 0, error: storeText(error, "The relay cannot read the lines from the store now.") });
      }
    });
  }

  private sync(ws: WebSocket, m: Record<string, unknown>): void {
    if (m.linesInStore === true) {
      this.syncFromStore(ws, m);
      return;
    }
    const backend = this.options.backend;
    const notWelcomed = this.notWelcomed(ws);
    const spec = parseSpec(m.spec);
    const lines = parseLines(m.lines);
    const hasState = "state" in m;
    const refused =
      notWelcomed ??
      (!spec || !lines || (hasState && !isObject(m.state) && m.state !== null) ? "The sync frame is not valid." : null);
    if (!backend || !spec || !lines || refused !== null) {
      const text = refused ?? "The sync frame is not valid.";
      this.options.log({ event: "agent_frame_refused", frame: "sync", reason: text });
      // The agent waits for synced with the frame's last line: answer it when the frame names one.
      const last = lastLineNumber(m.lines) ?? (typeof m.line === "number" && Number.isInteger(m.line) ? m.line : null);
      if (spec && last !== null) this.send(ws, { type: "synced", spec: wireSpec(spec), line: last, error: text });
      else this.send(ws, { type: "error", frame: "sync", text });
      return;
    }
    const line = lines[lines.length - 1].line;
    // The frame with a state carries the state of its time: a failed state frame before it is old now.
    if (hasState) this.forgetState(specKey(spec));
    this.chain(spec, async () => {
      try {
        await backend.sync(spec, {
          lines,
          ...(m.first === true ? { first: true } : {}),
          ...(hasState ? { state: isObject(m.state) ? (m.state as Record<string, unknown>) : null, turn: parseTurn(m.turn) } : {}),
        });
        this.send(ws, { type: "synced", spec: wireSpec(spec), line });
      } catch (error) {
        this.options.log({ event: "sync_failed", repoKey: spec.repoKey, slug: spec.slug, reason: failureReason(error) });
        this.send(ws, { type: "synced", spec: wireSpec(spec), line, error: storeText(error, "The relay cannot apply the lines now.") });
      }
    });
  }

  /** The spec's frames (sync and gone) apply in order: one promise chain per spec (or bench). */
  private chain(spec: SpecAddress | string, work: () => Promise<void>): void {
    const key = typeof spec === "string" ? spec : specKey(spec);
    const previous = this.syncChains.get(key) ?? Promise.resolve();
    const next = previous.then(work);
    this.syncChains.set(key, next);
    void next.finally(() => {
      if (this.syncChains.get(key) === next) this.syncChains.delete(key);
    });
  }

  private stateFrame(ws: WebSocket, m: Record<string, unknown>): void {
    const backend = this.options.backend;
    const spec = parseSpec(m.spec);
    const refused = this.notWelcomed(ws) ?? (!spec || !isObject(m.state) ? "The state frame needs a spec and a state object." : null);
    if (!backend || !spec || !isObject(m.state) || refused !== null) {
      this.refuse(ws, "state", refused ?? "The state frame is not valid.");
      return;
    }
    const entry: StateEntry = { ws, spec, state: m.state as Record<string, unknown>, turn: parseTurn(m.turn) };
    // A newer state frame replaces a failed one that waits for its retry.
    this.forgetState(specKey(spec));
    this.latestStates.set(specKey(spec), entry);
    this.applyState(entry);
  }

  /**
   * Apply a state frame after the earlier frames of its spec. When Temporal
   * fails, keep it and try again every stateRetryMs, until it applies, a newer
   * state frame or a sync frame with a state comes for the spec, or the agent
   * disconnects.
   */
  private applyState(entry: StateEntry): void {
    const backend = this.options.backend!;
    const key = specKey(entry.spec);
    this.chain(entry.spec, async () => {
      try {
        await backend.state(entry.spec, entry.state, entry.turn);
        if (this.latestStates.get(key) === entry) this.latestStates.delete(key);
      } catch {
        this.options.log({ event: "state_failed" });
        if (this.latestStates.get(key) !== entry || entry.ws.readyState !== WebSocket.OPEN) return;
        entry.timer = setTimeout(() => {
          entry.timer = undefined;
          if (this.latestStates.get(key) !== entry || entry.ws.readyState !== WebSocket.OPEN) return;
          this.applyState(entry);
        }, this.options.stateRetryMs ?? DEFAULT_STATE_RETRY_MS);
        entry.timer.unref();
      }
    });
  }

  /** Stop the retry of the spec's failed state frame (a newer frame came). */
  private forgetState(key: string): void {
    const entry = this.latestStates.get(key);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.latestStates.delete(key);
  }

  private gone(ws: WebSocket, m: Record<string, unknown>): void {
    const backend = this.options.backend;
    const spec = parseSpec(m.spec);
    const refused = this.notWelcomed(ws) ?? (!spec ? "The gone frame needs a spec." : null);
    if (!backend || !spec || refused !== null) {
      const text = refused ?? "The gone frame is not valid.";
      this.options.log({ event: "agent_frame_refused", frame: "gone", reason: text });
      if (spec) this.send(ws, { type: "gone-ok", spec: wireSpec(spec), error: text });
      else this.send(ws, { type: "error", frame: "gone", text });
      return;
    }
    this.chain(spec, async () => {
      try {
        await backend.gone(spec);
        this.options.log({ event: "spec_gone" });
        this.send(ws, { type: "gone-ok", spec: wireSpec(spec) });
      } catch (error) {
        this.options.log({ event: "gone_failed" });
        this.send(ws, { type: "gone-ok", spec: wireSpec(spec), error: storeText(error, "The relay cannot apply it now.") });
      }
    });
  }

  private failPending(ws: WebSocket): void {
    for (const [id, call] of this.pending) {
      if (call.socket !== ws) continue;
      this.pending.delete(id);
      clearTimeout(call.timer);
      // The Mac connected again (for example, after a wake) while this call was on
      // the old connection. The call may have run, so do not say "offline".
      const text = this.connected
        ? "The connection to the Mac dropped during the call, and the Mac connected again. The call may have run on the Mac. Check the result before you call again."
        : this.offlineText();
      call.resolve({ ok: false, text });
    }
  }

  /**
   * The agent's socket after a probe, or null when the Mac is offline. When the
   * Mac connects again during the probe (it woke up), the call uses the new socket.
   */
  private async liveSocket(): Promise<WebSocket | null> {
    let ws = this.socket;
    for (let tries = 0; tries < 2; tries++) {
      if (!ws || ws.readyState !== WebSocket.OPEN) return null;
      if ((await this.probe(ws)) && ws.readyState === WebSocket.OPEN) return ws;
      if (this.socket === ws) return null;
      ws = this.socket;
    }
    return null;
  }

  /** Send one tool call to the agent and wait for its result. Never rejects. */
  async call(tool: string, args: Record<string, unknown>, timeoutMs = this.options.callTimeoutMs): Promise<CallResult> {
    const ws = await this.liveSocket();
    if (!ws) return { ok: false, text: this.offlineText(), offline: true };

    const id = randomUUID();
    return new Promise<CallResult>((resolve) => {
      const seconds = timeoutMs / 1000;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, text: `The Mac did not answer in time (${seconds} seconds).` });
      }, timeoutMs);
      this.pending.set(id, { socket: ws, resolve, timer });

      ws.send(JSON.stringify({ type: "call", id, tool, arguments: args }), (error) => {
        if (!error) return;
        const call = this.pending.get(id);
        if (!call) return;
        this.pending.delete(id);
        clearTimeout(call.timer);
        resolve({ ok: false, text: this.offlineText(), offline: true });
      });
    });
  }

  close(): void {
    for (const [id, call] of this.pending) {
      this.pending.delete(id);
      clearTimeout(call.timer);
      call.resolve({ ok: false, text: this.offlineText() });
    }
    this.socket?.terminate();
    this.socket = null;
    this.wss.close();
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A spec address from a frame: a 12-hex repoKey and a slug. */
export function parseSpec(value: unknown): SpecAddress | null {
  if (!isObject(value)) return null;
  const { repoKey, slug, repo } = value;
  if (typeof repoKey !== "string" || !/^[0-9a-f]{12}$/.test(repoKey)) return null;
  if (typeof slug !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(slug)) return null;
  return { repoKey, slug, ...(typeof repo === "string" && repo ? { repo } : {}) };
}

/**
 * A bench address from a frame: a 12-hex repoKey, and the repo path when it is
 * given; or the scope key of a view, area or Workspace bench, which has no repo.
 */
export function parseBench(value: unknown): BenchAddress | null {
  if (!isObject(value)) return null;
  const { repoKey, repo } = value;
  if (typeof repoKey !== "string") return null;
  if (scopeKindOf(repoKey)) return { repoKey };
  if (!/^[0-9a-f]{12}$/.test(repoKey)) return null;
  return { repoKey, ...(typeof repo === "string" && repo ? { repo } : {}) };
}

/** The longest name of a scope bench. */
export const MAX_BENCH_NAME = 200;

/** The most benches that one benches frame may carry. */
export const MAX_BENCHES = 500;

/** The first `max` UTF-16 units of a name, without half of a surrogate pair at the end. */
function cutName(name: string, max: number): string {
  if (name.length <= max) return name;
  const code = name.charCodeAt(max - 1);
  return name.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/** The entries of a benches frame. Null when an entry breaks a rule. */
export function parseBenchReports(value: unknown): BenchReport[] | null {
  if (!Array.isArray(value) || value.length > MAX_BENCHES) return null;
  const out: BenchReport[] = [];
  for (const item of value) {
    if (!isObject(item)) return null;
    const bench = parseBench(item);
    if (!bench || typeof item.open !== "boolean" || typeof item.canMessage !== "boolean") return null;
    if (item.turn !== null && item.turn !== undefined && !isObject(item.turn)) return null;
    const reason = typeof item.reason === "string" && item.reason ? item.reason.slice(0, 500) : null;
    const kind = scopeKindOf(bench.repoKey);
    if (kind) {
      // A scope bench: a name, the kind of its key, and the number of repos in its reach.
      // A name over the limit is cut, not refused: one long view name must not stop every bench.
      const { reach } = item;
      if (typeof item.name !== "string" || item.name.length === 0) return null;
      const name = cutName(item.name, MAX_BENCH_NAME);
      // A chat sends its reach as a list of repos; an older kind sends a count.
      const reachCount = Array.isArray(reach) ? reach.length : reach;
      if (item.kind !== kind || typeof reachCount !== "number" || !Number.isInteger(reachCount) || reachCount < 0) return null;
      // touched: the repos that a chat touched. Optional (an older app sends none); a bad list is dropped, not refused.
      const touched = Array.isArray(item.touched)
        ? item.touched.filter((t): t is string => typeof t === "string" && t.length > 0).slice(0, 200).map((t) => cutName(t, MAX_BENCH_NAME))
        : undefined;
      out.push({ repoKey: bench.repoKey, scope: { name, kind, reach: reachCount, ...(touched ? { touched } : {}), ...(item.archived === true ? { archived: true } : {}) }, open: item.open, turn: parseTurn(item.turn), canMessage: item.canMessage, reason });
      continue;
    }
    if (!bench.repo) return null;
    out.push({ repoKey: bench.repoKey, repo: bench.repo, open: item.open, turn: parseTurn(item.turn), canMessage: item.canMessage, reason });
  }
  return out;
}

/** The most archived repos that one frame may carry. */
export const MAX_ARCHIVED_REPOS = 1000;

/** The chain key of the archived repos list: no spec or bench key can be this. */
const ARCHIVED_CHAIN_KEY = "archived-repos";

/** The chain key of the areas: no spec or bench key can be this. */
const AREAS_CHAIN_KEY = "areas";

/** The most areas that one frame may carry. */
export const MAX_AREAS = 200;

/** The areas of a frame. A color that the relay does not know becomes null. Null when the list breaks a rule. */
export function parseAreas(value: unknown): Area[] | null {
  if (!Array.isArray(value) || value.length > MAX_AREAS) return null;
  const out: Area[] = [];
  for (const item of value) {
    if (!isObject(item) || typeof item.name !== "string" || !Array.isArray(item.repos)) return null;
    const repos = parseArchivedRepos(item.repos);
    if (!repos) return null;
    out.push({ name: cutName(item.name, MAX_BENCH_NAME), color: typeof item.color === "string" && AREA_COLORS.has(item.color) ? item.color : null, repos });
  }
  return out;
}

/** The "archivedRepos" of a frame: a list of repo paths. Null when it breaks a rule. */
export function parseArchivedRepos(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_ARCHIVED_REPOS) return null;
  if (!value.every((path) => typeof path === "string" && path.length > 0 && path.length <= 4096)) return null;
  return [...new Set(value as string[])];
}

/**
 * The chain key of a bench: no spec key can be this (a spec key has a slash),
 * and no bench key can make ARCHIVED_CHAIN_KEY (each bench key has the prefix).
 */
function benchChainKey(bench: { repoKey: string }): string {
  return `bench:${bench.repoKey}`;
}

function wireBench(bench: BenchAddress): BenchAddress {
  return { repoKey: bench.repoKey, ...(bench.repo ? { repo: bench.repo } : {}) };
}

function wireSpec(spec: SpecAddress, withRepo = false): SpecAddress {
  return { repoKey: spec.repoKey, slug: spec.slug, ...(withRepo && spec.repo ? { repo: spec.repo } : {}) };
}

/** A turn, with the wait, the question and the time from an app that sends them. A field that is not valid counts as missing. */
export function parseTurn(value: unknown): Turn | null {
  if (!isObject(value) || typeof value.turn !== "string") return null;
  const question = parseQuestion(value.question);
  return {
    turn: value.turn,
    needsYou: value.needsYou === true,
    ...(value.wait === "question" || value.wait === "permission" ? { wait: value.wait } : {}),
    ...(question ? { question } : {}),
    ...(typeof value.since === "string" && value.since.length <= 40 && !Number.isNaN(Date.parse(value.since)) ? { since: value.since } : {}),
    ...(Array.isArray(value.actions) ? { actions: value.actions.filter((a): a is string => typeof a === "string" && /^[a-z-]{1,40}$/.test(a)).slice(0, MAX_ACTIONS) } : {}),
  };
}

/** The most actions of one row. The phone leaves out an action that it does not know. */
const MAX_ACTIONS = 10;

/** The most parts of a question, the most options of a part, and the longest text of each. */
const MAX_QUESTIONS = 10;
const MAX_OPTIONS = 20;
const MAX_QUESTION_TEXT = 4000;

function parseQuestion(value: unknown): OpenQuestion | null {
  if (!isObject(value) || typeof value.id !== "string" || !value.id || value.id.length > 200 || !Array.isArray(value.questions)) return null;
  const text = (v: unknown) => (typeof v === "string" ? cutName(v, MAX_QUESTION_TEXT) : "");
  const questions = value.questions
    .slice(0, MAX_QUESTIONS)
    .filter(isObject)
    .map((q) => ({
      header: text(q.header),
      question: text(q.question),
      multiSelect: q.multiSelect === true,
      options: (Array.isArray(q.options) ? q.options : [])
        .slice(0, MAX_OPTIONS)
        .filter(isObject)
        .map((o) => ({ label: text(o.label), description: text(o.description) })),
    }));
  return questions.length > 0 ? { id: value.id, questions } : null;
}

/** The most lines that one sync frame may carry. The agent sends at most 200. */
export const MAX_SYNC_LINES = 1000;

/**
 * The lines of a sync frame: at least one, each with an integer line number
 * of 1 or more and an event object, in strictly ascending order. Null when
 * the frame breaks a rule.
 */
export function parseLines(value: unknown): Array<{ line: number; event: Record<string, unknown> }> | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SYNC_LINES) return null;
  const lines: Array<{ line: number; event: Record<string, unknown> }> = [];
  for (const item of value) {
    if (!isObject(item)) return null;
    const { line, event } = item;
    if (typeof line !== "number" || !Number.isInteger(line) || line < 1 || !isObject(event)) return null;
    if (lines.length > 0 && line <= lines[lines.length - 1].line) return null;
    lines.push({ line, event });
  }
  return lines;
}

/** The "toLine" of a linesInStore sync frame: an integer of 0 or more. Null when it breaks the rule. */
export function parseToLine(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

/** The most attachments that one message line of a linesInStore frame may carry. */
export const MAX_LINE_ATTACHMENTS = 100;

/**
 * The "attachments" of a linesInStore sync frame: for each message line with
 * files, the attachments as the Mac uploaded them,
 * [{"line":<n>,"attachments":[{objectKey|error, filename, contentType, size, sha256}]}].
 * Null when the list breaks a rule.
 */
export function parseUploads(value: unknown): Map<number, Array<Record<string, unknown>>> | null {
  if (!Array.isArray(value) || value.length > MAX_SYNC_LINES) return null;
  const out = new Map<number, Array<Record<string, unknown>>>();
  for (const item of value) {
    if (!isObject(item)) return null;
    const { line, attachments } = item;
    if (typeof line !== "number" || !Number.isInteger(line) || line < 1 || out.has(line)) return null;
    if (!Array.isArray(attachments) || attachments.length > MAX_LINE_ATTACHMENTS || !attachments.every(isObject)) return null;
    out.set(line, attachments as Array<Record<string, unknown>>);
  }
  return out;
}

/** The line number of the last entry of a frame's lines, for an error answer. Null when there is none. */
function lastLineNumber(value: unknown): number | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const last = value[value.length - 1];
  return isObject(last) && typeof last.line === "number" && Number.isInteger(last.line) ? last.line : null;
}
