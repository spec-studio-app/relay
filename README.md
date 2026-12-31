# Spec Studio relay

The Spec Studio relay is a remote MCP server that you host yourself. Claude AI (claude.ai, the Claude app, or Claude Code on another computer) uses it to list, read, make and start the specs of Spec Studio on your Mac. It also carries messages between Claude AI and the session of a spec, and between Claude AI and the bench of each repo.

New to the relay? The [relay guide](https://spec-studio-app.github.io/site/guides/relay/) takes you from no relay to Claude AI reading a spec, and [Relay backends](https://spec-studio-app.github.io/site/guides/backends/) explains each store, bucket and hosting choice. This README is the full reference.

The relay keeps a copy of each spec, so Claude AI can read the specs and leave messages while the Mac is offline. A backend plugin keeps the copy: the relay has no store of its own. The relay image includes two plugins:

- **plugin-json** (`RELAY_STORE=json`, the default): JSON files on a volume. The relay is one container and a volume, with no other service.
- **plugin-temporal** (`RELAY_STORE=temporal`): your own Temporal namespace (Temporal Cloud or self-hosted). The Temporal event history of each spec is its record. When the Mac's plugin-temporal uses the same namespace and deploy ID, the relay and the Mac share one store.

You can also give the relay another plugin (see [Another plugin](#another-plugin)).

The Mac opens no port: the Spec Studio agent on the Mac connects out to the relay.

```
Claude AI ──HTTPS (OAuth)──▶ relay ◀──WebSocket── studio agent (Mac)
                               │
                 backend plugin: plugin-json (files on a volume) or plugin-temporal (Temporal)
                 S3 bucket (attachments, optional)
```

## What you need

- A public HTTPS address for the relay, for example `https://relay.example.com`.
- The owner password, as a bcrypt hash.
- For plugin-json: a persistent volume for the relay's data folder.
- For plugin-temporal: a Temporal namespace (Temporal Server 1.27 or later, or Temporal Cloud), and the payload keys from `relay keys`.
- Optional: a private S3-compatible bucket for attachments (Cloudflare R2 is the default choice).

Run one relay process for each deploy. The relay keeps the one agent connection from the Mac in its process, so do not run two replicas of one deploy. With plugin-json, the state is in the files of that one process too.

## Step 1: Make the password hash

Make the bcrypt hash of the owner password. You type this password on the sign-in page of the relay.

```sh
printf '%s' 'your password' | docker run --rm -i ghcr.io/spec-studio-app/relay password-hash
```

## Step 2: Choose the store

The relay keeps its state only in a backend plugin. `RELAY_STORE` selects one of the two plugins in the image: `json` or `temporal`. When `RELAY_STORE` is not set, the relay uses plugin-temporal if `TEMPORAL_ADDRESS` is set, else plugin-json. The relay starts the plugin as its child process. At start, the relay logs the store and the reason (`store_selected`), and the plugin's name and version (`plugin_started`).

The image includes these versions (from `plugins.pin` in this repo):

| Plugin | Version | In the image |
|---|---|---|
| [plugin-json](https://github.com/spec-studio-app/plugin-json) | 0.2.0 | `/usr/local/lib/relay/plugins/plugin-json` |
| [plugin-temporal](https://github.com/spec-studio-app/plugin-temporal) | 0.1.0 | `/usr/local/lib/relay/plugins/plugin-temporal` |

### plugin-json (the default)

plugin-json keeps the relay's state in `RELAY_DATA_DIR` (default `/data`). Mount a persistent volume there: without a volume, the state is lost with the container. The image runs as uid 1000, and the folder must be writable by that user. When it is not, the relay stops at start with a message that names `RELAY_DATA_DIR`.

There is nothing more to set up.

### plugin-temporal

Set `RELAY_STORE=temporal` (or only `TEMPORAL_ADDRESS`), `TEMPORAL_ADDRESS`, `PAYLOAD_KEYS`, and the other Temporal settings below. The relay gives plugin-temporal these settings:

| Relay setting | plugin-temporal setting |
|---|---|
| `TEMPORAL_ADDRESS` | `address` |
| `TEMPORAL_NAMESPACE` | `namespace` |
| `TEMPORAL_AUTH`, `TEMPORAL_API_KEY`, `TEMPORAL_TLS_CERT`, `TEMPORAL_TLS_KEY` | `auth`, `api_key`, `tls_cert`, `tls_key` |
| `PAYLOAD_KEYS` | `payload_keys` |
| `DEPLOY_ID` | `deploy_id` |
| `TASK_QUEUE` | `task_queue` |
| `BUCKET_*` | `bucket_*` (plugin-temporal writes only under `_plugin-temporal/` in the bucket) |
| `RELAY_DATA_DIR` (with no bucket) | `blob_dir` = `<RELAY_DATA_DIR>/blobs` |

Make the payload keys. plugin-temporal encrypts every Temporal payload with them. Keep a copy in a safe place: without the same keys, nobody can read the data.

```sh
docker run --rm ghcr.io/spec-studio-app/relay keys
```

- **Temporal Cloud**: make a namespace and an API key for it. Set `TEMPORAL_ADDRESS` to `<namespace>.<account>.tmprl.cloud:7233` (or the regional API key endpoint), `TEMPORAL_NAMESPACE` to `<namespace>.<account>`, and `TEMPORAL_API_KEY`. For mTLS, set `TEMPORAL_TLS_CERT` and `TEMPORAL_TLS_KEY` in place of the API key. plugin-temporal needs no search attribute.
- **Self-hosted Temporal**: Temporal Server 1.27 or later. Set `TEMPORAL_ADDRESS` and `TEMPORAL_NAMESPACE`, and make the namespace first. Use `TEMPORAL_AUTH=plain` (the default) for a frontend with no TLS, `tls` for server TLS, or `mtls` with `TEMPORAL_TLS_CERT` and `TEMPORAL_TLS_KEY`.

#### Share the store with the Mac

plugin-temporal gives a store ID: `temporal:<namespace>/<namespace ID>/<deploy ID>`. The relay sends it to the Mac in its welcome. When the Mac's plugin-temporal gives the same store ID, the Mac and the relay use one store, and the Mac sends only the position of its new lines, not the lines.

To get the same store ID on the Mac, open Spec Studio > Settings > Backend, choose plugin-temporal, and set:

- the same Temporal server, namespace (`TEMPORAL_NAMESPACE`) and `deploy_id` (`DEPLOY_ID`). The store ID holds the namespace ID, which comes from the server;
- the same payload keys (`PAYLOAD_KEYS`);
- the same task queue (`TASK_QUEUE`, `task_queue`), when you set one: each side starts and runs the workflows on its own task queue;
- the same bucket (`BUCKET_*`), so that each side can read the blobs and the exports of the other;
- the same plugin-temporal version as the relay image;
- an address of that Temporal that the Mac can reach. The address is not part of the store ID.

Keep the Temporal frontend private. Reach it over a VPN or a private network, or use TLS with mTLS or an API key (`TEMPORAL_AUTH`). Do not open a frontend with `TEMPORAL_AUTH=plain` to the internet: anyone who reaches it can read the workflow list and stop or delete the workflows, and these workflows are the only store of your specs.

### Another plugin

A backend plugin is a separate program that keeps the relay's data. The relay keeps all the rules; the plugin only stores documents and events. The [plugin protocol](https://github.com/spec-studio-app/plugin-sdk/blob/main/PROTOCOL.md) defines the calls.

Use one of these settings, and leave `RELAY_STORE` empty:

- `RELAY_PLUGIN`: a plugin command, with its arguments, for example `/usr/local/bin/plugin-mine --data /data`. The relay starts it and talks to it on its stdin and stdout. The command is split into words as a shell does (quotes and `\` keep spaces), with no other shell feature. The plugin gets no relay setting in its environment.
- `RELAY_PLUGIN_URL`: the URL of a plugin that runs as a sidecar, for example `http://plugin:7070/rpc`, with `RELAY_PLUGIN_TOKEN` (the plugin's `--token`). Use a token on any address that is not the loopback.

Each `RELAY_PLUGIN_<NAME>` setting goes to the plugin as the setting `<name>`, in lowercase. For example `RELAY_PLUGIN_ADDRESS=temporal:7233` is the plugin setting `address`. The plugin's README names its settings.

When the plugin does not start, or refuses the settings, the relay stops with a message that gives the plugin's reason and what to check. A secret value in that message shows as `[secret]`. When a plugin that the relay started exits, the relay logs the exit code and the last lines of its stderr, and starts it again after 250 ms, then twice as long each time, at most 30 s. Meanwhile, the tools answer "The relay's store is not available". The relay never stops a sidecar: its own container stop shuts it down.

The Compose file and the Helm chart have the settings and an example of a sidecar. In the chart, use `plugin.command`, `plugin.url` (a plugin service) or `plugin.sidecar` (with `plugin.sidecar.dataPath` for a plugin that keeps files).

### Upgrade from a relay with a built-in store

Relay 0.6 and older had two built-in stores: a JSON store and a Temporal store with the relay's own workflows. This version removes them. Upgrade the image and keep the same settings: the first start moves the data into the plugin one time. The Mac keeps its pairing, and Claude AI keeps its sign-in.

- **From the built-in JSON store**: the relay starts plugin-json on the same `RELAY_DATA_DIR` with the same `DEPLOY_ID` (plugin-json imports only the files of that deploy ID). plugin-json imports the old files (`config.json`, `pair-code.json`, `closed.json`, `specs/` and `desks/`), keeps a copy in `backup-relay-json-<time>/`, and removes the old files. Then the relay adds its attributes to the imported documents (log event `imported_documents_repaired`). A bad old file stops the start with a message that names the file, and changes nothing.
- **From the built-in Temporal store**: the relay starts plugin-temporal on the same namespace, `DEPLOY_ID`, `TASK_QUEUE` and `PAYLOAD_KEYS`. Before the plugin starts, the relay runs its old worker: each open spec, desk and relay-config workflow of this deploy ID gets the `handoff` update, one workflow at a time, and continues as new as a plugin-temporal workflow with the same workflow ID (see [HANDOFF.md](https://github.com/spec-studio-app/plugin-temporal/blob/main/HANDOFF.md)). Then the relay stops the old worker and starts the plugin. Until the relay-config workflow moved, the old worker and the plugin never run on one task queue at the same time. Then, one time, the relay writes a closed-spec record for each spec workflow that closed in the namespace's retention. The log has the counts (`handoff_moved_all`, `handoff_closed_specs`) and each workflow that failed (`handoff_failed`, with the reason). A failure does not stop the relay: while the relay-config workflow did not move, the relay tries the move again after 30 s, then after a delay that doubles up to 10 minutes, and does not start the plugin. When the relay-config workflow moved, the plugin starts, and the relay retries the other workflows in the background with the same delays (`handoff_retry_scheduled`, `handoff_retry_done`). During a retry, the old worker runs beside the plugin for a short time: a task that goes to the wrong worker fails, and Temporal tries it again. The old worker can log a warning that it cannot run the type `SpecStudioEntity`: that is the first task of a moved workflow. Temporal tries that task again after a short delay, and plugin-temporal takes it. Because the relay moves one workflow at a time, the old worker runs longer, and Temporal's delay before it tries such a task again grows. So for some seconds, or a few minutes after a long move, a moved spec can be slow to answer or missing from a list, and a waiting message goes to the Mac at the next scan (at most 60 seconds).

The port opens before the move, and `/healthz` answers at once, so a slow move does not fail the startup probe. While the relay-config workflow did not move, each call gets the error "The relay moves its workflows to plugin-temporal. Try again in a minute." (HTTP 503 for the Mac agent, so the Mac keeps its pairing). After that, only a call for a spec or desk that did not move yet gets this error. A start with nothing to move loads no old workflow code.

The move needs CPU: at the first task of each workflow, the old worker replays its whole history, and Temporal stops a task after 10 seconds. The relay moves one workflow at a time, and the old worker runs at most two workflow tasks at a time. With a CPU limit of 250m or less and large histories, give the relay more CPU for the first start.

The relay finds the old workflows by their type (`specWorkflow`, `deskWorkflow`) and the workflow ID prefix of its deploy (`spec-<DEPLOY_ID>-`, `desk-<DEPLOY_ID>-`), and checks each one with describe: visibility can show a closed run as running, or miss an open one (since 0.8.3). A workflow on the retry list whose latest run closed leaves the list (log event `handoff_closed`), and its calls go to the plugin.

**A workflow that cannot move.** When a workflow task of an old workflow times out again and again (a large history and too little CPU), Temporal keeps its task in a failed state and refuses every update, so the `handoff` update never reaches it. The `handoff_failed` line then has `stuck: true`, the problems that Temporal reports (`problems`) and the task's `attempt`. `replayTimedOut: true` means that Temporal reports a timeout for the last failed task (`problems` has `category=WorkflowTaskTimedOut`): the old worker's replay did not end in the task timeout. Another worker can also fail the task (for example the plugin's, during a retry). In both cases the relay sends the update again for 15 seconds, and the next retry tries again. Each call for that spec or desk gets the "moving" error. To move it, give the relay more CPU and restart it. If that is not possible, and the line says `stuck: true` and `replayTimedOut: true` at each retry, rebuild it:

1. Check that it holds no waiting message: the search attributes `PendingForMac` and `PendingForCoordinator` of the workflow are `false` (`temporal workflow describe -w <workflowId>`). A terminate loses the messages that wait, and the desk's or spec's message history.
2. Terminate it: `temporal workflow terminate -w <workflowId> --reason "rebuild in plugin-temporal"`.
3. At its next retry (at most 10 minutes), the relay logs `handoff_closed` for it and serves it again. The Mac's next benches frame rebuilds a bench. For a spec, check on the Mac that its lines sync again (`waitingLines` 0 in `relay-status.json`).

The log lines `sync_failed`, `bench_sync_failed` and `benches_failed` have the spec or the benches (`repoKey`, `slug`, `benches`) and the reason (`reason`, with the plugin's text). The Mac's benches error names only the benches that did not save. One spec or bench that cannot save does not stop the others.

With Helm, upgrade the chart together with the image: the 0.8.0 chart has a startup probe of up to 5 minutes for the first start. A relay 0.3 Compose `dev` profile is a test setup. Since 0.4, its dev Temporal keeps its data in another volume, so the upgrade starts with no data: set `TEMPORAL_ADDRESS=temporal:7233` in `.env`, then pair the Mac again and sign in to the connector again.

To go back to an older relay after the move: from plugin-json, stop the relay, copy the files from the backup folder to the data folder, and remove `layout.json` and `state/`. From plugin-temporal, the open workflows are plugin workflows now, and an older relay cannot run them: stay on this version and correct forward.

## Step 3: Make the bucket (optional)

Attachments go to a private bucket, never into the store. Without a bucket, the relay works, but messages cannot have attachments.

For Cloudflare R2:

1. Make a bucket, for example `spec-studio-relay`. Do not make it public.
2. Make an R2 API token with "Object Read & Write" on that bucket.
3. Set `BUCKET_ENDPOINT=https://<account id>.r2.cloudflarestorage.com`, `BUCKET_NAME`, `BUCKET_ACCESS_KEY` and `BUCKET_SECRET_KEY`.

Any S3-compatible service works (AWS S3, MinIO). Set `BUCKET_REGION` when the service needs a real region. The documents of a spec are under `<DEPLOY_ID>/<repoKey>/<slug>/_docs/`. The relay deletes the attachments and the documents of a spec when the spec is merged or dropped. The attachments of a desk are under `<DEPLOY_ID>/<repoKey>/_desk/`. The relay does not delete them, because a desk does not end. To remove old desk files, add a lifecycle rule for that prefix to the bucket.

## Step 4: Run the relay

There are three ways. Each release publishes the image `ghcr.io/spec-studio-app/relay:<version>` (linux/amd64 and linux/arm64, signed with cosign) and the chart `oci://ghcr.io/spec-studio-app/charts/relay`.

### Docker Compose

Put the settings in a `.env` file next to `compose.yaml`. Put the password hash in single quotes, because it has `$` characters:

```sh
PUBLIC_URL=https://relay.example.com
OWNER_PASSWORD_HASH='$2b$12$...'
BUCKET_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
BUCKET_NAME=spec-studio-relay
BUCKET_ACCESS_KEY=...
BUCKET_SECRET_KEY=...
```

Then run:

```sh
docker compose up
```

The relay uses plugin-json, with its data in the Docker volume `relay-data`.

With your own Temporal, also set `TEMPORAL_ADDRESS`, `PAYLOAD_KEYS` and the other Temporal settings in `.env`. To try plugin-temporal with a local Temporal dev server (data in a Docker volume, Web UI on port 8233 of this machine only, because it has no sign-in), set `TEMPORAL_ADDRESS=temporal:7233` and `PAYLOAD_KEYS` in `.env`, then run:

```sh
docker compose --profile dev up
```

Put an HTTPS proxy (Caddy, Traefik, Cloudflare Tunnel) in front of port 8760.

### Helm

With plugin-json (the default), the chart makes a PersistentVolumeClaim (`persistence.size`, default 1Gi) and keeps it when the release is removed:

```sh
helm install relay oci://ghcr.io/spec-studio-app/charts/relay --version <version> \
  --set publicUrl=https://relay.example.com \
  --set bucket.endpoint=https://<account id>.r2.cloudflarestorage.com \
  --set bucket.name=spec-studio-relay \
  --set existingSecret=relay-secrets
```

Set `persistence.existingClaim` to use a claim that you made, and `persistence.storageClass` for a storage class. The chart runs one replica with the `Recreate` strategy, so an old pod and a new pod never write the files at the same time.

With plugin-temporal:

```sh
helm install relay oci://ghcr.io/spec-studio-app/charts/relay --version <version> \
  --set publicUrl=https://relay.example.com \
  --set store=temporal \
  --set temporal.address=temporal-frontend.temporal.svc:7233 \
  --set temporal.namespace=studio-relay \
  --set existingSecret=relay-secrets
```

The Secret `existingSecret` has the key `OWNER_PASSWORD_HASH`, and as needed `PAYLOAD_KEYS` (plugin-temporal), `TEMPORAL_API_KEY`, `TEMPORAL_TLS_CERT`, `TEMPORAL_TLS_KEY`, `BUCKET_ACCESS_KEY`, `BUCKET_SECRET_KEY`, `APNS_KEY`, `APNS_KEY_ID`, `APNS_TEAM_ID` and `PLUGIN_TOKEN` (a plugin sidecar, or a plugin service with a token). Or leave `existingSecret` empty and set `secrets.*` in your values: the chart then makes the Secret. Set `ingress.enabled=true` and `ingress.host` for an Ingress. See `chart/relay/values.yaml` for all values. When `store` is empty, the chart uses the relay's rule: `temporal` when `temporal.address` is set, else `json`.

### Docker

```sh
docker run -d --name relay -p 8760:8760 -v relay-data:/data --env-file relay.env ghcr.io/spec-studio-app/relay:<version>
```

## Step 5: Pair the Mac

On its first start, the relay prints a pairing code in its log:

```
Pairing code: K7QM-2XRD-9VHP
It works once, for 24 hours. On the Mac, run:
  studio agent pair wss://relay.example.com/agent K7QM-2XRD-9VHP
```

Enter the relay URL and the code in Spec Studio > Settings (⌘,) > Remote Relay, or run the `studio agent pair` command. The code works once. For a new code, run `relay pair-code` where the relay runs, with the same settings (with plugin-json, on the same data folder). The relay can keep running:

```sh
docker compose exec relay relay pair-code
kubectl exec deploy/relay -- relay pair-code
```

With a plugin from `RELAY_PLUGIN` that locks its storage, the command cannot run next to the relay (see [Another plugin](#another-plugin)). Stop the relay, run the command in a new container with the same settings, and start the relay again:

```sh
docker compose stop relay
docker compose run --rm relay pair-code
docker compose start relay
```

With Helm, scale the relay to 0 replicas, run `relay pair-code` in a one-off pod with the same settings and volume, then scale it back to 1.

Pairing is the only way to get an agent secret. The relay keeps only its SHA-256. Unpair in the Settings pane, or with `studio agent unpair`.

## Step 6: Add the connector in Claude AI

In Claude AI, add a custom connector with the URL `https://relay.example.com/mcp`. Sign in with the owner password. The sign-in stays after a relay restart.

The tools:

| Tool | Mac online | Mac offline |
|---|---|---|
| `list_repos` | The Mac answers. Each repo shows its bench and its area. The optional `area` argument shows only the repos of that area. The list leaves out archived repos. The optional `archived` argument (`true`) also shows them, marked `archived`. | The repos from the last connection of the Mac, with its time, and the last state of each bench, with its time. The Mac leaves archived repos out of this list. With `archived` set to `true`, the answer also lists the archived repos from the last `archivedRepos` list of the Mac, with its time. The `area` filter needs the Mac online: the list shows all repos and says so. |
| `list_specs` | The Mac answers. Each spec shows the area of its repo and its collections (a spec can be in many). The optional `area` and `collection` arguments filter the list. The list leaves out the specs of archived repos. The optional `archived` argument (`true`) also shows them, marked `archived`. A spec with references shows them (title, link and status). | The relay's copy of each spec, with the time of its last sync, and its references. The relay has no areas and no collections, so it shows all specs and says that the `area` or `collection` filter needs the Mac online. The relay leaves out the specs of the repos in the last `archivedRepos` list of the Mac. With `archived` set to `true`, it shows them, marked `archived`. With no `archivedRepos` list (an older Spec Studio), it leaves out nothing. |
| `list_collections` | The Mac answers with each collection: its color, its description, its link and its progress (merged specs of all specs). The list leaves out archived collections. The optional `archived` argument (`true`) also shows them, marked `archived`. With an older Spec Studio, the result says: "Update Spec Studio on the Mac to list collections." | Fails at once. |
| `read_spec` | The Mac answers. The result has a References part when the spec has references. When the spec is paused, the result says "The spec is paused", with the reason and the time. | The state, the turn, the references and the last 20 events. No `spec.md` or `plan.md` text. When the spec is paused, the summary says "The spec is paused", with the reason and the time. When the repo is in the last `archivedRepos` list of the Mac, the summary says "The repo is archived." |
| `make_spec`, `start_spec` | The Mac answers. `make_spec` takes an optional `collections` (a list of collection names): the new spec goes into each. An older Spec Studio that knows only projects ignores `collections`. `make_spec` also takes an optional `references` (a list of `{link, title?, description?, status?}`): the outside sources of the new spec. An older Spec Studio ignores `references`. | Fails at once. |
| `set_reference` | The Mac answers. With no `reference`, it adds one with `link` and the optional `title`, `description` and `status`. With `reference` (a title or a link), it changes the given fields; with `remove: true`, it removes it. A merged spec keeps its references, and they can still change. With an older Spec Studio, the result says: "Update Spec Studio on the Mac to set references." | Fails at once. |
| `send_message` | The relay keeps the message and sends it to the Mac. With `chat` (an address or a title from `list_chats`) in place of the repo, the message goes to that chat. `bench` is the old name of `chat`. With a repo and no slug, the message goes to the bench of the repo (an older Spec Studio). When the spec is paused, the message stays in the inbox of the spec until the user resumes it. The answer then has `"paused": true` and a second line: `The spec is paused: <reason>`, or `The spec is paused.` when there is no reason. When the repo of the spec is in the last `archivedRepos` list of the Mac, the message still goes into the inbox, and the answer has `"archived": true` and the line `The repo is archived.` (after the paused line). | The relay keeps the message until the Mac connects. |
| `read_messages` | The messages that the sessions and the chats sent with `studio message`, and the user's own messages (`from: user`): the messages from the iPhone, and the answers in a spec's terminal that Spec Studio copied. Each spec also gets its latest status change (stage, status, note, time), its turn, and `stale` when the spec changed after the last message. With `chat`, the messages of that chat. A chat message shows the chat's address in `chat`. | The same. |
| `upload_attachment` | Stores a file for `send_message`, for a spec or a chat. With `chat`, for that chat. | The same. |
| `list_chats` | The chats that the Mac reported: each with its `title`, its address (`chat`, a `chat-<id>` key), the repos that it `touched`, its `reach` (the number of repos), `open`, its `turn` and `canMessage`. An older Spec Studio reports none, and the answer says so. | The same, from the last state that the Mac sent (`stateAt`). |
| `list_benches` | An older name of `list_chats`, for an older Spec Studio. The view, area and Workspace benches that the Mac reported (no chat): each with its name (`bench`), its `kind`, its `reach` (the number of repos), `open`, its `turn` and `canMessage`. An older Spec Studio reports none, and the answer says so. The bench of a repo is in `list_repos`. | The same, from the last state that the Mac sent (`stateAt`). |

Collections took the place of projects. The relay has no `project` argument on `list_specs` and `make_spec`, and it sends the arguments to the Mac as they are. An older Spec Studio that knows only projects does not get a `project` argument.

### Paused specs and archived repos

The user can pause a spec in Spec Studio. The Mac then sets a `paused` field in `state.json`, and the relay copies it.

- `send_message` to a paused spec keeps the message in the inbox. Spec Studio types it after the user resumes the spec.
- The answer of `send_message` has `"paused": true`. It also has the line `The spec is paused: <reason>`. A pause with no reason gives `The spec is paused.`
- A spec with no `paused` field gives the same answer as before.
- The Mac leaves archived repos out of the repo list of its hello. It sends the archived repos in their own list, `archivedRepos`, in the `benches` frame (and in the hello). Offline, `list_specs` leaves out only the specs of the repos in the last `archivedRepos` list. With no list (an older Spec Studio), it leaves out nothing.
- `list_repos`, `list_specs` and `list_collections` take the optional argument `archived`. With `archived: true`, the list also shows the archived items, marked `archived`. Offline, `list_repos` shows the last `archivedRepos` list, and the relay cannot list collections.

### Messages to a bench

The bench of a repo is the repo's own Claude session in Spec Studio, with no spec. Use it for a request that needs no spec, for example "Is CI green on main?" or "Make a spec for X".

- `send_message` with a repo and no slug sends the message to the bench of that repo. The repo is the path from `list_repos`, or the name of the repo when one bench has that name. With a slug, the message goes to the spec, as before.
- Spec Studio types the message into the bench's terminal when Claude is idle, with the same rule as for a spec. A message to a closed bench opens the bench.
- The bench answers with `studio message --reply-to <id> "<text>"`. `read_messages` with the repo and no slug gives the replies of the bench after the cursor. `read_messages` with no repo and no slug gives the unread replies of all specs and all benches. A reply from a bench shows its repo and `"bench": true`. Older relays said `desk` in place of `bench` in the results of `send_message`, `read_messages` and `list_repos`.
- `upload_attachment` with a repo and no slug stores a file for a bench message. A bench file works only for a message to that bench, and a spec file works only for that spec.

Each repo has the switch "Claude AI can message this bench" in Spec Studio, Settings, Remote Relay. It is off by default. The Mac sends the switch to the relay, and the relay refuses a message at once when the switch is off or sync is off for the repo. The text of the refusal comes from the Mac. A message to a repo that has no bench in the relay fails with a text that tells Claude AI to call `list_repos`. The Mac checks the switch again before it takes a message. When the switch turned off while the message waited, the message goes back to Claude AI as a reply with the reason.

An older Spec Studio that does not know benches sends no bench state, so the relay has no bench for its repos, and messages to a bench fail.

### Messages to a chat

A chat is a Claude session in Spec Studio with no spec. Chats replace the benches: a current Spec Studio reports chats, and no bench of a repo or view, area or Workspace bench. The Mac reports each chat in its `benches` frame (see the wire contract below), and `list_chats` lists them.

- Each chat has an address, `chat-<id>`, and a title. Many chats can have the same title, for example "New chat".
- `send_message`, `read_messages` and `upload_attachment` take `chat: "<address or title>"` in place of `repo`, with no slug. The title has no case. An address always finds one chat.
- When a title fits two chats, the tool refuses and gives each chat with its address. Give the address then. When no chat has the title or the address, the tool refuses and tells Claude AI to call `list_chats`.
- `bench` is the old name of `chat`, and it still works. When it finds nothing, the tool tells Claude AI to call `list_chats` (or `list_benches` for an older Spec Studio).
- Chats have no switch: Claude AI can message each one. The relay refuses a message when `canMessage` is false.
- The answers show `"bench":{"name":"Fix the icon","kind":"chat","chat":"chat-3f2a9c1e"}`. A reply from a chat shows `"bench": true`, its `name`, its `kind` and its address in `chat`, and the unread list of `read_messages` shows `{"name","kind","chat","cursor"}` for it. Give that address to answer the chat.
- A message to the bench of a repo whose bench a current Spec Studio no longer reports fails with "The repo is not in Spec Studio on this Mac.", and the text tells Claude AI to call `list_chats`.

### Messages to a view, area or Workspace bench (an older Spec Studio)

A view bench, an area bench and the Workspace bench are benches with no repo. The Mac reports them in its `benches` frame (see the wire contract below), and `list_benches` lists them with their names and kinds.

- `send_message`, `read_messages` and `upload_attachment` take `bench: "<name>"` in place of `repo`, with no slug. The name has no case. `"<kind> <name>"`, for example `"view workshop"`, also works.
- When the name fits two benches (an area and a view "workshop"), the tool refuses and names each one as `"<kind> <name>"`. When no bench has the name, the tool refuses and tells Claude AI to call `list_benches`.
- These benches have no switch: Claude AI can message each one. The Mac still sends `canMessage` and `reason`, and the relay refuses a message when `canMessage` is false, as for the bench of a repo.
- The answers show `"bench":{"name":"Plaza","kind":"view"}` in place of the repo. A reply from such a bench shows `"bench": true`, its `name` and its `kind`, and the unread list of `read_messages` shows `{"name","kind","cursor"}` for it.
- An older Spec Studio reports no view, area or Workspace bench, so `list_benches` lists none, and a bench name finds none.

## The iPhone app

Spec Studio for iPhone connects to the relay at `/phone`. It shows the specs and the chats of the Mac, and it sends the user's messages to them. [docs/phone-wire.md](docs/phone-wire.md) defines the wire.

- **Pair a phone.** The Mac app shows a pairing code, which works one time and for 10 minutes. The Mac app also lists the paired phones and removes one.
- **The secret of a phone** opens only the routes of the iPhone app. It opens no agent route and no MCP tool.
- **What the phone reads** changes nothing for Claude AI: `read_messages` still returns each message. Claude AI sees a message from the iPhone as a message from the user.
- **The files** come from the bucket through signed URLs. A phone gets only the files of its specs and chats.

### Notifications

The relay sends a notification when a spec or a chat needs the user, or when a session sent a message, and the user is away from the Mac. The Mac app reports if the user is there, and has the setting for the time. The iPhone shows one notification for all rows. With a Mac app from before this rule, each notification goes out after one minute. The payload has an ID, a kind and a general text, for example "A spec needs you.". It has no title and no message: the app gets them from the relay.

1. In the Apple developer account, open "Keys", and make a key with "Apple Push Notifications service (APNs)". Select the environment "Sandbox & Production".
2. Download the `.p8` file. Apple gives it only one time.
3. Set `APNS_KEY` to the text of the file, `APNS_KEY_ID` to the ID of the key, and `APNS_TEAM_ID` to the ID of the team. Then start the relay again.
4. In the settings of the iPhone app, tap "Send a test notification".

The app tells the relay which APNs environment it uses: a run from Xcode uses the development environment, and TestFlight uses the production environment. One relay works with both. With no key, the relay sends no notifications, and the app says so.

## The Temporal Web UI (plugin-temporal)

plugin-temporal encrypts its payloads with `PAYLOAD_KEYS`, with the relay's codec. The Web UI can show the payloads of the spec and desk workflows through the codec endpoints of the relay:

1. Set `UI_ORIGIN` to the origin of the Web UI, for example `https://cloud.temporal.io` or `http://localhost:8233`.
2. Open `https://relay.example.com/codec/signin` and sign in with the owner password. The sign-in lasts 12 hours.
3. In the Web UI, set the codec endpoint to `https://relay.example.com/codec` and turn on "Include cross-origin credentials".

The codec endpoints load only the data key. The payloads of the relay-config workflow (the hashes of the sign-ins and the agent secrets) stay encrypted. A relay on plugin-json has no codec endpoints (404).

## Settings

| Setting | Required | Description |
|---|---|---|
| `PUBLIC_URL` | yes | The public origin of the relay. It is the OAuth issuer. |
| `OWNER_PASSWORD_HASH` | yes | The bcrypt hash of the owner password. |
| `RELAY_STORE` | no | `json` or `temporal`. Default: `temporal` when `TEMPORAL_ADDRESS` is set, else `json`. |
| `RELAY_DATA_DIR` | no | The data folder of plugin-json, and of plugin-temporal's blobs when no bucket is set. Default `/data`. |
| `RELAY_PLUGIN_DIR` | no | The folder of the bundled plugins. Default `/usr/local/lib/relay/plugins`. |
| `RELAY_PLUGIN` | no | A backend plugin command, with its arguments. See [Another plugin](#another-plugin). Not with `RELAY_STORE` or `RELAY_PLUGIN_URL`. |
| `RELAY_PLUGIN_URL` | no | The URL of a backend plugin sidecar, for example `http://plugin:7070/rpc`. Not with `RELAY_STORE` or `RELAY_PLUGIN`. |
| `RELAY_PLUGIN_TOKEN` | no | The token of the plugin sidecar. |
| `RELAY_PLUGIN_<NAME>` | no | The plugin setting `<name>` (in lowercase). |
| `PAYLOAD_KEYS` | Temporal | The payload keys of plugin-temporal and the codec, from `relay keys`. See below. |
| `TEMPORAL_ADDRESS` | Temporal | `host:port` of Temporal. |
| `TEMPORAL_NAMESPACE` | no | The namespace. Default `default`. |
| `TEMPORAL_AUTH` | no | `plain`, `tls`, `mtls` or `api-key`. Default: from the other Temporal settings, else `plain`. |
| `TEMPORAL_API_KEY` | no | The API key (Temporal Cloud). |
| `TEMPORAL_TLS_CERT`, `TEMPORAL_TLS_KEY` | no | The client certificate and key for mTLS: PEM text, or the path of a PEM file. |
| `DEPLOY_ID` | no | The name of this deploy. Default `default`. Two relays on one namespace need two names. |
| `TASK_QUEUE` | no | The task queue of plugin-temporal's workflows. Default `relay-<DEPLOY_ID>`. The relay config uses `<TASK_QUEUE>-config`. |
| `BUCKET_ENDPOINT`, `BUCKET_NAME`, `BUCKET_ACCESS_KEY`, `BUCKET_SECRET_KEY` | no | The attachment bucket. Set all four, or none. |
| `BUCKET_REGION` | no | The bucket region. Default `auto` (R2). |
| `APNS_KEY`, `APNS_KEY_ID`, `APNS_TEAM_ID` | no | The key for the notifications of the iPhone app: the text of the `.p8` file (`\n` is permitted for a line break), its key ID, and the ID of the Apple developer team. Set all three, or none. |
| `APNS_TOPIC` | no | The bundle ID of the iPhone app. Default `io.loomis.specstudio`. |
| `ATTACHMENT_MAX_BYTES` | no | The largest attachment. Default 10485760 (10 MB). |
| `UI_ORIGIN` | no | The origin of the Temporal Web UI for the codec endpoints (plugin-temporal). |
| `EXTRA_REDIRECT_URIS` | no | Comma-separated OAuth redirect URIs, besides the claude.ai and claude.com callbacks and loopback addresses. |
| `PORT` | no | The HTTP port. Default 8760. |
| `CALL_TIMEOUT_MS` | no | How long a tool call waits for the Mac. Default 90000. |

The settings marked "Temporal" are required only with plugin-temporal; plugin-json ignores the Temporal settings. A setting that is missing or not valid stops the start. The message names the setting and never shows its value.

### PAYLOAD_KEYS

A comma-separated list of `<scope>:<key id>:<base64 key>`. The scope is `data` (the spec and desk workflows) or `config` (the relay-config workflow). Each key is 32 random bytes. The first key of each scope encrypts. All keys of a scope decrypt, so you can change a key: put the new key first and keep the old key after it.

```
PAYLOAD_KEYS=data:data-2:<new>,data:data-1:<old>,config:config-1:<key>
```

## What the relay keeps

Each plugin keeps the same data. The relay applies the same rules on each plugin (the conformance tests run each rule on plugin-json and on a test plugin):

- For each spec: the last state of the spec, the turn, the last 20 activity events, the messages that wait for the Mac and the messages for Claude AI. `repoKey` is the first 12 hex characters of the SHA-256 of the home repo path. When the spec is merged or dropped and no message waits (a message from the iPhone that only Claude AI did not read does not count), it stays for one more hour after its last update (so the attachment links in a read stay valid and late updates still apply). Then the relay removes the spec's attachments and its data; while it does that, it refuses new updates with a clear error. A sync frame that comes after that gets `synced` and starts nothing, except a first sync (`"first":true`, or a frame that starts at line 1): that is a new spec with the same slug, so it starts again. A first sync that comes while a finished spec is still kept starts it again as a new spec (the messages that waited for the Mac go back to Claude AI as errors) when the spec was dropped or the frame's state has another `createdAt`; the same merged spec sent again does not reset. For a spec that is not finished, a state with another `createdAt` also sends the waiting messages back, and the thread of the iPhone app starts again. While the relay removes the data, a first sync gets `synced` with an error, so the agent sends it again. A merged spec in its grace period still takes new states; a dropped one does not.
- For each bench: the last state that the Mac sent (open or closed, the turn, whether Claude AI can message it, the reason when it cannot, and the relay's time of that state), the messages that wait for the Mac and the messages for Claude AI. A bench has no spec state and no activity events. Its record stays as long as the relay.
- For the deploy: the hashes of the agent secrets, of the pairing code and of the OAuth tokens, the OAuth clients, and the repos from the last connection of the Mac.

A restart loses no message and no sign-in.

For the iPhone app, the relay also keeps:

- each paired phone: its name, the hash of its secret, its device token, its settings, its muted threads, what it read, and its newest 50 notifications;
- a thread for each open spec and each chat: the newest 200 messages, and at most 1 MB. The thread of a dropped or merged spec goes with the data of the spec. When the folder of a dropped spec comes back before that, the thread is there again;
- the list of the documents of each open spec: the path, the size, the hash and the time of each. The files are in the bucket, in the newest version only. The list and the files go with the data of the spec. With no bucket, the relay takes no documents;
- the areas of the Mac (for the colors), the time of the Mac's last contact, and which notifications went out.

### The documents in the plugin

The relay writes the documents and streams that the protocol names (section 14 of `PROTOCOL.md`): `specs/<repoKey>:<slug>`, `closed-specs/<repoKey>:<slug>`, `benches/<repoKey>`, `relay/config`, the documents of the iPhone app (`phones/<id>`, `threads/<thread>`, `documents/<thread>` and `phone-relay/<name>`), and the streams `spec:<repoKey>:<slug>` and `bench:<repoKey>` when the plugin gives events. The relay also reads the old collection `desks/<repoKey>` (the old name of `benches`) and never writes it. A bench that has only an old document starts from it, and its next change writes the new document in `benches`; the old document stays. When the Mac uses the same store, the stream of a spec also holds the Mac's `activity` events. The relay removes a spec's stream with the spec only when the stream holds only its own events (`sync` and `message`); otherwise the stream stays, as the Mac's history. Each change is a read, the rule, and a write with the read version; when another process wrote first, the relay reads again (at most 5 times). The grace period of a finished spec is a timer in the relay, and the time of the last call is in the spec's document, so a restart keeps it. `relay pair-code` works next to a running relay on a sidecar. A plugin that `RELAY_PLUGIN` starts can lock its storage: then stop the relay, run `relay pair-code` with the same settings, and start the relay again.

### With plugin-temporal

plugin-temporal keeps one workflow for each spec (`spec-<deployId>-<repoKey>-<slug>`), one for each desk (`desk-<deployId>-<repoKey>`) and one for the relay config (`relay-config-<deployId>`). `DEPLOY_ID` is part of each ID, so two relays on one namespace never share a workflow. Each write is one workflow update, so the history of a spec is its full record. See the [plugin-temporal README](https://github.com/spec-studio-app/plugin-temporal) for the retention and the export of closed runs.

## The relay command

```
relay [serve]     Run the relay.
relay pair-code   Make a new pairing code. The old code stops working. Use the same
                  settings as the relay. The relay can keep running, except with a
                  RELAY_PLUGIN plugin that locks its storage.
relay keys        Print a new PAYLOAD_KEYS value (plugin-temporal).
relay password-hash
                  Read the owner password on stdin and print its bcrypt hash.
```

## Development

```sh
npm ci
npm test
```

`npm test` first gets the bundled plugins for this computer into `.plugins/` (`scripts/fetch-plugins.sh`), when `RELAY_PLUGIN_DIR` is not set. A `ref=` pin in `plugins.pin` needs Go and git.

The rules of a spec, of a bench and of the deploy's data are in `src/rules/specRules.ts`, `src/rules/benchRules.ts` and `src/rules/configRules.ts`, and the rules of the two inboxes that a spec and a bench share are in `src/rules/inboxRules.ts`. The plugin store (`src/store/plugin/`) calls them, and `src/store/plugin/layout.ts` gives the documents. The behavior tests run on the bundled plugin-json. `test/conformance.ts` runs the same scenarios on plugin-json and on the memory plugin of [plugin-sdk](https://github.com/spec-studio-app/plugin-sdk) (set `RELAY_TEST_PLUGIN` to a built memory plugin, or `PLUGIN_SDK_DIR` to a plugin-sdk checkout).

`src/handoff/` holds the old relay workflows, only for the one-time move to plugin-temporal. `test/replay.test.ts` replays workflow histories of relay 0.3 with them, `test/handoff.test.ts` runs the move end to end, and `test/legacyJson.test.ts` runs the JSON import on `test/fixtures/json-0.6/` (made by relay 0.6's own code, see `test/fixtures/make-json-0.6.mjs`). A later release removes `src/handoff/`.

The Temporal tests run a Temporal dev server. They use the `temporal` CLI when `TEMPORAL_CLI` names it or when it is at `/opt/homebrew/bin/temporal`. Else the Temporal SDK downloads the dev server once.

The wire contract between the relay and the Spec Studio agent (version 3) is in the Spec Studio repo, in `specs/studio-relay/wire.md`. Relay 0.3.0 and later speak version 3 only: they need Spec Studio v0.1.1 or later. When the agent connects, its hello gives its app version (`agentVersion`) and the wire versions that it speaks (`wires`; a hello with no list counts as `[version]`). The relay answers with a `welcome` that has the highest common wire version, the relay version and the relay's own `wires`. With no common version, the relay sends `{"type":"incompatible","tooOld":"app"|"relay","relayVersion":"...","wires":[3],"minAppVersion":"0.1.1","text":"..."}` and closes the connection with close code 4002 after 60 seconds (an app older than v0.1.1 ignores the frame and connects again 1 second after a close, so the wait limits its tries; until the close its tool calls still work). The close reason names the version that the side needs. The relay keeps the last hello in memory, and while it failed, each MCP tool result starts with a notice that names both versions and the time of the last sync. A frame that the relay refuses always gets an answer: a `sync` frame gets `synced` with an `error`, and another frame gets `{"type":"error","frame":"<type>","text":"<reason>"}`. The relay logs each refusal as `agent_frame_refused`. The agent sends the new activity lines of a spec from one drain in one `sync` frame (`"lines":[{"line":<n>,"event":{...}},...]`), with the state and the turn only when they changed; the store applies the frame as one update and answers `synced` with the last line. A spec with no cursor on the Mac gets a short first sync (`"first":true`): its last 20 lines and its earlier messages. The agent sends `{"type":"gone","spec":{"repoKey":"<repoKey>","slug":"<slug>"}}` when a spec that it synced no longer exists on the Mac. The relay marks the spec dropped (list_specs shows it only with `all`, send_message refuses it, and the messages that waited for the Mac go back to Claude AI as errors), ends it like a merged spec, and answers `{"type":"gone-ok","spec":{"repoKey":"<repoKey>","slug":"<slug>"}}`, so the agent can drop its cursor. A `gone-ok` with an `error` field means: send `gone` again later. The agent sends `{"type":"state","spec":{"repoKey":"<repoKey>","slug":"<slug>"},"state":{...},"turn":{"turn":"...","needsYou":true}|null}` when the state (`studio show --json`) or the turn of a spec changes with no new activity line. The relay replaces the mirror's state and turn, after the earlier `sync` frames of that spec. It keeps the line cursor and the events, sets the time of the copy (`syncedAt`) to the time of the frame, and ignores the frame for a spec that the store does not have or a dropped one. There is no answer frame. When the store fails, the relay keeps the newest state frame of the spec and tries it again every 30 seconds, until it applies, a newer `state` frame or a `sync` frame with a state comes for the spec, or the agent disconnects. After the welcome, and then every 60 seconds while the agent is connected, the relay looks for messages that wait for the Mac and sends each one once per connection.

The benches are an addition to version 3. A bench is the session of a repo with no spec. Its old name was desk. Each side turns the benches on only when the other side says that it knows them, so an older app or an older relay sees no new frame:

- The relay's `welcome` has `"benches": true` when the relay has a bench store.
- The agent sends `{"type":"benches","benches":[{"repoKey","repo","open","turn","canMessage","reason"}]}` after the welcome and when a value changes. The relay saves each bench with its own time (`stateAt`), but not a bench whose values are the same and whose saved time is less than 10 minutes old. It marks the connection as one that takes bench messages. Then it pushes every bench message that waits for the Mac. There is no answer frame. A frame that is not valid, or one that the store cannot save, gets `{"type":"error","frame":"benches","text":"..."}`.
- The relay sends `{"type":"bench-message","bench":{"repoKey","repo"},"seq":<n>,"message":{...}}` only to a connection that sent a benches frame. The message has `bench` in place of `spec`, and no stage. It goes again after each benches frame, and on the scan every 60 seconds, until the agent answers.
- The agent answers `{"type":"bench-delivered","bench":{...},"seq":<n>}` when the message is on disk. With an `error` field, the relay removes the message and gives Claude AI a reply from the session with the text "The Mac did not take the message: <error>".
- The agent sends the bench's replies in `{"type":"bench-sync","bench":{...},"lines":[{"line":<n>,"event":{...}}]}`. Each `message` event becomes a message for Claude AI; an ID that the bench has already is skipped. The relay answers `{"type":"bench-synced","bench":{...},"line":<n>}`, with an `error` field when the agent must send the lines again later.
- `upload-url` takes `"bench":{...}` in place of `"spec"`. The object key is in the bench's own prefix (the segment `_desk` stays, so old files keep their keys).

The old `desk-*` frames of an older agent are removed: `desks`, `desk-message`, `desk-delivered`, `desk-sync`, `desk-synced`, `upload-url` with `"desk"`, and the `"desks": true` flag of the welcome. The relay answers each of these frames with an `error` frame (logged as `agent_frame_refused`), and `upload-url` with `"desk"` gets `ok: false`. An agent that sends only these frames gets no bench message.

The app merges and ships first, and this relay deploys only after the app update is out: an app that knows only the `desk-*` frames gets no bench message from this relay. An app that sees `"benches": true` in the welcome sends the bench frames.

Scope benches are an addition to version 3 (`specs/view-benches` in the Spec Studio repo). A view bench, an area bench and the Workspace bench are benches with no repo:

- The relay's `welcome` also has `"scopeBenches": true` when the relay has a bench store. The app sends scope entries only to such a relay. (`"benches": true` cannot say it: relay 0.9.0 already sends it and refuses a scope entry.)
- A scope entry in the `benches` frame is `{"repoKey":"<scope key>","name":"Plaza","kind":"view"|"area"|"workspace","reach":<n>,"open":<bool>,"turn":{...}|null,"canMessage":<bool>,"reason":<text>|null}`, with no `repo`. The scope key is `view-<id>`, `area-<id>` (the ID is 1 to 64 letters, digits and hyphens) or `workspace`, and `kind` must be the kind of the key. The name is 1 to 200 characters, and `reach` is the number of repos in the bench's reach (an integer of 0 or more). A frame with a scope entry that breaks a rule is not valid. A repo entry stays as it is.
- The other bench frames (`bench-message`, `bench-delivered`, `bench-sync`, `bench-synced` and `upload-url`) carry `{"repoKey":"<scope key>"}` with no `repo` for a scope bench.
- A scope bench that a newer `benches` frame leaves out gets the reason "The bench is not in Spec Studio on this Mac.". An older app sends no scope entries, so the relay then has no scope bench that takes messages.

Chats are an addition to version 3 (`specs/chats-replace-benches` in the Spec Studio repo). A chat replaces the benches, and the wire version stays 3:

- The relay's `welcome` also has `"chats": true` when the relay has a bench store. An app that sees it sends chat entries.
- A chat entry in the `benches` frame is `{"repoKey":"chat-<id>","name":"<title>","kind":"chat","reach":<count>,"touched":["<repo>",...]?,"open":<bool>,"turn":{...}|null,"canMessage":<bool>,"reason":<text>|null}`, with no `repo`. A chat key is a scope key, like `view-<id>`, and `kind` must be `chat`. `reach` is the number of repos in reach, as for the other kinds; the relay also accepts a list of repos and keeps its length. `touched` is optional: the repos that the chat touched. A bad `touched` list is dropped, not refused.
- The other bench frames carry `{"repoKey":"chat-<id>"}` with no `repo` for a chat, as for a scope bench. Entries of the older kinds still parse.

Archived repos are an addition to version 3 (`specs/pause-and-archive` in the Spec Studio repo). The `benches` frame, and also the hello, can have the field `"archivedRepos":["<repo path>",...]`: the paths of the repos that the user archived in Spec Studio. Send the full list in each `benches` frame, also when it is empty (`[]`), so that an unarchive reaches the relay. The relay keeps the newest list with its time, in the relay config of the store (the document `relay/config`). A frame with no `archivedRepos` field keeps the last list. A list that is not an array of up to 1000 non-empty strings is ignored and logged as `agent_bad_archived_repos`. With no list (an older app), the relay counts no repo as archived.

The shared store is an addition to version 3 (contract 4 of `specs/plugins-are-the-backend` in the Spec Studio repo). It has two optional fields:

- The relay's `welcome` has `"store":{"plugin":"<name>","storeId":"<id>"}` when the relay uses a store plugin that gave a `storeId` in its handshake. The relay offers protocol 1.0 and 1.1; a plugin gives a `storeId` only when the handshake chose 1.1. A relay on a plugin with no `storeId` sends no `store`.
- When the app's store has the same `storeId`, the agent sends `{"type":"sync","spec":{...},"linesInStore":true,"first":true?,"turn":{...}|null?,"toLine":<n>?,"attachments":[{"line":<n>,"attachments":[...]}]?}`, with no `lines` and no `state`. The relay reads the Mac's state from the document `app-specs/<repoKey>:<slug>` and the events of type `activity` from the stream `spec:<repoKey>:<slug>` after its cursor (`app` in the spec's `specs` document). The n-th `activity` event of the stream is line n. The relay applies them with the rule of a `sync` frame and keeps the new cursor in the same write. It does not append them to the stream again, and a sync with nothing new changes nothing. A `first` sync reads the stream from its start and takes the short first-sync lines (the last 20, each earlier `message`, and the newest earlier status change when the 20 have none); the lines that the relay has already are skipped. The relay reads no line after `toLine` (the archive cut of an archived repo, or the line before a message whose files wait). From an app with no `toLine`, a spec of a repo in the archived list gets no line logged after that list's time. A line that is not a JSON object counts for the line number and is not mirrored. `attachments` gives, for a `message` line, its files as the Mac uploaded them (`objectKey`, or `error`); a file with neither gets an `error`, and no Mac-local `path` goes into the mirror. When the kept cursor no longer fits the stream (the plugin refuses it, or the Mac's state has another `createdAt` than the mirror), the relay reads from the stream's start as a first sync. The relay answers `{"type":"synced","spec":{...},"linesInStore":true,"line":<last line>}`, with an `error` field when it did not apply them. A relay with no `store` in its welcome, or a frame with `lines` or `state`, gets that answer with an `error`. The frames for messages, acks and benches do not change.
