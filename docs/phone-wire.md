# The wire of the iPhone app

The contract between the relay, the Mac's agent and the iPhone app. The files in `test/fixtures/phone/` are one example of each frame. The Swift tests of the app use a copy of the same files.

All times are ISO 8601 in UTC. All frames are JSON objects with a `type`. A receiver ignores a field that it does not know. The relay answers a frame type that it does not know with `error`, and keeps the connection.

## Names

- `thread`: the key of a spec or a chat, one string. A spec: `spec:<repoKey>:<slug>`. A chat: `chat:<benchKey>`, where `<benchKey>` is the relay's key of the bench (`chat-<id>`).
- `phoneId`: the relay's ID of a paired phone (a UUID).
- `code`: a phone pairing code, `XXXX-XXXX-XXXX`, as in `src/pairing.ts`. It works once, for 10 minutes. It is not the code that pairs a Mac.
- The QR code holds `io.loomis.specstudio://pair?relay=<URL-encoded relay URL>&code=<code>`.

## HTTP, the Mac (Authorization: Bearer <agent secret>)

| Call | Answer |
|---|---|
| `POST /agent/phones/code` | 200 `{ "code", "expiresAt", "relay" }`. A new code stops the old one. |
| `GET /agent/phones` | 200 `{ "phones": [{ "id", "name", "pairedAt", "lastSeenAt": time or null, "connected": bool }] }` |
| `DELETE /agent/phones/:id` | 204. 404 when there is no such phone. The relay closes the phone's sockets with 4001 and sends it no more pushes. |

A relay before 0.11.0 answers 404 to `POST /agent/phones/code`. The Mac then says that the relay needs an update.

## HTTP, the phone

| Call | Answer |
|---|---|
| `POST /phone/pair` `{ "code", "name" }` (no secret) | 200 `{ "secret", "phoneId", "relayVersion" }`. 403 for a wrong, used or old code. 429 after too many wrong codes. |
| `POST /phone/unpair` | 204. The phone removes itself. |
| `GET /phone/summary` | 200 `{ "at", "needsYou": <count>, "top": <row> or null, "mac": <mac> }`. For the widget. |
| `GET /phone/notice/:id` | 200 `{ "thread", "kind", "title", "body" }`. `thread` is null for the test notification and for a notification with two rows or more. 404 when the notice is gone or belongs to another phone. |

The phone sends `Authorization: Bearer <phone secret>`. 401 means that the phone is not paired any more: the app deletes its data. 503 means that the store is not available: the app keeps its data and tries again.

## WebSocket `/phone` (Authorization: Bearer <phone secret>)

A wrong secret gets HTTP 401 at the upgrade. Close codes: 4001 `unpaired`, 4002 `incompatible`, 1013 the store is not available for a `hello` or a `send`: the app connects again and sends again each message that has no answer. The relay pings; the app answers the ping.

### Phone to relay

- `hello` `{ wires: [1], appVersion, name, features?: ["actions"] }`. It must be the first frame. `actions`: the app knows the actions of a row and the groups `paused` and `archived`. The relay sends them only to such an app.
- `open` `{ thread }`: the thread is on the screen. The relay answers with `thread`, then sends each new or changed message. One open thread for each socket.
- `close` `{ thread }`: the thread left the screen.
- `read` `{ thread, upTo }`: the thread's seq that the user saw, or 0 for a thread with no message. It moves only this phone's cursor, and never back.
- `send` `{ id, thread, text, answers?, attachments?: [{ objectKey, filename, contentType, size, sha256 }] }`. `id` is a UUID that the phone makes. The same `id` two times gives one message.
- `action` `{ id, thread, action, note?, confirmed?: true }`: do an action of the row. `id` is a text of the phone, of 100 characters or fewer. `note` is the reason of a `pause`, of 2000 characters or fewer. `confirmed: true`: the user said yes to a `nap` of a session that works. The relay calls the Mac and keeps nothing, so an action never runs later.
- `upload` `{ id, thread, filename, contentType, size, sha256 }`: ask for a signed PUT URL.
- `download` `{ id, objectKey }`: ask for a signed GET URL.
- `mute` `{ thread, on }`.
- `settings` `{ needsYou, messages }`: the two kinds of notification.
- `push-token` `{ token, environment: "development" | "production" }`. `token: null` removes it.
- `push-test` `{ id }`.

### Relay to phone

- `welcome` `{ version: 1, wires: [1], relayVersion, phoneId, pushes: bool, attachments: bool, attachmentMaxBytes, documents: bool, settings, mutes: [thread], noticeId? }`. `documents: true`: the relay knows the documents of a spec. A relay before 0.14.0 has no such field. `attachments: false`: the relay has no bucket, so it has no message files and no documents. `noticeId` is the notice that the phone shows now, or null for none. The app removes each older notification with another ID, but not the test notification. A relay before 0.12.0 does not send it: the app then removes nothing.
- `incompatible` `{ tooOld: "app" | "relay", wires, relayVersion, text }`, then close 4002.
- `inbox` `{ at, mac, rows: [<row>] }`: after the welcome. The full list.
- `row` `{ row }`: a new or changed row. `row-gone` `{ thread, shipped: bool }`.
- `mac` `{ mac }`: `{ online: bool, lastSeenAt: time or null }`.
- `thread` `{ thread, messages: [<message>], question: <question> or null, wait: "question" | "permission" | null, shipped: bool }`: the full thread. The relay can send it again while the thread is open: when a late message changes the order, or when the spec was made again with the same slug. The app then replaces all messages of the thread.
- `message` `{ thread, message }`: a new message, or a new `delivery` of a known one (same `id`).
- `details` `{ thread, prs: [<pr>], references: [<reference>] }`: after each `thread`, and at each change while the thread is open. A chat has two empty lists.
- `documents` `{ thread, documents: [<document>] }`: after `details` for a spec, and at each change while the thread is open. The full list, in the order of the Mac. It is empty for a spec with no documents. A chat gets no such frame.
- `question` `{ thread, wait, question }`: the wait of the open thread changed.
- `sent` `{ id, message }`: the answer to `send`. `not-sent` `{ id, text }`: the relay refused it for good (the spec shipped, the text is too long, an attachment is not there).
- `action-result` `{ id, ok, code?, text? }`: the answer to `action`. With `ok: false`, `code` is `offline` (the Mac is offline, nothing happened), `works` (a `nap` with no `confirmed`, and Claude works: ask the user), `no-answer` (no answer in 25 seconds, or the connection to the Mac dropped: look at the row again) or `refused` (`text` has the reason). `ok: true` also comes when the row was in that state already. The changed row comes as `row`, before or after the answer.
- `upload-url` `{ id, ok, url?, objectKey?, headers?, text? }`, `download-url` `{ id, ok, url?, text? }`.
- `push-tested` `{ id, ok, text? }`.
- `unpaired` `{}`, then close 4001.
- `error` `{ frame, text }`.

### Row

`{ thread, kind: "spec" | "chat", slug: string or null, title, group: "needsYou" | "working" | "idle" | "napping" | "paused" | "archived", repos: [{ name, color: <area color> or null }], stage: string or null, status: string or null, note: string or null, line, since: time or null, unread, critter, actions?: [string] }`

- `line` is the status text for the row. `critter` is the name that decides the critter, as on the Mac: the slug of a spec, and the `<benchKey>` of a chat.
- `color` is one of `blue purple green orange red yellow brown graphite`, or null with no area.
- The inbox has no spec that is shipped or in an archived repo.
- A paused spec has the group `paused`, and an archived chat has the group `archived`. Only an app with the feature `actions` gets these rows, and only from a Mac app that sends `actions` in its turns. They never count in the summary, and they send no notification.
- `actions`: what the user can do with the row now, as the Mac says: `nap`, `pause`, `archive`, `resume`, `unarchive`. The app leaves out an action that it does not know. The field is missing for an app with no feature `actions`, and when the Mac app is older: the row then has no actions.
- `unread` counts the messages of the session above this phone's cursor.

The group comes from the turn: `needsYou: true` gives `needsYou`. Else `working` and `starting` give `working`, `asleep` gives `napping`, and each other turn gives `idle`. Order in `needsYou`: the oldest `since` first. In the other groups: the newest first.

### Message

`{ id, seq, from: "session" | "user" | "claude-ai", via: "iphone" | "mac" | null, text, replyTo?, attachments?: [{ objectKey?, filename, contentType, size, sha256, error? }], at, delivery: "waiting" | "delivered" | "failed" | null, reason? }`

- `seq` is the thread's own number. It is not the number of an inbox of the spec.
- `delivery` is for a message to the Mac. `reason` is the Mac's reason of a `failed` one.

### Question

`{ id, questions: [{ header, question, multiSelect, options: [{ label, description }] }] }`

### PR

`{ repo, number, url, state: "open" | "closed" | "merged", draft: bool, checks: "pending" | "passing" | "failing" | null, review: string or null, problem: bool }`

- `repo` is the name of the repo. `prs` is in merge order.
- `url` is empty when the Mac did not read the PR yet.
- `review` is GitHub's decision: `APPROVED`, `CHANGES_REQUESTED` or `REVIEW_REQUIRED`.
- `problem`: the last read of the PR failed on the Mac. The other fields have the last known state.

### Reference

`{ title, link, status: string or null, description: string or null }`

`title` always has a text: for a reference with no title, the host and the last part of the link, as on the Mac.

### Document

`{ path, contentType, size, sha256, modifiedAt, objectKey?, error?: "too-large" }`

- `path` is relative to the documents folder of the spec, for example `design/scene-1.png`.
- A document has an `objectKey` or an `error`. The phone gets the file with `download`. `too-large`: the file is above `attachmentMaxBytes`, so the relay does not have it.
- Two documents with the same bytes can have the same `objectKey`.
- The relay has only the newest version. An `objectKey` of an older list stops working.

## The Mac's agent (wire version 3, additions)

The welcome has `"phones": true`. Only then the agent sends these:

- In each `turn` (of `sync`, `state` and the bench reports): `wait: "question" | "permission"`, `question: <question>`, and `since: <time>`. Each one is missing when it does not hold.
- The frame `areas` `{ areas: [{ name, color, repos: [path] }] }`: after the welcome, and at each change.

### The presence of the user

The welcome has `"presence": true` on a relay from 0.12.0. Only then the agent sends these. The relay answers neither, or sends an `error`:

- `presence` `{ idleMs, locked, asleep, awayAfterMs }`: after the welcome, at each change of the last three, at the first input after a pause, and at least every 30 seconds. `idleMs` is the time since the last input of the user. `awayAfterMs` is the setting of the Mac app; the relay takes 1 to 60 minutes. The frame has no key, no app and no window title.
- `seen` `{ spec: { repoKey, slug } | bench: { repoKey }, at }`: the user looked at the row in the Mac app, with input. `at` is a time of the Mac's clock. The relay compares it with the `since` of the turn and the time of the message, which are of the same clock.

The welcome also has `"phoneActions": true` (relay 0.13.0). Only then the agent sends these:

- In each `turn`: `actions: [string]`, the actions of the row now.
- In a chat entry of the bench reports: `archived: true` for an archived chat.

An action comes to the agent as `{"type":"call","id","tool":"row_action","arguments":{"action","spec":<spec address> or "chat":"<benchKey>","note"?,"confirmed"?}}`. The agent answers `{"type":"result","id","ok","text","code"?}`, with `code: "works"` when the user must confirm the Nap, and `code: "no-answer"` when the app did not answer the agent. `row_action` is not a tool of the MCP server.

### The documents of a spec

The welcome has `"documents": true` when the relay has a phone store and a bucket. Only then the agent sends these:

- `documents` `{ id, spec: { repoKey, slug }, documents: [{ path, contentType, size, sha256, modifiedAt }] }`: the full list of a spec, 200 or fewer. A `path` is relative to the documents folder. The relay refuses the whole list for a path that is absolute, has an empty part, `.`, `..`, a backslash or a control character, or comes two times. `sha256` is in lower-case hex.
- The answer is `documents-ok` `{ id, ok: true, missing: [<sha256>] }` or `{ id, ok: false, text }`. `missing` has the hashes whose bytes are not in the bucket, each one time. A file above the limit is not in it. A spec that is unknown, dropped or merged gets `ok: false`.
- `upload-url` with `"document": true` and the `sha256`, and with the file name of the path as `filename`. The object key is `<prefix of the spec>_docs/<sha256>-<filename>`. The answer is the `upload-url` of today.

The agent uploads each missing file and sends the list again. While a hash is missing, the relay keeps the old version of that path. A path that is not in the list goes. The relay removes the objects that no document uses. At the end of the spec it removes the list and all its objects. A spec that is made again with the same slug starts with no document.

### Messages

A message from a phone comes to the agent as a normal `message` or `bench-message` with `from: "coordinator"`, plus `via: "iphone"` and, for an answer, `answers: <question id>` and `answersText: <the text of that question>`. An agent that does not know these fields treats it as a message from Claude AI. Only the phone hub sets them.

## Push

A phone shows one notification at most for all rows. A row goes into it when it needs the user, or when its session sent a message that they did not see:

- at the earliest one minute after the event, and
- when the user is away: the Mac had no input for `awayAfterMs`, or it is locked or asleep, or the relay got no `presence` for 2 minutes. A Mac that never sent a `presence` counts as away.

A row leaves the notification when the user sees it on the Mac (`seen`), reads it on a phone (a `read` up to its last message; an `open` does not count, because an open thread can show its documents), answers it, or mutes it, and when the row no longer needs them.

There are three pushes for it. The first two have the same `apns-collapse-id`, so each one takes the place of the last one:

1. A new row: `{ "aps": { "alert": { "body": "A spec needs you." }, "sound": "default", "mutable-content": 1 }, "id": "<notice id>", "kind": "needs-you" | "message" | "group" }`
2. A row left: the same, with `"interruption-level": "passive"` in place of the sound.
3. The last row left: a background push, `{ "aps": { "content-available": 1 }, "id": "<notice id>", "kind": "clear" }`. The app removes the notification with this ID. iOS can hold it back or drop it: the `noticeId` of the welcome then does the same.

The payload has these keys and no others. The test notification has the kind `test` and its own `apns-collapse-id`.

The bodies: `A spec needs you.`, `A chat needs you.`, `A session sent a message.`, `Your sessions need you.`, `Your sessions sent messages.`, `This is a test.`. The extension of the app gets the text with `GET /phone/notice/:id`: for one row its title and its text, for more rows the counts ("2 specs need you, 1 new message") and the titles.
