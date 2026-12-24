// The phone hub's view of the store, in memory: the facts of each spec and
// chat, the seqs of its thread, the paired phones, the areas and the archived
// repos. It loads one time after the store opens, and then follows the
// store's changes. The hub and the pushes both read it, so a row, the widget
// and a notification always agree.
import type { Logger } from "../log.js";
import type { ThreadMessage, ThreadInfo } from "../rules/threadRules.js";
import { readUpTo, rowOf, sortRows, unreadOf, type Area, type Facts, type PhoneState, type Row } from "../rules/phoneRules.js";
import type { SpecDocument } from "../rules/documentRules.js";
import { threadInfo } from "../rules/threadRules.js";
import { repoKeyOf } from "../store/address.js";
import type { OpenThread, PhoneChange, PhoneStore } from "../store/types.js";

export interface Entry {
  facts: Facts;
  info: ThreadInfo | null;
}

export interface ThreadChange {
  thread: string;
  /** Null when the spec is gone or closed. */
  entry: Entry | null;
  shipped: boolean;
  messages: ThreadMessage[];
  /** All messages of the thread, when a phone must replace what it has. */
  all?: ThreadMessage[];
  /** The thread started with this change: its messages can be old ones. */
  made: boolean;
  /** With no entry: the spec's folder is gone, and the same spec can come back. */
  dropped?: true;
  /** Another spec with the same slug starts with this change. */
  again?: true;
}

export interface BoardListener {
  thread(change: ThreadChange): void;
  /** Colors or archived repos changed: each row can be another one. */
  all(): void;
  /** The relay has a new list of the documents of a spec. */
  documents?(thread: string, documents: SpecDocument[]): void;
  /** The board has the whole store now. */
  loaded?(): void;
  phone?(phone: PhoneState): void;
  phoneGone?(id: string): void;
}

/** The delay before the board tries a load again that failed. */
const RETRY_MS = 5_000;

export class Board {
  private readonly entries = new Map<string, Entry>();
  readonly phones = new Map<string, PhoneState>();
  private areas: Area[] = [];
  private archived = new Set<string>();
  private readonly listeners = new Set<BoardListener>();
  private loading: Promise<void> | null = null;
  private loaded = false;
  private closed = false;
  /** What changed during the load: the change is newer than what the load read. */
  private touched = new Set<string>();
  private retry: NodeJS.Timeout | null = null;
  private readonly unwatch: () => void;
  /** The Mac's last contact from before this start of the relay. */
  macSeen: string | null = null;

  constructor(private readonly o: { store: PhoneStore; archivedRepos: () => Promise<string[] | null>; log: Logger }) {
    this.unwatch = o.store.watch((change) => this.apply(change));
  }

  listen(listener: BoardListener): void {
    this.listeners.add(listener);
  }

  /** Load the board one time. A failed load throws, and the next call loads again. */
  ready(): Promise<void> {
    if (this.loaded) return Promise.resolve();
    this.loading ??= this.load().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  /** Load in the background until it works: the pushes need the board with no phone connected. */
  start(): void {
    this.ready().catch(() => {
      if (this.closed) return;
      this.o.log({ event: "phone_board_load_failed" });
      this.retry = setTimeout(() => this.start(), RETRY_MS);
      this.retry.unref();
    });
  }

  close(): void {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    this.unwatch();
  }

  private async load(): Promise<void> {
    this.touched.clear();
    const { store } = this.o;
    const [phones, areas, archived, macSeen] = await Promise.all([store.phones(), store.areas(), this.o.archivedRepos(), store.macSeen()]);
    const threads = await store.threads();
    for (const phone of phones) if (!this.touched.has(phone.id)) this.phones.set(phone.id, phone);
    if (!this.touched.has("areas")) this.areas = areas;
    if (!this.touched.has("archived")) this.archived = new Set((archived ?? []).map(repoKeyOf));
    for (const open of threads) if (!this.touched.has(open.facts.thread)) this.put(open);
    this.macSeen ??= macSeen;
    this.loaded = true;
    for (const l of this.listeners) l.loaded?.();
  }

  private apply(change: PhoneChange): void {
    if (change.type === "phone") {
      this.touched.add(change.phone.id);
      this.phones.set(change.phone.id, change.phone);
      for (const l of this.listeners) l.phone?.(change.phone);
      return;
    }
    if (change.type === "phone-gone") {
      this.touched.add(change.id);
      this.phones.delete(change.id);
      for (const l of this.listeners) l.phoneGone?.(change.id);
      return;
    }
    if (change.type === "areas") {
      this.touched.add("areas");
      this.areas = change.areas;
      for (const l of this.listeners) l.all();
      return;
    }
    if (change.type === "documents") {
      for (const l of this.listeners) l.documents?.(change.thread, change.documents);
      return;
    }
    const old = this.entries.get(change.thread);
    // With no seqs here, the ones that the load reads count, also after a second change.
    if (change.info !== undefined) this.touched.add(change.thread);
    const info = change.info !== undefined ? change.info : (old?.info ?? null);
    const entry = change.facts ? { facts: change.facts, info } : null;
    if (entry) this.entries.set(change.thread, entry);
    else this.entries.delete(change.thread);
    for (const l of this.listeners) l.thread({ thread: change.thread, entry, shipped: change.shipped, messages: change.messages, ...(change.all ? { all: change.all } : {}), made: change.made, ...(change.dropped ? { dropped: true } : {}), ...(change.again ? { again: true } : {}) });
  }

  setArchived(repos: string[]): void {
    this.touched.add("archived");
    this.archived = new Set(repos.map(repoKeyOf));
    for (const l of this.listeners) l.all();
  }

  get(thread: string): Entry | null {
    return this.entries.get(thread) ?? null;
  }

  threads(): string[] {
    return [...this.entries.keys()];
  }

  /** Take the seqs of a thread that the store read. The facts of a change that came meanwhile are newer: they stay. */
  put(open: OpenThread): Entry {
    const entry = { facts: this.get(open.facts.thread)?.facts ?? open.facts, info: open.thread ? threadInfo(open.thread) : null };
    this.entries.set(open.facts.thread, entry);
    return entry;
  }

  /** A new phone starts with nothing unread: what came before its pairing is no news. */
  async startCursors(phoneId: string): Promise<void> {
    await this.ready();
    await this.o.store.update(phoneId, (phone) => {
      for (const [thread, { info }] of this.entries) if (info) readUpTo(phone, thread, info, info.last);
      return true;
    });
  }

  isArchived(facts: Facts): boolean {
    return facts.ref.kind === "spec" && this.archived.has(facts.ref.repoKey);
  }

  /** True when the inbox shows the spec or the chat. */
  isShown(entry: Entry | null): entry is Entry {
    return entry !== null && !entry.facts.hidden && !this.isArchived(entry.facts);
  }

  /**
   * The row for this phone, or null when the inbox does not show it.
   * `actions`: the app knows the actions of a row, so it also lists the
   * paused specs and the archived chats, which stay quiet (isShown). A Mac
   * app that sends no actions gives no such row: the phone could not take it back.
   */
  row(thread: string, phone: PhoneState, actions = false): Row | null {
    const entry = this.get(thread);
    if (!entry) return null;
    const putAway = actions && entry.facts.actions !== null && entry.facts.place !== null && !this.isArchived(entry.facts);
    return putAway || this.isShown(entry) ? rowOf(entry.facts, this.areas, unreadOf(phone, thread, entry.info), actions) : null;
  }

  /** The inbox of this phone, in its order. */
  rows(phone: PhoneState, actions = false): Row[] {
    return sortRows(this.threads().flatMap((thread) => this.row(thread, phone, actions) ?? []));
  }
}
