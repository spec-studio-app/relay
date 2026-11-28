# Plan: Relay 0.8.3: move the last desks and fix the sync

## Approach

All changes are in the relay repo. plugin-temporal does not change: 0.1.0 already starts a new run when the latest run of a workflow ID is a closed run of an old type (`runState` and `startUpdate` in its `internal/store/calls.go`).

**Discovery (R1).** `openOldWorkflows` in `src/handoff/run.ts` lists the running `specWorkflow` and `deskWorkflow` executions by type only, keeps the workflow IDs with the prefix `spec-<deployId>-` or `desk-<deployId>-`, and describes each one. Only a workflow whose latest run is running and has an old type is in the list. The query no longer uses `RelayDeployId`: on Loomis its visibility records do not match, and describe is the true state. The list function takes a `list` and a `describe` function, so a unit test can give it stale visibility rows. Reason for this choice: describe costs one call per old workflow, and there are few; a full scan by type is safe because the prefix filter keeps other deploys out.

**Closed workflows leave the retry list (R2).** `moveOpenWorkflows` takes the previous retry list (`expected`). Each workflow of `expected` that is not open any more is logged once as `handoff_closed` and is not in the new `failed` list. `moveOne` also describes the latest run first: a closed run of an old type is `handoff_closed`, not a failure. The retry loop in `src/store/plugin/index.ts` then empties its list, calls `moving` (the gate releases the IDs), and logs `handoff_retry_done`. A describe that fails keeps the workflow on the list (edge case). The relay-config workflow keeps its 0.8.1 rule.

**The reason of a failed move (R3).** After a failed move, the relay describes the workflow with the raw `describeWorkflowExecution` call and reads the `TemporalReportedProblems` search attribute (plain JSON, not encrypted) and `pendingWorkflowTask.attempt`. The `handoff_failed` line gets `problems`, `attempt` and `stuck: true` when the reason has "Workflow Task in failed state". A pure function `failureDetails` makes these fields, so a unit test covers it without a timed-out task.

**A second try of the update (R4).** In `moveOne`, a failed `handoff` update that is not the workflow's own refusal (the validator's "moving" or bound error) is sent again after a short pause (500 ms, doubling up to 5 s) until `MOVE_TIMEOUT_MS`. This covers the plugin's Go worker that takes the update's workflow task during a retry.

**Reasons in the sync log lines (R5).** `storeError` in `src/store/plugin/docs.ts` keeps the plugin's text in a new `reason` field of `StoreUnavailableError` (the Mac's text stays the same). A new `failureReason(error)` in `src/agent.ts` gives the error's message, its `reason` and its causes (with `errorChain`, at most 500 characters). `sync_failed`, `desk_sync_failed` and `desks_failed` get `repoKey`, `slug` (for a spec) and `reason`.

**One stuck desk does not block the others (R6).** The desks frame already saves each desk on its own chain. The change: `desksFrame` collects the repo key and reason of each desk that did not save, logs them in `desks_failed` (`failed`: the count, `desks`: `repoKey: reason` items), and sends one error whose text names those desks: "The relay cannot save the desks of N repos now: <repoKey>: <reason>; …". The wire form does not change.

**Release (R7).** Version 0.8.3 in `package.json`, `package-lock.json`, `chart/relay/Chart.yaml` (version and appVersion) and `test/packaging.test.ts`. The README's "Upgrade from a relay with a built-in store" section gets a paragraph: a workflow whose task stays in a failed state, how to see it (`stuck: true`, `TemporalReportedProblems`), the check of `PendingForMac` and `PendingForCoordinator`, and the terminate command. After the merge, and only with the user's approval: the tag `v0.8.3`, then the terminate of the 6 desks, then the check on Loomis.

## Repos
| Repo | Why it changes | Merge order |
|---|---|---|
| spec-studio-relay | The handoff, the store errors, the agent's log lines, the version and the README | 1 |

## Steps
1. spec-studio-relay: discovery by type and ID prefix, with describe (`openOldWorkflows` in `src/handoff/run.ts`). Covers R1.
2. spec-studio-relay: closed old workflows leave the retry list (`moveOpenWorkflows`, `moveOne` in `src/handoff/run.ts`; `retryMoves` in `src/store/plugin/index.ts`). Covers R2.
3. spec-studio-relay: `failureDetails` and the new fields of `handoff_failed`; the second try of the `handoff` update (`src/handoff/run.ts`). Covers R3, R4.
4. spec-studio-relay: the plugin's reason in `StoreUnavailableError` (`src/store/errors.ts`, `src/store/plugin/docs.ts`), `failureReason` and the new fields of `sync_failed`, `desk_sync_failed` and `desks_failed`, and the desks error that names the failed desks (`src/agent.ts`). Covers R5, R6.
5. spec-studio-relay: version 0.8.3 and the README's recovery steps. Covers R7.
6. Loomis, after the merge and the user's approval: tag `v0.8.3`, wait for Keel, terminate the 6 stuck desks with the user's approval, and run the checks. Covers R7.

## Tests
- R1.S1: `test/handoffDiscovery.test.ts`: `openOldWorkflows` with a fake list that does not return a running old spec for the `RelayDeployId` query, but returns it for the type query, and a fake describe: the spec is in the list.
- R1.S2: `test/handoffDiscovery.test.ts`: a fake list row of a running old spec whose describe says COMPLETED: not in the list. And `test/handoff.test.ts`: the existing end-to-end move still moves every old workflow.
- R1.S3: `test/handoffDiscovery.test.ts`: a running `desk-other-…` row: not in the list for the deploy `loomis`.
- R2.S1: `test/handoffRetry.test.ts`: the old relay with two desks; `beforeMove` fails one desk at each try; the test terminates that desk's run; the next retry logs `handoff_closed`, the gate releases the desk, `relay.gate.desks.report` saves it, and `relay.gate.desks.get` reads it from the plugin.
- R2.S2: the same test: `handoff_retry_done` follows, and no `handoff_retry_scheduled` comes after it.
- R3.S1: `test/handoffDiscovery.test.ts`: `failureDetails` with a describe response that has `TemporalReportedProblems` `["category=WorkflowTaskTimedOut","cause=WorkflowTaskTimedOutCauseStartToClose"]`, a pending task at attempt 18, and the error "Workflow Update failed: 9 FAILED_PRECONDITION: Unable to perform workflow execution update due to Workflow Task in failed state.": the fields `problems`, `attempt: 18`, `stuck: true`.
- R4.S1: `test/handoffRetry.test.ts`: a second worker on the same task queue with a bundle that has no old workflow type runs during the move; the spec still continues as `SpecStudioEntity`, and the log has no `handoff_failed` for it.
- R5.S1: `test/agent.test.ts`: a hub whose spec store throws `StoreUnavailableError` with the reason "Temporal did not do the call: unknown workflow type": the log line `sync_failed` has the repo key, the slug and the reason; the Mac gets `synced` with the error.
- R5.S2: `test/agent.test.ts`: a desk store that throws `StoreMovingError` for repo A: `desks_failed` has `desks: ["<repoKey A>: The relay moves the desk …"]`.
- R6.S1: `test/agent.test.ts`: the same hub; repo B's desk saves and reads; the one error text names only repo A.
- R6.S2: `test/agent.test.ts`: a spec store that fails for `stuck-spec` only: `busy-spec` gets `synced` with no error and its lines apply; `stuck-spec` gets `synced` with an error.
- R6.S3: `test/agent.test.ts`: a desks frame with stuck repo A and new repo C: the desk of repo C exists after the frame.
- R7.S1: `test/packaging.test.ts` checks 0.8.3 in package.json and the chart; the release workflow on the tag; then `kubectl -n studio-relay get deploy,pods` over the tunnel shows the pod Ready with image 0.8.3.
- R7.S2: on Loomis after the terminate: `temporal workflow list -q "ExecutionStatus='Running' AND WorkflowType IN ('specWorkflow','deskWorkflow','relayConfigWorkflow')"` and a describe of each of the 7 IDs show no running old type; the pod log since the retry has no `sync_failed` or `desks_failed`; the Mac's `relay-status.json` shows `waitingLines` 0.

## Risks
- The scan by type lists the old workflows of every deploy in the namespace. The prefix filter keeps only this deploy's, and the describe is one call per kept ID: a few calls.
- The second try of the update can wait up to 60 s per workflow while the plugin's worker takes the tasks. The move runs in the background after the relay-config workflow moved, so the relay serves meanwhile.
- `no-freeze-when-the-plugin-is-slow` moves at the first start of 0.8.3, during which the Go worker also polls. If a failed task leaves it in a failed state like the desks, the log says `stuck: true`, and the same terminate path applies: the Mac then syncs the spec again from its first line (a new run of a spec gets its state from the Mac's next sync).
- The terminate removes each desk's old message history. No desk holds a waiting message now; the step checks `PendingForMac` and `PendingForCoordinator` again just before the terminate.
- The R4 test depends on which worker takes each task. It allows up to the move timeout; if it is flaky, it becomes a test with a fake update that fails once.
