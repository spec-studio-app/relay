// Types shared by the workflows and the relay.
// This file runs in the workflow sandbox too: keep it free of Node APIs. It has
// no Temporal import, so the JSON store can use it (the search attributes are
// in searchAttributes.ts).
export interface SpecAddress {
  repoKey: string;
  slug: string;
  repo?: string;
}

export interface Attachment {
  /** Missing when the upload failed: then `error` says why. */
  objectKey?: string;
  error?: string;
  filename: string;
  contentType: string;
  size: number;
  sha256: string;
}

/** The fields that every inbox message has, for a spec or a bench. */
export interface InboxMessage {
  id: string;
  seq: number;
  /** `user`: the user wrote it on the iPhone (`via`), or in the spec's terminal, and Spec Studio copied it (a local answer). */
  from: "coordinator" | "session" | "user";
  text: string;
  replyTo?: string;
  attachments?: Attachment[];
  createdAt: string;
  /** The user wrote the message on the paired iPhone. Only the phone hub sets it. */
  via?: "iphone";
  /** The ID of the session's question that the message answers. Only with `via`. */
  answers?: string;
  /** The text of that question, for a question that is gone when the message comes. */
  answersText?: string;
}

/** A message of a spec. */
export interface Message extends InboxMessage {
  spec: { repoKey: string; slug: string };
  stage: string;
}

/**
 * The two inboxes of a spec or a bench. `mac`: the messages from Claude AI that
 * wait for the Mac; the agent's ack removes them. `coordinator`: the messages
 * for Claude AI. Reads do not remove them, so each chat keeps its own cursor.
 * `readUpTo` is the highest seq that any read returned: a message above it is
 * unread.
 */
export interface Inboxes<M extends InboxMessage = InboxMessage> {
  mac: { nextSeq: number; messages: M[] };
  coordinator: { nextSeq: number; messages: M[]; readUpTo: number };
}

export interface Turn {
  turn: string;
  needsYou: boolean;
  /** What the session waits for in the terminal. Missing when it does not wait, or from an older app. */
  wait?: "question" | "permission";
  /** The question that is open in the terminal. */
  question?: OpenQuestion;
  /** The time of the last change of the turn, from the app. */
  since?: string;
  /** What the user can do with the row now, from the app (docs/phone-wire.md). Missing from an older app. */
  actions?: string[];
}

/** A question of the session with its options, as the agent sends it (docs/phone-wire.md). */
export interface OpenQuestion {
  id: string;
  questions: Array<{ header: string; question: string; multiSelect: boolean; options: Array<{ label: string; description: string }> }>;
}

/** What a spec and a bench keep about their turn, for the iPhone app. */
export interface TurnMemory {
  /** The relay's time when it first saw the turn of now. For an app that sends no `since`. */
  turnAt?: string;
  /** The newest questions of the session, with their text: a late answer still names its question. */
  questions?: Array<{ id: string; text: string }>;
}

/** The session's newest questions that the relay keeps for each spec and bench. */
export const QUESTIONS_KEEP = 5;

/** The text of a question: the text of each of its parts, one on each line. */
export function questionText(question: OpenQuestion): string {
  return question.questions.map((q) => q.question).join("\n");
}

/** Keep the time of a new turn and the text of a new question. `before` is the turn before the change. */
export function noteTurn(memory: TurnMemory, before: Turn | null, after: Turn | null, at: string): void {
  if (before?.turn !== after?.turn || before?.needsYou !== after?.needsYou) memory.turnAt = at;
  const question = after?.question;
  if (!question || memory.questions?.some((q) => q.id === question.id)) return;
  memory.questions = [...(memory.questions ?? []), { id: question.id, text: questionText(question) }].slice(-QUESTIONS_KEEP);
}

/** The turn as the MCP tools and the lists show it: its kind and whether it needs the user. */
export function plainTurn(turn: Turn | null): Turn | null {
  return turn ? { turn: turn.turn, needsYou: turn.needsYou } : null;
}

export interface ActivityLine {
  line: number;
  event: Record<string, unknown>;
}

/** The fields of the mirror that the relay reads from `studio show --json`. */
export interface MirrorFields {
  title: string;
  stage: string;
  status: string;
  note: string | null;
  mode: string;
  prs: unknown[];
  loop: unknown | null;
}

export interface SpecWorkflowState extends TurnMemory {
  deployId: string;
  spec: SpecAddress;
  /** The last `studio show --json` of the spec. */
  state: Record<string, unknown> | null;
  turn: Turn | null;
  /** The last activity line that the workflow applied (0: none). */
  line: number;
  /** The relay's time when it applied that line. */
  syncedAt: string | null;
  /** The last 20 activity events. */
  events: ActivityLine[];
  /** Messages from Claude AI that wait for the Mac. The agent's `delivered` removes them. */
  mac: { nextSeq: number; messages: Message[] };
  /**
   * Messages for Claude AI. Reads do not remove them, so each chat keeps its own
   * cursor. `readUpTo` is the highest seq that any read returned: a message
   * above it is unread, and PendingForCoordinator is true while one exists.
   */
  coordinator: { nextSeq: number; messages: Message[]; readUpTo: number };
  /** True after a merged line or a gone frame. The workflow ends when no message waits, after the grace period. */
  finished: boolean;
  /** True after the agent's gone frame: the spec no longer exists on the Mac. */
  dropped?: boolean;
  /**
   * The time (`t`) of the newest synced status change (STATUS_KINDS). Missing
   * in runs from before it: then the newest status change in `events` counts.
   */
  lastStatusAt?: string | null;
  /** The activity line of that status change: it orders a status change and a message in the same second. */
  lastStatusLine?: number | null;
  /** The activity line of the newest synced message event. */
  lastMessageLine?: number | null;
  /** The time of the coordinator's newest message (they leave the Mac inbox after the ack). */
  lastSentAt?: string | null;
  /** Continue as new after this many updates in one run. */
  updateLimit: number;
  /**
   * A finished spec with empty inboxes stays open this long after its last
   * update (the default when missing: FINISHED_GRACE_MS), so the links in a
   * read stay valid and late updates still apply.
   */
  graceMs?: number;
  /** It goes up each time the spec starts again with the same slug: the thread of the iPhone app then starts again too. */
  epoch?: number;
  /** The first seq of the coordinator inbox that belongs to this start of the spec (missing: all). */
  threadFrom?: number;
  /** A dropped spec: the messages that waited for the Mac at the drop. They wait again when the same spec comes back. */
  held?: Message[];
  /** After a return of the same spec: the last line from before the drop. The Mac sends the lines up to it again. */
  seenLine?: number;
}

/** A finished spec's workflow ends this long after its last update. */
export const FINISHED_GRACE_MS = 60 * 60 * 1000;

/** The send validator's refusal for a spec that no longer exists on the Mac. */
export const DROPPED_TEXT = "The spec no longer exists on the Mac.";

/** Why a message for the Mac went back to Claude AI when the first sync of a new spec with the same slug came. */
export const RECREATED_TEXT = "The spec was made again on the Mac, as a new spec with the same slug. Send the message again.";

/** The validators' refusal while a finished spec's workflow removes its data and ends. */
export const CLOSING_TEXT = "The spec is finished, and the relay is removing its data.";

export const EVENT_LIMIT = 20;
/** The coordinator inbox keeps this many of its newest messages. */
export const COORDINATOR_KEEP = 200;
export const DEFAULT_UPDATE_LIMIT = 2000;

export function initialSpecState(
  deployId: string,
  spec: SpecAddress,
  updateLimit = DEFAULT_UPDATE_LIMIT,
  graceMs = FINISHED_GRACE_MS,
): SpecWorkflowState {
  return {
    deployId,
    spec,
    state: null,
    turn: null,
    line: 0,
    syncedAt: null,
    events: [],
    mac: { nextSeq: 1, messages: [] },
    coordinator: { nextSeq: 1, messages: [], readUpTo: 0 },
    finished: false,
    updateLimit,
    graceMs,
  };
}

/**
 * The ID of a spec workflow. The deploy ID is in it, so two relays on one
 * namespace never share a spec workflow.
 */
export function specWorkflowId(deployId: string, repoKey: string, slug: string): string {
  return `spec-${deployId}-${repoKey}-${slug}`;
}

export function relayConfigWorkflowId(deployId: string): string {
  return `relay-config-${deployId}`;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Read the mirror fields from `studio show --json`. Missing fields give empty values. */
export function mirrorFields(state: Record<string, unknown> | null): MirrorFields {
  const s = state ?? {};
  const repos = Array.isArray(s.repos) ? (s.repos as Array<Record<string, unknown>>) : [];
  const prs = repos.map((r) => (r && typeof r === "object" ? r.pr : null)).filter((pr) => pr !== null && pr !== undefined);
  const loops = Array.isArray(s.loops) ? (s.loops as Array<Record<string, unknown>>) : [];
  const last = loops.length > 0 ? loops[loops.length - 1] : null;
  const loop = s.loop ?? s.activeLoop ?? (last && !last.endedAt ? last : null);
  const note = typeof s.statusNote === "string" ? s.statusNote : typeof s.note === "string" ? s.note : null;
  return {
    title: text(s.title),
    stage: text(s.stage),
    status: text(s.status),
    note,
    mode: text(s.mode) || (state ? "guided" : ""),
    prs,
    loop: loop ?? null,
  };
}

/** True when the state has a `paused` object (the user paused the spec in Spec Studio). */
export function isPaused(state: Record<string, unknown> | null): boolean {
  const paused = state?.paused;
  return !!paused && typeof paused === "object";
}

/**
 * The turn of a spec. The sync's turn comes from the app's turns.json; when the
 * app does not run it is null, and the turn comes from the state the way
 * `studio specs` does it: blocked and awaiting-approval need the user.
 * A merged spec is merged, also when it is paused. A paused spec never needs
 * the user, whatever its status.
 *
 * `archived`: the repo of the spec is in the archived list that the Mac sent
 * last. Such a spec never needs the user: a turn from the app keeps its kind
 * with needsYou false, and with no turn the kind is archived (merged and
 * paused still win). The spec workflows do not know the list, so only the
 * relay's tools pass it.
 */
export function effectiveTurn(turn: Turn | null, state: Record<string, unknown> | null, archived = false): Turn | null {
  if (turn) return { turn: turn.turn, needsYou: turn.needsYou && !archived };
  if (!state) return archived ? { turn: "archived", needsYou: false } : null;
  const { stage, status } = mirrorFields(state);
  if (stage === "merged") return { turn: "merged", needsYou: false };
  if (isPaused(state)) return { turn: "paused", needsYou: false };
  if (archived) return { turn: "archived", needsYou: false };
  switch (status) {
    case "blocked":
      return { turn: "blocked", needsYou: true };
    case "awaiting-approval":
      return { turn: "yours", needsYou: true };
    case "working":
      return { turn: "working", needsYou: false };
    case "idle":
      return { turn: "idle", needsYou: false };
    case "draft":
      return { turn: "asleep", needsYou: false };
    default:
      return null;
  }
}

/** The activity events that change the stage or the status of a spec. */
export const STATUS_KINDS: ReadonlySet<string> = new Set(["status", "approved", "went-back", "merged", "loop-ended"]);

/** The latest status change: the mirror's stage, status and note, and the time of the newest status event. */
export interface StatusChange {
  stage: string;
  status: string;
  note: string | null;
  at: string;
}

/** The newest status event (its time and line), from the state or else from the last events. */
export function lastStatus(s: SpecWorkflowState): { at: string; line: number | null } | null {
  if (typeof s.lastStatusAt === "string") return { at: s.lastStatusAt, line: s.lastStatusLine ?? null };
  for (let i = s.events.length - 1; i >= 0; i--) {
    const event = s.events[i].event;
    if (STATUS_KINDS.has(String(event.kind)) && typeof event.t === "string") return { at: event.t, line: s.events[i].line };
  }
  return null;
}

/** The spec's latest status change, or null when no status event was synced. */
export function statusChange(s: SpecWorkflowState): StatusChange | null {
  const status = lastStatus(s);
  if (!status) return null;
  const { stage, status: value, note } = mirrorFields(s.state);
  return { stage, status: value, note, at: status.at };
}

/** The time of the thread's newest message: in the coordinator inbox, or the coordinator's last send. */
export function lastMessageAt(s: SpecWorkflowState): string | null {
  const times = s.coordinator.messages.map((m) => m.createdAt);
  if (typeof s.lastSentAt === "string") times.push(s.lastSentAt);
  let newest: string | null = null;
  for (const time of times) {
    if (newest === null || Date.parse(time) > Date.parse(newest)) newest = time;
  }
  return newest;
}

/**
 * True when the spec changed after the thread's newest message. The Mac writes
 * whole seconds, so a status change and a message line in the same second are
 * ordered by their activity lines: `studio message` then `studio status` is stale.
 */
export function isStale(s: SpecWorkflowState): boolean {
  const status = lastStatus(s);
  const message = lastMessageAt(s);
  if (!status || !message) return false;
  const at = Date.parse(status.at);
  const last = Date.parse(message);
  if (Number.isNaN(at) || Number.isNaN(last)) return false;
  if (at !== last) return at > last;
  // The same time: a coordinator's send (the relay's time) is not a line; a synced message is.
  const sent = typeof s.lastSentAt === "string" && Date.parse(s.lastSentAt) === last;
  if (sent) return false;
  return status.line !== null && typeof s.lastMessageLine === "number" && status.line > s.lastMessageLine;
}

export function unreadForCoordinator(s: Pick<Inboxes, "coordinator">): number {
  return s.coordinator.messages.filter((m) => m.seq > s.coordinator.readUpTo).length;
}

/** Memo of a spec workflow: what `list_specs` shows without a query. */
export interface SpecMemo {
  repo: string | null;
  title: string;
  stage: string;
  status: string;
  note: string | null;
  mode: string;
  turn: Turn | null;
  line: number;
  syncedAt: string | null;
  waitingForMac: number;
  unreadForCoordinator: number;
  /** True when the spec no longer exists on the Mac (missing in older memos). */
  dropped?: boolean;
  /** The pause of a spec that is not merged: its time and note (missing when the spec is not paused). */
  paused?: PauseInfo;
  /** The outside sources of the spec (missing when it has none, and in older memos). */
  references?: ReferenceInfo[];
}

/** One outside source of a spec, as the Mac mirrors it: a ticket, a thread, an artifact. */
export interface ReferenceInfo {
  /** The shown title: the given title, or "host · last path part" of the link, as the app shows it. */
  title: string;
  link: string;
  status: string | null;
  description?: string;
}

/** The title that the app shows for a reference: the given title, or "host · last path part" of the link. */
export function referenceTitle(title: string | null, link: string): string {
  if (title) return title;
  try {
    const url = new URL(link.trim());
    // The host as the link writes it: the app keeps its letter case, and URL lowercases it.
    const written = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^:/?#]*)/i.exec(link.trim())?.[1] ?? "";
    if (!written) return link;
    const host = written.startsWith("www.") ? written.slice(4) : written;
    const last = url.pathname.split("/").filter((part) => part.length > 0).at(-1);
    return last ? `${host} · ${decodeURIComponent(last)}` : host;
  } catch {
    return link;
  }
}

/** The references of a state, in order: each one with a link. Empty when it has none. */
export function referencesOf(state: Record<string, unknown> | null): ReferenceInfo[] {
  const list = state?.references;
  if (!Array.isArray(list)) return [];
  return list
    .filter((r): r is Record<string, unknown> => !!r && typeof r === "object" && typeof (r as { link?: unknown }).link === "string")
    .map((r) => {
      const description = typeof r.description === "string" && r.description.trim() ? r.description.trim() : undefined;
      return {
        title: referenceTitle(typeof r.title === "string" && r.title.trim() ? r.title.trim() : null, r.link as string),
        link: r.link as string,
        status: typeof r.status === "string" && r.status.trim() ? r.status.trim() : null,
        ...(description ? { description } : {}),
      };
    });
}

/** The pause of a spec, from the `paused` field of its state. */
export interface PauseInfo {
  at: string | null;
  note: string | null;
}

/** The pause of a spec that is not merged, or null. A merged stage wins over the pause. */
export function pauseOf(state: Record<string, unknown> | null): PauseInfo | null {
  if (!state || !isPaused(state) || mirrorFields(state).stage === "merged") return null;
  const paused = state.paused as { at?: unknown; note?: unknown };
  const at = typeof paused.at === "string" && paused.at ? paused.at : null;
  const note = typeof paused.note === "string" && paused.note.trim() ? paused.note.trim() : null;
  return { at, note };
}

// ---- relay-config workflow ----

export interface StoredToken {
  clientId: string;
  scopes: string[];
  resource?: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

export interface StoredClient {
  /** The OAuth client information (RFC 7591), as JSON. */
  client: Record<string, unknown> & { client_id: string };
  signedIn: boolean;
}

export interface RelayConfigState {
  deployId: string;
  /** SHA-256 (hex) of each paired agent secret. */
  agents: Array<{ hash: string; pairedAt: string }>;
  pairCode: { hash: string; expiresAt: number } | null;
  /** Clients in registration order. */
  clients: StoredClient[];
  access: Record<string, StoredToken>;
  refresh: Record<string, StoredToken>;
  /** The repos from the agent's last hello, and its time. */
  repos: { repos: string[]; at: string } | null;
  /**
   * The archived repos (paths) from the agent's last benches frame or hello
   * that had `archivedRepos`, and its time. Null (or missing, in a state from
   * an older relay) when no agent sent the list: then no repo counts as archived.
   */
  archivedRepos?: { repos: string[]; at: string } | null;
  updateLimit: number;
}

export const MAX_AGENTS = 10;
export const MAX_CLIENTS = 100;
export const DEFAULT_CONFIG_UPDATE_LIMIT = 500;

export function initialRelayConfigState(deployId: string, pairCode: { hash: string; expiresAt: number } | null): RelayConfigState {
  return {
    deployId,
    agents: [],
    pairCode,
    clients: [],
    access: {},
    refresh: {},
    repos: null,
    archivedRepos: null,
    updateLimit: DEFAULT_CONFIG_UPDATE_LIMIT,
  };
}

// ---- bench workflow ----

/**
 * A bench: a session with no spec. The bench of a repo has the repo key as its
 * address. A view, area or Workspace bench (a scope bench) has its scope key
 * (`view-<id>`, `area-<id>` or `workspace`) in `repoKey`, and no repo.
 */
export interface BenchAddress {
  repoKey: string;
  repo?: string;
}

/** The kind of a scope bench. */
export type BenchKind = "chat" | "view" | "area" | "workspace";

/** What the Mac reports about a scope bench: its name, its kind and the number of repos in its reach. */
export interface BenchScope {
  name: string;
  kind: BenchKind;
  reach: number;
  /** The repo names that a chat touched (a chat only; an older app sends none). */
  touched?: string[];
  /** True for an archived chat. Only an app that knows the actions of the iPhone sends it. */
  archived?: boolean;
}

/** A message of a bench: `bench` in place of `spec`, and no stage. */
export interface BenchMessage extends InboxMessage {
  bench: BenchAddress;
}

/** One entry of the agent's benches frame: a repo bench (with repo) or a scope bench (with scope). */
export interface BenchReport {
  repoKey: string;
  /** The repo path of a repo bench. A scope bench has none. */
  repo?: string;
  /** The name, kind and reach of a scope bench. A repo bench has none. */
  scope?: BenchScope;
  open: boolean;
  turn: Turn | null;
  canMessage: boolean;
  /** Why Claude AI cannot message the bench (set when canMessage is false). */
  reason: string | null;
}

/**
 * The relay's record of a bench: the last state that the agent sent, and the
 * two inboxes. No spec state and no activity events. A bench record lives as
 * long as the relay.
 */
export interface BenchState extends Inboxes<BenchMessage>, TurnMemory {
  deployId: string;
  bench: BenchAddress;
  /** The name, kind and reach of a scope bench, from the Mac's last report. A repo bench has none. */
  scope?: BenchScope;
  open: boolean;
  turn: Turn | null;
  canMessage: boolean;
  reason: string | null;
  /** The relay's time of the last benches frame for this bench (null: none yet). */
  stateAt: string | null;
  /** The last reply line of the bench's outbox that the relay applied (0: none). */
  line: number;
  /** Continue as new after this many updates in one run. */
  updateLimit: number;
}

/** Memo of a bench workflow: what lists show without a query. */
export interface BenchMemo {
  repo: string | null;
  /** The name, kind and reach of a scope bench. Not set for a repo bench. */
  scope?: BenchScope;
  open: boolean;
  turn: Turn | null;
  canMessage: boolean;
  reason: string | null;
  stateAt: string | null;
  waitingForMac: number;
  unreadForCoordinator: number;
}

/**
 * The reason of a bench whose repo is not in the Mac's last benches frame (the
 * user removed or moved the repo). The same text as the agent's.
 */
export const BENCH_GONE_TEXT = "The repo is not in Spec Studio on this Mac.";

/**
 * The reason of a view, area or Workspace bench that is not in the Mac's last
 * benches frame (the user deleted the view or the area, or the app is older).
 */
export const SCOPE_BENCH_GONE_TEXT = "The bench is not in Spec Studio on this Mac.";

/**
 * The reason of a bench whose repo is not in the Mac's last benches frame because
 * the user archived it (the repo is in the frame's `archivedRepos`).
 */
export const BENCH_ARCHIVED_TEXT = "The repo is archived.";

/** The refusal of send_message to the bench of an archived repo. */
export const BENCH_ARCHIVED_REFUSAL = "The repo is archived. Unarchive it in Spec Studio to message its bench.";

/** The refusal when Claude AI cannot message a bench and the agent gave no reason. */
export const BENCH_OFF_TEXT =
  "Claude AI cannot message this bench. The user can turn it on in Spec Studio, Settings, Remote Relay.";

export function initialBenchState(deployId: string, bench: BenchAddress, updateLimit = DEFAULT_UPDATE_LIMIT): BenchState {
  return {
    deployId,
    bench: { repoKey: bench.repoKey, ...(bench.repo ? { repo: bench.repo } : {}) },
    open: false,
    turn: null,
    canMessage: false,
    reason: null,
    stateAt: null,
    line: 0,
    mac: { nextSeq: 1, messages: [] },
    coordinator: { nextSeq: 1, messages: [], readUpTo: 0 },
    updateLimit,
  };
}

/**
 * The ID of a bench workflow. The deploy ID is in it, so two relays on one
 * namespace never share a bench workflow.
 */
export function deskWorkflowId(deployId: string, repoKey: string): string {
  return `desk-${deployId}-${repoKey}`;
}

/**
 * A bench state in the old shape, as the desk workflow of the Temporal store
 * and the `desks` collection kept it: `desk` in place of `bench`, in the state
 * and in each message.
 */
export type OldDeskState = Omit<BenchState, "bench" | "mac" | "coordinator"> & {
  desk: BenchAddress;
  mac: { nextSeq: number; messages: Array<Omit<BenchMessage, "bench"> & { desk: BenchAddress }> };
  coordinator: { nextSeq: number; messages: Array<Omit<BenchMessage, "bench"> & { desk: BenchAddress }>; readUpTo: number };
};

/** A bench message in the old shape (`desk` in place of `bench`). */
export type OldDeskMessage = Omit<BenchMessage, "bench"> & { desk: BenchAddress };

/** The old shape of a bench message from the new one: what an old agent reads. */
export function oldDeskMessage(m: BenchMessage): OldDeskMessage {
  const { bench, ...rest } = m;
  return { ...rest, desk: bench };
}

/**
 * The bench state from a stored value in the old or the new shape. A value in
 * the new shape stays as it is. This function has no Node API: the desk
 * workflow runs it in the workflow sandbox.
 */
export function benchStateOf(raw: BenchState | OldDeskState): BenchState {
  if ("bench" in raw) return raw;
  const fix = (m: OldDeskMessage): BenchMessage => {
    const { desk, ...rest } = m;
    return { ...rest, bench: desk } as BenchMessage;
  };
  const { desk, mac, coordinator, ...rest } = raw;
  return {
    ...rest,
    bench: desk,
    mac: { ...mac, messages: mac.messages.map(fix) },
    coordinator: { ...coordinator, messages: coordinator.messages.map(fix) },
  } as BenchState;
}

/** The old shape of a bench state: the inverse of benchStateOf. */
export function oldDeskStateOf(s: BenchState): OldDeskState {
  const { bench, mac, coordinator, ...rest } = s;
  return {
    ...rest,
    desk: bench,
    mac: { ...mac, messages: mac.messages.map(oldDeskMessage) },
    coordinator: { ...coordinator, messages: coordinator.messages.map(oldDeskMessage) },
  };
}
