// The payload codec (AES-256-GCM): plugin-temporal encrypts its payloads with
// the relay's PAYLOAD_KEYS, and the relay's codec endpoints decode them for the
// Temporal Web UI.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { defaultPayloadConverter } from "@temporalio/common";
import { AesGcmCodec, configCodec, dataCodec, newPayloadKeys } from "../src/codec.js";
import { parsePayloadKeys } from "../src/config.js";
import { harness, skipWithoutBundled, startTestServer } from "./storeHarness.js";

let env: { teardown(): Promise<void> };
before(async () => {
  env = await startTestServer();
});
after(async () => {
  await env?.teardown();
});

test("the codec encrypts with the key ID and decrypts with any loaded key", async () => {
  const keys = parsePayloadKeys(newPayloadKeys());
  const codec = dataCodec(keys);
  const plain = defaultPayloadConverter.toPayload({ text: "Use the old icon." });
  const [encoded] = await codec.encode([plain]);
  assert.equal(new TextDecoder().decode(encoded.metadata!.encoding), "binary/encrypted");
  assert.equal(new TextDecoder().decode(encoded.metadata!["encryption-key-id"]), keys.data[0].id);
  assert.ok(!Buffer.from(encoded.data!).toString("latin1").includes("old icon"));
  const [decoded] = await codec.decode([encoded]);
  assert.deepEqual(defaultPayloadConverter.fromPayload(decoded), { text: "Use the old icon." });

  // The config key cannot decrypt a data payload, and the reverse.
  await assert.rejects(configCodec(keys).decode([encoded]), /No payload key/);
  const kept = await new AesGcmCodec({ encryptKey: keys.config[0], unknownKey: "keep" }).decode([encoded]);
  assert.deepEqual(kept[0], encoded);
});

test("the codec refuses a payload that is not encrypted; the Web UI codec lets it pass", async () => {
  const keys = parsePayloadKeys(newPayloadKeys());
  const plain = defaultPayloadConverter.toPayload({ access: "forged" });
  await assert.rejects(dataCodec(keys).decode([plain]), /not encrypted/);
  await assert.rejects(configCodec(keys).decode([plain]), /not encrypted/);
  await assert.rejects(dataCodec(keys).decode([{ data: new Uint8Array([1, 2]) }]), /not encrypted/);
  const ui = new AesGcmCodec({ encryptKey: keys.data[0], unknownKey: "keep", plain: "keep" });
  assert.deepEqual((await ui.decode([plain]))[0], plain);
});

test("the key ID is bound into the GCM additional data: a payload with another key ID does not decrypt", async () => {
  const key = parsePayloadKeys(newPayloadKeys()).data[0].key;
  const codec = new AesGcmCodec({ encryptKey: { id: "a", key }, decryptKeys: [{ id: "b", key }] });
  const [encoded] = await codec.encode([defaultPayloadConverter.toPayload("hi")]);
  assert.equal(defaultPayloadConverter.fromPayload((await codec.decode([encoded]))[0]), "hi");
  const relabeled = { ...encoded, metadata: { ...encoded.metadata, "encryption-key-id": new TextEncoder().encode("b") } };
  await assert.rejects(codec.decode([relabeled]));
});


const UI = "https://ui.example.com";

/** A value encrypted with a codec, as codec JSON. */
async function encrypted(codec: AesGcmCodec, value: unknown) {
  const [p] = await codec.encode([defaultPayloadConverter.toPayload(value)!]);
  const metadata: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.metadata ?? {})) metadata[k] = Buffer.from(v).toString("base64");
  return { metadata, data: Buffer.from(p.data ?? new Uint8Array()).toString("base64") };
}

function decode(base: string, payloads: unknown[], headers: Record<string, string> = {}) {
  return fetch(`${base}/codec/decode`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: UI, ...headers },
    body: JSON.stringify({ payloads }),
  });
}

test("R10.S2, R10.S3: a signed-in decode from UI_ORIGIN shows spec payloads as JSON; config payloads stay encrypted; no sign-in gives 401", { skip: skipWithoutBundled() }, async () => {
  const { signIn, PASSWORD } = await import("./helpers.js");
  const h = await harness(env);
  const t = await h.relay({ uiOrigin: UI });
  try {
    // Payloads as plugin-temporal writes them: the data key for spec workflows, the config key for the relay config.
    const specPayload = await encrypted(dataCodec(h.keys), { spec: { slug: "decode-me" } });
    const configPayload = await encrypted(configCodec(h.keys), { agents: [] });

    // No sign-in: 401, and the payloads stay hidden.
    const anonymous = await decode(t.base, [specPayload]);
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.headers.get("access-control-allow-origin"), UI);

    const { accessToken } = await signIn(t.base);
    const res = await decode(t.base, [specPayload, configPayload], { authorization: `Bearer ${accessToken}` });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), UI);
    assert.equal(res.headers.get("access-control-allow-credentials"), "true");
    const body = await res.json();
    const decoded = body.payloads[0];
    assert.equal(Buffer.from(decoded.metadata.encoding, "base64").toString(), "json/plain");
    const state = JSON.parse(Buffer.from(decoded.data, "base64").toString());
    assert.equal(state.spec.slug, "decode-me");
    assert.deepEqual(body.payloads[1], configPayload, "the config payload stays encrypted");

    // The session cookie from the codec sign-in also works.
    const wrong = await fetch(`${t.base}/codec/signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "wrong" }).toString(),
    });
    assert.equal(wrong.status, 401);
    const ok = await fetch(`${t.base}/codec/signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: PASSWORD }).toString(),
    });
    assert.equal(ok.status, 200);
    const session = ok.headers.getSetCookie().find((c) => c.startsWith("relay_session=")) ?? "";
    const cookie = session.split(";")[0];
    assert.match(session, /SameSite=None/i);
    assert.equal((await decode(t.base, [specPayload], { cookie })).status, 200);
    assert.equal((await decode(t.base, [specPayload], { cookie: "relay_session=99999999999999.forged" })).status, 401);

    // Encode round trip with the data key.
    const plain = { metadata: { encoding: Buffer.from("json/plain").toString("base64") }, data: Buffer.from('"hi"').toString("base64") };
    const encoded = await (
      await fetch(`${t.base}/codec/encode`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ payloads: [plain] }),
      })
    ).json();
    const back = await (await decode(t.base, encoded.payloads, { authorization: `Bearer ${accessToken}` })).json();
    assert.deepEqual(back.payloads[0], plain);
  } finally {
    await t.close();
    await h.close();
  }
});

test("CORS: a preflight from UI_ORIGIN gets the headers; another origin gets none", { skip: skipWithoutBundled() }, async () => {
  const h = await harness(env);
  const t = await h.relay({ uiOrigin: UI });
  try {
    const preflight = (origin: string) =>
      fetch(`${t.base}/codec/decode`, {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type,x-namespace" },
      });
    const good = await preflight(UI);
    assert.equal(good.status, 204);
    assert.equal(good.headers.get("access-control-allow-origin"), UI);
    assert.match(good.headers.get("access-control-allow-headers") ?? "", /x-namespace/);
    const bad = await preflight("https://evil.example.com");
    assert.equal(bad.headers.get("access-control-allow-origin"), null);
  } finally {
    await t.close();
    await h.close();
  }
});
