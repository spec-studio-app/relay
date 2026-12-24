// The plugin store of the iPhones (docs/phone-wire.md):
//   phones/<phone ID>       a paired phone: its name, settings, cursors, notices
//   threads/<thread key>    the messages of a spec or a chat, in both directions
//   documents/<thread key> the documents of a spec: their list, with the object of each
//   phone-relay/registry    the paired phones with the hash of each secret, and the live code
//   phone-relay/areas, phone-relay/mac, phone-relay/pushes
// The spec store and the bench store call specChanged and benchChanged after
// each write: a thread follows from the inboxes (rules/threadRules.ts). A
// merge that fails or that a crash prevented happens at the next one, so it
// never fails the write of the spec.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Logger } from "../../log.js";
import type { BenchState, SpecWorkflowState } from "../../rules/types.js";
import {
  chatFacts,
  initialPhone,
  pairPhone,
  phoneCodeValid,
  specFacts,
  threadKey,
  type Area,
  type Facts,
  type PhoneRegistry,
  type PhoneState,
  type ThreadRef,
} from "../../rules/phoneRules.js";
import { documentRecord, takesDocuments, type DocumentRecord } from "../../rules/documentRules.js";
import { mergeThread, threadInfo, type MergeResult, type ThreadSource, type ThreadState } from "../../rules/threadRules.js";
import { StoreRefusedError } from "../errors.js";
import type { OpenThread, PhoneChange, PhoneStore, PushRecord, SpecRef } from "../types.js";
import { KeyQueue, OTHER_DEPLOY_TEXT, sleep, type Doc, type Docs } from "./docs.js";
import { DOCUMENTS, PHONES, PHONE_RELAY, THREADS } from "./layout.js";

const REGISTRY = "registry";
const AREAS = "areas";
const MAC = "mac";
const PUSHES = "pushes";

/** Each document has its state and its deploy, as the other documents of the relay. */
interface PhoneDoc<T> {
  version: 1;
  deployId: string;
  state: T;
}

/** A merge that is in the store. `again`: the spec was made again, so the old messages are gone. */
type Merged = MergeResult & { again: boolean };

/** How many threads the first fill brings up to date at the same time. */
const FILL_AT_ONCE = 8;

export interface PluginPhoneStoreOptions {
  deployId: string;
  log: Logger;
  specs: () => { state(spec: SpecRef): Promise<SpecWorkflowState | null>; states(): Promise<SpecWorkflowState[]> };
  benches: () => { get(bench: { repoKey: string }): Promise<BenchState | null>; states(): Promise<BenchState[]> };
}

export class PluginPhoneStore implements PhoneStore {
  private readonly queue = new KeyQueue();
  private readonly listeners = new Set<(change: PhoneChange) => void>();
  private readonly stop = new AbortController();

  constructor(
    private readonly docs: Docs,
    private readonly o: PluginPhoneStoreOptions,
  ) {}

  /** End the background work. The data stays. */
  close(): void {
    this.stop.abort();
  }

  watch(listener: (change: PhoneChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(change: PhoneChange): void {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch {
        this.o.log({ event: "phone_listener_failed" });
      }
    }
  }

  // ---- documents ----

  private mine<T>(doc: Doc<PhoneDoc<T>> | null): T | null {
    if (doc && doc.value.deployId !== this.o.deployId) throw new StoreRefusedError(OTHER_DEPLOY_TEXT);
    return doc ? doc.value.state : null;
  }

  private async read<T>(collection: string, key: string): Promise<T | null> {
    return this.mine(await this.docs.get<PhoneDoc<T>>(collection, key));
  }

  /** Read, change, write. `null` from the rule deletes the document, `undefined` leaves it. */
  private change<T, R>(collection: string, key: string, rule: (state: T | null) => { state?: T | null; result: R }): Promise<R> {
    return this.queue.run(`${collection}/${key}`, () =>
      this.docs.update<PhoneDoc<T>, R>(collection, key, (doc) => {
        const state = this.mine(doc);
        const out = rule(state === null ? null : structuredClone(state));
        if (out.state === undefined) return { result: out.result };
        if (out.state === null) return { delete: true, result: out.result };
        return { write: { value: { version: 1, deployId: this.o.deployId, state: out.state }, attributes: { deployId: this.o.deployId } }, result: out.result };
      }),
    );
  }

  // ---- pairing ----

  private async registry(): Promise<PhoneRegistry> {
    return (await this.read<PhoneRegistry>(PHONE_RELAY, REGISTRY)) ?? { deployId: this.o.deployId, code: null, phones: [] };
  }

  /** Change the paired phones. A phone that leaves them is forgotten, also when the store's answer gets lost. */
  private async changeRegistry<R>(rule: (s: PhoneRegistry) => { changed: boolean; result: R }): Promise<R> {
    let left: string[] = [];
    let result: R;
    try {
      result = await this.change<PhoneRegistry, R>(PHONE_RELAY, REGISTRY, (state) => {
        const next = state ?? { deployId: this.o.deployId, code: null, phones: [] };
        const before = next.phones.map((p) => p.id);
        const out = rule(next);
        left = before.filter((id) => !next.phones.some((p) => p.id === id));
        return { ...(out.changed ? { state: next } : {}), result: out.result };
      });
    } catch (error) {
      if (left.length > 0) void this.forgetWhenGone(left);
      throw error;
    }
    for (const id of left) await this.forget(id);
    return result;
  }

  /** The store gave no answer to a removal: read the registry until it answers, and forget the phones that it does not have. */
  private async forgetWhenGone(ids: string[]): Promise<void> {
    for (let ms = 100; !this.stop.signal.aborted; ms = Math.min(ms * 2, 1000)) {
      try {
        const { phones } = await this.registry();
        for (const id of ids) if (!phones.some((p) => p.id === id)) await this.forget(id);
        return;
      } catch {
        await sleep(ms, this.stop.signal);
      }
    }
  }

  async setCode(code: { hash: string; expiresAt: number }): Promise<void> {
    await this.changeRegistry((s) => {
      s.code = code;
      return { changed: true, result: undefined };
    });
  }

  async codeValid(codeHash: string): Promise<boolean> {
    return phoneCodeValid(await this.registry(), codeHash, Date.now());
  }

  async pair(codeHash: string, phone: { hash: string; name: string }, at: Date): Promise<PhoneState | null> {
    const entry = { id: randomUUID(), hash: phone.hash, name: phone.name, pairedAt: at.toISOString() };
    const paired = await this.changeRegistry((s) => {
      const result = pairPhone(s, codeHash, entry, at.getTime());
      return { changed: result !== null, result };
    });
    if (!paired) return null;
    return this.update(entry.id, () => true);
  }

  async phoneOf(secretHash: string): Promise<string | null> {
    return (await this.registry()).phones.find((p) => p.hash === secretHash)?.id ?? null;
  }

  async phones(): Promise<PhoneState[]> {
    const { phones } = await this.registry();
    return Promise.all(phones.map(async (p) => (await this.read<PhoneState>(PHONES, p.id)) ?? initialPhone(this.o.deployId, { id: p.id, name: p.name, pairedAt: p.pairedAt })));
  }

  async phone(id: string): Promise<PhoneState | null> {
    return (await this.phones()).find((p) => p.id === id) ?? null;
  }

  async update(id: string, change: (phone: PhoneState) => boolean): Promise<PhoneState | null> {
    // The registry decides who is paired: a late write never makes a removed phone again.
    const entry = (await this.registry()).phones.find((p) => p.id === id);
    if (!entry) return null;
    const { phone, changed } = await this.change<PhoneState, { phone: PhoneState; changed: boolean }>(PHONES, id, (state) => {
      const next = state ?? initialPhone(this.o.deployId, { id, name: entry.name, pairedAt: entry.pairedAt });
      const changed = change(next);
      return { ...(changed ? { state: next } : {}), result: { phone: next, changed } };
    });
    if (changed) this.emit({ type: "phone", phone });
    return phone;
  }

  async remove(id: string): Promise<boolean> {
    const removed = await this.changeRegistry((s) => {
      const before = s.phones.length;
      s.phones = s.phones.filter((p) => p.id !== id);
      return { changed: s.phones.length !== before, result: s.phones.length !== before };
    });
    // Also a phone that left before: the answer to its removal can be lost.
    if (!removed) await this.forget(id);
    return removed;
  }

  /** The end of a phone that the registry no longer has: its secret does not work from here on. */
  private async forget(id: string): Promise<void> {
    this.emit({ type: "phone-gone", id });
    await this.change<PhoneState, void>(PHONES, id, () => ({ state: null, result: undefined })).catch(() => this.o.log({ event: "phone_remove_failed" }));
  }

  // ---- threads ----

  /** After a write of a spec, in the spec's queue. Never throws. */
  async specChanged(state: SpecWorkflowState, messages: boolean, was: SpecWorkflowState | null): Promise<void> {
    const facts = specFacts(state);
    if (state.dropped) {
      // The folder can come back: the thread and the phones' marks stay until the spec closes.
      await this.queue.run(facts.thread, async () => this.emitGone(facts.thread, false, { dropped: true }));
      return;
    }
    const back = was?.dropped === true;
    const again = was !== null && (was.epoch ?? 0) !== (state.epoch ?? 0);
    await this.follow(facts, state, messages || back, { back, again });
  }

  /** After the end of a finished spec. Never throws. */
  async specClosed(spec: SpecRef, shipped: boolean): Promise<void> {
    await this.end(threadKey({ kind: "spec", ...spec }), shipped);
  }

  /** After a write of a bench, in the bench's queue. Never throws. */
  async benchChanged(state: BenchState, messages: boolean): Promise<void> {
    const facts = chatFacts(state);
    if (facts) await this.follow(facts, state, messages);
  }

  private follow(facts: Facts, source: ThreadSource, messages: boolean, start = { back: false, again: false }): Promise<void> {
    return this.queue.run(facts.thread, async () => {
      const merged = messages ? await this.merge(facts.thread, source, start.again).catch(() => null) : null;
      if (messages && !merged) this.o.log({ event: "thread_merge_failed" });
      this.tell(facts, merged, start);
    });
  }

  /** Tell a change of a thread, in the thread's queue: older facts never come after newer ones. */
  private tell(facts: Facts, merged: Merged | null, start = { back: false, again: false }): void {
    this.emit({
      type: "thread",
      thread: facts.thread,
      facts,
      shipped: facts.shipped,
      messages: merged?.changed ?? [],
      // A dropped spec that comes back: a phone with the open thread needs all of it.
      ...(merged && (merged.reordered || merged.again || start.back) ? { all: merged.thread?.messages ?? [] } : {}),
      ...(merged ? { info: merged.thread ? threadInfo(merged.thread) : null } : {}),
      made: merged?.made ?? false,
      ...(start.again ? { again: true } : {}),
    });
  }

  private emitGone(thread: string, shipped: boolean, more: { dropped?: true } = {}): void {
    this.emit({ type: "thread", thread, facts: null, shipped, messages: [], info: null, made: false, ...more });
  }

  /** The spec is closed: its thread goes, with the phones' marks of it. */
  private async end(thread: string, shipped: boolean): Promise<void> {
    try {
      await this.queue.run(thread, () =>
        Promise.all([THREADS, DOCUMENTS].map((collection) => this.change<unknown, void>(collection, thread, (state) => ({ ...(state ? { state: null } : {}), result: undefined })))),
      );
      await this.forgetMarks(thread);
    } catch {
      this.o.log({ event: "thread_remove_failed" });
    }
    this.emitGone(thread, shipped);
  }

  /**
   * Merge the state into the thread. It runs in the thread's queue, and so does
   * the read of the state; a removal comes after the write that causes it. So an
   * older state never brings back a thread that is gone.
   */
  private async merge(thread: string, source: ThreadSource, otherSpec = false): Promise<Merged> {
    let again = false;
    const result = await this.change<ThreadState, MergeResult>(THREADS, thread, (old) => {
      const merged = mergeThread(old, source, { deployId: this.o.deployId, thread }, randomUUID);
      again = old ? merged.thread?.gen !== old.gen : otherSpec;
      if (old && again && !merged.thread) return { state: null, result: merged };
      return { ...(merged.changed.length > 0 ? { state: merged.thread } : {}), result: merged };
    });
    // The spec was made again: the phones' marks belong to the old one.
    if (again) await this.forgetMarks(thread).catch(() => this.o.log({ event: "phone_marks_remove_failed" }));
    return { ...result, again };
  }

  private async forgetMarks(thread: string): Promise<void> {
    for (const { id } of (await this.registry()).phones) {
      await this.update(id, (phone) => {
        if (!(thread in phone.cursors) && !phone.mutes.includes(thread)) return false;
        delete phone.cursors[thread];
        phone.mutes = phone.mutes.filter((t) => t !== thread);
        return true;
      });
    }
  }

  thread(ref: ThreadRef): Promise<OpenThread | null> {
    const key = threadKey(ref);
    return this.queue.run(key, async () => {
      const state = ref.kind === "spec" ? await this.o.specs().state(ref) : await this.o.benches().get(ref);
      if (!state) return null;
      const facts = "spec" in state ? (state.dropped ? null : specFacts(state)) : chatFacts(state);
      if (!facts) return null;
      const merged = await this.merge(key, state);
      // This merge can be the first one that sees a message: after a merge that failed, or before the one of the write.
      if (merged.changed.length > 0 || merged.again) this.tell(facts, merged);
      return { facts, thread: merged.thread };
    });
  }

  async threads(): Promise<OpenThread[]> {
    const specs = (await this.o.specs().states()).filter((s) => !s.dropped).map((s) => specFacts(s).ref);
    const chats = (await this.o.benches().states()).flatMap((s) => chatFacts(s)?.ref ?? []);
    const refs = [...specs, ...chats];
    const out: OpenThread[] = [];
    for (let i = 0; i < refs.length; i += FILL_AT_ONCE) {
      for (const open of await Promise.all(refs.slice(i, i + FILL_AT_ONCE).map((ref) => this.thread(ref)))) if (open) out.push(open);
    }
    return out;
  }

  // ---- the documents of a spec ----

  documents(spec: SpecRef): Promise<DocumentRecord | null> {
    const key = threadKey({ kind: "spec", ...spec });
    return this.queue.run(key, async () => {
      const state = await this.o.specs().state(spec);
      return state && !state.dropped ? documentRecord(await this.read<DocumentRecord>(DOCUMENTS, key), state.epoch ?? 0) : null;
    });
  }

  /**
   * It runs in the thread's queue, and so does the read of the state. The
   * removal at the end of the spec comes later in the same queue, so a late list
   * never brings a record back.
   */
  setDocuments(spec: SpecRef, record: DocumentRecord): Promise<boolean> {
    const key = threadKey({ kind: "spec", ...spec });
    return this.queue.run(key, async () => {
      const state = await this.o.specs().state(spec);
      if (!takesDocuments(state) || (state.epoch ?? 0) !== record.epoch) return false;
      const changed = await this.change<DocumentRecord, boolean>(DOCUMENTS, key, (kept) => {
        const old = documentRecord(kept, record.epoch);
        const changed = !isDeepStrictEqual(old.documents, record.documents);
        const same = !changed && kept?.epoch === record.epoch && isDeepStrictEqual(old.unused, record.unused);
        return { ...(same ? {} : { state: record }), result: changed };
      });
      if (changed) this.emit({ type: "documents", thread: key, documents: record.documents });
      return true;
    });
  }

  // ---- the relay's own documents ----

  async areas(): Promise<Area[]> {
    return (await this.read<Area[]>(PHONE_RELAY, AREAS)) ?? [];
  }

  async setAreas(areas: Area[]): Promise<void> {
    await this.change<Area[], void>(PHONE_RELAY, AREAS, () => ({ state: areas, result: undefined }));
    this.emit({ type: "areas", areas });
  }

  async macSeen(): Promise<string | null> {
    return (await this.read<{ lastSeenAt: string }>(PHONE_RELAY, MAC))?.lastSeenAt ?? null;
  }

  async setMacSeen(at: Date): Promise<void> {
    await this.change<{ lastSeenAt: string }, void>(PHONE_RELAY, MAC, () => ({ state: { lastSeenAt: at.toISOString() }, result: undefined }));
  }

  pushes(): Promise<PushRecord | null> {
    return this.read<PushRecord>(PHONE_RELAY, PUSHES);
  }

  async setPushes(record: PushRecord): Promise<void> {
    await this.change<PushRecord, void>(PHONE_RELAY, PUSHES, () => ({ state: record, result: undefined }));
  }
}
