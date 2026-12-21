// The pairing of the iPhones (docs/phone-wire.md, R1).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PHONE_CODE_TTL_MS } from "../src/rules/phoneRules.js";
import { pairCodeHash } from "../src/pairing.js";
import { RELAY_VERSION } from "../src/version.js";
import { AGENT_SECRET, mcpRequest } from "./helpers.js";
import { harness, skipWithoutBundled } from "./storeHarness.js";
import { bearer, fixture, newCode, pairPhone, pairWith, upgradeStatus } from "./phoneClient.js";

const skip = skipWithoutBundled();
const keys = (value: object) => Object.keys(value).sort();
const list = async (base: string) => (await (await fetch(`${base}/agent/phones`, { headers: bearer(AGENT_SECRET) })).json()) as { phones: any[] };

test("R1.S1, R1.S2: the Mac's code pairs one phone, and the Mac lists it; a used, a wrong and an old code do not pair", { skip }, async () => {
  const h = await harness(null);
  const t = await h.relay();
  try {
    const code = await newCode(t.base);
    assert.deepEqual(keys(code), keys(fixture("http-code")));
    assert.match(code.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal(code.relay, t.base);
    const left = Date.parse(code.expiresAt) - Date.now();
    assert.ok(left > PHONE_CODE_TTL_MS - 60_000 && left <= PHONE_CODE_TTL_MS);
    // The phone's code pairs no Mac.
    const asMac = await fetch(`${t.base}/agent/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: code.code }) });
    assert.equal(asMac.status, 403);

    const res = await pairWith(t.base, code.code.toLowerCase(), "Kitchen iPhone");
    assert.equal(res.status, 200);
    const paired = await res.json();
    assert.deepEqual(keys(paired), keys(fixture("http-pair")));
    assert.equal(paired.relayVersion, RELAY_VERSION);
    const { phones } = await list(t.base);
    assert.deepEqual(keys(phones[0]), keys(fixture("http-phones").phones[0]));
    assert.deepEqual([phones.length, phones[0].id, phones[0].name, phones[0].lastSeenAt, phones[0].connected], [1, paired.phoneId, "Kitchen iPhone", null, false]);

    assert.equal((await pairWith(t.base, code.code)).status, 403, "a used code");
    assert.equal((await pairWith(t.base, "WXYZ-WXYZ-WXYZ")).status, 403, "a wrong code");
    // A code that is 11 minutes old.
    await h.store.phones.setCode({ hash: pairCodeHash("ABCD-EFGH-JKLM"), expiresAt: Date.now() - 11 * 60_000 + PHONE_CODE_TTL_MS });
    assert.equal((await pairWith(t.base, "ABCD-EFGH-JKLM")).status, 403, "an old code");
    // A new code stops the old one.
    const first = await newCode(t.base);
    const second = await newCode(t.base);
    assert.equal((await pairWith(t.base, first.code)).status, 403);
    assert.equal((await pairWith(t.base, second.code)).status, 200);
    const logs = JSON.stringify(t.logs);
    for (const secret of [paired.secret, code.code, "Kitchen"]) assert.ok(!logs.includes(secret), "no secret, code or name in the log");
    const stored = JSON.stringify(await h.store.phones.phones());
    assert.ok(!stored.includes(paired.secret));
  } finally {
    await t.close();
    await h.close();
  }
});

test("two phones with one code at the same time: only one pairs", { skip }, async () => {
  const h = await harness(null);
  const t = await h.relay();
  try {
    const { code } = await newCode(t.base);
    const statuses = (await Promise.all([pairWith(t.base, code), pairWith(t.base, code)])).map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 403]);
  } finally {
    await t.close();
    await h.close();
  }
});

test("wrong phone codes are limited per source IP, and a correct code always passes", { skip }, async () => {
  const h = await harness(null);
  const t = await h.relay();
  try {
    const stranger = "203.0.113.7";
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await pairWith(t.base, `WRNG-WRNG-WR${i}`, "x", stranger)).status);
    assert.deepEqual(statuses, [...Array(10).fill(403), 429]);
    assert.equal((await pairWith(t.base, "WRNG-WRNG-WRNG", "x", "198.51.100.2")).status, 403);
    assert.equal((await pairWith(t.base, (await newCode(t.base)).code, "x", stranger)).status, 200);
  } finally {
    await t.close();
    await h.close();
  }
});

test("R1.S4: a phone's secret opens only the phone routes, and the agent secret opens no phone route", { skip }, async () => {
  const h = await harness(null);
  const t = await h.relay();
  try {
    const { secret, phoneId } = await pairPhone(t.base);
    assert.equal(await upgradeStatus(t.base, "/agent", secret), 401);
    for (const [method, path] of [["POST", "/agent/phones/code"], ["GET", "/agent/phones"], ["DELETE", `/agent/phones/${phoneId}`], ["POST", "/agent/unpair"]]) {
      assert.equal((await fetch(`${t.base}${path}`, { method, headers: bearer(secret) })).status, 401, `${method} ${path}`);
      assert.equal((await fetch(`${t.base}${path}`, { method })).status, 401, `${method} ${path} with no secret`);
    }
    assert.equal((await mcpRequest(t.base, secret, "tools/list")).status, 401);
    assert.equal((await fetch(`${t.base}/phone/unpair`, { method: "POST", headers: bearer(AGENT_SECRET) })).status, 401);
    assert.equal((await list(t.base)).phones.length, 1);

    // The phone removes itself: its secret stops at once.
    assert.equal((await fetch(`${t.base}/phone/unpair`, { method: "POST", headers: bearer(secret) })).status, 204);
    assert.equal((await fetch(`${t.base}/phone/unpair`, { method: "POST", headers: bearer(secret) })).status, 401);
    assert.equal((await list(t.base)).phones.length, 0);
    assert.equal((await fetch(`${t.base}/agent/phones/${phoneId}`, { method: "DELETE", headers: bearer(AGENT_SECRET) })).status, 404);
  } finally {
    await t.close();
    await h.close();
  }
});
