// Each example frame in test/fixtures/phone/ against the relay: one exchange
// that sends the phone's and the Mac's frames as they are, and gets the
// relay's frames with the same values. The iPhone app tests the same files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { AGENT_SECRET, connectAgent } from "./helpers.js";
import { eventually, harness, skipWithoutBundled } from "./storeHarness.js";
import { bearer, connectPhone, fixture, newCode, pairWith, type Frame } from "./phoneClient.js";
import { clearPayload } from "../src/phone/push.js";

const skip = skipWithoutBundled();

test("each fixture is a frame that the relay accepts or sends", { skip }, async () => {
  const used = new Set<string>();
  const f = (name: string): any => {
    used.add(name);
    return fixture(name);
  };
  const h = await harness(null, { deployId: "prod", attachmentMaxBytes: 10485760, graceMs: 60_000 });
  const pushed: any[] = [];
  const t = await h.relay({ pushes: { apns: { send: async (_device, payload) => (pushed.push(payload), { ok: true }) } } });
  try {
    const row = f("row").row;
    const inbox = f("inbox");
    const thread = f("thread");
    const file = thread.messages[0].attachments[0];
    const address = { repoKey: "1a2b3c4d5e6f", slug: "newsletter" };
    // The PRs and the references of f("details"), as `studio show --json` has them.
    const macState = {
      repos: [
        { path: "/Users/me/code/site", role: "linked", mergeOrder: 2, pr: { number: 31, url: "https://github.com/acme/site/pull/31", state: "merged", draft: false, pollError: "gh pr view 31: no network" } },
        { path: "/Users/me/code/platform", role: "home", mergeOrder: 1, pr: { number: 214, url: "https://github.com/acme/platform/pull/214", state: "open", draft: true, checks: "failing", reviewDecision: "REVIEW_REQUIRED" } },
      ],
      references: [
        { id: "1", title: "GROW-88", link: "https://linear.app/acme/issue/GROW-88", status: "In progress", description: "The request of the growth team.", addedAt: "2026-12-01T00:00:00Z" },
        { id: "2", link: "https://github.com/acme/platform/issues/318", addedAt: "2026-12-01T00:00:00Z" },
      ],
    };
    const state = { slug: "newsletter", title: row.title, stage: row.stage, status: row.status, statusNote: row.note, createdAt: "2026-12-01T00:00:00Z", ...macState };
    const turn = f("agent-turn");
    const areas = f("agent-areas");
    const repo = areas.areas.find((a: Frame) => a.color === "blue").repos.find((r: string) => r.endsWith("/platform"));

    const agent = await connectAgent(t.base, AGENT_SECRET, { type: "hello", version: 3, wires: [3], agentVersion: "0.19.0", repos: [repo] });
    assert.equal((await agent.next("welcome")).phones, true);
    agent.send(areas);
    agent.send(f("agent-presence"));
    agent.send(f("agent-seen"));
    const code = await newCode(t.base);
    assert.deepEqual(Object.keys(code).sort(), Object.keys(f("http-code")).sort());
    const paired = await (await pairWith(t.base, code.code, "iPhone")).json();
    assert.deepEqual(Object.keys(paired).sort(), Object.keys(f("http-pair")).sort());

    const phone = await connectPhone(t.base, paired.secret, f("hello"));
    const welcome = f("welcome");
    assert.deepEqual(await phone.next("welcome"), { ...welcome, phoneId: paired.phoneId });
    await phone.next("inbox");
    const listed = await (await fetch(`${t.base}/agent/phones`, { headers: bearer(AGENT_SECRET) })).json();
    assert.deepEqual(Object.keys(listed.phones[0]).sort(), Object.keys(f("http-phones").phones[0]).sort());

    // The spec and the chat of the inbox.
    const said = thread.messages[0];
    const event = { kind: "message", id: said.id, text: said.text, attachments: said.attachments, t: said.at };
    agent.send({ type: "sync", spec: { ...address, repo }, first: true, lines: [{ line: 1, event }], state, turn });
    assert.deepEqual(await phone.next("row"), f("row"));
    const chat = inbox.rows[1];
    agent.send({
      type: "benches",
      benches: [{ repoKey: "chat-dc33", name: chat.title, kind: "chat", reach: 1, touched: [chat.repos[0].name], open: true, turn: { turn: "working", needsYou: false, since: chat.since, actions: chat.actions }, canMessage: true }],
    });
    assert.deepEqual((await phone.next("row")).row, chat);
    phone.send(f("hello"));
    const again = await phone.next("inbox");
    assert.deepEqual(again.rows, inbox.rows);
    assert.deepEqual(Object.keys(again).sort(), Object.keys(inbox).sort());
    const summary = await (await fetch(`${t.base}/phone/summary`, { headers: bearer(paired.secret) })).json();
    assert.deepEqual(summary.top, f("http-summary").top);
    assert.deepEqual(Object.keys(summary).sort(), Object.keys(f("http-summary")).sort());

    // The documents of the spec: the list, the uploads, and the list again.
    const documents = f("agent-documents");
    agent.send(documents);
    assert.deepEqual(await agent.next("documents-ok"), f("agent-documents-ok"));
    agent.send(f("agent-document-upload"));
    assert.equal((await agent.next("upload-url")).objectKey, f("documents").documents[1].objectKey);
    for (const d of f("documents").documents) if (d.objectKey) h.bucket.objects.set(d.objectKey, { body: Buffer.alloc(d.size), contentType: d.contentType, metadata: {} });
    agent.send(documents);
    assert.deepEqual((await agent.next("documents-ok")).missing, []);

    phone.send(f("open"));
    assert.deepEqual(await phone.next("thread"), thread);
    assert.deepEqual(await phone.next("details"), f("details"));
    assert.deepEqual(await phone.next("documents"), f("documents"));
    phone.send(f("read"));
    assert.equal((await phone.next("row")).row.unread, 0);

    // The answer to the question, which the Mac refuses.
    phone.send(f("send"));
    const sent = f("sent");
    const answer = await phone.next("sent");
    assert.deepEqual({ ...answer, message: { ...answer.message, at: sent.message.at } }, sent);
    const onMac = await agent.next("message");
    assert.equal(onMac.message.answers, turn.question.id);
    await phone.next("message", (m) => m.message.delivery === "waiting");
    agent.send({ type: "delivered", spec: address, seq: onMac.seq, error: f("message").message.reason });
    const failed = await phone.next("message");
    assert.deepEqual({ ...failed, message: { ...failed.message, at: f("message").message.at } }, f("message"));
    agent.send({ type: "state", spec: address, state: { ...state, status: "working" }, turn: { turn: "working", needsYou: false } });
    assert.deepEqual(await phone.next("question"), f("question"));

    // An action of the row, which the Mac asks about first.
    const result = f("action-result");
    agent.answer = () => ({ ok: false, code: result.code, text: result.text });
    phone.send(f("action"));
    assert.deepEqual(await phone.next("action-result"), result);
    assert.deepEqual(agent.received.at(-1)!.arguments, { action: "pause", spec: { ...address, repo }, note: f("action").note });

    // The files.
    phone.send(f("upload"));
    const url = await phone.next("upload-url");
    assert.deepEqual(Object.keys(url).sort(), Object.keys(f("upload-url")).sort());
    assert.deepEqual(Object.keys(url.headers), Object.keys(f("upload-url").headers));
    phone.send(f("download"));
    assert.deepEqual(await phone.next("download-url"), f("download-url"), "the object is not in the bucket");
    h.bucket.objects.set(file.objectKey, { body: Buffer.from("x"), contentType: "image/png", metadata: {} });
    phone.send(f("download"));
    assert.equal((await phone.next("download-url")).ok, true);

    // The settings, and the test notification.
    phone.send(f("settings"));
    phone.send(f("mute"));
    phone.send(f("push-token"));
    await eventually(async () => (await h.store.phones.phone(paired.phoneId))?.push);
    const kept = (await h.store.phones.phone(paired.phoneId))!;
    assert.deepEqual(kept.mutes, [f("mute").thread]);
    assert.deepEqual(kept.push, { token: f("push-token").token, environment: "development" });
    phone.send(f("push-test"));
    assert.deepEqual(await phone.next("push-tested"), f("push-tested"));
    assert.deepEqual(Object.keys(pushed[0]), Object.keys(f("push-payload")));
    assert.deepEqual(Object.keys(pushed[0].aps), Object.keys(f("push-payload").aps));
    assert.deepEqual(clearPayload("n-1"), f("push-clear"));
    const notice = await (await fetch(`${t.base}/phone/notice/${pushed[0].id}`, { headers: bearer(paired.secret) })).json();
    assert.deepEqual(Object.keys(notice).sort(), Object.keys(f("http-notice")).sort());

    // The end of the spec.
    phone.send(f("close"));
    agent.send({ type: "sync", spec: address, lines: [{ line: 2, event: { kind: "merged" } }], state: { ...state, stage: "merged" }, turn: null });
    assert.deepEqual(await phone.next("row-gone"), f("row-gone"));
    agent.send(documents);
    assert.deepEqual(await agent.next("documents-ok"), f("agent-documents-refused"));
    phone.send({ ...f("send"), id: "7f1c2f0e-1f55-4c39-9a53-2d1f6a0f9b11" });
    assert.deepEqual({ ...(await phone.next("not-sent")), id: f("not-sent").id }, f("not-sent"));
    phone.send({ ...f("open"), thread: "spec:1a2b3c4d5e6f:none" });
    assert.deepEqual(await phone.next("error"), f("error"));
    assert.deepEqual(phone.frames.filter((x) => x.type === "error"), []);
    await agent.close();
    const mac = await phone.next("mac", (m) => !m.mac.online);
    assert.deepEqual(Object.keys(mac.mac), Object.keys(f("mac").mac));
    await fetch(`${t.base}/phone/unpair`, { method: "POST", headers: bearer(paired.secret) });
    assert.deepEqual(await phone.next("unpaired"), f("unpaired"));

    const next = await (await pairWith(t.base, (await newCode(t.base)).code)).json();
    const old = await connectPhone(t.base, next.secret, { ...f("hello"), wires: [0] });
    // The example comes from a later relay, with another wire and version.
    const { wires, relayVersion } = f("welcome");
    assert.deepEqual(await old.next("incompatible"), { ...f("incompatible"), wires, relayVersion });

    const all = readdirSync(new URL("../../test/fixtures/phone/", import.meta.url)).map((name) => name.replace(/\.json$/, ""));
    assert.deepEqual(all.filter((name) => !used.has(name)), [], "each fixture is in this test");
  } finally {
    await t.close();
    await h.close();
  }
});
