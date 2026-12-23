// The documents of a spec (docs/phone-wire.md): the lists of the Mac, their
// objects in the bucket, and what the iPhone gets for its open thread
// (R3, R6, R7, R10).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { specAddress } from "../src/store/address.js";
import { AGENT_SECRET, connectAgent, type FakeAgent } from "./helpers.js";
import { eventually, harness, skipWithoutBundled, type Harness } from "./storeHarness.js";
import { connectPhone, pairPhone, type FakePhone, type Frame } from "./phoneClient.js";
import { detailsOf } from "../src/rules/phoneRules.js";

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

test("an upload that no list confirmed goes with the next list", { skip }, async () => {
  await withRelay(async ({ h, agent }) => {
    sync(agent);
    const three = doc("spec.md", "three");
    await list(agent, [doc("spec.md", "one")]);
    // The Mac loses the connection after the upload, and the file changes before the next list.
    await upload(h, agent, "spec.md", "one");
    assert.deepEqual(await list(agent, [three]), { ok: true, missing: [three.sha256] });
    assert.deepEqual(objects(h), []);
    const key = await upload(h, agent, "spec.md", "three");
    assert.deepEqual(await list(agent, [three]), { ok: true, missing: [] });
    assert.deepEqual(objects(h), [key]);
    assert.deepEqual((await h.store.phones.documents(spec))?.unused, []);
  });
});

test("a stop of the relay before a removal: the record still names the object", { skip }, async () => {
  await withRelay(async ({ h, agent }) => {
    sync(agent);
    const one = doc("spec.md", "one");
    await list(agent, [one]);
    const key = await upload(h, agent, "spec.md", "one");
    await list(agent, [one]);
    const remove = h.bucket.remove.bind(h.bucket);
    let atRemoval: string[] | undefined;
    h.bucket.remove = async (k) => {
      atRemoval = (await h.store.phones.documents(spec))?.unused;
      await remove(k);
    };
    await list(agent, []);
    assert.deepEqual(atRemoval, [key]);
    assert.deepEqual((await h.store.phones.documents(spec))?.unused, []);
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

/** A paired phone that is past its inbox. */
async function phoneOf(t: Relay): Promise<FakePhone> {
  const phone = await connectPhone(t.base, (await pairPhone(t.base)).secret);
  await phone.next("inbox");
  return phone;
}

const pr = (number: number, over: Frame = {}) => ({ number, url: `https://github.com/acme/app/pull/${number}`, state: "open", draft: false, headSha: "abc", source: "poll", updatedAt: "2026-12-22T10:00:00Z", ...over });
const details = (over: Frame = {}) => ({ type: "details", thread, prs: [], references: [], ...over });
/** The types of the frames about the open thread, in their order. */
const order = (phone: FakePhone) => phone.frames.map((f) => f.type).filter((type) => ["thread", "details", "documents"].includes(type));

test("R3.S1: the open thread gets its documents after the details, and again at each change; a download works, and another thread's document does not", { skip }, async () => {
  await withRelay(async ({ h, t, agent }) => {
    sync(agent);
    const one = doc("spec.md", "one");
    await list(agent, [one]);
    const phone = await phoneOf(t);
    const other = await phoneOf(t);
    phone.send({ type: "open", thread });
    assert.deepEqual(await phone.next("documents"), { type: "documents", thread, documents: [] }, "no stored document gives an empty list");
    assert.deepEqual(order(phone), ["thread", "details"]);
    const objectKey = await upload(h, agent, "spec.md", "one");
    await list(agent, [one]);
    assert.deepEqual((await phone.next("documents")).documents, [{ ...one, objectKey }]);
    await list(agent, [one]);
    const large = doc("design/film.gif", "x", { size: 6 * 1024 * 1024 });
    await list(agent, [one, large]);
    // The same list gave no frame: the next one has the large file.
    assert.deepEqual((await phone.next("documents")).documents, [{ ...one, objectKey }, { ...large, error: "too-large" }]);

    const download = async (key: string) => {
      const id = `d-${++ids}`;
      phone.send({ type: "download", id, objectKey: key });
      return (await phone.next("download-url", (f) => f.id === id)).ok;
    };
    assert.equal(await download(objectKey), true);
    const foreign = objectKey.replace("/s/_docs/", "/none/_docs/");
    h.bucket.objects.set(foreign, { body: Buffer.from("one"), contentType: "text/markdown", metadata: {} });
    assert.equal(await download(foreign), false);

    phone.send({ type: "close", thread });
    phone.send({ type: "mute", thread, on: false });
    phone.send({ type: "nothing" });
    await phone.next("error");
    await list(agent, []);
    phone.send({ type: "open", thread });
    assert.deepEqual((await phone.next("documents")).documents, []);
    assert.deepEqual(order(phone).filter((type) => type === "documents"), [], "a thread that is not open gets nothing");
    assert.deepEqual(order(other), [], "the other phone has no open thread");
    await phone.close();
    await other.close();
  });
});

test("R6.S1, R6.S2, R6.S5: the PRs come in merge order with the words of the wire, and again only at a change", { skip }, async () => {
  await withRelay(async ({ t, agent }) => {
    const repos = (site: Frame) => [
      { path: "/Users/me/code/app", role: "home", pr: pr(12, { draft: true, checks: "passing", reviewDecision: "APPROVED" }) },
      { path: "/Users/me/code/docs", role: "linked", mergeOrder: 2 },
      { path: "/Users/me/code/site/", role: "linked", mergeOrder: 1, pr: pr(7, site) },
    ];
    sync(agent, { state: show({ repos: repos({ checks: "pending" }) }) });
    await agent.next("synced");
    const phone = await phoneOf(t);
    phone.send({ type: "open", thread });
    const card = (repo: string, number: number, over: Frame) => ({ repo, number, url: `https://github.com/acme/app/pull/${number}`, state: "open", draft: false, checks: null, review: null, problem: false, ...over });
    const app = card("app", 12, { draft: true, checks: "passing", review: "APPROVED" });
    assert.deepEqual(await phone.next("details"), details({ prs: [card("site", 7, { checks: "pending" }), app] }));
    // A new note changes no PR.
    agent.send({ type: "state", spec, state: show({ statusNote: "Tests run.", repos: repos({ checks: "pending", updatedAt: "2026-12-22T11:00:00Z" }) }), turn: working });
    await phone.next("row", (f) => f.row.note === "Tests run.");
    agent.send({ type: "state", spec, state: show({ repos: repos({ checks: "failing", pollError: "gh pr view 7: no network" }) }), turn: working });
    assert.deepEqual(await phone.next("details"), details({ prs: [card("site", 7, { checks: "failing", problem: true }), app] }));
    assert.deepEqual(order(phone).filter((type) => type === "details"), []);
    await phone.close();
  });
});

test("the details of a state: a PR that the Mac never read, a reference with no title, and what is not valid", () => {
  assert.deepEqual(detailsOf(null), { prs: [], references: [] });
  assert.deepEqual(detailsOf({ repos: "x", references: [null, 3, { link: "file:///etc/passwd" }, { title: "No link" }] }), { prs: [], references: [] });
  const { prs, references } = detailsOf({
    repos: [{ path: "/a/app", role: "home", pr: { number: 3, url: "", pollError: "no network" } }, { path: "/a/site", role: "linked", pr: null }, { path: "/a/x", pr: { url: "https://x" } }],
    references: [{ link: " https://www.Example.com/a/b/?q=1 ", title: " ", status: "" }, { link: "https://example.com", title: "Home", status: "done", description: " Why " }, { link: "https://www.example.com/Dex%20Guide" }],
  });
  assert.deepEqual(prs, [{ repo: "app", number: 3, url: "", state: "open", draft: false, checks: null, review: null, problem: true }]);
  assert.deepEqual(references, [
    { title: "Example.com · b", link: "https://www.Example.com/a/b/?q=1", status: null, description: null },
    { title: "Home", link: "https://example.com", status: "done", description: "Why" },
    { title: "example.com · Dex Guide", link: "https://www.example.com/Dex%20Guide", status: null, description: null },
  ]);
});

test("R7.S1: a new reference reaches the open thread", { skip }, async () => {
  await withRelay(async ({ t, agent }) => {
    sync(agent);
    await agent.next("synced");
    const phone = await phoneOf(t);
    phone.send({ type: "open", thread });
    assert.deepEqual(await phone.next("details"), details());
    agent.send({ type: "state", spec, state: show({ references: [{ id: "1", title: "ENG-1", link: "https://linear.app/a/issue/ENG-1", status: "source" }] }), turn: working });
    assert.deepEqual((await phone.next("details")).references, [{ title: "ENG-1", link: "https://linear.app/a/issue/ENG-1", status: "source", description: null }]);
    await phone.close();
  });
});

test("R2.S5: a chat gets details with empty lists, and no documents", { skip }, async () => {
  await withRelay(async ({ h, t }) => {
    await h.benches.report({ repoKey: "chat-dc33", scope: { name: "Wiring", kind: "chat", reach: 1 }, open: true, turn: null, canMessage: true, reason: null });
    const phone = await phoneOf(t);
    phone.send({ type: "open", thread: "chat:chat-dc33" });
    assert.deepEqual(await phone.next("details"), details({ thread: "chat:chat-dc33" }));
    phone.send({ type: "nothing" });
    await phone.next("error");
    assert.deepEqual(order(phone), ["thread"]);
    await phone.close();
  });
});

test("a spec that is dropped and comes back shows its documents again; one that is made again with the slug shows none", { skip }, async () => {
  await withRelay(async ({ h, t, agent }) => {
    sync(agent);
    const one = doc("spec.md", "one");
    await list(agent, [one]);
    await upload(h, agent, "spec.md", "one");
    await list(agent, [one]);
    const phone = await phoneOf(t);
    phone.send({ type: "open", thread });
    assert.equal((await phone.next("documents")).documents.length, 1);
    agent.send({ type: "gone", spec });
    await phone.next("row-gone");
    sync(agent);
    assert.equal((await phone.next("documents")).documents.length, 1);
    agent.send({ type: "state", spec, state: show({ createdAt: "2026-12-02T00:00:00Z" }), turn: working });
    assert.deepEqual((await phone.next("documents")).documents, []);
    await phone.close();
  });
});

test("a change that starts another spec empties the documents of an open phone, also with no new thread", { skip }, async () => {
  await withRelay(async ({ h, t, agent }) => {
    sync(agent);
    const one = doc("spec.md", "one");
    await list(agent, [one]);
    await upload(h, agent, "spec.md", "one");
    await list(agent, [one]);
    const phone = await phoneOf(t);
    phone.send({ type: "open", thread });
    assert.equal((await phone.next("documents")).documents.length, 1);
    // The change of a store whose merge failed: `again` with no messages.
    const { facts } = (await h.store.phones.thread({ kind: "spec", ...spec }))!;
    const store = h.store.phones as unknown as { emit(change: Frame): void };
    store.emit({ type: "thread", thread, facts, shipped: false, messages: [], info: null, made: false, again: true });
    assert.deepEqual((await phone.next("documents")).documents, []);
    await phone.close();
  });
});

test("R10.S2, R10.S4: a Mac that sends no list gives an empty list, also with no bucket", { skip }, async () => {
  for (const noBucket of [false, true]) {
    await withRelay(
      async ({ t, agent }) => {
        sync(agent, { state: show({ repos: [{ path: REPO, role: "home", pr: pr(1) }] }) });
        await agent.next("synced");
        const phone = await connectPhone(t.base, (await pairPhone(t.base)).secret);
        const welcome = await phone.next("welcome");
        assert.deepEqual([welcome.documents, welcome.attachments], [true, !noBucket]);
        phone.send({ type: "open", thread });
        assert.equal((await phone.next("details")).prs.length, 1);
        assert.deepEqual((await phone.next("documents")).documents, []);
        await phone.close();
      },
      { noBucket },
    );
  }
});
