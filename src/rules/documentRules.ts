// The rules of a spec's documents, as plain functions: the check of the list
// that the Mac sends, the merge with the list that the relay has, the hashes
// that the Mac must upload, and the objects that no document uses any more
// (docs/phone-wire.md).
//
// Keep this file free of Node APIs, as the other rules.
import { mirrorFields, type SpecWorkflowState } from "./types.js";

/** A document of a spec, as the Mac lists it. */
export interface DocumentEntry {
  /** Relative to the documents folder of the spec. */
  path: string;
  contentType: string;
  size: number;
  sha256: string;
  modifiedAt: string;
}

/** A document with the object that has its bytes, or with the reason that it has none. */
export interface SpecDocument extends DocumentEntry {
  objectKey?: string;
  error?: "too-large";
}

/** What the store keeps for a spec. */
export interface DocumentRecord {
  /** The epoch of the spec: a spec that was made again with the same slug starts with no document. */
  epoch: number;
  documents: SpecDocument[];
  /** Objects that no document uses: they wait for their removal, or the Mac got a URL for their upload. */
  unused: string[];
}

/** The most documents of one list. */
export const MAX_DOCUMENTS = 200;
const MAX_PATH = 1024;
export const DOCUMENTS_FRAME_TEXT = "The documents frame is not valid.";
export const DOCUMENT_PATH_TEXT = "A path in the documents frame is not valid.";
export const NO_OPEN_SPEC_TEXT = "The relay has no such open spec.";

/** A SHA-256 in hex, in lower case: it is a part of an object key. */
export function isDocumentHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/** True for a path that stays in the documents folder. */
export function isDocumentPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MAX_PATH || /[\u0000-\u001f\u007f-\u009f\\]/.test(value)) return false;
  return value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** The documents of a frame, or the text of the refusal. The text has no path. */
export function parseDocuments(value: unknown): DocumentEntry[] | string {
  if (!Array.isArray(value)) return DOCUMENTS_FRAME_TEXT;
  if (value.length > MAX_DOCUMENTS) return `A list can have ${MAX_DOCUMENTS} documents or fewer.`;
  const out: DocumentEntry[] = [];
  const paths = new Set<string>();
  const sizes = new Map<string, number>();
  for (const item of value as unknown[]) {
    if (typeof item !== "object" || item === null) return DOCUMENTS_FRAME_TEXT;
    const { path, contentType, size, sha256, modifiedAt } = item as Record<string, unknown>;
    if (!isDocumentPath(path) || paths.has(path)) return DOCUMENT_PATH_TEXT;
    if (!isDocumentHash(sha256) || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return DOCUMENTS_FRAME_TEXT;
    if (typeof modifiedAt !== "string" || modifiedAt.length > 40 || Number.isNaN(Date.parse(modifiedAt))) return DOCUMENTS_FRAME_TEXT;
    // The same bytes have one size.
    if ((sizes.get(sha256) ?? size) !== size) return DOCUMENTS_FRAME_TEXT;
    paths.add(path);
    sizes.set(sha256, size);
    const type = typeof contentType === "string" && /^[\w.+-]+\/[\w.+-]+(; ?charset=[\w-]+)?$/.test(contentType) ? contentType : "application/octet-stream";
    out.push({ path, contentType: type, size, sha256, modifiedAt });
  }
  return out;
}

/** True when the relay takes documents of this spec: it is on the Mac, and it did not ship. */
export function takesDocuments(s: SpecWorkflowState | null): s is SpecWorkflowState {
  return s !== null && s.dropped !== true && mirrorFields(s.state).stage !== "merged";
}

function keysOf(documents: SpecDocument[]): string[] {
  return documents.flatMap((d) => d.objectKey ?? []);
}

/** The record for the spec as it is now. The documents of an old spec with this slug are gone, and their objects have no use. */
export function documentRecord(kept: DocumentRecord | null, epoch: number): DocumentRecord {
  if (!kept) return { epoch, documents: [], unused: [] };
  if (kept.epoch === epoch) return kept;
  return { epoch, documents: [], unused: [...new Set([...kept.unused, ...keysOf(kept.documents)])] };
}

/** An object that must be in the bucket with this size. */
export interface NeededObject {
  objectKey: string;
  size: number;
}

export interface DocumentPlan {
  /** For each hash of the list: the objects that can have its bytes. Two paths with one hash need one object. */
  byHash: Map<string, NeededObject[]>;
  /** The objects of the old versions, by path. */
  old: Map<string, SpecDocument>;
}

/** What the relay must look for in the bucket, before it can merge the list. */
export function planDocuments(record: DocumentRecord, wanted: DocumentEntry[], maxBytes: number, keyOf: (entry: DocumentEntry) => string): DocumentPlan {
  const byHash = new Map<string, NeededObject[]>();
  for (const entry of wanted) {
    if (entry.size > maxBytes) continue;
    const known = record.documents.filter((d) => d.sha256 === entry.sha256);
    const keys = [...keysOf(known), keyOf(entry), ...(byHash.get(entry.sha256) ?? []).map((o) => o.objectKey)];
    byHash.set(entry.sha256, [...new Set(keys)].map((objectKey) => ({ objectKey, size: entry.size })));
  }
  return { byHash, old: new Map(record.documents.map((d) => [d.path, d])) };
}

export interface DocumentMerge {
  documents: SpecDocument[];
  /** The hashes that the Mac must upload. */
  missing: string[];
  /** The objects that no document uses. An object that the Mac uploads now is not one of them. */
  unused: string[];
}

/**
 * The new list. `there` says whether the bucket has an object with its size.
 * While a hash is missing, the path keeps its old version.
 */
export function mergeDocuments(record: DocumentRecord, wanted: DocumentEntry[], plan: DocumentPlan, maxBytes: number, there: (o: NeededObject) => boolean): DocumentMerge {
  const documents: SpecDocument[] = [];
  const missing = new Set<string>();
  const uploads = new Set<string>();
  for (const entry of wanted) {
    if (entry.size > maxBytes) {
      documents.push({ ...entry, error: "too-large" });
      continue;
    }
    const objects = plan.byHash.get(entry.sha256) ?? [];
    const found = objects.find(there);
    if (found) {
      documents.push({ ...entry, objectKey: found.objectKey });
      continue;
    }
    missing.add(entry.sha256);
    for (const { objectKey } of objects) uploads.add(objectKey);
    const old = plan.old.get(entry.path);
    if (old && (!old.objectKey || there({ objectKey: old.objectKey, size: old.size }))) documents.push(old);
  }
  const used = new Set(keysOf(documents));
  const unused = [...new Set([...record.unused, ...keysOf(record.documents)])].filter((key) => !used.has(key) && !uploads.has(key));
  return { documents, missing: [...missing], unused };
}
