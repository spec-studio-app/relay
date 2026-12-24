// The rules of the iPhone app, as plain functions: a paired phone (its name,
// cursors, mutes and settings), the pairing code, and the rows of the inbox
// (docs/phone-wire.md).
//
// Keep this file free of Node APIs, as the other rules.
import {
  BENCH_ARCHIVED_TEXT,
  BENCH_GONE_TEXT,
  SCOPE_BENCH_GONE_TEXT,
  effectiveTurn,
  isPaused,
  pauseOf,
  lastStatus,
  mirrorFields,
  questionText,
  referenceTitle,
  type BenchState,
  type OpenQuestion,
  type SpecWorkflowState,
  type Turn,
} from "./types.js";
import type { ThreadInfo } from "./threadRules.js";

// ---- a paired phone ----

export interface PhoneSettings {
  needsYou: boolean;
  messages: boolean;
}

export type PushEnvironment = "development" | "production";

/** The text of a notification. The push itself has only the ID. */
export interface Notice {
  id: string;
  /** Null for the test notification, and for a notification with two rows or more. */
  thread: string | null;
  kind: "needs-you" | "message" | "group" | "test";
  title: string;
  body: string;
  at: string;
}

export interface PhoneState {
  deployId: string;
  id: string;
  name: string;
  pairedAt: string;
  lastSeenAt: string | null;
  push: { token: string; environment: PushEnvironment } | null;
  settings: PhoneSettings;
  /** The threads that send this phone no notification. */
  mutes: string[];
  /** The last seq that the user saw on this phone, for each thread, with the thread's start. */
  cursors: Record<string, { gen: string; seq: number }>;
  /** The newest notices of this phone. */
  notices: Notice[];
}

/** The relay keeps this many notices for each phone. */
export const NOTICES_KEEP = 50;
export const MAX_MUTES = 1000;
/** The most paired phones. The oldest one leaves when a new one comes, as with the Macs. */
export const MAX_PHONES = 20;
/** A phone pairing code works this long. */
export const PHONE_CODE_TTL_MS = 10 * 60 * 1000;

export function initialPhone(deployId: string, phone: { id: string; name: string; pairedAt: string }): PhoneState {
  return {
    deployId,
    ...phone,
    lastSeenAt: null,
    push: null,
    settings: { needsYou: true, messages: true },
    mutes: [],
    cursors: {},
    notices: [],
  };
}

/** The number of the session's messages above the phone's cursor. */
export function unreadOf(phone: PhoneState, thread: string, info: ThreadInfo | null): number {
  if (!info) return 0;
  const cursor = phone.cursors[thread];
  const seen = cursor && cursor.gen === info.gen ? cursor.seq : 0;
  return info.session.filter((seq) => seq > seen).length;
}

/** Move the phone's cursor up to this seq. It never moves back, and never past the thread's end. False: no change. */
export function readUpTo(phone: PhoneState, thread: string, info: ThreadInfo, upTo: number): boolean {
  const old = phone.cursors[thread];
  const seen = old && old.gen === info.gen ? old.seq : 0;
  const seq = Math.min(upTo, info.last);
  if (seq <= seen) return false;
  phone.cursors[thread] = { gen: info.gen, seq };
  return true;
}

// ---- the paired phones and the live code (one document) ----

export interface PhoneRegistry {
  deployId: string;
  code: { hash: string; expiresAt: number } | null;
  /** `hash` is the SHA-256 (hex) of the phone's secret. */
  phones: Array<{ id: string; hash: string; name: string; pairedAt: string }>;
}

export function phoneCodeValid(s: PhoneRegistry, hash: string, now: number): boolean {
  return !!s.code && s.code.expiresAt > now && s.code.hash === hash;
}

/** Pair a phone with the live code. The code works once. Null: refused. Else the phones that had to leave. */
export function pairPhone(s: PhoneRegistry, codeHash: string, phone: PhoneRegistry["phones"][number], now: number): { removed: string[] } | null {
  if (!phoneCodeValid(s, codeHash, now)) return null;
  s.code = null;
  s.phones.push(phone);
  return { removed: s.phones.splice(0, Math.max(0, s.phones.length - MAX_PHONES)).map((p) => p.id) };
}

// ---- threads ----

/** The key of a thread, with the spec or the bench that it belongs to. */
export type ThreadRef = { kind: "spec"; repoKey: string; slug: string } | { kind: "chat"; repoKey: string };

export function threadKey(ref: ThreadRef): string {
  return ref.kind === "spec" ? `spec:${ref.repoKey}:${ref.slug}` : `chat:${ref.repoKey}`;
}

/** The spec or the chat of a thread key, or null when the key is not valid. */
export function parseThread(key: unknown): ThreadRef | null {
  if (typeof key !== "string") return null;
  const spec = /^spec:([0-9a-f]{12}):([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/.exec(key);
  if (spec) return { kind: "spec", repoKey: spec[1], slug: spec[2] };
  const chat = /^chat:(chat-[A-Za-z0-9-]{1,64})$/.exec(key);
  return chat ? { kind: "chat", repoKey: chat[1] } : null;
}

// ---- the inbox ----

export interface Area {
  name: string;
  color: string | null;
  repos: string[];
}

export const AREA_COLORS: ReadonlySet<string> = new Set(["blue", "purple", "green", "orange", "red", "yellow", "brown", "graphite"]);

export type Group = "needsYou" | "working" | "idle" | "napping";
/** The groups of the rows that the user put away. Only a phone that knows the actions gets them. */
export type Place = "paused" | "archived";

export interface Row {
  thread: string;
  kind: "spec" | "chat";
  slug: string | null;
  title: string;
  group: Group | Place;
  repos: Array<{ name: string; color: string | null }>;
  stage: string | null;
  status: string | null;
  note: string | null;
  line: string;
  since: string | null;
  unread: number;
  critter: string;
  actions?: string[];
}

export interface PullRequestFacts {
  /** The name of the repo. */
  repo: string;
  number: number;
  url: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  checks: "pending" | "passing" | "failing" | null;
  /** GitHub's decision, for example APPROVED. */
  review: string | null;
  /** The Mac could not read the PR: the other fields are the last known ones. */
  problem: boolean;
}

export interface ReferenceFacts {
  title: string;
  link: string;
  status: string | null;
  description: string | null;
}

/** What the pages of an open spec show beside its documents. A chat has none of it. */
export interface Details {
  /** In merge order. */
  prs: PullRequestFacts[];
  references: ReferenceFacts[];
}

/** What the relay keeps in memory of a spec or a chat, to make its row for each phone. */
export interface Facts {
  thread: string;
  ref: ThreadRef;
  /** The row with no color and no unread count. `repos` has the path of a spec's repo, or the names of a chat's repos. */
  title: string;
  repos: string[];
  stage: string | null;
  status: string | null;
  note: string | null;
  critter: string;
  turn: Turn | null;
  since: string | null;
  /** The start of the turn from the Mac app. Null when the app does not run: `since` is then a time of the relay. */
  turnSince: string | null;
  wait: "question" | "permission" | null;
  question: OpenQuestion | null;
  /** The inbox does not show it: paused, shipped, or a chat that left the Mac. */
  hidden: boolean;
  /** The group of a hidden row that a phone with the actions still lists. Such a row is quiet: no push, no count. */
  place: Place | null;
  /** What the user can do with the row, from the Mac. Null from an older app. */
  actions: string[] | null;
  shipped: boolean;
  details: Details;
}

/**
 * What the session waits for. A Mac app from before the iPhone sends only the
 * turn `permission`, for a question and for a permission prompt, with no
 * `since`. The app then shows that Claude asks on the Mac.
 */
function waitOf(turn: Turn | null): Facts["wait"] {
  if (!turn) return null;
  return turn.wait ?? (turn.turn === "permission" && !turn.since ? "question" : null);
}

function objects(value: unknown): Array<Record<string, unknown>> {
  return (Array.isArray(value) ? value : []).filter((v): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v));
}

/** The text with no spaces around it, or null when it is empty. */
function textOf(value: unknown): string | null {
  return (typeof value === "string" && value.trim()) || null;
}

function webLink(value: unknown): string | null {
  const text = textOf(value);
  return text && /^https?:\/\/[^/\s]/i.test(text) ? text : null;
}

/** The PRs and the references in the Mac's state of a spec (`studio show --json`). */
export function detailsOf(state: Record<string, unknown> | null): Details {
  // The order of the Mac: the given merge order, then the home repo, then the rest.
  const repos = objects(state?.repos)
    .map((repo, i) => ({ repo, order: typeof repo.mergeOrder === "number" ? repo.mergeOrder : repo.role === "home" ? 1000 : 2000 + i }))
    .sort((a, b) => a.order - b.order);
  const prs = repos.flatMap(({ repo }): PullRequestFacts[] => {
    const pr = objects([repo.pr])[0];
    if (!pr || typeof pr.number !== "number" || !Number.isInteger(pr.number)) return [];
    const word = (value: unknown) => textOf(value)?.toLowerCase();
    const [state, checks] = [word(pr.state), word(pr.checks)];
    return [
      {
        repo: lastPart(textOf(repo.path) ?? ""),
        number: pr.number,
        url: webLink(pr.url) ?? "",
        // With no state, the Mac did not read the new PR yet.
        state: state === "closed" || state === "merged" ? state : "open",
        draft: pr.draft === true,
        checks: checks === "pending" || checks === "passing" || checks === "failing" ? checks : null,
        review: textOf(pr.reviewDecision),
        problem: textOf(pr.pollError) !== null,
      },
    ];
  });
  const references = objects(state?.references).flatMap((r): ReferenceFacts[] => {
    const link = webLink(r.link);
    return link ? [{ title: referenceTitle(textOf(r.title), link), link, status: textOf(r.status), description: textOf(r.description) }] : [];
  });
  return { prs, references };
}

export function specFacts(s: SpecWorkflowState): Facts {
  const ref: ThreadRef = { kind: "spec", repoKey: s.spec.repoKey, slug: s.spec.slug };
  const fields = mirrorFields(s.state);
  const shipped = fields.stage === "merged";
  const pause = pauseOf(s.state);
  return {
    thread: threadKey(ref),
    ref,
    title: fields.title || s.spec.slug,
    repos: s.spec.repo ? [s.spec.repo] : [],
    stage: fields.stage || null,
    status: fields.status || null,
    note: (pause ? pause.note : fields.note) || null,
    critter: s.spec.slug,
    turn: effectiveTurn(s.turn, s.state),
    since: pause?.at ?? s.turn?.since ?? s.turnAt ?? lastStatus(s)?.at ?? null,
    turnSince: s.turn?.since ?? null,
    wait: waitOf(s.turn),
    question: s.turn?.question ?? null,
    hidden: shipped || isPaused(s.state) || s.dropped === true,
    place: pause && !shipped && s.dropped !== true ? "paused" : null,
    actions: s.turn?.actions ?? null,
    shipped,
    details: detailsOf(s.state),
  };
}

const LEFT_THE_MAC: ReadonlySet<string> = new Set([SCOPE_BENCH_GONE_TEXT, BENCH_GONE_TEXT, BENCH_ARCHIVED_TEXT]);

/** The facts of a chat, or null for a bench of another kind: the inbox has only specs and chats. */
export function chatFacts(s: BenchState): Facts | null {
  if (s.scope?.kind !== "chat") return null;
  const ref: ThreadRef = { kind: "chat", repoKey: s.bench.repoKey };
  const gone = s.reason !== null && LEFT_THE_MAC.has(s.reason);
  return {
    thread: threadKey(ref),
    ref,
    title: s.scope.name,
    repos: s.scope.touched ?? [],
    stage: null,
    status: null,
    note: null,
    critter: s.bench.repoKey,
    // A chat with no turn has no running session.
    turn: s.turn ?? { turn: "asleep", needsYou: false },
    since: s.turn?.since ?? s.turnAt ?? null,
    turnSince: s.turn?.since ?? null,
    wait: waitOf(s.turn),
    question: s.turn?.question ?? null,
    hidden: gone || s.scope.archived === true,
    place: s.scope.archived && !gone ? "archived" : null,
    actions: s.turn?.actions ?? null,
    shipped: false,
    details: { prs: [], references: [] },
  };
}

export function groupOf(turn: Turn | null): Group {
  if (turn?.needsYou) return "needsYou";
  if (turn?.turn === "working" || turn?.turn === "starting") return "working";
  return turn?.turn === "asleep" ? "napping" : "idle";
}

/** The status text of a turn, with the words of the Mac app. */
function headline(f: Facts): string {
  if (f.wait === "permission") return "Claude needs your permission";
  // With no question, the wait can be a permission prompt of an older Mac app.
  if (f.wait === "question" && f.question) return "Claude has a question for you";
  switch (f.turn?.turn) {
    case "working":
      return "Claude is working";
    case "starting":
      return "Claude wakes up";
    case "asleep":
      return "Claude is napping";
    case "permission":
    case "waiting":
      return "Claude waits for you";
    case "blocked":
      return "Waiting for you";
    default:
      return f.turn?.needsYou ? "Over to you" : "Claude is idle";
  }
}

/** The line of a row: a permission first, then the spec's note, then the turn. */
export function lineOf(f: Facts): string {
  if (f.place === "paused") return f.note ? `Paused: ${f.note}` : "Paused";
  if (f.place === "archived") return "Archived";
  if (f.wait === "permission") return headline(f);
  return f.note ?? headline(f);
}

/** The text of a "needs you" notification under the title. */
export function noticeBody(f: Facts): string {
  if (f.wait === "permission" || f.note || !f.question) return lineOf(f);
  return questionText(f.question) || lineOf(f);
}

function lastPart(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() || path;
}

/** The color of a repo: from the first area that has it. A chat gives the repo's name only. */
function colorOf(repo: string, areas: Area[]): string | null {
  const exact = areas.find((a) => a.repos.includes(repo));
  if (exact) return exact.color;
  if (repo.includes("/")) return null;
  return areas.find((a) => a.repos.some((path) => lastPart(path) === repo))?.color ?? null;
}

/** `actions`: the phone knows the actions, so the row has them. */
export function rowOf(f: Facts, areas: Area[], unread: number, actions = false): Row {
  return {
    thread: f.thread,
    kind: f.ref.kind,
    slug: f.ref.kind === "spec" ? f.ref.slug : null,
    title: f.title,
    group: f.place ?? groupOf(f.turn),
    repos: f.repos.map((repo) => ({ name: lastPart(repo), color: colorOf(repo, areas) })),
    stage: f.stage,
    status: f.status,
    note: f.note,
    line: lineOf(f),
    since: f.since,
    unread,
    critter: f.critter,
    ...(actions && f.actions ? { actions: f.actions } : {}),
  };
}

const GROUPS: Array<Group | Place> = ["needsYou", "working", "idle", "napping", "paused", "archived"];

/** The order of the inbox: the groups of the Mac. "Needs you" has the oldest first, each other group the newest first. */
export function sortRows(rows: Row[]): Row[] {
  const time = (row: Row) => (row.since ? Date.parse(row.since) || 0 : 0);
  return [...rows].sort((a, b) => {
    const group = GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group);
    if (group !== 0) return group;
    return (a.group === "needsYou" ? time(a) - time(b) : time(b) - time(a)) || (a.thread < b.thread ? -1 : 1);
  });
}
