// The documents of the plugin store: the collections, the keys, the values and
// the attributes (PROTOCOL.md section 14 in spec-studio-app/plugin-sdk). The
// plugin stores and the one-time handoff from the old Temporal store
// (src/handoff/) both build their documents here, so the two never differ.
//
// The handoff's workflows run this file in the Temporal workflow sandbox: keep
// it free of Node APIs and of imports other than the rules and types.
import { deskMemo } from "../../rules/deskRules.js";
import { isDone, specMemo } from "../../rules/specRules.js";
import type { DeskState, RelayConfigState, SpecMemo, SpecWorkflowState } from "../../rules/types.js";

/** The attributes of a document: `state.list` filters on them. */
export type Attributes = Record<string, string | number | boolean | null>;

export const SPECS = "specs";
export const CLOSED_SPECS = "closed-specs";
export const DESKS = "desks";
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

export interface DeskDoc {
  version: 1;
  state: DeskState;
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

/** The attributes of a desk document. */
export function deskAttributes(s: DeskState): Attributes {
  const memo = deskMemo(s);
  return {
    repoKey: s.desk.repoKey,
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

export function deskDocument(s: DeskState): LaidOut<DeskDoc> {
  return { collection: DESKS, key: s.desk.repoKey, value: { version: 1, state: s }, attributes: deskAttributes(s) };
}

export function configDocument(s: RelayConfigState): LaidOut<ConfigDoc> {
  return { collection: CONFIG_COLLECTION, key: CONFIG_KEY, value: { version: 1, state: s }, attributes: configAttributes(s.deployId) };
}

export function closedDocument(c: Omit<ClosedDoc, "version">, deployId: string): LaidOut<ClosedDoc> {
  const value: ClosedDoc = { version: 1, ...c };
  return { collection: CLOSED_SPECS, key: specKey(c), value, attributes: closedAttributes(value, deployId) };
}
