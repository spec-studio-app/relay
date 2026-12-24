// The rules of a bench, as plain functions on its state. The bench workflow
// (Temporal store) and the JSON bench store both call them, so the two stores
// cannot drift. The inbox rules are in inboxRules.ts.
//
// This file runs in the workflow sandbox too: keep it free of Node APIs.
import {
  BENCH_OFF_TEXT,
  noteTurn,
  plainTurn,
  unreadForCoordinator,
  type BenchAddress,
  type BenchMemo,
  type BenchMessage,
  type BenchReport,
  type BenchState,
} from "./types.js";
import {
  ackMac,
  addForMac,
  addFromPhone,
  addSessionMessage,
  collectMessages,
  hasCoordinatorMessage,
  sentFromPhone,
  SendRefused,
  type AckInput,
  type RuleEnv,
  type SendInput,
} from "./inboxRules.js";

/** The type of the bench workflow's refusal of a send (an ApplicationFailure in the Temporal store). */
export const BENCH_REFUSED_TYPE = "DeskRefused";

export interface BenchReportInput extends Omit<BenchReport, "repoKey"> {
  /** The relay's time. */
  at: string;
}

/** One reply line of a bench's outbox. */
export interface BenchSyncLine {
  line: number;
  event: Record<string, unknown>;
}

export interface BenchSyncInput {
  lines: BenchSyncLine[];
  /** The relay's time. */
  at: string;
  repo?: string;
}

export interface BenchSyncResult {
  line: number;
  applied: boolean;
}

export interface BenchReadResult {
  messages: BenchMessage[];
  /** The time of the bench's last state from the agent. */
  stateAt: string | null;
}

/** The filter of a list of benches. */
export interface BenchListFilter {
  repoKey?: string;
  pendingForMac?: boolean;
  pendingForCoordinator?: boolean;
}

function benchRef(s: BenchState): BenchAddress {
  return { repoKey: s.bench.repoKey, ...(s.bench.repo ? { repo: s.bench.repo } : {}) };
}

/** The agent's state of the bench (one entry of a benches frame). Always a change: the time moves. */
export function applyReport(s: BenchState, input: BenchReportInput): { result: { applied: boolean }; changed: boolean } {
  if (input.repo) s.bench.repo = input.repo;
  if (input.scope) s.scope = {
      name: input.scope.name,
      kind: input.scope.kind,
      reach: input.scope.reach,
      ...(input.scope.touched ? { touched: [...input.scope.touched] } : {}),
      ...(input.scope.archived ? { archived: true } : {}),
    };
  s.open = input.open;
  noteTurn(s, s.turn, input.turn, input.at);
  s.turn = input.turn;
  s.canMessage = input.canMessage;
  s.reason = input.canMessage ? null : (input.reason ?? BENCH_OFF_TEXT);
  s.stateAt = input.at;
  return { result: { applied: true }, changed: true };
}

/** The refusal of a message to the bench, or null when Claude AI can message it. */
export function benchRefusal(s: BenchState): string | null {
  if (s.canMessage) return null;
  return s.reason ?? BENCH_OFF_TEXT;
}

/** Add a message from Claude AI to the bench's Mac inbox. Always a change. */
export function applyBenchSend(s: BenchState, send: SendInput): { seq: number; message: BenchMessage } {
  return addForMac<BenchMessage>(s, send, { bench: benchRef(s) });
}

/** Add a message from the iPhone. An ID that the bench has changes nothing. The caller checks benchRefusal for a new one. */
export function applyBenchPhoneSend(s: BenchState, send: SendInput): { result: { seq: number; message: BenchMessage }; changed: boolean } {
  const known = sentFromPhone<BenchMessage>(s, send.id);
  if (known) return { result: known, changed: false };
  const refusal = benchRefusal(s);
  if (refusal) throw new SendRefused(refusal);
  return { result: addFromPhone<BenchMessage>(s, send, { bench: benchRef(s) }, { bench: benchRef(s) }), changed: true };
}

/** The Mac took a bench message (or refused it with an error: then Claude AI gets a note). */
export function applyBenchAck(s: BenchState, ack: AckInput, env: RuleEnv): { result: { removed: boolean }; changed: boolean } {
  return ackMac<BenchMessage>(s, ack, env, () => ({ bench: benchRef(s) }));
}

/**
 * The bench's reply lines (the agent's bench-sync frame). Each `message` event
 * becomes a message for Claude AI. A line with an ID that the inbox has is
 * skipped, so a line sent again adds nothing. A line with no ID is skipped
 * when its number is not above the last line.
 */
export function applyBenchSync(s: BenchState, sync: BenchSyncInput, env: RuleEnv): { result: BenchSyncResult; changed: boolean } {
  let changed = false;
  if (sync.repo && s.bench.repo !== sync.repo) {
    s.bench.repo = sync.repo;
    changed = true;
  }
  let applied = false;
  for (const { line, event } of sync.lines) {
    const hasId = typeof event.id === "string" && event.id !== "";
    const fresh = line > s.line;
    if (fresh) {
      s.line = line;
      changed = true;
    }
    if (event.kind !== "message") continue;
    if (hasId ? hasCoordinatorMessage(s, event.id) : !fresh) continue;
    addSessionMessage<BenchMessage>(s, event, sync.at, env, { bench: benchRef(s) });
    applied = true;
    changed = true;
  }
  return { result: { line: sync.lines.length > 0 ? sync.lines[sync.lines.length - 1].line : s.line, applied }, changed };
}

/** The answer of a read of the bench after its wait. It moves readUpTo when it returns a newer message. */
export function collectBenchRead(s: BenchState, after: number): { result: BenchReadResult; changed: boolean } {
  const { messages, changed } = collectMessages<BenchMessage>(s, after);
  return { result: { messages, stateAt: s.stateAt }, changed };
}

/** The summary of a bench that lists show (the workflow's memo). */
export function benchMemo(s: BenchState): BenchMemo {
  return {
    repo: s.bench.repo ?? null,
    ...(s.scope ? { scope: s.scope } : {}),
    open: s.open,
    turn: plainTurn(s.turn),
    canMessage: s.canMessage,
    reason: s.reason,
    stateAt: s.stateAt,
    waitingForMac: s.mac.messages.length,
    unreadForCoordinator: unreadForCoordinator(s),
  };
}

/** The filter of a list on one bench, the same as the workflow's search attributes. */
export function matchesBenchFilter(repoKey: string, memo: BenchMemo, filter: BenchListFilter): boolean {
  if (filter.repoKey && repoKey !== filter.repoKey) return false;
  if (filter.pendingForMac && !(memo.waitingForMac > 0)) return false;
  if (filter.pendingForCoordinator && !(memo.unreadForCoordinator > 0)) return false;
  return true;
}
