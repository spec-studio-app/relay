// The files of the iPhone app (docs/phone-wire.md, R4, R5.S2): a new signed
// URL for each request, and only for the files of the phone's threads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { specAddress } from "../src/store/address.js";
import { harness, skipWithoutBundled } from "./storeHarness.js";
import { connectPhone, fixture, pairPhone } from "./phoneClient.js";

const skip = skipWithoutBundled();
const REPO = "/Users/me/code/app";
const spec = specAddress(REPO, "s");
const thread = `spec:${spec.repoKey}:s`;
const show = (over = {}) => ({ slug: "s", title: "S", stage: "build", status: "working", createdAt: "2026-12-01T00:00:00Z", ...over });
const file = (objectKey: string | undefined, over = {}) => ({ ...(objectKey ? { objectKey } : {}), filename: "still.png", contentType: "image/png", size: 3, sha256: "ab".repeat(32), ...over });

test("R4.S1, R4.S3: each request signs a new URL, and only for a file of a thread that the relay has", { skip }, async () => {
  const h = await harness(null);
  const t = await h.relay();
  let signed = 0;
  h.bucket.signGet = async (key) => `memory://get/${encodeURIComponent(key)}?n=${++signed}`;
  try {
    const mine = `${h.deployId}/${spec.repoKey}/s/0b1c-still.png`;
    const chat = `${h.deployId}/chat-dc33/_desk/1-a.png`;
    const elsewhere = [`${h.deployId}/${spec.repoKey}/other/1-x.png`, `${h.deployId}/${spec.repoKey}/_desk/1-x.png`, `other/${spec.repoKey}/s/1-x.png`, `${h.deployId}/${spec.repoKey}/s/../other/1-x.png`];
    for (const key of [mine, chat, ...elsewhere]) h.bucket.objects.set(key, { body: Buffer.from("abc"), contentType: "image/png", metadata: {} });
    await h.benches.report({ repoKey: "chat-dc33", scope: { name: "Wiring", kind: "chat", reach: 1 }, open: true, turn: null, canMessage: true, reason: null });
    const event = { kind: "message", id: "m-1", text: "The still", t: "2026-12-17T10:00:00Z", attachments: [file(mine), file(undefined, { filename: "gone.png", error: "The file is gone." })] };
    await h.mirror.sync(spec, { lines: [{ line: 1, event }], first: true, state: show(), turn: null });
    const phone = await connectPhone(t.base, (await pairPhone(t.base)).secret);
    phone.send({ type: "open", thread });
    const message = (await phone.next("thread")).messages[0];
    assert.deepEqual(message.attachments[0], file(mine));
    assert.equal(message.attachments[1].error, "The file is gone.");
    const ask = async (objectKey: unknown) => {
      const id = randomUUID();
      phone.send({ type: "download", id, objectKey });
      return phone.next("download-url", (f) => f.id === id);
    };
    const [one, two] = [await ask(mine), await ask(mine)];
    assert.ok(one.ok && two.ok);
    assert.notEqual(one.url, two.url);
    assert.equal((await ask(chat)).ok, true);
    for (const key of [...elsewhere, `${h.deployId}/${spec.repoKey}/s/none.png`, "", undefined]) {
      const { id: _id, ...answer } = await ask(key);
      const { id: _fixtureId, ...expected } = fixture("download-url");
      assert.deepEqual(answer, expected, String(key));
    }
    await phone.close();
  } finally {
    await t.close();
    await h.close();
  }
});

test("R5.S2: a signed upload, then a message with the file; a file of another spec and a file that is too large are refused", { skip }, async () => {
  const h = await harness(null, { attachmentMaxBytes: 1000 });
  const t = await h.relay();
  try {
    await h.mirror.sync(spec, { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show(), turn: null });
    const phone = await connectPhone(t.base, (await pairPhone(t.base)).secret);
    assert.equal((await phone.next("welcome")).attachmentMaxBytes, 1000);
    const upload = { ...fixture("upload"), thread, size: 500 };
    phone.send(upload);
    const url = await phone.next("upload-url");
    assert.deepEqual(Object.keys(url).sort(), Object.keys(fixture("upload-url")).sort());
    assert.ok(url.objectKey.startsWith(`${h.deployId}/${spec.repoKey}/s/`));
    phone.send({ ...upload, id: "u-2", size: 2000 });
    const large = await phone.next("upload-url", (f) => f.id === "u-2");
    assert.equal(large.ok, false);
    assert.match(large.text, /1000 bytes/);

    const attached = { objectKey: url.objectKey, filename: "board.jpg", contentType: "image/jpeg", size: 500, sha256: "cd".repeat(32) };
    const send = async (attachments: unknown[], text = "") => {
      const id = randomUUID();
      phone.send({ type: "send", id, thread, text, attachments });
      for (;;) {
        const f = phone.frames.find((x) => (x.type === "sent" || x.type === "not-sent") && x.id === id);
        if (f) return f;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    assert.equal((await send([attached])).text, "The relay does not have this file.", "the upload did not end yet");
    h.bucket.objects.set(url.objectKey, { body: Buffer.alloc(500), contentType: "image/jpeg", metadata: {} });
    const sent = await send([attached], "Is this the right pin?");
    assert.deepEqual(sent.message.attachments, [attached]);
    assert.deepEqual((await h.mirror.state(spec))?.mac.messages[0].attachments, [attached]);

    const foreign = `${h.deployId}/${spec.repoKey}/other/1-x.png`;
    h.bucket.objects.set(foreign, { body: Buffer.from("abc"), contentType: "image/png", metadata: {} });
    assert.equal((await send([{ ...attached, objectKey: foreign }])).type, "not-sent");
    h.bucket.objects.set(url.objectKey, { body: Buffer.alloc(1001), contentType: "image/jpeg", metadata: {} });
    assert.match((await send([attached])).text, /1001 bytes/);
    await phone.close();
  } finally {
    await t.close();
    await h.close();
  }
});

test("a relay with no bucket: the welcome says so, and an upload gets the reason", { skip }, async () => {
  const h = await harness(null, { noBucket: true });
  const t = await h.relay();
  try {
    await h.mirror.sync(spec, { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show(), turn: null });
    const phone = await connectPhone(t.base, (await pairPhone(t.base)).secret);
    assert.equal((await phone.next("welcome")).attachments, false);
    phone.send({ ...fixture("upload"), thread });
    assert.match((await phone.next("upload-url")).text, /no bucket/);
    phone.send({ type: "download", id: "d", objectKey: `${h.deployId}/${spec.repoKey}/s/a.png` });
    assert.equal((await phone.next("download-url")).ok, false);
    await phone.close();
  } finally {
    await t.close();
    await h.close();
  }
});
