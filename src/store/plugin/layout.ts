// The documents of the plugin store: the collections, the keys, the values and
// the attributes (PROTOCOL.md section 14 in spec-studio-app/plugin-sdk). The
// plugin stores and the one-time handoff from the old Temporal store
// (src/handoff/) both build their documents here, so the two never differ.
//
// The handoff's workflows run this file in the Temporal workflow sandbox: keep
// it free of Node APIs and of imports other than the rules and types.
import { benchMemo } from "../../rules/benchRules.js";
import { isDone, specMemo } from "../../rules/specRules.js";
import { oldDeskStateOf, type BenchState, type OldDeskState, type RelayConfigState, type SpecMemo, type SpecWorkflowState } from "../../rules/types.js";

/** The attributes of a document: `state.list` filters on them. */
export type Attributes = Record<string, string | number | boolean | null>;

export const SPECS = "specs";
export const CLOSED_SPECS = "closed-specs";
export const BENCHES = "benches";
/** The old name of the benches collection. The store reads it and never writes it. */
export const LEGACY_DESKS = "desks";
/** One document for each paired iPhone: its name, push token, settings, mutes, cursors and notices. */
export const PHONES = "phones";
/** One document for each spec or chat with messages: the thread of the iPhone app. */
export const THREADS = "threads";
/** One document for each open spec that has documents on the Mac: their list. The bytes are in the bucket. */
export const DOCUMENTS = "documents";
/** The documents of the phone hub: the paired phones with the live code, the areas, the Mac's last contact, and the pushes. */
export const PHONE_RELAY = "phone-relay";
export const CONFIG_COLLECTION = "relay";
export const CONFIG_KEY = "config";

/** How long the relay keeps a closed spec's record: a late sync of a merged spec does not make it again. */
export const CLOSED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** The Mac's lines in the stream (linesInStore): the cursor of the last event that the relay read, and the number of activity events up to it. */
export interface AppCursor {
  cursor: string | null;
  line: number;
}

export interface SpecDoc {
  version: 1;
  state: SpecWorkflowState;
  /** The time of the last call to the spec (ms since the epoch): the grace period starts here. */
  lastActivityAt: number;
  /**
   * The Mac's lines in the stream (linesInStore): the cursor of the last
   * event that the relay read, and the number of activity events up to it.
   * The stream then holds the Mac's history, so the close keeps it.
   */
  app?: AppCursor;
}

export interface ClosedDoc {
  version: 1;
  repoKey: string;
  slug: string;
  closedAt: number;
  memo: SpecMemo;
}

export interface BenchDoc {
  version: 1;
  state: BenchState;
}

/** A bench document of the old `desks` collection: the state has `desk` in place of `bench`. */
export interface OldDeskDoc {
  version: 1;
  state: OldDeskState;
}

export interface ConfigDoc {
  version: 1;
  state: RelayConfigState;
}

/** A document with its place: what a write or the handoff stores. */
export interface LaidOut<T> {
  collection: string;
  key: string;
  value: T;
  attributes: Attributes;
}

/** The key of a spec's documents. */
export function specKey(spec: { repoKey: string; slug: string }): string {
  return `${spec.repoKey}:${spec.slug}`;
}

/** The attributes of a spec document. */
export function specAttributes(s: SpecWorkflowState): Attributes {
  const memo = specMemo(s);
  return {
    repoKey: s.spec.repoKey,
    deployId: s.deployId,
    open: memo.stage !== "merged",
    pendingForMac: memo.waitingForMac > 0,
    pendingForCoordinator: memo.unreadForCoordinator > 0,
    done: isDone(s),
  };
}

/** The attributes of a bench document. */
export function benchAttributes(s: BenchState): Attributes {
  const memo = benchMemo(s);
  return {
    repoKey: s.bench.repoKey,
    deployId: s.deployId,
    pendingForMac: memo.waitingForMac > 0,
    pendingForCoordinator: memo.unreadForCoordinator > 0,
  };
}

/** The attributes of a closed-spec document. */
export function closedAttributes(c: ClosedDoc, deployId: string): Attributes {
  return { repoKey: c.repoKey, deployId, closedAt: c.closedAt };
}

/** The attributes of the relay-config document. */
export function configAttributes(deployId: string): Attributes {
  return { deployId };
}

export function specDocument(s: SpecWorkflowState, lastActivityAt: number): LaidOut<SpecDoc> {
  return { collection: SPECS, key: specKey(s.spec), value: { version: 1, state: s, lastActivityAt }, attributes: specAttributes(s) };
}

export function benchDocument(s: BenchState): LaidOut<BenchDoc> {
  return { collection: BENCHES, key: s.bench.repoKey, value: { version: 1, state: s }, attributes: benchAttributes(s) };
}

/**
 * The bench document of the handoff from the old Temporal store, in the old
 * layout (`desks`, with `desk` in the state). plugin-temporal keeps the moved
 * workflow under its old ID, and finds it by this collection. The bench store
 * reads it as a bench and writes `benches` at its first change.
 */
export function legacyDeskDocument(s: BenchState): LaidOut<OldDeskDoc> {
  return { collection: LEGACY_DESKS, key: s.bench.repoKey, value: { version: 1, state: oldDeskStateOf(s) }, attributes: benchAttributes(s) };
}

export function configDocument(s: RelayConfigState): LaidOut<ConfigDoc> {
  return { collection: CONFIG_COLLECTION, key: CONFIG_KEY, value: { version: 1, state: s }, attributes: configAttributes(s.deployId) };
}

export function closedDocument(c: Omit<ClosedDoc, "version">, deployId: string): LaidOut<ClosedDoc> {
  const value: ClosedDoc = { version: 1, ...c };
  return { collection: CLOSED_SPECS, key: specKey(c), value, attributes: closedAttributes(value, deployId) };
}
