// relay-stuck-desks R5, R6: a spec or desk that cannot save does not block
// the others, and the log lines tell why. The agent hub on the plugin store
// (plugin-json), behind the store gate with a desk on the retry list, as on
// Loomis after relay 0.8.2's move.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eventually, harness, skipWithoutBundled, startTestServer } from "./storeHarness.js";
import { AGENT_SECRET, connectAgent } from "./helpers.js";
import { repoKeyOf } from "../src/store/address.js";
import { deskWorkflowId, type SpecAddress } from "../src/rules/types.js";
import { StoreGate } from "../src/store/gate.js";
import { STORE_UNAVAILABLE_TEXT, StoreUnavailableError } from "../src/store/errors.js";
import { storeAgentBackend } from "../src/store/adapters.js";
import { Attachments } from "../src/attachments.js";
import type { SpecStore } from "../src/store/types.js";

type Env = { teardown(): Promise<void> };
let env: Env;
const skip = skipWithoutBundled();
before(async () => {
  if (!skip) env = await startTestServer();
});
after(async () => {
  await env?.teardown();
});

const REPO_A = "/Users/me/code/stuck";
const REPO_B = "/Users/me/code/moved";
const REPO_C = "/Users/me/code/new";
const A = repoKeyOf(REPO_A);
const B = repoKeyOf(REPO_B);
const C = repoKeyOf(REPO_C);
const HELLO = { type: "hello", version: 3, agentVersion: "0.9.0", repos: [REPO_A, REPO_B, REPO_C] };
const PLUGIN_TEXT = "Temporal did not do the call: unknown workflow type";
const desk = (repo: string, over: Record<string, unknown> = {}) => ({
  repoKey: repoKeyOf(repo),
  repo,
  open: true,
  turn: { turn: "idle", needsYou: false },
  canMessage: true,
  reason: null,
  ...over,
});

/** A relay whose desk of repo A did not move, and whose spec `stuck-spec` fails in the plugin. */
async function stuckRelay() {
  const h = await harness(env);
  await h.startConfig();
  const gate = new StoreGate(h.deployId);
  gate.open(h.store);
  gate.setMoving([deskWorkflowId(h.deployId, A)]);
  const specs: SpecStore = {
    ...gate.specs,
    sync: async (s: SpecAddress, input) => {
      if (s.slug === "stuck-spec") throw new StoreUnavailableError(undefined, PLUGIN_TEXT);
      return gate.specs.sync(s, input);
    },
  };
  const attachments = new Attachments({ bucket: null, deployId: h.deployId, maxBytes: 1024 });
  const t = await h.relay({ agentBackend: storeAgentBackend({ specs, benches: gate.benches, config: h.store.config, attachments, identity: () => h.store.identity() }) });
  const agent = await connectAgent(t.base, AGENT_SECRET, HELLO);
  await agent.next("welcome");
  return { h, t, agent };
}

test("relay-stuck-desks R5.S2, R6.S1, R6.S3: one desk that did not move does not stop the others; the error and the log name only it, with the reason", { skip }, async () => {
  const { h, t, agent } = await stuckRelay();
  try {
    agent.send({ type: "benches", benches: [desk(REPO_A), desk(REPO_B, { turn: { turn: "working", needsYou: true } })] });
    const error = await agent.next("error", (f) => f.frame === "benches");
    // R6.S1: the desk of repo B saves, and Claude AI reads its new state.
    await eventually(async () => (await h.benches.get({ repoKey: B }))?.turn?.turn === "working");
    // The one error names only repo A, and says why.
    assert.match(error.text, /^The relay cannot save the bench of 1 repo now\./);
    assert.match(error.text, new RegExp(`${A}: The relay moves the bench of the repo ${A} to plugin-temporal`));
    assert.doesNotMatch(error.text, new RegExp(B));
    // R5.S2: the log line names the desk and the reason.
    const line = await eventually(async () => t.logs.find((e) => e.event === "benches_failed"));
    assert.equal(line.failed, 1);
    assert.match(String(line.benches), new RegExp(`^${A}: The relay moves the bench of the repo ${A}`));
    assert.doesNotMatch(String(line.benches), new RegExp(B));

    // R6.S3: a new desk of repo C saves beside the stuck one.
    agent.send({ type: "benches", benches: [desk(REPO_A), desk(REPO_B), desk(REPO_C)] });
    await agent.next("error", (f) => f.frame === "benches" && f !== error);
    await eventually(async () => (await h.benches.get({ repoKey: C }))?.open === true);
    assert.equal(await h.benches.get({ repoKey: A }), null, "the stuck desk is not written");
    await agent.close();
  } finally {
    await t.close();
    await h.close();
  }
});

test("relay-stuck-desks R5.S1, R6.S2: one spec that cannot sync does not stop the others; sync_failed has the spec and the plugin's reason", { skip }, async () => {
  const { h, t, agent } = await stuckRelay();
  try {
    const state = (slug: string) => ({ slug, title: slug, stage: "build", status: "working" });
    for (const slug of ["stuck-spec", "busy-spec"]) {
      agent.send({
        type: "sync",
        spec: { repoKey: B, slug, repo: REPO_B },
        lines: [{ line: 1, event: { kind: "note", text: "line 1" } }],
        first: true,
        state: state(slug),
        turn: null,
      });
    }
    const busy = await agent.next("synced", (f) => f.spec?.slug === "busy-spec");
    assert.equal(busy.error, undefined);
    assert.equal((await h.mirror.state({ repoKey: B, slug: "busy-spec" }))?.line, 1);
    const stuck = await agent.next("synced", (f) => f.spec?.slug === "stuck-spec");
    assert.equal(stuck.error, STORE_UNAVAILABLE_TEXT);

    const line = await eventually(async () => t.logs.find((e) => e.event === "sync_failed"));
    assert.equal(line.repoKey, B);
    assert.equal(line.slug, "stuck-spec");
    assert.match(String(line.reason), new RegExp(PLUGIN_TEXT));
    assert.ok(!t.logs.some((e) => e.event === "sync_failed" && e.slug === "busy-spec"));
    await agent.close();
  } finally {
    await t.close();
    await h.close();
  }
});
