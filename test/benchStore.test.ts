// The bench store writes the collection `benches` and reads the old
// collection `desks` (the name before the rename of desk to bench).
import { test } from "node:test";
import assert from "node:assert/strict";
import { oldDeskStateOf, initialBenchState } from "../src/rules/types.js";
import { benchAttributes, BENCHES, LEGACY_DESKS } from "../src/store/plugin/layout.js";
import { Docs } from "../src/store/plugin/docs.js";
import { PluginBenchStore, REPORT_REFRESH_MS } from "../src/store/plugin/pluginBenchStore.js";
import { harness, skipWithoutBundled } from "./storeHarness.js";

const skip = skipWithoutBundled();
const KEY = "aaaaaaaaaaaa";
const REPO = "/Users/me/code/app";

/** Put a bench document in the old layout: `desks/<repoKey>`, with `desk` in the state and in each message. */
async function putOld(h: Awaited<ReturnType<typeof harness>>, withMessage: boolean): Promise<void> {
  const state = initialBenchState(h.deployId, { repoKey: KEY, repo: REPO });
  state.open = true;
  state.canMessage = true;
  if (withMessage) {
    state.mac.messages.push({ id: "m1", seq: 1, from: "coordinator", bench: { repoKey: KEY, repo: REPO }, text: "Old message", createdAt: "2026-11-01T00:00:00Z" });
    state.mac.nextSeq = 2;
  }
  await h.store.client.state.put({
    collection: LEGACY_DESKS,
    key: KEY,
    value: { version: 1, state: oldDeskStateOf(state) } as never,
    attributes: benchAttributes(state),
    expectedVersion: null,
  });
}

test("desk-levels R1.S1: a new bench is in the collection benches, and not in desks", { skip }, async () => {
  const h = await harness(undefined);
  try {
    await h.benches.report({ repoKey: KEY, repo: REPO, open: true, turn: null, canMessage: true, reason: null });
    assert.equal((await h.store.client.state.get({ collection: BENCHES, key: KEY })).exists, true);
    assert.equal((await h.store.client.state.get({ collection: LEGACY_DESKS, key: KEY })).exists, false);
    const state = await h.benches.get({ repoKey: KEY });
    assert.equal(state?.bench.repo, REPO);
  } finally {
    await h.close();
  }
});

test("desk-levels R1.S1: a bench in the old collection desks reads as a bench, and the next write goes to benches", { skip }, async () => {
  const h = await harness(undefined);
  try {
    await putOld(h, true);
    const read = await h.benches.get({ repoKey: KEY });
    assert.equal(read?.bench.repo, REPO);
    assert.equal(read?.mac.messages[0].bench.repo, REPO, "the old message has `bench` in place of `desk`");
    assert.deepEqual((await h.benches.list()).map((b) => b.repoKey), [KEY]);
    assert.equal((await h.store.client.state.get({ collection: BENCHES, key: KEY })).exists, false, "a read writes nothing");

    // A report changes the bench: the new document starts from the old one.
    await h.benches.report({ repoKey: KEY, repo: REPO, open: false, turn: null, canMessage: true, reason: null });
    const moved = await h.store.client.state.get({ collection: BENCHES, key: KEY });
    assert.equal(moved.exists, true);
    const after = await h.benches.get({ repoKey: KEY });
    assert.equal(after?.open, false);
    assert.equal(after?.mac.messages.length, 1, "the message of the old document stays");
    assert.deepEqual((await h.benches.list()).map((b) => b.repoKey), [KEY], "the list shows the bench once");
    // The old document stays.
    assert.equal((await h.store.client.state.get({ collection: LEGACY_DESKS, key: KEY })).exists, true);
  } finally {
    await h.close();
  }
});

test("desk-levels R1.S1: a read of an old bench moves it to benches, so a later message wakes the wait", { skip }, async () => {
  const h = await harness(undefined);
  try {
    await putOld(h, false);
    const waiting = h.benches.read({ repoKey: KEY }, undefined, 5_000);
    await new Promise((r) => setTimeout(r, 200));
    await h.benches.sync({ repoKey: KEY, repo: REPO }, [{ line: 1, event: { kind: "message", id: "r1", text: "A reply" } }]);
    const result = await waiting;
    assert.equal(result.messages[0]?.text, "A reply");
    assert.equal((await h.store.client.state.get({ collection: BENCHES, key: KEY })).exists, true);
  } finally {
    await h.close();
  }
});

test("desk-levels R1.S1: a filtered list ignores the old desks document of a moved bench", { skip }, async () => {
  const h = await harness(undefined);
  try {
    // The old document has a message for the Mac, so it has pendingForMac.
    await putOld(h, true);
    assert.deepEqual((await h.benches.list({ pendingForMac: true })).map((b) => b.repoKey), [KEY]);
    // The ack moves the bench to `benches`. The new document has no message for the Mac.
    await h.benches.ack({ repoKey: KEY }, 1);
    assert.equal((await h.store.client.state.get({ collection: BENCHES, key: KEY })).exists, true);
    const old = await h.store.client.state.get({ collection: LEGACY_DESKS, key: KEY });
    assert.ok(old.exists, "the old document stays");
    assert.equal(old.attributes.pendingForMac, true, "the old document keeps its flag");
    assert.deepEqual(await h.benches.list({ pendingForMac: true }), [], "the old document does not come back");
    assert.deepEqual(await h.benches.list({ pendingForCoordinator: true }), []);
    assert.deepEqual((await h.benches.list()).map((b) => b.repoKey), [KEY], "the unfiltered list shows the bench once");
  } finally {
    await h.close();
  }
});

test("a report that changes nothing writes nothing, until the saved time is 10 minutes old", { skip }, async () => {
  const h = await harness(undefined);
  let now = Date.parse("2026-12-30T12:00:00Z");
  const store = new PluginBenchStore(new Docs(h.store.client), { deployId: h.deployId, log: () => {}, now: () => new Date(now) });
  const report = { repoKey: KEY, repo: REPO, open: true, turn: null, canMessage: true, reason: null };
  const version = async () => {
    const doc = await h.store.client.state.get({ collection: BENCHES, key: KEY });
    assert.ok(doc.exists);
    return doc.version;
  };
  try {
    await store.report(report);
    const first = await version();

    now += REPORT_REFRESH_MS - 1;
    await store.report(report);
    assert.equal(await version(), first, "the same report writes nothing");

    await store.report({ ...report, open: false });
    const second = await version();
    assert.notEqual(second, first, "a changed value is saved at once");
    assert.equal((await store.get({ repoKey: KEY }))?.open, false);

    now += REPORT_REFRESH_MS;
    await store.report({ ...report, open: false });
    assert.notEqual(await version(), second, "the time is saved again after 10 minutes");
    assert.equal((await store.get({ repoKey: KEY }))?.stateAt, new Date(now).toISOString());
  } finally {
    store.close();
    await h.close();
  }
});

test("a report that changes nothing still moves a bench of the old collection to benches", { skip }, async () => {
  const h = await harness(undefined);
  try {
    await putOld(h, true);
    await h.benches.report({ repoKey: KEY, repo: REPO, open: true, turn: null, canMessage: true, reason: null });
    assert.equal((await h.store.client.state.get({ collection: BENCHES, key: KEY })).exists, true);
  } finally {
    await h.close();
  }
});
