// The agent wire with the iPhone additions (docs/phone-wire.md): an app from
// before them works as before, and only the phone hub marks a message as the
// user's (R10).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseAreas, parseTurn } from "../src/agent.js";
import { specAddress } from "../src/store/address.js";
import { AGENT_SECRET, callTool, connectAgent, signIn } from "./helpers.js";
import { eventually, harness, skipWithoutBundled } from "./storeHarness.js";

const skip = skipWithoutBundled();
const REPO = "/Users/me/code/app";
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../test/fixtures/phone/${name}.json`, import.meta.url), "utf8"));
/** The hello of Spec Studio 0.18.0, as its agent sends it (RelayHello in RelaySync.swift). */
const HELLO_0_18 = { type: "hello", version: 3, wires: [3], agentVersion: "0.18.0", repos: [REPO], archivedRepos: [] };
const show = (over = {}) => ({ slug: "s", title: "S", stage: "build", status: "working", mode: "autopilot", createdAt: "2026-12-01T00:00:00Z", ...over });

test("R10.S1: app 0.18.0 works as before, and a phone message comes to it with the fields that it knows", { skip }, async () => {
  const h = await harness(null);
  const t = await h.relay();
  try {
    const agent = await connectAgent(t.base, AGENT_SECRET, HELLO_0_18);
    const welcome = await agent.next("welcome");
    assert.equal(welcome.version, 3);
    assert.equal(welcome.phones, true);
    const spec = specAddress(REPO, "s");
    const address = { repoKey: spec.repoKey, slug: "s" };
    agent.send({ type: "sync", spec, first: true, lines: [{ line: 1, event: { kind: "message", id: "m-1", text: "Hi", t: "2026-12-20T10:00:00Z" } }], state: show(), turn: { turn: "yours", needsYou: true } });
    assert.equal((await agent.next("synced")).line, 1);
    const sent = await h.mirror.send(spec, { text: "Approve", phone: { id: "6f1c2f0e-1f55-4c39-9a53-2d1f6a0f9b11", answers: "q-1" } });
    t.relay.hub.pushMessage(spec, sent.message);
    const frame = await agent.next("message");
    assert.equal(frame.seq, 1);
    assert.equal(frame.message.from, "coordinator");
    assert.equal(frame.message.text, "Approve");
    assert.equal(frame.message.id, "6f1c2f0e-1f55-4c39-9a53-2d1f6a0f9b11");
    assert.equal(frame.message.via, "iphone");
    agent.send({ type: "delivered", spec: address, seq: 1 });
    await eventually(async () => (await h.mirror.state(spec))?.mac.messages.length === 0);
    await agent.close();
  } finally {
    await t.close();
    await h.close();
  }
});

test("R5.S6: Claude AI reads the answer as a message from the user, and cannot mark its own message as one", { skip }, async () => {
  const h = await harness(null);
  const t = await h.relay();
  try {
    const spec = specAddress(REPO, "s");
    await h.mirror.sync(spec, { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show(), turn: parseTurn(fixture("agent-turn")) });
    const { accessToken } = await signIn(t.base);
    await callTool(t.base, accessToken, "send_message", { repo: REPO, slug: "s", text: "Approve", via: "iphone", answers: "q-7f3a", phone: { id: "x" }, from: "user" });
    const waiting = (await h.mirror.state(spec))!.mac.messages[0];
    assert.equal(waiting.via, undefined);
    assert.equal(waiting.answers, undefined);
    assert.notEqual(waiting.id, "x");

    const sent = await h.mirror.send(spec, { text: "Change something", phone: { id: "6f1c2f0e-1f55-4c39-9a53-2d1f6a0f9b11", answers: "q-7f3a" } });
    assert.equal(sent.message.answers, "q-7f3a");
    assert.equal(sent.message.answersText, "Approve the spec and its concept?");
    const read = JSON.parse((await callTool(t.base, accessToken, "read_messages", { repo: REPO, slug: "s" })).content[0].text);
    assert.deepEqual(read.messages.map((m: any) => [m.from, m.text]), [["user", "Change something"]]);
    // The turn that Claude AI sees has only its old fields.
    assert.deepEqual(read.turn, { turn: "yours", needsYou: true });
    // An answer to a question that is gone still has the text of it.
    await h.mirror.refresh(spec, { state: show(), turn: { turn: "working", needsYou: false } });
    const late = await h.mirror.send(spec, { text: "Late", phone: { id: "7f1c2f0e-1f55-4c39-9a53-2d1f6a0f9b11", answers: "q-7f3a" } });
    assert.equal(late.message.answersText, "Approve the spec and its concept?");
  } finally {
    await t.close();
    await h.close();
  }
});

test("the areas frame: the relay keeps the areas; a frame that is not valid gets an error", { skip }, async () => {
  const h = await harness(null);
  const t = await h.relay();
  try {
    const agent = await connectAgent(t.base, AGENT_SECRET, HELLO_0_18);
    await agent.next("welcome");
    agent.send(fixture("agent-areas"));
    const areas = await eventually(async () => ((await h.store.phones.areas()).length > 0 ? h.store.phones.areas() : null));
    assert.deepEqual(areas, fixture("agent-areas").areas);
    agent.send({ type: "areas", areas: [{ name: "x" }] });
    assert.equal((await agent.next("error")).frame, "areas");
    await agent.close();
  } finally {
    await t.close();
    await h.close();
  }
});

test("a turn: the fixture stays as it is, and a field that is not valid counts as missing", () => {
  assert.deepEqual(parseTurn(fixture("agent-turn")), fixture("agent-turn"));
  assert.deepEqual(parseTurn({ turn: "yours", needsYou: true, wait: "other", question: { id: 3 }, since: "today" }), { turn: "yours", needsYou: true });
  assert.equal(parseAreas([{ name: "A", color: "pink", repos: [] }])?.[0].color, null);
  assert.equal(parseAreas("x"), null);
});
