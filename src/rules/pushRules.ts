// The rules of the notifications of the iPhones, as plain functions: when the
// user is away from the Mac, and the text of the one notification that holds
// all rows (docs/phone-wire.md, "Push").
//
// Keep this file free of Node APIs, as the other rules.

/** A row gives a notification at the earliest this long after its event. */
export const NEED_WAIT_MS = 60_000;
/** With no report of the Mac for this long, the user counts as away. */
export const OFFLINE_MS = 2 * 60_000;
export const DEFAULT_AWAY_MS = 5 * 60_000;
const MIN_AWAY_MS = 60_000;
const MAX_AWAY_MS = 60 * 60_000;
/** The most titles in the text of a group. The count is always of all rows. */
const MAX_TITLES = 20;

/** A `presence` frame of the Mac. `idleMs` is an age: the clocks of the Mac and the relay can differ. */
export interface PresenceReport {
  idleMs: number;
  locked: boolean;
  asleep: boolean;
  awayAfterMs: number;
}

/** What the relay knows of the user at the Mac, in its own time. */
export interface Presence {
  lastInputAt: number;
  reportedAt: number;
  gone: boolean;
  awayAfterMs: number;
}

/** The report of a frame, or null when the frame is not valid. */
export function parsePresence(m: Record<string, unknown>): PresenceReport | null {
  const { idleMs, locked, asleep, awayAfterMs } = m;
  if (typeof idleMs !== "number" || !Number.isFinite(idleMs) || idleMs < 0) return null;
  if (typeof awayAfterMs !== "number" || !Number.isFinite(awayAfterMs)) return null;
  if (typeof locked !== "boolean" || typeof asleep !== "boolean") return null;
  return { idleMs, locked, asleep, awayAfterMs: Math.min(Math.max(awayAfterMs, MIN_AWAY_MS), MAX_AWAY_MS) };
}

export function presenceOf(report: PresenceReport, now: number): Presence {
  return { lastInputAt: now - report.idleMs, reportedAt: now, gone: report.locked || report.asleep, awayAfterMs: report.awayAfterMs };
}

/** The time from which the user counts as away, when no newer report comes. 0: away now. Null: the Mac never reported. */
export function awayAt(presence: Presence | null): number {
  if (!presence || presence.gone) return 0;
  return Math.min(presence.lastInputAt + presence.awayAfterMs, presence.reportedAt + OFFLINE_MS);
}

/** One row of the notification. */
export interface GroupRow {
  thread: string;
  kind: "needs-you" | "message";
}

const isChat = (row: GroupRow) => row.thread.startsWith("chat:");

function count(n: number, one: string): string {
  return `${n} ${one}${n === 1 ? "" : "s"}`;
}

/** The text of a notification with two rows or more. `rows` has the rows that need the user first. */
export function groupText(rows: Array<GroupRow & { title: string }>): { title: string; body: string } {
  const needs = rows.filter((row) => row.kind === "needs-you");
  const messages = rows.length - needs.length;
  const chats = needs.filter(isChat).length;
  const specs = needs.length - chats;
  const who = [specs > 0 ? count(specs, "spec") : "", chats > 0 ? count(chats, "chat") : ""].filter(Boolean).join(" and ");
  const parts = [who ? `${who} ${needs.length === 1 ? "needs" : "need"} you` : "", messages > 0 ? count(messages, "new message") : ""];
  const titles = rows.slice(0, MAX_TITLES).map((row) => row.title).join(", ");
  return { title: parts.filter(Boolean).join(", "), body: rows.length > MAX_TITLES ? `${titles}…` : titles };
}

/** The text in the push itself, which Apple sees: never a title, a count or a message. */
export function generalText(rows: GroupRow[]): string {
  const [first] = rows;
  if (rows.length === 1) return first.kind === "message" ? "A session sent a message." : isChat(first) ? "A chat needs you." : "A spec needs you.";
  return rows.some((row) => row.kind === "needs-you") ? "Your sessions need you." : "Your sessions sent messages.";
}
