# Relay 0.8.1: serve while the handoff retries

Relay 0.8.0 is down on Loomis in a restart loop. At each start, the handoff to plugin-temporal fails for some workflows, the relay exits, and the startup probe kills the pod before HTTP opens. Relay 0.8.1 opens HTTP first, moves the workflows one at a time so that each workflow task gets the CPU it needs, serves the specs and desks that moved, and retries the others in the background.

## Background (2026-11-28)

The user's request, with the facts that this session confirmed (read only, on Loomis):

- Relay v0.8.0 was tagged at 18:15 UTC. Keel rolled `ghcr.io/spec-studio-app/relay:0.8` onto Loomis (namespace `studio-relay`, `RELAY_STORE=temporal`, `DEPLOY_ID=loomis`).
- The pod restarts in a loop (exit 137: "failed startup probe, will be restarted"). HTTP never opens. The Mac agent gets HTTP 503, and the MCP tools of Claude AI fail.
- 22 old workflows wait for the move (13 specs, 8 desks of deploy `loomis`, and the relay-config workflow). Only 3 runs have the plugin's type. The relay-config workflow did not move, so the plugin cannot serve the pairing and the OAuth state yet.
- **The cause (confirmed):** the pod has a CPU limit of 250m (in the Loomis Helm values) and a memory limit of 512 Mi. At each start, the old worker starts with a cold cache, and the relay sends the `handoff` update to up to 32 workflows at the same time. The worker replays all of them in parallel. It uses the full 250m (measured: 248–250m, 440 Mi), each workflow task takes more than 5 s (SDK warning TMPRL1104), and the server times out each task at its 10 s start-to-close ("Workflow task not found" when the worker completes it). So each update fails, and the log shows only "Workflow Update failed". The desk `desk-loomis-f24a76193f97` (3051 events, 1.0 MB) shows the same: tasks that take 3 to 4 minutes, or time out at 10 s.
- The history size alone is not the cause: on a Mac with no CPU limit, the replay of a desk of the same size (3013 events, 1.2 MB) takes 0.6 s.
- The bundle of the old workflow code takes about 28 s of the 250m CPU at each start, before the old worker starts.

## Scope

### In scope
- HTTP and `/healthz` open before the handoff, so that the startup probe passes while the workflows move.
- A "moving" error from the tools while the move runs, and for each spec or desk that did not move yet.
- The move: one workflow at a time, and an old worker that runs one workflow task at a time.
- The real reason in the log line of a failed move (the cause of the update error).
- A retry list and a background retry with backoff for the workflows that did not move.
- Tests: a handoff where one desk fails or is slow.
- The release of relay 0.8.1, and the check on Loomis after Keel rolls it out.

### Out of scope
- A change to the Loomis cluster or its Helm values (for example the CPU limit). The summary recommends it; the user decides.
- A change to plugin-temporal.
- A longer workflow task timeout for the old runs: Temporal sets it when a run starts, and no API changes it for a run that is open.
- A move that does not use the old worker (for example a terminate and a new start from a state that the relay computes from the history).

## Requirements

### R1 HTTP opens before the handoff
With `RELAY_STORE=temporal`, the relay opens HTTP and answers `/healthz` before it moves the old workflows. A slow or failed move never stops the relay and never stops HTTP.

#### R1.S1 The probe passes during a slow move
- Given a namespace with old workflows whose move takes longer than the startup probe allows
- When the relay starts
- Then `/healthz` answers 200 within a few seconds of the start
- And the relay process keeps running while the workflows move

#### R1.S2 A failed move does not stop the relay
- Given an old desk workflow that refuses the `handoff` update
- When the relay starts
- Then the relay does not exit
- And the log has a `handoff_failed` line for the desk and a `handoff_retry_scheduled` line

### R2 A clear "moving" error
While the relay-config workflow did not move, every tool and agent call that needs the store gets a "moving" error. After it moved, only the calls for a spec or desk that did not move get the "moving" error; the other calls work at once.

#### R2.S1 Calls during the first move
- Given a relay that moves its workflows at the start
- When the Mac agent or a Claude AI tool calls the relay before the relay-config workflow moved
- Then the call fails with an error that says that the relay moves its workflows to plugin-temporal and to try again in a minute
- And the relay does not create a new relay config or a new pairing code

#### R2.S2 Calls for a spec that moved
- Given a relay where the relay-config workflow and the spec `busy-spec` moved, and the desk of another repo did not move
- When a tool reads `busy-spec`
- Then the tool gives the spec's state and messages

#### R2.S3 Calls for a desk that did not move
- Given the same relay
- When a tool or the agent calls the desk that did not move
- Then the call fails with the "moving" error
- And the error names the desk's repo key

### R3 The move gives each workflow task the CPU it needs
The relay moves one workflow at a time. The old worker runs at most two workflow tasks at a time (one is not possible: the worker's sticky poller would hold the only slot). A failed move logs the real reason: the cause of the update error, not only "Workflow Update failed".

#### R3.S1 One move at a time
- Given 22 old workflows
- When the relay moves them
- Then at most one `handoff` update is in flight at any time

#### R3.S2 The real reason in the log
- Given an old workflow whose validator refuses the `handoff` update
- When the move fails
- Then the `handoff_failed` line has a reason that includes the validator's text

### R4 Retry in the background
The workflows that did not move stay on a retry list. The relay retries them in the background with a growing delay, and each one that moves leaves the list and works at once.

#### R4.S1 A desk moves at a later retry
- Given a relay that serves, and a desk on the retry list because its first move failed
- When the cause goes away and the next retry runs
- Then the desk has the plugin's workflow type
- And the log has `handoff_moved` for the desk
- And a tool call for the desk works

#### R4.S2 The relay config moves at a later retry
- Given a relay whose relay-config workflow did not move at the start
- When a later retry moves it
- Then the plugin starts, the relay config and the paired Mac are the ones from before the move
- And the tools work

#### R4.S3 The delay grows
- Given a workflow that fails to move at each retry
- When the relay retries it
- Then the delay between two retries grows up to a maximum of 10 minutes

### R5 Release 0.8.1
The relay's version is 0.8.1 in package.json, package-lock.json, the chart and the packaging test.

#### R5.S1 The version
- Given the merged change
- When the release workflow runs for the tag `v0.8.1`
- Then the packaging test passes and the image `ghcr.io/spec-studio-app/relay:0.8.1` exists

## Edge cases

- A workflow continues as new into its old type (its update limit) at the moment of the handoff: the move sends the update to the new run too (as in 0.8.0).
- A spec closes by its own rule during a move: it counts as closed, not failed (as in 0.8.0).
- A desk on the retry list gets a task that the plugin's worker takes: the plugin's worker does not know the old type, so the task fails and Temporal retries it. The run does not fail (the plugin's worker uses the Go SDK's default panic policy, which blocks the workflow and retries the task).
- The relay stops (SIGTERM) during a move or a retry: the old worker stops, and the next start continues the move.

## Assumptions

- While the relay-config workflow did not move, the relay does not start the plugin. So the old worker and the plugin do not poll one task queue at the same time during the first move (plugin-temporal's HANDOFF.md).
- After the relay config moved, a retry of a spec or desk runs the old worker beside the plugin for the short time of that retry. A task that goes to the wrong worker fails and Temporal retries it; HANDOFF.md warns against this, but the alternative is to stop the plugin, and with it every tool, at each retry. The retry runs one workflow at a time and stops the old worker at once after it.
- The retry delay starts at 30 seconds and doubles up to 10 minutes. There is no limit to the number of retries.
- `/healthz` answers 200 during the move: it tells that the process runs, not that the store is ready.
- The list tools show only the specs and desks that moved. A spec on the retry list appears in the list after it moved.
- One workflow task at a time is enough at 250m CPU: the largest desk replays in 0.6 s on a Mac with no limit, so it needs about 2.5 s of a quarter core, well inside the 10 s timeout.
