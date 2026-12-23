// The documents of a spec (docs/phone-wire.md): the lists of the Mac, their
// objects in the bucket, and what the iPhone gets for its open thread
// (R3, R6, R7, R10).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { specAddress } from "../src/store/address.js";
import { AGENT_SECRET, connectAgent, type FakeAgent } from "./helpers.js";
import { eventually, harness, skipWithoutBundled, type Harness } from "./storeHarness.js";
import type { Frame } from "./phoneClient.js";

const skip = skipWithoutBundled();
const REPO = "/Users/me/code/app";
const HELLO = { type: "hello", version: 3, wires: [3], agentVersion: "0.21.0", repos: [REPO] };
const spec = { repoKey: specAddress(REPO, "s").repoKey, slug: "s" };
const thread = `spec:${spec.repoKey}:s`;
const working = { turn: "working", needsYou: false };
const show = (over: Record<string, unknown> = {}) => ({ slug: "s", title: "S", stage: "build", status: "working", createdAt: "2026-12-01T00:00:00Z", ...over });
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const doc = (path: string, text: string, over: Frame = {}): Frame => ({ path, contentType: "text/markdown", size: Buffer.byteLength(text), sha256: hash(text), modifiedAt: "2026-12-22T10:00:00Z", ...over });

type Relay = Awaited<ReturnType<Harness["relay"]>>;
async function withRelay(fn: (x: { h: Harness; t: Relay; agent: FakeAgent }) => Promise<void>, options = {}): Promise<void> {
  const h = await harness(null, { graceMs: 60_000, ...options });
  const t = await h.relay();
  const agent = await connectAgent(t.base, AGENT_SECRET, HELLO);
  try {
    await fn({ h, t, agent });
  } finally {
    await agent.close();
    await t.close();
    await h.close();
  }
}

const sync = (agent: FakeAgent, over: Frame = {}) =>
  agent.send({ type: "sync", spec: { ...spec, repo: REPO }, first: true, lines: [{ line: 1, event: { kind: "status", t: "2026-12-20T09:00:00Z" } }], state: show(), turn: working, ...over });

let ids = 0;
async function list(agent: FakeAgent, documents: unknown, over: Frame = {}): Promise<Frame> {
  const id = `l-${++ids}`;
  agent.send({ type: "documents", id, spec, documents, ...over });
  const { type: _type, id: _id, ...answer } = await agent.next("documents-ok", (f) => f.id === id);
  return answer;
}

/** Upload as the Mac does: a signed URL, then the PUT. */
async function upload(h: Harness, agent: FakeAgent, path: string, text: string): Promise<string> {
  const id = `u-${++ids}`;
  agent.send({ type: "upload-url", id, spec, document: true, sha256: hash(text), filename: path, contentType: "text/markdown", size: Buffer.byteLength(text) });
  const url = await agent.next("upload-url", (f) => f.id === id);
  assert.equal(url.ok, true, url.text);
  h.bucket.objects.set(url.objectKey, { body: Buffer.from(text), contentType: "text/markdown", metadata: {} });
  return url.objectKey;
}

const stored = async (h: Harness) => (await h.store.phones.documents(spec))?.documents.map((d) => [d.path, d.sha256]);
const objects = (h: Harness) => [...h.bucket.objects.keys()].sort();

test("R3.S1, R3.S2, R3.S4: the relay asks for what it does not have, keeps the newest version, and removes what no document uses", { skip }, async () => {
  await withRelay(async ({ h, agent }) => {
    assert.equal((await agent.next("welcome")).documents, true);
    // The list comes right after the first sync: it waits for it.
    sync(agent);
    const [one, plan] = [doc("spec.md", "one"), doc("plan.md", "plan")];
    assert.deepEqual(await list(agent, [one, plan]), { ok: true, missing: [one.sha256, plan.sha256] });
    assert.deepEqual(await stored(h), []);
    const key = await upload(h, agent, "spec.md", "one");
    assert.equal(key, `${h.deployId}/${spec.repoKey}/s/_docs/${one.sha256}-spec.md`);
    const planKey = await upload(h, agent, "plan.md", "plan");
    assert.deepEqual(await list(agent, [one, plan]), { ok: true, missing: [] });
    assert.deepEqual(await list(agent, [one, plan]), { ok: true, missing: [] }, "the same list again");

    const two = doc("spec.md", "two!");
    assert.deepEqual(await list(agent, [two, plan]), { ok: true, missing: [two.sha256] });
    assert.deepEqual(await stored(h), [["spec.md", one.sha256], ["plan.md", plan.sha256]], "the old version stays");
    const newKey = await upload(h, agent, "spec.md", "two!");
    assert.deepEqual(await list(agent, [two, plan]), { ok: true, missing: [] });
    assert.deepEqual(await stored(h), [["spec.md", two.sha256], ["plan.md", plan.sha256]]);
    assert.deepEqual(objects(h), [newKey, planKey].sort());

    assert.deepEqual(await list(agent, [two]), { ok: true, missing: [] });
    assert.deepEqual(await stored(h), [["spec.md", two.sha256]]);
    assert.deepEqual(objects(h), [newKey]);
    const log = JSON.stringify(h.logs);
    assert.doesNotMatch(log, /spec\.md|_docs|memory:/);
  });
});

test("an upload with another size counts as missing, and a bucket that does not answer changes nothing", { skip }, async () => {
  await withRelay(async ({ h, agent }) => {
    sync(agent);
    const one = doc("spec.md", "one");
    await list(agent, [one]);
    const key = await upload(h, agent, "spec.md", "one");
    h.bucket.objects.get(key)!.body = Buffer.from("o");
    assert.deepEqual(await list(agent, [one]), { ok: true, missing: [one.sha256] });
    h.bucket.objects.get(key)!.body = Buffer.from("one");
    assert.deepEqual(await list(agent, [one]), { ok: true, missing: [] });
    const head = h.bucket.head.bind(h.bucket);
    h.bucket.head = async () => Promise.reject(new Error("down"));
    assert.deepEqual(await list(agent, []), { ok: true, missing: [] }, "an empty list needs no look into the bucket");
    assert.deepEqual(await list(agent, [one]), { ok: false, text: "The relay cannot reach the bucket now." });
    h.bucket.head = head;
  });
});

test("a removal that fails does not fail the list, and the next list tries it again", { skip }, async () => {
  await withRelay(async ({ h, agent }) => {
    sync(agent);
    const one = doc("spec.md", "one");
    await list(agent, [one]);
    const key = await upload(h, agent, "spec.md", "one");
    await list(agent, [one]);
    const remove = h.bucket.remove.bind(h.bucket);
    h.bucket.remove = async () => Promise.reject(new Error("down"));
    assert.deepEqual(await list(agent, []), { ok: true, missing: [] });
    assert.deepEqual(await stored(h), []);
    assert.deepEqual(objects(h), [key]);
    h.bucket.remove = remove;
    assert.deepEqual(await list(agent, []), { ok: true, missing: [] });
    assert.deepEqual(objects(h), []);
  });
});

test("two lists of one spec at the same time apply in order: the removal of the first never takes an object of the second", { skip }, async () => {
  await withRelay(async ({ h, agent }) => {
    sync(agent);
    const one = doc("spec.md", "one");
    await list(agent, [one]);
    await upload(h, agent, "spec.md", "one");
    await list(agent, [one]);
    const remove = h.bucket.remove.bind(h.bucket);
    h.bucket.remove = async (key) => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await remove(key);
    };
    const [first, second] = await Promise.all([list(agent, []), list(agent, [one])]);
    assert.deepEqual([first, second], [{ ok: true, missing: [] }, { ok: true, missing: [one.sha256] }]);
    assert.deepEqual(await stored(h), []);
  });
});

test("a list that is not valid, and a list or an upload of a spec that is unknown, dropped or shipped, gets the reason", { skip }, async () => {
  await withRelay(async ({ h, agent }) => {
    sync(agent);
    const one = doc("spec.md", "one");
    assert.equal((await list(agent, [doc("../secret-plan.md", "x")])).ok, false);
    assert.equal((await list(agent, [one], { spec: { repoKey: "x", slug: "s" } })).ok, false);
    assert.doesNotMatch(JSON.stringify(h.logs), /secret-plan/);
    agent.send({ type: "documents", spec, documents: [] });
    assert.equal((await agent.next("error")).frame, "documents");

    const refused = async (slug = "s") => {
      const answer = await list(agent, [one], { spec: { ...spec, slug } });
      assert.deepEqual(answer, { ok: false, text: "The relay has no such open spec." });
      agent.send({ type: "upload-url", id: slug, spec: { ...spec, slug }, document: true, sha256: one.sha256, filename: "spec.md", size: 3 });
      assert.equal((await agent.next("upload-url", (f) => f.id === slug)).ok, false);
    };
    await refused("none");
    assert.equal(await h.store.phones.documents({ ...spec, slug: "none" }), null);
    await list(agent, [one]);
    await upload(h, agent, "spec.md", "one");
    await list(agent, [one]);
    agent.send({ type: "gone", spec });
    await agent.next("gone-ok");
    await refused();
    // The folder comes back: the documents are there again.
    sync(agent);
    await eventually(async () => (await stored(h))?.length === 1);
    agent.send({ type: "state", spec, state: show({ stage: "merged" }), turn: null });
    await refused();

    agent.send({ type: "upload-url", id: "bad", spec, document: true, sha256: "../x", filename: "spec.md", size: 3 });
    assert.equal((await agent.next("upload-url", (f) => f.id === "bad")).ok, false);
  });
});

test("a spec that is made again with the same slug starts with no document", { skip }, async () => {
  await withRelay(async ({ h, agent }) => {
    sync(agent);
    const one = doc("spec.md", "one");
    await list(agent, [one]);
    await upload(h, agent, "spec.md", "one");
    await list(agent, [one]);
    agent.send({ type: "state", spec, state: show({ createdAt: "2026-12-02T00:00:00Z" }), turn: working });
    await eventually(async () => (await stored(h))?.length === 0);
    assert.deepEqual(await list(agent, []), { ok: true, missing: [] });
    assert.deepEqual(objects(h), [], "the objects of the old spec go with the next list");
  });
});

test("R3.S8: a merged spec has no list and no object after its end, and a late list brings nothing back", { skip }, async () => {
  await withRelay(
    async ({ h, agent }) => {
      sync(agent);
      const one = doc("spec.md", "one");
      await list(agent, [one]);
      await upload(h, agent, "spec.md", "one");
      await list(agent, [one]);
      // An upload whose second list never came.
      await upload(h, agent, "plan.md", "plan");
      sync(agent, { first: false, lines: [{ line: 2, event: { kind: "merged" } }], state: show({ stage: "merged" }), turn: null });
      await eventually(async () => (await h.mirror.state(spec)) === null);
      await eventually(async () => objects(h).length === 0);
      assert.equal((await list(agent, [one])).ok, false);
      const left = async () => (await h.store.client.state.get({ collection: "documents", key: thread })).exists;
      await eventually(async () => !(await left()));
    },
    { graceMs: 300 },
  );
});

test("R10.S4: a relay with no bucket does not say that it takes documents, and refuses them", { skip }, async () => {
  await withRelay(
    async ({ agent }) => {
      const welcome = await agent.next("welcome");
      assert.equal(welcome.phones, true);
      assert.equal("documents" in welcome, false);
      sync(agent);
      assert.match((await list(agent, [])).text, /needs a bucket/);
      agent.send({ type: "upload-url", id: "u", spec, document: true, sha256: hash("x"), filename: "spec.md", size: 1 });
      assert.equal((await agent.next("upload-url")).ok, false);
    },
    { noBucket: true },
  );
});
