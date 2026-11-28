# Relay 0.8.3: move the last desks and fix the sync

Relay 0.8.2 runs on Loomis, but 6 old desk workflows cannot move to plugin-temporal, and 1 old spec workflow was never found. The Mac's sync of that spec fails, and each desks frame from the Mac fails. Relay 0.8.3 finds every old workflow, logs the reason of each failure, removes a closed old workflow from the retry list, and keeps the sync of the other specs and desks free of a stuck one. After the release, the owner terminates the 6 stuck desks, and the relay rebuilds them from the Mac's next desks frame.

## The user's request

Relay 0.8.2 runs on Loomis and Claude AI's tools answer, but two problems remain. Fix them and release 0.8.3.

1. Find why the old desk workflows' tasks fail, and move them. If they cannot move, propose a safe path (for example: terminate each old desk and rebuild it from the Mac's next desks frame). Ask before a change to the cluster or to a workflow.
2. Find why `sync_failed` and `desks_failed` happen, and log their reasons. One stuck desk must not block the sync of everything else.
3. Tests for both.
4. Release 0.8.3 (ask before the tag), then check: the pod is Ready, every workflow has the plugin's type, no `sync_failed`, and `waitingLines` 0 on the Mac.

## Findings (2026-11-28, read only, on Loomis)

### The 6 desks cannot move

- The 6 desks `desk-loomis-7be61e7b8142`, `-f24a76193f97`, `-e208262251ae`, `-df686776f293`, `-f481b16ff843` and `-039f16c19b97` are `deskWorkflow` runs with 3061 to 4089 events and 1.0 to 1.3 MB of history.
- Each has a pending workflow task at attempt 18 to 20. Temporal reports the problem `category=WorkflowTaskTimedOut, cause=WorkflowTaskTimedOutCauseStartToClose`. The history shows the same: each task times out at its 10 s start-to-close, or completes after minutes (event 3055 to 3056: 3.5 minutes).
- The cause is not nondeterminism, the payload codec or the size limit. A cold replay of about 3000 events under the pod's 250m CPU limit takes longer than the 10 s workflow task timeout (relay 0.8.1's spec measured the same).
- While a workflow task is in this failed state, Temporal refuses every update with `FAILED_PRECONDITION`. So the `handoff` update never reaches the workflow, and each retry fails at once. The retry cannot succeed.
- The plugin's Go worker polls the same task queue (`relay-loomis`) all the time. It cannot run a TypeScript workflow, so it fails each task of an old workflow that it takes.
- No desk holds a waiting message: the search attributes `PendingForMac` and `PendingForCoordinator` are false on all 6. A rebuild loses only each desk's old message history.

### The sync of one spec fails

- The spec `no-freeze-when-the-plugin-is-slow` (repo key `14529e68224f`) is still an old `specWorkflow` run (296 events, 0.5 MB, no failed task). It never moved: the handoff's list did not have it.
- The handoff lists the old workflows with a visibility query on `RelayDeployId` and the type. Visibility on Loomis is not consistent: that query does not return this spec, but a query on the type alone does, and describe shows `RelayDeployId="loomis"`. The same query also shows 5 other old specs as running, but describe shows that they completed.
- The plugin sends each call for this spec to the old run. Only the plugin's Go worker polls the task queue, so the call fails, and the plugin answers "unavailable". The relay logs `sync_failed` with no reason, and the Mac gets "The relay's store is not available." Its 16 waiting lines (117 to 132) are this spec's lines.
- The other specs sync: the relay applies each spec's frames on a separate chain.

### Each desks frame fails

- The relay's gate refuses each call for the 6 desks that did not move ("moving"). The desks frame saves each desk separately, so the other desks save. But one failed desk makes the relay log `desks_failed` with no reason and send the Mac one error for the whole frame: "The relay cannot save the desks now." The log shows 32 desks frames and 32 `desks_failed`.

## Scope

### In scope
- The handoff finds every open old workflow of the deploy, also when visibility is not consistent, and checks each with describe.
- A closed old workflow on the retry list leaves the list, and its calls go to the plugin.
- The reason of a failed move in the log, with the problem that Temporal reports for the workflow.
- A second try of the `handoff` update when the plugin's worker took the update's workflow task.
- The reason in the log lines `sync_failed`, `desk_sync_failed` and `desks_failed`, with the spec or the desk.
- A desks frame error that names the desks that did not save and why.
- Tests: one desk or spec that cannot move or save does not stop the sync of the other specs and desks.
- Relay 0.8.3: the version, the README's recovery steps for a stuck old workflow, the release and the check on Loomis.
- On Loomis, with the user's approval: terminate the 6 stuck desks.

### Out of scope
- A change to plugin-temporal (for example, to refuse calls to a workflow of another type).
- A change to the Loomis Helm values (for example, the CPU limit).
- A rebuild of a desk's old message history: the Mac's next desks frame rebuilds only the desk's current state.
- An automatic terminate by the relay: a terminate is the owner's decision.
- A change to the Mac app.

## Requirements

### R1 The handoff finds every old workflow
The relay lists the open old spec and desk workflows by their type and by the workflow ID prefix of the deploy (`spec-<deployId>-` and `desk-<deployId>-`), not by the `RelayDeployId` search attribute. It describes each one, and moves only those whose latest run is open and has an old type.

#### R1.S1 An old spec that visibility does not match on RelayDeployId
- Given an open old spec workflow whose visibility record does not match the query on `RelayDeployId`
- And the query on its type returns it
- When the relay starts
- Then the relay sends the `handoff` update to it
- And the spec workflow continues as the plugin's type

#### R1.S2 A completed old spec that visibility shows as running
- Given an old spec workflow that visibility lists as running, but whose latest run completed
- When the relay starts
- Then the relay does not try to move it
- And no `handoff_failed` line names it

#### R1.S3 Another deploy's workflows
- Given an open old desk workflow of another deploy ID in the same namespace
- When the relay starts
- Then the relay does not try to move it

### R2 A closed old workflow leaves the retry list
When an old spec or desk on the retry list has a latest run that is closed (for example, the owner terminated it), the relay removes it from the retry list. The gate then sends its calls to the plugin, and the plugin starts a new run for it.

#### R2.S1 A terminated stuck desk is rebuilt from the Mac's next desks frame
- Given a relay with an old desk on its retry list
- When the owner terminates the old desk's run
- And the relay's next retry runs
- Then the log has a `handoff_closed` line for the desk, and the retry list does not have it
- And the Mac's next desks frame saves the desk in the plugin with no error
- And Claude AI can read the desk

#### R2.S2 The retries stop when the list is empty
- Given a relay whose retry list has only old desks that the owner terminated
- When the relay's next retry runs
- Then the log has `handoff_retry_done`
- And the relay schedules no more retries

### R3 The reason of a failed move
A `handoff_failed` line has the error and, when Temporal reports a problem for the workflow, that problem (for example `WorkflowTaskTimedOut`) and the attempt of its pending workflow task. When the update fails because the workflow task is in a failed state, the line also says that the move cannot succeed until a workflow task completes, and the README tells the owner what to do.

#### R3.S1 A desk whose workflow task times out
- Given an old desk whose workflow task is in a failed state, and for which Temporal reports `WorkflowTaskTimedOut`
- When the relay tries to move it
- Then the `handoff_failed` line has the reason from Temporal, the problems `category=WorkflowTaskTimedOut` and the cause, and the task's attempt
- And the line has `stuck: true`

### R4 The handoff update tries again when another worker took its task
When the `handoff` update fails because a worker without the old workflow type took the update's workflow task, the relay sends the update again, until the move timeout.

#### R4.S1 The plugin's worker takes the first task
- Given an old spec workflow, and a worker on the same task queue that fails each task of the old type
- When the relay moves the spec
- Then the relay sends the update again after the failure
- And the spec continues as the plugin's type when the old worker takes the task

### R5 Sync and desk failures log their reason
The log lines `sync_failed`, `desk_sync_failed` and `desks_failed` have the reason of the failure and name the spec (repo key and slug) or the desks (repo keys). The reason is the store's error text, with the plugin's own text when the plugin gave one. No line has a payload: no spec text, no message text.

#### R5.S1 A spec whose store call fails
- Given a spec whose store call fails with the plugin's text "Temporal did not do the call: unknown workflow type"
- When the Mac sends a sync frame for the spec
- Then the relay logs `sync_failed` with the spec's repo key, its slug and a reason that has the plugin's text
- And the Mac gets the `synced` frame with the error

#### R5.S2 A desk on the retry list
- Given a desk on the retry list
- When the Mac sends a desks frame that lists it
- Then the relay logs `desks_failed` with the desk's repo key and the reason "moving"

### R6 One stuck spec or desk does not block the others
A spec or desk that cannot save does not stop or delay the save of the other specs and desks. The desks frame error names only the desks that did not save, with the reason.

#### R6.S1 One desk cannot move, the other desks save
- Given a relay where the desk of repo A did not move, and the desk of repo B moved
- When the Mac sends a desks frame with both desks
- Then the relay saves the desk of repo B, and Claude AI reads its new state
- And the Mac gets one desks error whose text names only the desk of repo A and says why

#### R6.S2 One spec cannot sync, the other specs sync
- Given a relay where the spec `stuck-spec` did not move, and the spec `busy-spec` moved
- When the Mac sends a sync frame for each spec
- Then `busy-spec`'s lines apply, and the Mac gets `synced` with no error for it
- And the Mac gets `synced` with an error for `stuck-spec`

#### R6.S3 A new desk with a stuck one
- Given a relay with a stuck desk of repo A
- When the Mac sends a desks frame with the desk of repo A and a new desk of repo C
- Then the relay creates the desk of repo C

### R7 Release 0.8.3 and recover Loomis
The relay's version is 0.8.3. After the user approves, the tag `v0.8.3` releases it, and Keel deploys it on Loomis. After the user approves, the owner's step terminates the 6 stuck desks. Then Loomis has no open old workflow, and the Mac syncs.

#### R7.S1 The release
- Given the merged 0.8.3 change
- When the user approves the tag and `v0.8.3` is pushed
- Then the release workflow publishes the image and the chart 0.8.3
- And Keel rolls the image on Loomis, and the pod `studio-relay` is Ready with no restarts

#### R7.S2 Loomis after the recovery
- Given relay 0.8.3 on Loomis, and the 6 stuck desks terminated with the user's approval
- When the relay's retry ran, and the Mac sent its next desks frame and its sync frames
- Then no open workflow of the namespace has an old type (`specWorkflow`, `deskWorkflow`, `relayConfigWorkflow`)
- And the relay's log since the retry has no `sync_failed` and no `desks_failed`
- And on the Mac, `relay-status.json` shows `waitingLines` 0

## Edge cases

- A run that closed during a move (a spec that ends by its own rule) keeps the 0.8.1 behavior: the relay writes its closed-spec record.
- An old desk that the owner terminated while it held waiting messages loses them. The README tells the owner to check `PendingForMac` and `PendingForCoordinator` before a terminate.
- A describe that fails (Temporal does not answer) keeps the workflow on the retry list. It never drops a workflow.
- The relay-config workflow keeps its 0.8.1 rule: the plugin does not start until it moved. R2 does not apply to it.
- A log reason is at most 500 characters.

## Assumptions

- Terminate and rebuild is the path for the 6 desks. A move needs one completed workflow task, and the pod's CPU limit does not allow a cold replay in 10 s. A move with more CPU (a raised limit, or the old worker on another computer) needs a change to the cluster or the secrets, and it saves only old message history: no desk holds a waiting message.
- The owner runs the terminate with the Temporal CLI over the port-forward, after the user approves. The relay does not terminate a workflow by itself.
- The plugin creates a desk again from a desks frame when the latest run of its workflow ID is a closed run of an old type. plugin-temporal 0.1.0 does this: it treats a closed run of another type as "no document" and starts a new run (`runState` and `startUpdate` in `internal/store/calls.go`).
- The 5 completed old specs that visibility shows as running need no action: the plugin and the relay's describe see them as closed.
- The desks frame error keeps its wire form (`type: "error"`, `frame: "desks"`, `text`). Only the text changes.
