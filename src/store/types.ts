// The relay's store: every read and write of relay state goes through these
// interfaces. Three stores implement them: the JSON store (files on a volume,
// the default), the Temporal store (one workflow per spec), and the plugin
// store (a backend plugin, store/plugin/).
import type { GroupRow } from "../rules/pushRules.js";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Logger } from "../log.js";
import type { PayloadKey } from "../config.js";
import type { ListFilter, ReadResult, StateInput, SyncInput, SyncResult } from "../rules/specRules.js";
import type { TokenPair } from "../rules/configRules.js";
import type { Area, Facts, PhoneState, ThreadRef } from "../rules/phoneRules.js";
import type { DocumentRecord, SpecDocument } from "../rules/documentRules.js";
import type { ThreadInfo, ThreadMessage, ThreadState } from "../rules/threadRules.js";
import type { BenchListFilter, BenchReadResult, BenchSyncLine, BenchSyncResult } from "../rules/benchRules.js";
import type {
  Attachment,
  BenchAddress,
  BenchMemo,
  BenchMessage,
  BenchReport,
  BenchState,
  Message,
  RelayConfigState,
  SpecAddress,
  SpecMemo,
  SpecWorkflowState,
  StoredClient,
  StoredToken,
} from "../rules/types.js";

export type { BenchListFilter, ListFilter, TokenPair };

export type StoreKind = "json" | "temporal" | "plugin";

/** A spec by its repo key and slug. */
export interface SpecRef {
  repoKey: string;
  slug: string;
}

/** A message for the Mac. */
export interface StoreSend {
  text: string;
  replyTo?: string;
  attachments?: Attachment[];
  /**
   * The user wrote it on the iPhone. Only the phone hub gives it: the tools of
   * Claude AI never do. `id` is the phone's own ID of the message; the same ID
   * two times gives one message. A SendRefused error refuses it for good.
   */
  phone?: { id: string; answers?: string };
}

/** A sync frame with "linesInStore": no lines and no state. */
export interface StoreSyncInput {
  /** The agent had no cursor for the spec. */
  first?: boolean;
  /** The turn of the frame. Missing: keep the spec's turn. */
  turn?: SpecWorkflowState["turn"];
  /**
   * The frame's "toLine": the last activity line that the Mac lets go up (the
   * archive cut of an archived repo, or the line before a message whose files
   * wait). The relay reads no line after it. Missing (an older app): no limit.
   */
  toLine?: number;
  /**
   * With no toLine, for a repo in the relay's archived list: the time of that
   * list. The relay reads no line whose `t` is after it. The adapter sets it.
   */
  archivedCut?: string;
  /**
   * The frame's "attachments": for a message line, its attachments as the Mac
   * uploaded them (objectKey, or an error), in place of the stream's local
   * paths. By line number.
   */
  attachments?: ReadonlyMap<number, Array<Record<string, unknown>>>;
}

/** The store that the relay uses, for the welcome: the plugin's name and its storeId. */
export interface StoreIdentity {
  plugin: string;
  storeId: string;
}

export interface ListedSpec {
  repoKey: string;
  slug: string;
  running: boolean;
  memo: SpecMemo | null;
}

/**
 * The mirror of each spec and its two inboxes. The errors are the ones in
 * store/errors.ts: SpecNotFoundError, SpecClosingError, SpecDroppedError.
 */
export interface SpecStore {
  /** Apply a batch of activity lines. The first sync of a spec makes it. */
  sync(spec: SpecAddress, input: Omit<SyncInput, "at">): Promise<SyncResult>;
  /**
   * A sync frame with "linesInStore": the Mac's store is this store. Read the
   * Mac's state and its new activity lines from the store, and apply them as
   * a sync. Only the plugin store has it.
   */
  syncFromStore?(spec: SpecAddress, input: StoreSyncInput): Promise<SyncResult>;
  /** The spec's state, or null when the store has no such spec. */
  state(spec: SpecRef): Promise<SpecWorkflowState | null>;
  /** The agent's state frame. True when the store applied it. */
  refresh(spec: SpecRef, input: Omit<StateInput, "at">): Promise<boolean>;
  /** The agent's gone frame: the spec no longer exists on the Mac. */
  gone(spec: SpecRef): Promise<void>;
  /** Add a message from Claude AI to the spec's Mac inbox. */
  send(spec: SpecRef, input: StoreSend): Promise<{ seq: number; message: Message }>;
  /** The Mac wrote the message to disk (or refused it with an error). */
  ack(spec: SpecRef, seq: number, error?: string): Promise<{ removed: boolean }>;
  /** Messages for Claude AI after the cursor. Waits up to waitMs for a new one. */
  read(spec: SpecRef, after: number | undefined, waitMs: number, unreadOnly?: boolean): Promise<ReadResult>;
  /** The specs of this relay, with their summaries. */
  list(filter?: ListFilter): Promise<ListedSpec[]>;
}

export interface ListedBench {
  repoKey: string;
  memo: BenchMemo;
}

/**
 * The bench of each repo: its last state from the agent and its two inboxes.
 * The errors are the ones in store/errors.ts: BenchNotFoundError and
 * BenchRefusedError. A bench is never a spec: SpecStore.list never shows one.
 */
export interface BenchStore {
  /** One entry of the agent's benches frame. It makes the bench when the store has none. */
  report(report: BenchReport): Promise<void>;
  /** The bench's state, or null when the store has no such bench. */
  get(bench: { repoKey: string }): Promise<BenchState | null>;
  /** Add a message from Claude AI to the bench's Mac inbox. Refused when Claude AI cannot message the bench. */
  send(bench: { repoKey: string }, input: StoreSend): Promise<{ seq: number; message: BenchMessage }>;
  /** The Mac wrote the message to disk (or refused it with an error). */
  ack(bench: { repoKey: string }, seq: number, error?: string): Promise<{ removed: boolean }>;
  /** The bench's reply lines (bench-sync). It makes the bench when the store has none. */
  sync(bench: BenchAddress, lines: BenchSyncLine[]): Promise<BenchSyncResult>;
  /** Messages for Claude AI after the cursor. Waits up to waitMs for a new one. */
  read(bench: { repoKey: string }, after: number | undefined, waitMs: number, unreadOnly?: boolean): Promise<BenchReadResult>;
  /** The benches of this relay, with their summaries. */
  list(filter?: BenchListFilter): Promise<ListedBench[]>;
}

/** The pairing, the repos of the agent's hello, and the OAuth clients and tokens. */
export interface RelayConfigStore {
  /** True when the SHA-256 (hex) of an agent secret belongs to a paired Mac. */
  verifyAgent(hash: string): Promise<boolean>;
  /** The number of paired Macs. */
  paired(): Promise<number>;
  /** Pair a Mac: true when the code was valid. The code works once. */
  pair(codeHash: string, secretHash: string, at: Date): Promise<boolean>;
  /** True when the hash is the live pairing code. It does not use the code. */
  pairCodeValid(codeHash: string): Promise<boolean>;
  /** Set a new pairing code. The old code stops working. */
  setPairCode(code: { hash: string; expiresAt: number }): Promise<void>;
  /** Forget a paired secret. False when it was not paired. */
  unpair(secretHash: string): Promise<boolean>;
  setRepos(repos: string[], at: Date): Promise<void>;
  repos(): Promise<RelayConfigState["repos"]>;
  /** Keep the archived repos (paths) that the agent sent, and the time. */
  setArchivedRepos(repos: string[], at: Date): Promise<void>;
  /** The archived repos that the agent sent last, or null when no agent sent a list. */
  archivedRepos(): Promise<{ repos: string[]; at: string } | null>;
  getClient(id: string): Promise<StoredClient | null>;
  registerClient(client: StoredClient["client"]): Promise<boolean>;
  markSignedIn(clientId: string): Promise<void>;
  issueTokens(pair: TokenPair): Promise<void>;
  rotateRefresh(oldHash: string, clientId: string, next: TokenPair): Promise<StoredToken | null>;
  token(kind: "access" | "refresh", hash: string): Promise<StoredToken | null>;
  revoke(hash: string, clientId: string): Promise<void>;
}

/** A thread with the facts of its spec or chat. */
export interface OpenThread {
  facts: Facts;
  /** Null when it has no message yet. */
  thread: ThreadState | null;
}

/** What changed in the store, for the phone hub and the pushes. The changes of one thread come in order. */
export type PhoneChange =
  | {
      type: "thread";
      thread: string;
      /** Null when the spec is gone or closed. */
      facts: Facts | null;
      /** True when the spec shipped (for a thread that is gone). */
      shipped: boolean;
      /** The new messages, and the ones with a new delivery. */
      messages: ThreadMessage[];
      /** All messages of the thread, in the place of the ones that a phone has: known messages got a new seq, or the spec was made again. */
      all?: ThreadMessage[];
      /** The thread's seqs. Missing: they did not change. */
      info?: ThreadInfo | null;
      /** The thread started with this change, so its messages can be old ones. */
      made: boolean;
      /** With null facts: the spec's folder is gone, and the same spec can come back. */
      dropped?: true;
      /** Another spec with the same slug starts with this change. */
      again?: true;
    }
  | { type: "documents"; thread: string; documents: SpecDocument[] }
  | { type: "phone"; phone: PhoneState }
  | { type: "phone-gone"; id: string }
  | { type: "areas"; areas: Area[] };

export interface PushNeed {
  at: number;
  /** Its notification went out, or the user does not need one. */
  done: boolean;
  /** A notification had this need. */
  told?: true;
  /** The user saw this need, on the Mac or on a phone: the time that they saw it, by the Mac's clock. */
  seen?: number;
  /** The spec is dropped. When the same spec comes back, the user knows its need already. */
  dropped?: true;
}

/** The newest message of a session that the user did not see. */
export interface PushNews {
  /** When the relay got the first message that no notification has told. */
  at: number;
  /** When the relay got the newest message. */
  cameAt: number;
  done: boolean;
  /** When a notification of this row last went out. A newer message keeps it. */
  toldAt?: number;
  /** The time of the message, by the Mac's clock. */
  sentAt: number;
  title: string;
  body: string;
  /** The spec closed after it shipped, or its folder is gone. The user still did not see the message. */
  gone?: "shipped" | "dropped";
}

/** The state of the pushes: what a restart must not send again. */
export interface PushRecord {
  /** The threads that need the user: since when the relay knows it, and whether its notification is done. */
  needs: Record<string, PushNeed>;
  news?: Record<string, PushNews>;
  /** The notification that each phone shows, by phone ID: the ID of its notice, and its rows. */
  out?: Record<string, { id: string; rows: GroupRow[] }>;
  /** The Mac reports its presence, with this away time. A restart then waits for the next report. */
  awayAfterMs?: number;
}

/** The iPhones: the pairing, the threads, and what the phone hub keeps (docs/phone-wire.md). */
export interface PhoneStore {
  /** Set a new pairing code. The old code stops working. */
  setCode(code: { hash: string; expiresAt: number }): Promise<void>;
  /** True when the hash is the live pairing code. It does not use the code. */
  codeValid(codeHash: string): Promise<boolean>;
  /** Pair a phone: null when the code was not valid. The code works once. */
  pair(codeHash: string, phone: { hash: string; name: string }, at: Date): Promise<PhoneState | null>;
  /** The ID of the phone with this SHA-256 (hex) of a secret, or null. */
  phoneOf(secretHash: string): Promise<string | null>;
  phones(): Promise<PhoneState[]>;
  phone(id: string): Promise<PhoneState | null>;
  /** Change a phone. The function returns false when it changed nothing. Null: the phone is not paired. */
  update(id: string, change: (phone: PhoneState) => boolean): Promise<PhoneState | null>;
  /** Forget a phone. False when it was not paired. */
  remove(id: string): Promise<boolean>;
  /** The thread, brought up to the state of its spec or chat. Null: the relay has no such spec or chat. */
  thread(ref: ThreadRef): Promise<OpenThread | null>;
  /** Every spec and chat, with its thread. */
  threads(): Promise<OpenThread[]>;
  /** The documents of a spec. Null: the relay has no such spec, or its folder is gone. */
  documents(spec: SpecRef): Promise<DocumentRecord | null>;
  /** Keep the documents of an open spec. False: the spec closed, shipped or left the Mac, or it is another one than the record's. */
  setDocuments(spec: SpecRef, record: DocumentRecord): Promise<boolean>;
  areas(): Promise<Area[]>;
  setAreas(areas: Area[]): Promise<void>;
  /** The Mac's last contact, also from before a restart. */
  macSeen(): Promise<string | null>;
  setMacSeen(at: Date): Promise<void>;
  pushes(): Promise<PushRecord | null>;
  setPushes(record: PushRecord): Promise<void>;
  /** Get each change. The result ends it. */
  watch(listener: (change: PhoneChange) => void): () => void;
}

export interface StoreStartOptions {
  log: Logger;
  /** The console for the owner: the pairing code goes here, never to the log. */
  print: (text: string) => void;
}

export interface StoreStartResult {
  /** The pairing code, when this start made the relay's config. */
  pairCode: string | null;
}

export interface RelayStore {
  kind: StoreKind;
  specs: SpecStore;
  benches: BenchStore;
  config: RelayConfigStore;
  phones: PhoneStore;
  /**
   * The plugin's name and storeId, from its last handshake. Null when the
   * plugin gave no storeId. Only the plugin store has it.
   */
  identity?(): StoreIdentity | null;
  /** The data keys for the codec endpoints (Temporal only). */
  codecDataKeys?: PayloadKey[];
  /** The checks at start, the first pairing code, and the background work (workers, timers). */
  start(options: StoreStartOptions): Promise<StoreStartResult>;
  close(): Promise<void>;
}

/** The OAuth client information as the SDK types it. */
export type OAuthClient = OAuthClientInformationFull;
