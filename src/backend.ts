// What the agent hub needs from the store. The hub's tests without a store give
// no backend: the hub then speaks wire version 1 only.
import type { UploadUrlAnswer } from "./attachments.js";
import type { DocumentsAnswer } from "./documents.js";
import type { DocumentEntry } from "./rules/documentRules.js";
import type { SyncInput, SyncResult } from "./rules/specRules.js";
import type { StoreIdentity, StoreSyncInput } from "./store/types.js";
import type { Area } from "./rules/phoneRules.js";
import type { BenchSyncLine, BenchSyncResult } from "./rules/benchRules.js";
import type { BenchAddress, BenchMessage, BenchReport, Message, SpecAddress, Turn } from "./rules/types.js";

/** What the hub needs for the benches. A relay with it says "benches": true in its welcome. */
export interface BenchBackend {
  /** The agent's benches frame: save each bench. */
  report(benches: BenchReport[]): Promise<void>;
  /** Every bench record, with its repo and its reason. */
  list?(): Promise<Array<{ repoKey: string; repo: string | null; reason: string | null }>>;
  /** The agent wrote a bench message to disk, or refused it with an error. */
  ack(bench: BenchAddress, seq: number, error?: string): Promise<void>;
  /** The bench's reply lines (bench-sync). */
  sync(bench: BenchAddress, lines: BenchSyncLine[]): Promise<BenchSyncResult>;
  /** A signed PUT URL for a bench attachment (upload-url with bench). */
  uploadUrl(bench: BenchAddress, filename: string, contentType: string, size: number): Promise<UploadUrlAnswer>;
  /** Every bench message that waits for the Mac, in seq order per bench. */
  pendingForMac(): Promise<Array<{ bench: BenchAddress; message: BenchMessage }>>;
}

export interface AgentBackend {
  /** True when the SHA-256 (hex) of an agent secret belongs to a paired Mac. */
  verifyAgent(hash: string): Promise<boolean>;
  /** A hello of the current wire version: keep the repos and the time. */
  hello(repos: string[], at: Date): Promise<void>;
  /** The archived repos (paths) from a benches frame or a hello with `archivedRepos`: keep them and the time. */
  archivedRepos?(repos: string[], at: Date): Promise<void>;
  sync(spec: SpecAddress, input: Omit<SyncInput, "at">): Promise<SyncResult>;
  /**
   * The store's plugin and its storeId, for the welcome. Null or missing: the
   * welcome has no "store", so the agent sends its lines.
   */
  store?(): StoreIdentity | null;
  /** A sync frame with "linesInStore": read the state and the lines from the store. Missing: the relay refuses the frame. */
  syncFromStore?(spec: SpecAddress, input: StoreSyncInput): Promise<SyncResult>;
  /** The agent's state frame: a new state and turn with no new line. True when applied. */
  state(spec: SpecAddress, state: Record<string, unknown>, turn: Turn | null): Promise<boolean>;
  /** The agent's gone frame: the spec no longer exists on the Mac. */
  gone(spec: SpecAddress): Promise<void>;
  /** The agent wrote a message to disk, or refused it with an error. */
  ack(spec: SpecAddress, seq: number, error?: string): Promise<void>;
  /** Pair a Mac: true when the code was valid. The code works once. */
  pair(codeHash: string, secretHash: string, at: Date): Promise<boolean>;
  /** True when the code hash is the live pairing code. It does not use the code. */
  pairCodeValid(codeHash: string): Promise<boolean>;
  /** Forget a paired secret. False when it was not paired. */
  unpair(secretHash: string): Promise<boolean>;
  /** A signed PUT URL for a session attachment (the agent's upload-url). */
  uploadUrl(spec: SpecAddress, filename: string, contentType: string, size: number): Promise<UploadUrlAnswer>;
  /** A signed GET URL for an attachment of this deploy, or null. */
  downloadUrl(objectKey: string): Promise<string | null>;
  /** Every message that waits for the Mac, in seq order per spec. */
  pendingForMac(): Promise<Array<{ spec: SpecAddress; message: Message }>>;
  /** The agent's areas frame. Without it the relay does not say that it has a phone hub. */
  areas?(areas: Area[]): Promise<void>;
  /** The documents of the specs. Without it the relay does not say that it takes documents. */
  documents?: {
    /** The agent's documents frame: the full list of a spec. */
    list(spec: SpecAddress, documents: DocumentEntry[]): Promise<DocumentsAnswer>;
    /** A signed PUT URL for a document (upload-url with "document"). */
    uploadUrl(spec: SpecAddress, sha256: string, filename: string, contentType: string, size: number): Promise<UploadUrlAnswer>;
  };
  /** The benches. Without it the relay does not say that it knows benches. */
  benches?: BenchBackend;
}

export { storeAgentBackend } from "./store/adapters.js";
