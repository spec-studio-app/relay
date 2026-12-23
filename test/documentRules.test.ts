// The rules of a spec's documents: the check of the Mac's list, the merge with
// the old one, the missing hashes and the objects to remove (R3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Attachments } from "../src/attachments.js";
import {
  MAX_DOCUMENTS,
  documentRecord,
  mergeDocuments,
  parseDocuments,
  planDocuments,
  takesDocuments,
  type DocumentEntry,
  type DocumentRecord,
} from "../src/rules/documentRules.js";
import { initialSpecState } from "../src/rules/types.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
const AT = "2026-12-22T10:00:00Z";
const doc = (path: string, sha256 = A, over: Partial<DocumentEntry> = {}): DocumentEntry => ({ path, contentType: "text/markdown", size: 10, sha256, modifiedAt: AT, ...over });
const keyOf = (entry: DocumentEntry) => `k/${entry.sha256}-${entry.path.split("/").pop()}`;
const MAX = 100;

/** Merge a list, with these objects (key and size) in the bucket. */
function merge(record: DocumentRecord, wanted: DocumentEntry[], bucket: Record<string, number>) {
  return mergeDocuments(record, wanted, planDocuments(record, wanted, MAX, keyOf), MAX, (o) => bucket[o.objectKey] === o.size);
}
const empty: DocumentRecord = { epoch: 0, documents: [], unused: [] };
const kept = (...documents: DocumentRecord["documents"]): DocumentRecord => ({ epoch: 0, documents, unused: [] });

test("a list with good paths stays as it is", () => {
  const list = [doc("spec.md"), doc("design/scene-1.png", B, { contentType: "image/png" }), doc("design/Übersicht 2..png")];
  assert.deepEqual(parseDocuments(list), list);
  assert.deepEqual(parseDocuments([]), []);
  assert.equal((parseDocuments([doc("a", A, { contentType: "text/html\r\nx: y" })]) as DocumentEntry[])[0].contentType, "application/octet-stream");
});

test("R3.S7: a path that is not relative to the documents folder refuses the list, and the text does not name it", () => {
  for (const path of ["/etc/passwd", "../x.md", "design/../../x.md", "..", ".", "./a.md", "", "a//b.md", "design/", "a\\b.md", "a\nb.md", "a\u0000.md", "a\u0085.md", "x".repeat(1025), 3, null]) {
    const text = parseDocuments([doc("ok.md"), { ...doc("x"), path }]);
    assert.equal(text, "A path in the documents frame is not valid.", JSON.stringify(path));
  }
  assert.equal(typeof parseDocuments([doc("a.md"), doc("a.md", B)]), "string", "two entries for one path");
});

test("a bad hash, size, time or number of documents refuses the list", () => {
  const bad: unknown[] = [
    "x",
    [null],
    [doc("a", "A".repeat(64))],
    [doc("a", "../" + "a".repeat(61))],
    [doc("a", A.slice(1))],
    [doc("a", A, { size: -1 })],
    [doc("a", A, { size: 1.5 })],
    [doc("a", A, { modifiedAt: "today" })],
    [doc("a"), doc("b", A, { size: 11 })],
    Array.from({ length: MAX_DOCUMENTS + 1 }, (_, i) => doc(`${i}.md`)),
  ];
  for (const value of bad) assert.equal(typeof parseDocuments(value), "string");
  assert.equal(parseDocuments(Array.from({ length: MAX_DOCUMENTS }, (_, i) => doc(`${i}.md`))).length, MAX_DOCUMENTS);
});

test("R3.S1: a missing hash keeps the old version of its path; the upload replaces it and leaves the old object with no use", () => {
  const first = merge(empty, [doc("plan.md")], {});
  assert.deepEqual(first, { documents: [], missing: [A], unused: [] });
  const old = { ...doc("plan.md"), objectKey: `k/${A}-plan.md` };
  const bucket: Record<string, number> = { [old.objectKey]: 10 };
  assert.deepEqual(merge(empty, [doc("plan.md")], bucket), { documents: [old], missing: [], unused: [] });

  const next = doc("plan.md", B, { size: 20 });
  assert.deepEqual(merge(kept(old), [next], bucket), { documents: [old], missing: [B], unused: [] });
  // An object with another size is a broken upload.
  assert.deepEqual(merge(kept(old), [next], { ...bucket, [`k/${B}-plan.md`]: 7 }).missing, [B]);
  assert.deepEqual(merge(kept(old), [next], { ...bucket, [`k/${B}-plan.md`]: 20 }), {
    documents: [{ ...next, objectKey: `k/${B}-plan.md` }],
    missing: [],
    unused: [old.objectKey],
  });
  // The old object is gone too: the relay does not say that it has it.
  assert.deepEqual(merge(kept(old), [next], {}).documents, []);
});

test("R3.S2: the same list has nothing missing and nothing to remove", () => {
  const old = { ...doc("plan.md"), objectKey: `k/${A}-plan.md` };
  assert.deepEqual(merge(kept(old), [doc("plan.md")], { [old.objectKey]: 10 }), { documents: [old], missing: [], unused: [] });
});

test("R3.S4: a path that is not in the list goes, and its object only when no other path uses it", () => {
  const key = `k/${A}-a.png`;
  const [a, b] = [doc("design/a.png"), doc("design/b.png")];
  // Two names for the same bytes: one object is enough.
  const both = merge(empty, [a, b], { [key]: 10 });
  assert.deepEqual([both.documents.map((d) => d.objectKey), both.missing], [[key, key], []]);
  const one = merge(kept(...both.documents), [b], { [key]: 10 });
  assert.deepEqual(one, { documents: [{ ...b, objectKey: key }], missing: [], unused: [] });
  assert.deepEqual(merge(kept(...one.documents), [], { [key]: 10 }), { documents: [], missing: [], unused: [key] });
});

test("a file above the limit has an error and is not missing", () => {
  const large = doc("design/film.gif", B, { size: 101 });
  const old = { ...doc("design/film.gif"), objectKey: "k/old" };
  assert.deepEqual(merge(kept(old), [large], { "k/old": 10 }), { documents: [{ ...large, error: "too-large" }], missing: [], unused: ["k/old"] });
});

test("an object whose removal failed goes with the next list, but not when the Mac uploads it again", () => {
  const key = `k/${A}-plan.md`;
  const record = { epoch: 0, documents: [], unused: [key] };
  assert.deepEqual(merge(record, [], {}).unused, [key]);
  assert.deepEqual(merge(record, [doc("plan.md")], {}), { documents: [], missing: [A], unused: [] });
  assert.deepEqual(merge(record, [doc("plan.md")], { [key]: 10 }).unused, []);
});

test("a spec that was made again starts with no document, and the old objects have no use", () => {
  const old = { epoch: 0, documents: [{ ...doc("plan.md"), objectKey: "k/1" }], unused: ["k/2"] };
  assert.deepEqual(documentRecord(old, 0), old);
  assert.deepEqual(documentRecord(old, 1), { epoch: 1, documents: [], unused: ["k/2", "k/1"] });
  assert.deepEqual(documentRecord(null, 2), { epoch: 2, documents: [], unused: [] });
});

test("R3.S8: the relay takes documents only of a spec that is on the Mac and did not ship", () => {
  const state = initialSpecState("d", { repoKey: "1a2b3c4d5e6f", slug: "s" });
  assert.equal(takesDocuments({ ...state, state: { stage: "build" } }), true);
  assert.equal(takesDocuments({ ...state, state: { stage: "merged" } }), false);
  assert.equal(takesDocuments({ ...state, state: { stage: "build" }, dropped: true }), false);
  assert.equal(takesDocuments(null), false);
});

test("the object key of a document stays in the prefix of its spec", () => {
  const attachments = new Attachments({ bucket: null, deployId: "prod", maxBytes: 1 });
  const spec = { repoKey: "1a2b3c4d5e6f", slug: "s" };
  assert.equal(attachments.documentKey(spec, A, "design/scene-1.png"), `prod/1a2b3c4d5e6f/s/_docs/${A}-scene-1.png`);
  for (const name of ["../../x", "a..b.png", "..", "", "é/ü.png", "a\\..\\b"]) assert.ok(attachments.belongsTo(attachments.documentKey(spec, A, name), spec), name);
  assert.equal(attachments.belongsTo(attachments.documentKey(spec, A, "plan.md"), { ...spec, slug: "other" }), false);
});
