// One long-running workflow per desk (the repo's own session): the last state
// that the agent sent and two inboxes. It has its own workflow type, so the
// list of specs (WorkflowType = specWorkflow) never shows a desk. It never
// ends by itself: it continues as new after its update limit.
import {
  ApplicationFailure,
  allHandlersFinished,
  condition,
  continueAsNew,
  defineQuery,
  defineUpdate,
  setHandler,
  upsertMemo,
  upsertSearchAttributes,
  uuid4,
  workflowInfo,
} from "@temporalio/workflow";
import { checkBound, type Bound } from "./bound.js";
import { benchStateOf, deskWorkflowId, type BenchMessage, type BenchState, type OldDeskState } from "../rules/types.js";
import { SA } from "./searchAttributes.js";
import { continueIntoPlugin, benchDocuments, handoffUpdate } from "./handoff.js";
import { MAX_WAIT_MS, hasNewer, readCursor, type AckInput, type ReadInput, type RuleEnv, type SendInput } from "../rules/inboxRules.js";
import {
  BENCH_REFUSED_TYPE,
  applyBenchAck,
  applyBenchSend,
  applyBenchSync,
  applyReport,
  collectBenchRead,
  benchMemo,
  benchRefusal,
  type BenchReadResult,
  type BenchReportInput,
  type BenchSyncInput,
  type BenchSyncResult,
} from "../rules/benchRules.js";

export const deskReportUpdate = defineUpdate<{ applied: boolean }, [BenchReportInput, Bound]>("report");
export const deskSendUpdate = defineUpdate<{ seq: number; message: BenchMessage }, [SendInput, Bound]>("send");
export const deskAckUpdate = defineUpdate<{ removed: boolean }, [AckInput, Bound]>("ack");
export const deskSyncUpdate = defineUpdate<BenchSyncResult, [BenchSyncInput, Bound]>("sync");
export const deskReadUpdate = defineUpdate<BenchReadResult, [ReadInput, Bound]>("read");
export const deskStateQuery = defineQuery<BenchState>("state");

/**
 * This workflow is the old Temporal store of the benches (it was the desk
 * workflow). The names of the workflow, of its updates and of its ID stay as
 * they are: open workflows still use them. The input of an old workflow has
 * the old state shape (`desk`); the code reads it as a bench state at once.
 */
export async function deskWorkflow(input: BenchState | OldDeskState): Promise<void> {
  const s = benchStateOf(input);
  // A start input copied from another desk's workflow: end at once.
  if (workflowInfo().workflowId !== deskWorkflowId(s.deployId, s.bench.repoKey)) return;
  let updates = 0;
  const env: RuleEnv = { newId: () => uuid4(), now: () => new Date().toISOString() };

  const publish = () => {
    const memo = benchMemo(s);
    upsertSearchAttributes([
      { key: SA.RelayDeployId, value: s.deployId },
      { key: SA.RepoKey, value: s.bench.repoKey },
      { key: SA.PendingForMac, value: memo.waitingForMac > 0 },
      { key: SA.PendingForCoordinator, value: memo.unreadForCoordinator > 0 },
    ]);
    upsertMemo({ desk: memo });
  };

  const changed = () => {
    updates++;
    publish();
  };
  /** True while the desk moves to plugin-temporal (handoff.ts): every validator refuses. */
  let closing = false;
  const open = (b: Bound) => {
    checkBound(b);
    if (closing) throw new Error("The desk is moving to plugin-temporal.");
  };
  const counted = <T>(out: { result: T; changed: boolean }): T => {
    if (out.changed) changed();
    return out.result;
  };

  setHandler(deskStateQuery, () => s);

  setHandler(deskReportUpdate, (report) => counted(applyReport(s, report)), {
    validator: (_: BenchReportInput, b: Bound) => open(b),
  });

  setHandler(
    deskSendUpdate,
    (send) => {
      const out = applyBenchSend(s, send);
      changed();
      return out;
    },
    {
      validator: (_: SendInput, b: Bound) => {
        open(b);
        const refusal = benchRefusal(s);
        if (refusal) throw ApplicationFailure.nonRetryable(refusal, BENCH_REFUSED_TYPE);
      },
    },
  );

  setHandler(deskAckUpdate, (ack) => counted(applyBenchAck(s, ack, env)), { validator: (_: AckInput, b: Bound) => open(b) });

  setHandler(deskSyncUpdate, (sync) => counted(applyBenchSync(s, sync, env)), {
    validator: (_: BenchSyncInput, b: Bound) => open(b),
  });

  setHandler(
    deskReadUpdate,
    async (read) => {
      const after = readCursor(s, read);
      if (!hasNewer(s, after) && (read.waitMs ?? 0) > 0) {
        await condition(() => hasNewer(s, after), Math.min(read.waitMs ?? 0, MAX_WAIT_MS));
      }
      return counted(collectBenchRead(s, after));
    },
    { validator: (_: ReadInput, b: Bound) => open(b) },
  );

  // The handoff to plugin-temporal (handoff.ts).
  let handoff = false;
  setHandler(handoffUpdate, () => {
    handoff = true;
  }, { validator: (b: Bound) => open(b) });

  publish();

  await condition(() => updates >= s.updateLimit || workflowInfo().continueAsNewSuggested || handoff);
  if (handoff) closing = true;
  await condition(allHandlersFinished);
  if (handoff) await continueIntoPlugin(workflowInfo().workflowId, benchDocuments(s));
  await continueAsNew<typeof deskWorkflow>(s);
}
