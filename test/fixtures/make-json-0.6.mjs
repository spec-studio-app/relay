// Makes test/fixtures/json-0.6/: a data folder of the relay's old built-in JSON
// store (relay 0.6, commit a33c78c), written by the relay's own code, with
// known raw secrets so that a test can prove that nothing needs a new pairing
// or a new sign-in after the import.
//
// Usage:
//   git archive a33c78c | tar -x -C <dir> && (cd <dir> && npm ci && npx tsc -p tsconfig.json)
//   node test/fixtures/make-json-0.6.mjs <dir>
//
// The fixture is committed, so the tests do not need the old relay.
import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const old = resolve(process.argv[2] ?? "");
if (!process.argv[2]) {
  console.error("usage: node test/fixtures/make-json-0.6.mjs <old relay checkout, built>");
  process.exit(2);
}
const dist = (p) => import(pathToFileURL(join(old, "dist", "src", p)).href);
const { openJsonStore } = await dist("store/json/index.js");
const { specAddress } = await dist("store/address.js");
const { pairCodeHash } = await dist("pairing.js");

export const SECRETS = { agent: "old-agent-secret-0001", access: "old-access-token-0001", refresh: "old-refresh-token-0001" };
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");

const dir = fileURLToPath(new URL("./json-0.6/", import.meta.url));
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const store = openJsonStore({ dataDir: dir, deployId: "prod", publicUrl: "https://relay.example.com" }, { bucket: null, log: () => {}, graceMs: 50 });
await store.start({ log: () => {}, print: () => {} });

await store.config.setPairCode({ hash: pairCodeHash("ABCD-EFGH"), expiresAt: Date.now() + 60_000 });
await store.config.pair(pairCodeHash("ABCD-EFGH"), sha(SECRETS.agent), new Date("2026-11-20T10:00:00Z"));
await store.config.setRepos(["/Users/me/code/app"], new Date("2026-11-20T10:01:00Z"));
await store.config.registerClient({ client_id: "client-1", client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
await store.config.markSignedIn("client-1");
const token = { clientId: "client-1", scopes: ["mcp"], expiresAt: Date.UTC(2099, 0, 1) };
await store.config.issueTokens({ access: { hash: sha(SECRETS.access), token }, refresh: { hash: sha(SECRETS.refresh), token } });

const app = "/Users/me/code/app";
const show = (slug, over = {}) => ({ slug, title: slug, stage: "build", status: "working", mode: "autopilot", createdAt: "2026-11-01T00:00:00Z", ...over });

// An open spec: a message that waits for the Mac, and a reply that Claude AI did not read.
const busy = specAddress(app, "busy-spec");
await store.specs.sync(busy, {
  lines: [
    { line: 1, event: { t: "2026-11-24T10:00:00Z", kind: "status" } },
    { line: 2, event: { t: "2026-11-24T10:01:00Z", kind: "message", id: "u1", text: "Unread for Claude AI" } },
  ],
  first: true,
  state: show("busy-spec"),
  turn: { turn: "yours", needsYou: true },
});
await store.specs.send(busy, { text: "Waits for the Mac" });

// A merged spec with empty inboxes: it closes after the grace period, into closed.json.
const merged = specAddress(app, "shipped");
await store.specs.sync(merged, { lines: [{ line: 1, event: { t: "2026-11-24T11:00:00Z", kind: "status" } }], first: true, state: show("shipped", { stage: "merged", status: "done" }), turn: null });
await sleep(500);

// A desk with a message for the Mac.
await store.desks.report({ repoKey: busy.repoKey, repo: app, open: true, turn: null, canMessage: true, reason: null });
await store.desks.send({ repoKey: busy.repoKey }, { text: "Desk waits for the Mac" });

await store.close();
console.log(`wrote ${dir}`);
