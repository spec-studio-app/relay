// relay-stuck-desks R1, R3: the handoff finds every open old workflow of the
// deploy, also when visibility is wrong, and a failed move logs what Temporal
// reports. Unit tests with a fake visibility list and a fake describe.
import { test } from "node:test";
import assert from "node:assert/strict";
import { failureDetails, findOldWorkflows, OLD_OPEN_QUERY, type LatestRun } from "../src/handoff/run.js";

const DEPLOY = "loomis";
const OLD_SPEC = "spec-loomis-14529e68224f-no-freeze-when-the-plugin-is-slow";
const DONE_SPEC = "spec-loomis-14529e68224f-critter-spike";
const DESK = "desk-loomis-e208262251ae";

function describer(runs: Record<string, LatestRun | null | "throws">) {
  return async (workflowId: string): Promise<LatestRun | null> => {
    const run = runs[workflowId];
    if (run === "throws") throw new Error("Temporal does not answer");
    return run ?? null;
  };
}

test("relay-stuck-desks R1: the visibility query has no RelayDeployId", () => {
  assert.doesNotMatch(OLD_OPEN_QUERY, /RelayDeployId/);
  assert.match(OLD_OPEN_QUERY, /WorkflowType IN \('specWorkflow', 'deskWorkflow'\)/);
  assert.match(OLD_OPEN_QUERY, /ExecutionStatus = 'Running'/);
});

test("relay-stuck-desks R1.S1: an open old spec that a RelayDeployId query would miss is in the list", async () => {
  // The type query returns it (on Loomis, the RelayDeployId query did not).
  const open = await findOldWorkflows(
    DEPLOY,
    async () => [DESK, OLD_SPEC],
    describer({ [DESK]: { type: "deskWorkflow", running: true }, [OLD_SPEC]: { type: "specWorkflow", running: true } }),
  );
  assert.deepEqual(open, [
    { workflowId: DESK, kind: "desk" },
    { workflowId: OLD_SPEC, kind: "spec" },
  ]);
});

test("relay-stuck-desks R1.S1: a retry-list ID that visibility does not list at all is checked with describe", async () => {
  const open = await findOldWorkflows(DEPLOY, async () => [], describer({ [OLD_SPEC]: { type: "specWorkflow", running: true } }), [OLD_SPEC]);
  assert.deepEqual(open, [{ workflowId: OLD_SPEC, kind: "spec" }]);
});

test("relay-stuck-desks R1.S2: a completed old spec that visibility lists as running is not in the list", async () => {
  const open = await findOldWorkflows(
    DEPLOY,
    async () => [DONE_SPEC, OLD_SPEC],
    describer({ [DONE_SPEC]: { type: "specWorkflow", running: false }, [OLD_SPEC]: { type: "specWorkflow", running: true } }),
  );
  assert.deepEqual(open, [{ workflowId: OLD_SPEC, kind: "spec" }]);
});

test("relay-stuck-desks R1.S2, R2: a workflow that moved, or that has no run, is not in the list", async () => {
  const open = await findOldWorkflows(DEPLOY, async () => [DESK, OLD_SPEC], describer({ [DESK]: { type: "SpecStudioEntity", running: true }, [OLD_SPEC]: null }));
  assert.deepEqual(open, []);
});

test("relay-stuck-desks R1.S3: another deploy's old workflows are not in the list, and are not described", async () => {
  const described: string[] = [];
  const open = await findOldWorkflows(
    DEPLOY,
    async () => ["desk-other-e208262251ae", "spec-other-14529e68224f-x", "spec-loomisx-14529e68224f-x", DESK],
    async (id) => {
      described.push(id);
      return { type: "deskWorkflow", running: true };
    },
  );
  assert.deepEqual(open, [{ workflowId: DESK, kind: "desk" }]);
  assert.deepEqual(described, [DESK]);
});

test("relay-stuck-desks R1.S3 (review): a deploy whose ID starts with this deploy's ID and a hyphen keeps its workflows", async () => {
  // DEPLOY_ID allows hyphens: `desk-loomis-` is also the start of the deploy `loomis-dev`'s desk IDs.
  const described: string[] = [];
  const open = await findOldWorkflows(
    DEPLOY,
    async () => ["desk-loomis-dev-e208262251ae", "spec-loomis-dev-14529e68224f-x", DESK],
    async (id) => {
      described.push(id);
      return { type: "deskWorkflow", running: true, deployId: DEPLOY };
    },
  );
  assert.deepEqual(open, [{ workflowId: DESK, kind: "desk" }]);
  assert.deepEqual(described, [DESK]);
});

test("relay-stuck-desks R1.S3 (review): an ID of this shape whose run says another RelayDeployId is not in the list", async () => {
  // The deploy `loomis-0123456789ab` has spec IDs of the same shape as the deploy `loomis`.
  const other = "spec-loomis-0123456789ab-14529e68224f-x";
  const open = await findOldWorkflows(
    DEPLOY,
    async () => [other, OLD_SPEC],
    describer({
      [other]: { type: "specWorkflow", running: true, deployId: "loomis-0123456789ab" },
      [OLD_SPEC]: { type: "specWorkflow", running: true, deployId: DEPLOY },
    }),
  );
  assert.deepEqual(open, [{ workflowId: OLD_SPEC, kind: "spec" }]);
});

test("relay-stuck-desks edge case: a describe that fails keeps the workflow in the list", async () => {
  const open = await findOldWorkflows(DEPLOY, async () => [DESK], describer({ [DESK]: "throws" }));
  assert.deepEqual(open, [{ workflowId: DESK, kind: "desk" }]);
});

const STUCK_REASON =
  "Workflow Update failed: 9 FAILED_PRECONDITION: Unable to perform workflow execution update due to Workflow Task in failed state.";

test("relay-stuck-desks R3.S1: a desk whose workflow task times out: the problems, the attempt and stuck", () => {
  const problems = ["category=WorkflowTaskTimedOut", "cause=WorkflowTaskTimedOutCauseStartToClose"];
  const d = {
    workflowExecutionInfo: {
      searchAttributes: {
        indexedFields: {
          TemporalReportedProblems: {
            metadata: { encoding: Buffer.from("json/plain"), type: Buffer.from("KeywordList") },
            data: Buffer.from(JSON.stringify(problems)),
          },
        },
      },
    },
    pendingWorkflowTask: { attempt: 18 },
  };
  assert.deepEqual(failureDetails(d, STUCK_REASON), {
    problems: "category=WorkflowTaskTimedOut, cause=WorkflowTaskTimedOutCauseStartToClose",
    attempt: 18,
    stuck: true,
    replayTimedOut: true,
  });
});

test("relay-stuck-desks R3: a failed move with no describe still says stuck from the reason; a plain failure says nothing more", () => {
  assert.deepEqual(failureDetails(null, STUCK_REASON), { stuck: true });
  assert.deepEqual(failureDetails(null, "the desk is too slow"), {});
  assert.deepEqual(failureDetails({ pendingWorkflowTask: { attempt: 1 } }, "the desk is too slow"), { attempt: 1 });
  // Review: stuck follows the reason at any attempt; only a timed-out task says replayTimedOut.
  assert.deepEqual(failureDetails({ pendingWorkflowTask: { attempt: 2 } }, STUCK_REASON), { attempt: 2, stuck: true });
  const failedByOther = {
    workflowExecutionInfo: {
      searchAttributes: {
        indexedFields: { TemporalReportedProblems: { data: Buffer.from(JSON.stringify(["category=WorkflowTaskFailed", "cause=WorkflowTaskFailedCauseWorkflowWorkerUnhandledFailure"])) } },
      },
    },
    pendingWorkflowTask: { attempt: 5 },
  };
  const other = failureDetails(failedByOther, STUCK_REASON);
  assert.equal(other.stuck, true);
  assert.equal(other.replayTimedOut, undefined, "another worker's failure: the relay tries the update again");
});
