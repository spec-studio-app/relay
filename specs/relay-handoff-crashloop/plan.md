# Plan: Relay 0.8.1: serve while the handoff retries

## Approach

One repo changes: the relay. The change has three parts.

1. **The move gets the CPU it needs (the root cause).** `src/handoff/run.ts` moves one workflow at a time (it removes the groups of 32). `src/handoff/worker.ts` takes a `maxConcurrentWorkflowTaskExecutions` option, and the handoff sets it to 1. So the old worker replays one cold history at a time with the whole CPU of the pod, and each workflow task ends well inside its 10 s timeout. `moveOpenWorkflows` no longer throws when a workflow fails: it returns the failed workflows. Its log line gives the full error chain (`Workflow Update failed: <cause>: <cause>`). A test hook `beforeMove` lets a test make one move fail or wait.

2. **HTTP first, and a gate in front of the store.** A new `src/store/gate.ts` holds the store that is not open yet and the set of workflow IDs that did not move. It gives a `SpecStore`, a `DeskStore` and a `RelayConfigStore` that delegate to the real store, or throw `StoreMovingError` (a `StoreUnavailableError` with its own text) while the store is not open, or for a spec or desk on the retry list. `src/serve.ts` builds the relay on the gate, listens at once, and opens the store in the background; a failure there still exits the process (a real configuration error). `src/server.ts` answers the store's own text (not always the fixed text) when the token check gets a `StoreUnavailableError`, so a client sees "moving".

3. **Retry in the background.** `openPluginStore` (`src/store/plugin/index.ts`) runs the move in a loop: while the relay-config workflow did not move (or Temporal does not answer), it waits and tries again, and it does not start the plugin. So during the first move, the old worker and the plugin never poll one task queue at the same time. When the config moved, the plugin starts, and `start()` begins a background retry for the specs and desks on the list: 30 s, doubled up to 10 min (tests set less). Each retry calls `moveOpenWorkflows` again (it lists what is still of the old type), updates the gate's set, and writes the closed-spec records of specs that closed during the move. The retry runs the old worker beside the plugin for one short window; the spec's Assumptions accept this.

Why not a continue-as-new of the large desks before the handoff, or a smaller payload: the continue-as-new needs the same replay by the old worker, and the handoff payload is one document. The replay under the CPU limit is the cost, and one task at a time removes it. A longer workflow task timeout is not possible for runs that are open.

## Repos
| Repo | Why it changes | Merge order |
|---|---|---|
| spec-studio-relay | The handoff, the gate, serve, and the 0.8.1 release | 1 |

## Steps
1. spec-studio-relay: `src/handoff/run.ts` and `src/handoff/worker.ts`: one move at a time, one workflow task at a time in the old worker, the full error chain in `handoff_failed`, `moveOpenWorkflows` returns the failed workflows, and the test hook `beforeMove`. Covers R3.
2. spec-studio-relay: `src/store/errors.ts`, new `src/store/gate.ts`, `src/store/plugin/index.ts`: `StoreMovingError`, the gate, the move loop until the config moved, and the background retry with backoff. Covers R2, R4.
3. spec-studio-relay: `src/serve.ts`, `src/server.ts`, `src/store/index.ts`: HTTP first on the gate, the store opens in the background, the token check answers the store's text. Covers R1, R2.
4. spec-studio-relay: tests in `test/handoff.test.ts` and `test/handoffRetry.test.ts`. Covers R1 to R4.
5. spec-studio-relay: version 0.8.1 in `package.json`, `package-lock.json`, `chart/relay/Chart.yaml` and `test/packaging.test.ts`; README note. Covers R5.

## Tests
- R1.S1: `test/handoffRetry.test.ts`: `serve` with a `beforeMove` that waits; `/healthz` answers 200 while the move waits.
- R1.S2: `test/handoffRetry.test.ts`: `beforeMove` throws for a desk; the store opens, and the log has `handoff_failed` and `handoff_retry_scheduled`.
- R2.S1: `test/handoffRetry.test.ts`: while the config has not moved, a gate call throws `StoreMovingError`, and no new relay config exists.
- R2.S2: `test/handoffRetry.test.ts`: the spec that moved gives its state through the gate.
- R2.S3: `test/handoffRetry.test.ts`: the desk on the list throws `StoreMovingError` with its repo key.
- R3.S1: `test/handoffRetry.test.ts`: `beforeMove` counts the moves in flight; the maximum is 1.
- R3.S2: `test/handoff.test.ts`: a refused `handoff` update (a bound for another workflow) logs a reason with the validator's text.
- R4.S1: `test/handoffRetry.test.ts`: the desk fails once, then moves at the next retry; its type is `SpecStudioEntity`, the log has `handoff_moved`, and a desk call works.
- R4.S2: `test/handoffRetry.test.ts`: the config fails once; after the retry, the plugin starts and the paired Mac still verifies.
- R4.S3: `test/gate.test.ts` (unit): the delays of the backoff are 30 s, 60 s, ... up to 600 s.
- R5.S1: `test/packaging.test.ts` with the version 0.8.1; the release workflow on the tag.

## Risks
- One task at a time is still too slow on the Loomis node: then the moves fail and retry, but the relay serves (HTTP is up). The summary recommends a higher CPU limit for the move.
- The old worker beside the plugin during a retry: a task can go to the wrong worker and retry. The retry window is short and one workflow at a time.
- The stuck workflow tasks have a long server backoff (attempts 10 and 11): the first move of such a workflow can time out (60 s) and go to the retry list. The retry handles it.
