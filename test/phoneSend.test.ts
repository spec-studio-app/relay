// A message from the iPhone (docs/phone-wire.md, R5): its way to the Mac, one
// message for each ID, and the refusals.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { specAddress } from "../src/store/address.js";
import { AGENT_SECRET, callTool, connectAgent, signIn } from "./helpers.js";
import { eventually, harness, skipWithoutBundled, type Harness } from "./storeHarness.js";
import { connectPhone, fixture, pairPhone } from "./phoneClient.js";

const skip = skipWithoutBundled();
const REPO = "/Users/me/code/app";
const HELLO = { type: "hello", version: 3, wires: [3], agentVersion: "0.19.0", repos: [REPO] };
const spec = specAddress(REPO, "s");
const thread = `spec:${spec.repoKey}:s`;
const show = (over = {}) => ({ slug: "s", title: "S", stage: "build", status: "working", mode: "autopilot", createdAt: "2026-12-01T00:00:00Z", ...over });

async function setup(fn: (x: { h: Harness; t: Awaited<ReturnType<Harness["relay"]>>; secret: string }) => Promise<void>): Promise<void> {
  const h = await harness(null, { graceMs: 60_000 });
  const t = await h.relay();
  try {
    await h.mirror.sync(spec, { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show(), turn: { turn: "working", needsYou: false } });
    await fn({ h, t, secret: (await pairPhone(t.base)).secret });
  } finally {
    await t.close();
    await h.close();
  }
}

test("R5.S1, R5.S6, R5.S7: a reply is sent, then delivered or failed with the Mac's reason, and Claude AI sees it as the user's", { skip }, async () => {
  await setup(async ({ t, secret }) => {
    const agent = await connectAgent(t.base, AGENT_SECRET, HELLO);
    await agent.next("welcome");
    const phone = await connectPhone(t.base, secret);
    phone.send({ type: "open", thread });
    await phone.next("thread");
    const id = randomUUID();
    phone.send({ type: "send", id, thread, text: "Use the second subject line" });
    const sent = await phone.next("sent");
    assert.equal(sent.id, id);
    assert.deepEqual({ ...sent.message, at: "" }, { id, seq: 1, from: "user", via: "iphone", text: "Use the second subject line", at: "", delivery: "waiting" });
    const onMac = await agent.next("message");
    assert.deepEqual([onMac.spec.slug, onMac.message.id, onMac.message.from, onMac.message.via], ["s", id, "coordinator", "iphone"]);
    agent.send({ type: "delivered", spec: { repoKey: spec.repoKey, slug: "s" }, seq: onMac.seq });
    assert.equal((await phone.next("message", (f) => f.message.delivery !== "waiting")).message.delivery, "delivered");

    const refused = randomUUID();
    phone.send({ type: "send", id: refused, thread, text: "Too late" });
    await phone.next("sent");
    agent.send({ type: "delivered", spec: { repoKey: spec.repoKey, slug: "s" }, seq: (await agent.next("message")).seq, error: "The spec is merged." });
    const failed = (await phone.next("message", (f) => f.message.id === refused && f.message.delivery !== "waiting")).message;
    assert.deepEqual([failed.delivery, failed.reason], ["failed", "The spec is merged."]);

    const { accessToken } = await signIn(t.base);
    const read = JSON.parse((await callTool(t.base, accessToken, "read_messages", { repo: REPO, slug: "s" })).content[0].text);
    assert.deepEqual([read.messages[0].from, read.messages[0].text], ["user", "Use the second subject line"]);
    await phone.close();
    await agent.close();
  });
});

test("R5.S4: a reply waits while the Mac is offline, and goes out at its hello", { skip }, async () => {
  await setup(async ({ t, secret }) => {
    const phone = await connectPhone(t.base, secret);
    await phone.next("inbox");
    const id = randomUUID();
    phone.send({ type: "send", id, thread, text: "Good morning" });
    assert.equal((await phone.next("sent")).message.delivery, "waiting");
    const agent = await connectAgent(t.base, AGENT_SECRET, HELLO);
    await agent.next("welcome");
    assert.equal((await agent.next("message")).message.id, id);
    await phone.close();
    await agent.close();
  });
});

test("R5.S5: the same ID two times gives one message and the same answer, also after the Mac took it", { skip }, async () => {
  await setup(async ({ h, t, secret }) => {
    const phone = await connectPhone(t.base, secret);
    const second = await connectPhone(t.base, secret);
    await Promise.all([phone.next("inbox"), second.next("inbox")]);
    const frame = { type: "send", id: randomUUID(), thread, text: "One time" };
    phone.send(frame);
    second.send(frame);
    const [a, b] = await Promise.all([phone.next("sent"), second.next("sent")]);
    assert.deepEqual(a, b);
    const state = await h.mirror.state(spec);
    assert.equal(state?.mac.messages.length, 1);
    assert.equal(state?.coordinator.messages.length, 1);
    await h.mirror.ack(spec, 1);
    phone.send(frame);
    assert.equal((await phone.next("sent")).message.delivery, "delivered");
    assert.equal((await h.mirror.state(spec))?.mac.messages.length, 0);
    await phone.close();
    await second.close();
  });
});

test("R5.S2: an answer has the ID and the text of its question; a chat takes a message too", { skip }, async () => {
  await setup(async ({ h, t, secret }) => {
    await h.mirror.refresh(spec, { state: show(), turn: fixture("agent-turn") });
    await h.benches.report({ repoKey: "chat-dc33", scope: { name: "Wiring", kind: "chat", reach: 1 }, open: true, turn: null, canMessage: true, reason: null });
    await h.benches.report({ repoKey: "chat-off", scope: { name: "Off", kind: "chat", reach: 1 }, open: true, turn: null, canMessage: false, reason: "Sync is off." });
    const agent = await connectAgent(t.base, AGENT_SECRET, HELLO);
    await agent.next("welcome");
    const phone = await connectPhone(t.base, secret);
    phone.send({ ...fixture("send"), thread });
    const message = (await agent.next("message")).message;
    assert.deepEqual([message.answers, message.answersText], ["q-7f3a", "Approve the spec and its concept?"]);
    agent.send({ type: "benches", benches: [{ repoKey: "chat-dc33", name: "Wiring", kind: "chat", reach: 1, open: true, turn: null, canMessage: true }, { repoKey: "chat-off", name: "Off", kind: "chat", reach: 1, open: true, turn: null, canMessage: false, reason: "Sync is off." }] });
    phone.send({ type: "send", id: randomUUID(), thread: "chat:chat-dc33", text: "Is this the right pin?" });
    const bench = await agent.next("bench-message");
    assert.deepEqual([bench.bench.repoKey, bench.message.from, bench.message.via], ["chat-dc33", "coordinator", "iphone"]);
    phone.send({ type: "send", id: randomUUID(), thread: "chat:chat-off", text: "Hello" });
    assert.equal((await phone.next("not-sent")).text, "Sync is off.");
    await phone.close();
    await agent.close();
  });
});

test("the relay refuses a message for good: a finished spec, no thread, no text, a text that is too long, an ID of another message", { skip }, async () => {
  await setup(async ({ h, t, secret }) => {
    const phone = await connectPhone(t.base, secret);
    const refusal = async (over: Record<string, unknown>) => {
      const id = (over.id as string) ?? randomUUID();
      phone.send({ type: "send", thread, text: "Hi", ...over, id });
      return (await phone.next("not-sent", (f) => f.id === id)).text;
    };
    assert.match(await refusal({ text: "x".repeat(20_001) }), /longer than 20000/);
    assert.match(await refusal({ text: "  " }), /no text/);
    assert.equal(await refusal({ thread: "spec:1a2b3c4d5e6f:none" }), "There is no such thread.");
    assert.equal(await refusal({ thread: "chat:workspace" }), "There is no such thread.");
    const other = await h.mirror.send(spec, { text: "From Claude AI" });
    assert.equal(await refusal({ id: other.message.id }), "Another message has this ID.");
    phone.send({ type: "send", id: "1", thread, text: "Hi" });
    assert.equal((await phone.next("error")).frame, "send");
    const last = { type: "send", id: randomUUID(), thread, text: "Before the merge" };
    phone.send(last);
    await phone.next("sent");
    await h.mirror.sync(spec, { lines: [{ line: 2, event: { kind: "merged" } }], state: show({ stage: "merged" }), turn: null });
    assert.equal(await refusal({}), fixture("not-sent").text);
    // The answer to it was lost: the same message again is no refusal.
    phone.send(last);
    await phone.next("sent");
    await phone.close();
  });
});

test("the log has no text, title, secret, code or file name", { skip }, async () => {
  await setup(async ({ h, t, secret }) => {
    const phone = await connectPhone(t.base, secret);
    await phone.next("inbox");
    phone.send({ type: "send", id: randomUUID(), thread, text: "PRIVATE-TEXT" });
    await phone.next("sent");
    phone.send({ type: "push-token", token: "ab".repeat(32), environment: "development" });
    phone.send({ type: "upload", id: "u", thread, filename: "PRIVATE-FILE.png", contentType: "image/png", size: 3, sha256: "" });
    await phone.next("upload-url");
    phone.send({ type: "send", id: randomUUID(), thread: "chat:chat-none", text: "PRIVATE-TEXT" });
    await phone.next("not-sent");
    await eventually(async () => (await h.store.phones.phones())[0].push !== null);
    await phone.close();
    const logs = JSON.stringify([...t.logs, ...h.logs]);
    for (const word of ["PRIVATE", secret, "ab".repeat(32), "Title"]) assert.ok(!logs.includes(word), word);
  });
});
