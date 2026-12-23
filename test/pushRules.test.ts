// The pure rules of the notifications (specs/notify-when-away of the app's repo).
import { test } from "node:test";
import assert from "node:assert/strict";
import { OFFLINE_MS, awayAt, generalText, groupText, parsePresence, presenceOf, type GroupRow } from "../src/rules/pushRules.js";

const report = { idleMs: 10_000, locked: false, asleep: false, awayAfterMs: 300_000 };
const row = (thread: string, kind: GroupRow["kind"] = "needs-you") => ({ thread, kind, title: thread.toUpperCase() });

test("when the user counts as away", () => {
  const now = 1_000_000;
  assert.equal(awayAt(null), 0, "a Mac that never reported");
  assert.equal(awayAt(presenceOf({ ...report, locked: true }, now)), 0);
  assert.equal(awayAt(presenceOf({ ...report, asleep: true }, now)), 0);
  assert.equal(awayAt(presenceOf(report, now)), now + OFFLINE_MS, "the next report moves it");
  assert.equal(awayAt(presenceOf({ ...report, idleMs: 200_000 }, now)), now + 100_000);
});

test("a presence frame: its fields and its limits", () => {
  assert.deepEqual(parsePresence({ type: "presence", ...report }), report);
  assert.equal(parsePresence({ ...report, awayAfterMs: 1 })?.awayAfterMs, 60_000);
  for (const bad of [{ idleMs: "1" }, { idleMs: -1 }, { locked: 1 }, { asleep: undefined }, { awayAfterMs: NaN }]) assert.equal(parsePresence({ ...report, ...bad }), null);
});

test("the text of a group", () => {
  const title = (...rows: GroupRow[]) => groupText(rows as never).title;
  assert.deepEqual(groupText([row("spec:a"), row("spec:b"), row("spec:c", "message")]), { title: "2 specs need you, 1 new message", body: "SPEC:A, SPEC:B, SPEC:C" });
  assert.equal(title(row("spec:a"), row("spec:b"), row("chat:c")), "2 specs and 1 chat need you");
  assert.equal(title(row("spec:a"), row("chat:c")), "1 spec and 1 chat need you");
  assert.equal(title(row("chat:a"), row("spec:b", "message")), "1 chat needs you, 1 new message");
  assert.equal(title(row("spec:a", "message"), row("spec:b", "message")), "2 new messages");
  const many = groupText(Array.from({ length: 25 }, (_, i) => row(`spec:${i}`)));
  assert.equal(many.title, "25 specs need you");
  assert.ok(many.body.endsWith("SPEC:19…"));
});

test("the text that Apple sees has no title and no count", () => {
  assert.equal(generalText([row("spec:a")]), "A spec needs you.");
  assert.equal(generalText([row("chat:a")]), "A chat needs you.");
  assert.equal(generalText([row("spec:a", "message")]), "A session sent a message.");
  assert.equal(generalText([row("spec:a"), row("spec:b")]), "Your sessions need you.");
  assert.equal(generalText([row("spec:a", "message"), row("spec:b", "message")]), "Your sessions sent messages.");
});
