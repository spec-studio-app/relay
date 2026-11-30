// relay-handoff-crashloop R2, R3.S2, R4.S3: the gate in front of the store,
// the reason of a failed move, and the delays of the retry. Unit tests: no
// Temporal server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { WorkflowUpdateFailedError } from "@temporalio/client";
import { ApplicationFailure } from "@temporalio/common";
import { StoreGate } from "../src/store/gate.js";
import { STORE_MOVING_TEXT, StoreMovingError, StoreUnavailableError } from "../src/store/errors.js";
import { deskWorkflowId, specWorkflowId } from "../src/rules/types.js";
import { retryDelay } from "../src/store/plugin/index.js";
import { errorChain } from "../src/handoff/run.js";
import { BOUND_TEXT } from "../src/handoff/bound.js";
import type { RelayStore } from "../src/store/types.js";

function fakeStore(): RelayStore {
  const calls: string[] = [];
  const store = {
    kind: "plugin",
    calls,
    specs: { state: async (s: { slug: string }) => (calls.push(`state ${s.slug}`), { slug: s.slug }), list: async () => [] },
    benches: { get: async (d: { repoKey: string }) => (calls.push(`desk ${d.repoKey}`), { repoKey: d.repoKey }), list: async () => [] },
    config: { paired: async () => 1 },
    start: async () => ({ pairCode: null }),
    close: async () => {},
  };
  return store as unknown as RelayStore;
}

test("relay-handoff-crashloop R2.S1: before the store is open, each call gets the moving error", async () => {
  const gate = new StoreGate("loomis");
  await assert.rejects(gate.config.paired(), (e: Error) => e instanceof StoreMovingError && e.message === STORE_MOVING_TEXT);
  await assert.rejects(gate.specs.list(), StoreMovingError);
  await assert.rejects(gate.benches.get({ repoKey: "aaaaaaaaaaaa" }), StoreMovingError);
  // The tools and the token check treat it as a store that is down.
  await assert.rejects(gate.config.verifyAgent("x"), StoreUnavailableError);
  assert.match(STORE_MOVING_TEXT, /moves its workflows to plugin-temporal/);
});

test("relay-handoff-crashloop R2.S2, R2.S3: after the store opened, only the specs and desks on the retry list get the moving error", async () => {
  const gate = new StoreGate("loomis");
  gate.open(fakeStore());
  gate.setMoving([deskWorkflowId("loomis", "bbbbbbbbbbbb"), specWorkflowId("loomis", "aaaaaaaaaaaa", "late")]);
  assert.deepEqual(await gate.specs.state({ repoKey: "aaaaaaaaaaaa", slug: "busy-spec" }), { slug: "busy-spec" });
  assert.deepEqual(await gate.benches.get({ repoKey: "aaaaaaaaaaaa" }), { repoKey: "aaaaaaaaaaaa" });
  await assert.rejects(gate.benches.get({ repoKey: "bbbbbbbbbbbb" }), (e: Error) => e instanceof StoreMovingError && /bench of the repo bbbbbbbbbbbb/.test(e.message));
  await assert.rejects(gate.specs.state({ repoKey: "aaaaaaaaaaaa", slug: "late" }), /spec late of the repo aaaaaaaaaaaa/);
  assert.equal(await gate.config.paired(), 1);
  // The desk moved: its calls work at once.
  gate.setMoving([]);
  assert.deepEqual(await gate.benches.get({ repoKey: "bbbbbbbbbbbb" }), { repoKey: "bbbbbbbbbbbb" });
});

test("relay-handoff-crashloop R3.S2: the reason of a failed move has the cause under 'Workflow Update failed'", () => {
  const error = new WorkflowUpdateFailedError("Workflow Update failed", ApplicationFailure.create({ message: BOUND_TEXT }));
  assert.equal(errorChain(error), `Workflow Update failed: ${BOUND_TEXT}`);
  assert.equal(errorChain(new Error("plain")), "plain");
});

test("relay-handoff-crashloop R4.S3: the retry delay starts at 30 s and doubles up to 10 minutes", () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 50].map((n) => retryDelay(n)),
    [30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000, 600_000],
  );
  assert.equal(retryDelay(2, { firstMs: 100, maxMs: 300 }), 300);
});

test("relay-handoff-crashloop review: a store that does not move (plugin-json) answers the text of a store that is down while it opens", async () => {
  const gate = new StoreGate("loomis", false);
  await assert.rejects(gate.config.paired(), (e: Error) => e instanceof StoreUnavailableError && !(e instanceof StoreMovingError));
});

test("relay-handoff-crashloop review: the gate counts the desks on the retry list, for a desk by name", () => {
  const gate = new StoreGate("loomis");
  gate.setMoving([deskWorkflowId("loomis", "bbbbbbbbbbbb"), specWorkflowId("loomis", "aaaaaaaaaaaa", "late")]);
  assert.equal((gate.benches as unknown as { movingCount(): number }).movingCount(), 1);
});
