// The plugin bench store: one document per bench in `benches`, and the bench's
// events in the stream bench:<repoKey> (PROTOCOL.md section 14). The rules are
// the ones of rules/benchRules.ts, as in the JSON store. A bench lives as
// long as the relay.
//
// The store writes the collection `benches`. It reads the old collection
// `desks` too. A bench with no document in `benches` starts from its old
// document, and its first write puts the new document in `benches`. The old
// document stays. The old stream `desk:<repoKey>` stays as it is.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Logger } from "../../log.js";
import type { Attributes, NewEvent } from "../../vendor/plugin-sdk/index.js";
import { benchStateOf, initialBenchState, type BenchAddress, type BenchMessage, type BenchReport, type BenchState } from "../../rules/types.js";
import { MAX_WAIT_MS, hasNewer, readCursor, type RuleEnv } from "../../rules/inboxRules.js";
import {
  applyBenchAck,
  applyBenchPhoneSend,
  applyBenchSend,
  applyBenchSync,
  applyReport,
  collectBenchRead,
  benchMemo,
  benchRefusal,
  matchesBenchFilter,
  type BenchListFilter,
  type BenchReadResult,
  type BenchSyncLine,
  type BenchSyncResult,
} from "../../rules/benchRules.js";
import { BenchNotFoundError, BenchRefusedError } from "../errors.js";
import { threadMark } from "../../rules/threadRules.js";
import type { BenchStore, ListedBench, StoreSend } from "../types.js";
import { KeyQueue, OTHER_DEPLOY_TEXT, guard, waitForChange, type Doc, type Docs } from "./docs.js";
import { StoreRefusedError } from "../errors.js";
import { BENCHES, LEGACY_DESKS, benchAttributes, type BenchDoc, type OldDeskDoc } from "./layout.js";

export { BENCHES } from "./layout.js";


/** The stream of a bench's events. */
export function benchStream(repoKey: string): string {
  return `bench:${repoKey}`;
}


/**
 * How old the saved time of a bench (`stateAt`) can get while its reports
 * change nothing. A Mac sends all its benches again when one value changes, and
 * a save of each one is a write to the shared list of the store.
 */
export const REPORT_REFRESH_MS = 10 * 60_000;

/** True when a report changed only the time of the bench, and the saved time is still recent. */
export function onlyTimeMoved(before: BenchState, after: BenchState): boolean {
  if (!before.stateAt || !after.stateAt) return false;
  const age = Date.parse(after.stateAt) - Date.parse(before.stateAt);
  if (!(age >= 0 && age < REPORT_REFRESH_MS)) return false;
  // As JSON, as the store keeps it: a field that is undefined is a field that is not there.
  const shape = (s: BenchState) => JSON.parse(JSON.stringify({ ...s, stateAt: null })) as unknown;
  return isDeepStrictEqual(shape(before), shape(after));
}

export class PluginBenchStore implements BenchStore {
  private readonly queue = new KeyQueue();
  private readonly stop = new AbortController();
  private readonly env: RuleEnv;

  constructor(
    private readonly docs: Docs,
    private readonly o: {
      deployId: string;
      log: Logger;
      now?: () => Date;
      /** After a write of a bench. `messages`: its inboxes changed. It must not throw. */
      changed?: (state: BenchState, messages: boolean) => Promise<void>;
    },
  ) {
    this.env = { newId: () => randomUUID(), now: () => (this.o.now?.() ?? new Date()).toISOString() };
  }

  /** End the waits. The data stays. */
  close(): void {
    this.stop.abort();
  }

  /** The old document of a bench, in the new shape. Null when the `desks` collection has none for this deploy. */
  private async readOld(repoKey: string): Promise<BenchState | null> {
    const old = await this.docs.get<OldDeskDoc>(LEGACY_DESKS, repoKey);
    return old && old.value.state.deployId === this.o.deployId ? benchStateOf(old.value.state) : null;
  }

  /** The document of a bench in `benches`. A bench of the old `desks` collection that no write moved yet reads as it is. */
  private async readDoc(repoKey: string): Promise<(Doc<BenchDoc> & { old?: true }) | null> {
    const doc = await this.docs.get<BenchDoc>(BENCHES, repoKey);
    if (doc) return doc.value.state.deployId === this.o.deployId ? doc : null;
    const old = await this.readOld(repoKey);
    return old ? { value: { version: 1, state: old }, version: "", attributes: benchAttributes(old), old: true } : null;
  }

  /**
   * Apply a change to a bench. With `make`, a missing bench starts as a new
   * one; without it, a missing bench is BenchNotFoundError. `saved` is false
   * when the bench has no document in `benches` yet.
   */
  private change<T>(bench: { repoKey: string }, fn: (s: BenchState, saved: boolean) => { result: T; changed: boolean }, make?: BenchAddress): Promise<T> {
    return this.queue.run(bench.repoKey, async () => {
      // A bench with no document in `benches` starts from its old document in `desks`.
      const start = (await this.docs.get<BenchDoc>(BENCHES, bench.repoKey)) ? null : await this.readOld(bench.repoKey);
      let told: { state: BenchState; messages: boolean } | null = null;
      const result = await this.docs.update<BenchDoc, T>(BENCHES, bench.repoKey, (doc) => {
        told = null;
        if (doc && doc.value.state.deployId !== this.o.deployId) throw new StoreRefusedError(OTHER_DEPLOY_TEXT);
        const mine = doc;
        if (!mine && !start && !make) throw new BenchNotFoundError();
        const state = mine ? structuredClone(mine.value.state) : start ? structuredClone(start) : initialBenchState(this.o.deployId, make!);
        const before = threadMark(mine || start ? state : null);
        const out = fn(state, mine !== null);
        if (!out.changed) return { result: out.result };
        told = { state, messages: before !== threadMark(state) };
        return { write: { value: { version: 1, state }, attributes: benchAttributes(state) }, result: out.result };
      });
      const change = told as { state: BenchState; messages: boolean } | null;
      if (change) await this.o.changed?.(change.state, change.messages);
      return result;
    });
  }

  private async append(repoKey: string, events: NewEvent[]): Promise<void> {
    // As for a spec: the message is in the document, so a failed append is only logged.
    try {
      if (events.length === 0 || !this.docs.client.has("events")) return;
      await guard(() => this.docs.client.events.append(benchStream(repoKey), events));
    } catch {
      this.o.log({ event: "bench_events_append_failed" });
    }
  }

  async report(report: BenchReport): Promise<void> {
    const { repoKey, ...rest } = report;
    await this.change(
      { repoKey },
      (s, saved) => {
        const before = structuredClone(s);
        const out = applyReport(s, { ...rest, at: this.env.now() });
        return saved && onlyTimeMoved(before, s) ? { ...out, changed: false } : out;
      },
      { repoKey, repo: report.repo },
    );
  }

  async sync(bench: BenchAddress, lines: BenchSyncLine[]): Promise<BenchSyncResult> {
    const events = [{ type: "sync", data: { lines } as never }];
    this.docs.checkEvents(events);
    const result = await this.change(
      bench,
      (s) => applyBenchSync(s, { lines, at: this.env.now(), ...(bench.repo ? { repo: bench.repo } : {}) }, this.env),
      bench,
    );
    if (result.applied) await this.append(bench.repoKey, events);
    return result;
  }

  async get(bench: { repoKey: string }): Promise<BenchState | null> {
    return (await this.readDoc(bench.repoKey))?.value.state ?? null;
  }

  async send(bench: { repoKey: string }, input: StoreSend): Promise<{ seq: number; message: BenchMessage }> {
    // The phone makes the ID of its message, so a second send of it adds nothing.
    const id = input.phone?.id ?? randomUUID();
    this.docs.checkEvents([{ type: "message", data: { ...input, id } as never }]);
    let added = true;
    const sent = await this.change(bench, (s) => {
      if (input.phone) {
        const out = applyBenchPhoneSend(s, { ...input, id, at: this.env.now() });
        added = out.changed;
        return out;
      }
      const refusal = benchRefusal(s);
      if (refusal) throw new BenchRefusedError(refusal);
      return { result: applyBenchSend(s, { ...input, id, at: this.env.now() }), changed: true };
    });
    if (added) await this.append(bench.repoKey, [{ type: "message", data: sent.message as never }]);
    return sent;
  }

  ack(bench: { repoKey: string }, seq: number, error?: string): Promise<{ removed: boolean }> {
    return this.change(bench, (s) => applyBenchAck(s, { seq, ...(error ? { error } : {}) }, this.env));
  }

  async read(bench: { repoKey: string }, after: number | undefined, waitMs: number, unreadOnly = false): Promise<BenchReadResult> {
    let first = await this.readDoc(bench.repoKey);
    if (!first) throw new BenchNotFoundError();
    if (first.old) {
      // Move the old document to `benches` first, so that the wait sees the writes of later calls.
      await this.change(bench, () => ({ result: undefined, changed: true }));
      first = await this.readDoc(bench.repoKey);
      if (!first) throw new BenchNotFoundError();
    }
    const cursor = readCursor(first.value.state, { after, unreadOnly });
    const deadline = Date.now() + Math.min(waitMs, MAX_WAIT_MS);
    let doc: Doc<BenchDoc> = first;
    while (!hasNewer(doc.value.state, cursor)) {
      const left = deadline - Date.now();
      if (left <= 0 || this.stop.signal.aborted) break;
      await waitForChange(this.docs, { collection: BENCHES, key: bench.repoKey, version: doc.version }, left, this.stop.signal);
      const next = await this.readDoc(bench.repoKey);
      if (!next) throw new BenchNotFoundError();
      doc = next;
    }
    return this.change(bench, (s) => collectBenchRead(s, cursor));
  }

  /** The states of this deploy's benches, also the ones that only the old collection has. */
  async states(): Promise<BenchState[]> {
    const states = new Map<string, BenchState>();
    for (const item of await this.docs.list<OldDeskDoc>(LEGACY_DESKS, { deployId: this.o.deployId })) states.set(item.key, benchStateOf(item.value.state));
    for (const item of await this.docs.list<BenchDoc>(BENCHES, { deployId: this.o.deployId })) states.set(item.key, item.value.state);
    return [...states.values()].filter((s) => s.deployId === this.o.deployId);
  }

  async list(filter: BenchListFilter = {}): Promise<ListedBench[]> {
    const base: Attributes = { deployId: this.o.deployId };
    if (filter.repoKey) base.repoKey = filter.repoKey;
    const where: Attributes = { ...base };
    if (filter.pendingForMac) where.pendingForMac = true;
    if (filter.pendingForCoordinator) where.pendingForCoordinator = true;
    const out: ListedBench[] = [];
    const seen = new Set<string>();
    const add = (s: BenchState) => {
      const memo = benchMemo(s);
      if (s.deployId === this.o.deployId && matchesBenchFilter(s.bench.repoKey, memo, filter)) out.push({ repoKey: s.bench.repoKey, memo });
    };
    // Read all the `benches` documents of the deploy, also those that do not match the filter.
    // Each key goes into `seen`, so the old `desks` document of a moved bench never comes back.
    // `add` applies the filter.
    for (const item of await this.docs.list<BenchDoc>(BENCHES, base)) {
      seen.add(item.key);
      add(item.value.state);
    }
    // The benches that only the old collection has. A bench that has a document in `benches` wins.
    for (const item of await this.docs.list<OldDeskDoc>(LEGACY_DESKS, where)) {
      if (!seen.has(item.key)) add(benchStateOf(item.value.state));
    }
    return out;
  }
}
