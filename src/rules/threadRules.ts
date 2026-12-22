// The thread of a spec or a chat, for the iPhone app: the messages of the
// session, of the user and of Claude AI, in one list with its own seqs
// (docs/phone-wire.md). A thread follows from the two inboxes: mergeThread
// adds what the thread does not have, so a merge that a crash prevented
// happens at the next one, and a second merge of the same state adds nothing.
//
// Keep this file free of Node APIs, as the other rules.
import { bounceOf } from "./inboxRules.js";
import type { Attachment, InboxMessage, Inboxes } from "./types.js";

/** A thread keeps this many of its newest messages. */
export const THREAD_KEEP = 200;
/** The most bytes of a thread's messages, as JSON. */
export const THREAD_MAX_BYTES = 1024 * 1024;

export interface ThreadMessage {
  id: string;
  /** The thread's own number. It is not the seq of an inbox. */
  seq: number;
  from: "session" | "user" | "claude-ai";
  via: "iphone" | "mac" | null;
  text: string;
  replyTo?: string;
  attachments?: Attachment[];
  at: string;
  /** For a message to the Mac: where it is. Null for each other message. */
  delivery: "waiting" | "delivered" | "failed" | null;
  /** The Mac's reason of a failed message. */
  reason?: string;
}

export interface ThreadState {
  deployId: string;
  thread: string;
  /** A new ID for each start of the thread: a cursor of an older start does not count. */
  gen: string;
  /** The spec's epoch that the thread belongs to. */
  epoch: number;
  nextSeq: number;
  /** The newest seq of each inbox that the thread took. */
  coordinatorSeq: number;
  macSeq: number;
  messages: ThreadMessage[];
}

/** What the merge reads: the state of a spec or a bench. */
export interface ThreadSource extends Inboxes<InboxMessage> {
  epoch?: number;
  threadFrom?: number;
}

export interface MergeResult {
  thread: ThreadState | null;
  /** The new messages, and the messages with a new delivery. Empty: nothing to write. */
  changed: ThreadMessage[];
  /** True when the thread starts with this merge. */
  made: boolean;
  /** True when messages that the thread had got a new seq: a late message of the Mac came before them. */
  reordered: boolean;
}

/**
 * A short text of the two inboxes: it is the same as long as a merge has
 * nothing to add. The store then writes no thread for a state frame.
 */
export function threadMark(s: ThreadSource | null): string {
  if (!s) return "";
  return `${s.epoch ?? 0} ${s.coordinator.nextSeq} ${s.mac.nextSeq} ${s.mac.messages.map((m) => m.seq).join(",")}`;
}

function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function size(message: ThreadMessage): number {
  return utf8Length(JSON.stringify(message)) + 1;
}

/** Keep the newest messages that fit. The newest one always stays, with a shorter text when it alone is too large. */
function trim(messages: ThreadMessage[]): ThreadMessage[] {
  const kept: ThreadMessage[] = [];
  let bytes = 0;
  for (let i = messages.length - 1; i >= 0 && kept.length < THREAD_KEEP; i--) {
    let message = messages[i];
    let length = size(message);
    if (bytes + length > THREAD_MAX_BYTES) {
      if (kept.length > 0) break;
      while (length > THREAD_MAX_BYTES && message.text.length > 0) {
        message = { ...message, text: message.text.slice(0, Math.floor(message.text.length / 2)) };
        length = size(message);
      }
    }
    kept.push(message);
    bytes += length;
  }
  return kept.reverse();
}

function time(message: ThreadMessage): number {
  const at = Date.parse(message.at);
  return Number.isNaN(at) ? 0 : at;
}

/**
 * Bring the thread up to the state of its spec or chat. `newId` gives the ID
 * of a new thread. The result's thread is null when there is no message yet.
 */
export function mergeThread(
  old: ThreadState | null,
  source: ThreadSource,
  where: { deployId: string; thread: string },
  newId: () => string,
): MergeResult {
  const epoch = source.epoch ?? 0;
  const made = !old || old.epoch !== epoch;
  const base: ThreadState = made
    ? { ...where, gen: newId(), epoch, nextSeq: 1, coordinatorSeq: (source.threadFrom ?? 1) - 1, macSeq: 0, messages: [] }
    : old;

  const waiting = new Set(source.mac.messages.map((m) => m.id));
  const bounces = new Map<string, string>();
  for (const m of source.coordinator.messages) {
    const bounce = bounceOf(m);
    if (bounce) bounces.set(bounce.id, bounce.reason);
  }
  const delivered = (id: string): Pick<ThreadMessage, "delivery" | "reason"> => {
    if (waiting.has(id)) return { delivery: "waiting" };
    const reason = bounces.get(id);
    return reason === undefined ? { delivery: "delivered" } : { delivery: "failed", reason };
  };

  const changed: ThreadMessage[] = [];
  const known = base.messages.map((m) => {
    if (m.delivery !== "waiting" || waiting.has(m.id)) return m;
    const next = { ...m, ...delivered(m.id) };
    changed.push(next);
    return next;
  });

  // The new messages of both inboxes. The one of the iPhone is in both: it counts once.
  const ids = new Set(known.map((m) => m.id));
  const fresh: ThreadMessage[] = [];
  const add = (m: InboxMessage, from: ThreadMessage["from"], via: ThreadMessage["via"], state: Pick<ThreadMessage, "delivery" | "reason">) => {
    if (ids.has(m.id)) return;
    ids.add(m.id);
    fresh.push({
      id: m.id,
      seq: 0,
      from,
      via,
      text: m.text,
      ...(m.replyTo ? { replyTo: m.replyTo } : {}),
      ...(m.attachments ? { attachments: m.attachments } : {}),
      at: m.createdAt,
      ...state,
    });
  };
  for (const m of source.coordinator.messages) {
    // A bounce note is the reason of the message that it answers, not a message of the session.
    if (m.seq <= base.coordinatorSeq || bounceOf(m)) continue;
    if (m.from === "user" && m.via === "iphone") add(m, "user", "iphone", delivered(m.id));
    else add(m, m.from === "user" ? "user" : "session", m.from === "user" ? "mac" : null, { delivery: null });
  }
  for (const m of source.mac.messages) {
    if (m.seq <= base.macSeq) continue;
    if (m.via === "iphone") add(m, "user", "iphone", { delivery: "waiting" });
    else add(m, "claude-ai", null, { delivery: "waiting" });
  }
  changed.push(...fresh);
  if (changed.length === 0) return { thread: made ? null : old, changed, made: false, reordered: false };
  fresh.sort((a, b) => time(a) - time(b));
  // A message of the Mac can come late: the newer messages that the relay got meanwhile move after it.
  // A message of the session never moves: a new seq is above the phones' cursors, so it would be unread again.
  const late = fresh.find((m) => m.from === "session" || m.via === "mac");
  const answered = new Set(fresh.map((m) => m.replyTo));
  let stay = known.length;
  const moves = (m: ThreadMessage) => (m.from === "claude-ai" || m.via === "iphone") && time(m) > time(late!) && !answered.has(m.id);
  while (late && stay > 0 && moves(known[stay - 1])) stay--;
  const reordered = stay < known.length;
  let nextSeq = base.nextSeq;
  const end = [...known.slice(stay), ...fresh].sort((a, b) => time(a) - time(b)).map((m) => ({ ...m, seq: nextSeq++ }));
  const messages = [...known.slice(0, stay), ...end];
  const now = new Map(messages.map((m) => [m.id, m]));
  return {
    thread: {
      ...base,
      nextSeq,
      coordinatorSeq: Math.max(base.coordinatorSeq, source.coordinator.nextSeq - 1),
      macSeq: Math.max(base.macSeq, source.mac.nextSeq - 1),
      messages: trim(messages),
    },
    changed: changed.map((m) => now.get(m.id)!),
    made,
    reordered,
  };
}

/** What the unread count needs from a thread: its start, its last seq, and the seqs of the session's messages. */
export interface ThreadInfo {
  gen: string;
  last: number;
  session: number[];
}

export function threadInfo(thread: ThreadState): ThreadInfo {
  return { gen: thread.gen, last: thread.nextSeq - 1, session: thread.messages.filter((m) => m.from === "session").map((m) => m.seq) };
}
