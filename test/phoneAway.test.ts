// The notifications follow the user's presence at the Mac, and are one group
// (specs/notify-when-away of the app's repo).
import { test } from "node:test";
import assert from "node:assert/strict";
import { AGENT_SECRET, connectAgent } from "./helpers.js";
import { bearer, fixture } from "./phoneClient.js";
import { MINUTE, REPO, key, show, silent, spec, working, world, yours, type Push, type World } from "./pushWorld.js";
import { eventually, skipWithoutBundled } from "./storeHarness.js";

const skip = skipWithoutBundled();

/** A new spec that needs the user from now. */
const need = async (w: World, slug: string) => {
  await w.h.mirror.sync(spec(slug), { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show(slug), turn: working });
  await w.turn(slug, { ...yours, since: new Date(w.clock.time).toISOString() });
};

test("away R1.S1, R1.S2, R1.S3: the user is at the Mac: no push for a need or a message, and none after their answer", { skip }, async () => {
  await world(async (w) => {
    const { phone } = await w.phone("aa".repeat(32));
    const mac = await w.mac();
    await mac.report();
    await need(w, "s2");
    await w.say("s", 2, "Hello");
    assert.equal((await phone.next("row", (f) => f.row.slug === "s" && f.row.unread === 1)).row.unread, 1, "the inbox has the message at once");
    for (let minute = 0; minute < 20; minute++) {
      w.clock.advance(MINUTE);
      await mac.report({ idleMs: 10_000 });
    }
    await w.all(0);
    await w.turn("s2", working);
    await mac.seen("s");
    await mac.report({ idleMs: 60 * MINUTE });
    w.clock.advance(60 * MINUTE);
    await w.all(0);
  });
});

test("away R2.S1, R2.S5, R4.S2: the push comes at the last input plus the away time; new input and a shorter time move it", { skip }, async () => {
  await world(async (w) => {
    await w.phone("aa".repeat(32));
    const mac = await w.mac();
    /** Time goes by with no input, and the Mac reports each 30 seconds. */
    const idle = async (seconds: number, over = {}) => {
      for (let s = 0; s < seconds; s += 30) {
        w.clock.advance(30_000);
        idleMs += 30_000;
        await mac.report({ idleMs, ...over });
      }
    };
    let idleMs = 0;
    await mac.report();
    await need(w, "s");
    await idle(120);
    idleMs = 0;
    await mac.report();
    await idle(240);
    idleMs = 0;
    await mac.report();
    await idle(270);
    await w.count(0);
    await idle(30);
    await w.count(1);
    // Another row, with 2 minutes.
    idleMs = 0;
    await mac.report({ awayAfterMs: 2 * MINUTE });
    await need(w, "s2");
    await idle(90, { awayAfterMs: 2 * MINUTE });
    await w.count(1);
    await idle(30, { awayAfterMs: 2 * MINUTE });
    await w.count(2);
  });
});

test("away R2.S2, R2.S3, R2.S4: away already or locked: after one minute; a lock or a sleep sends what waits at once", { skip }, async () => {
  await world(async (w) => {
    await w.phone("aa".repeat(32));
    const mac = await w.mac();
    let sent = 0;
    for (const over of [{ idleMs: 30 * MINUTE }, { locked: true }]) {
      await mac.report(over);
      await need(w, `s${++sent}`);
      w.clock.advance(59_000);
      await mac.report(over);
      await w.count(sent - 1);
      w.clock.advance(1_000);
      await w.count(sent);
    }
    for (const over of [{ locked: true }, { asleep: true }]) {
      await mac.report();
      await need(w, `s${++sent}`);
      for (let minute = 0; minute < 3; minute++) {
        w.clock.advance(MINUTE);
        await mac.report();
      }
      await w.count(sent - 1);
      await mac.report(over);
      await w.count(sent);
    }
  });
});

test("away R2.S6, R2.S7: a message and a need of one row, and three messages of one row, are one push with the newest text", { skip }, async () => {
  await world(async (w) => {
    const { secret } = await w.phone("aa".repeat(32));
    const mac = await w.mac();
    await mac.report({ locked: true });
    await w.say("s", 2, "One");
    await w.turn("s", yours);
    w.clock.advance(MINUTE);
    const [first] = await w.count(1);
    assert.equal((await w.text(first, secret)).body, "One");
    w.clock.advance(MINUTE);
    await w.all(1);
    await mac.report();
    for (const [i, text] of ["Two", "Three", "Four"].entries()) await w.say("s", 3 + i, text);
    await mac.report({ locked: true });
    w.clock.advance(MINUTE);
    const pushes = await w.count(2);
    assert.deepEqual(await w.text(pushes[1], secret), { thread: key("s"), kind: "message", title: "PRIVATE-TITLE s", body: "Four" });
  });
});

test("away R3.S1, R3.S3: a row that the user saw gives no push; its next need gives one", { skip }, async () => {
  await world(async (w) => {
    await w.phone("aa".repeat(32));
    const mac = await w.mac();
    await mac.report();
    const since = w.clock.time;
    await w.turn("s", { ...yours, since: new Date(since).toISOString() });
    await mac.seen("s", since - 1_000);
    w.clock.advance(10_000);
    await mac.seen("s", since + 5_000);
    await mac.report({ locked: true });
    w.clock.advance(10 * MINUTE);
    await w.all(0);
    // The relay did not see the turn between the two needs.
    await w.h.mirror.refresh(spec("s"), { state: show("s"), turn: { ...yours, since: new Date(w.clock.time).toISOString() } as never });
    await eventually(async () => (await w.h.store.phones.pushes())?.needs[key("s")]?.seen === undefined);
    w.clock.advance(MINUTE);
    await w.count(1);
  });
});

test("away R5.S1, R5.S2, R5.S4: no contact for 2 minutes counts as away; a short break and a restart do not", { skip }, async () => {
  await world(async (w) => {
    await w.phone("aa".repeat(32));
    let mac = await w.mac();
    await mac.report();
    await need(w, "s");
    w.clock.advance(70_000);
    await mac.report();
    await mac.close();
    w.clock.advance(30_000);
    mac = await w.mac();
    await mac.report();
    await w.all(0);
    await mac.close();
    await w.restart();
    await w.all(0);
    w.clock.advance(119_000);
    await w.all(0);
    w.clock.advance(1_000);
    await w.count(1);
    await w.restart();
    await w.all(1);
    w.clock.advance(10 * MINUTE);
    await w.all(1);
  });
});

test("away R6, R8: one notification for all rows: it updates with a sound, shrinks with none, and goes", { skip }, async () => {
  await world(async (w) => {
    const a = await w.phone("aa".repeat(32));
    const b = await w.phone("bb".repeat(32));
    b.phone.send({ type: "mute", thread: key("s3"), on: true });
    await eventually(async () => (await w.h.store.phones.phone(b.phoneId))?.mutes.length);
    const onA = async (loud: number) => (await w.count(loud)).filter((p) => p.path.endsWith("aa"));
    const mac = await w.mac();
    await mac.report();
    for (const slug of ["s1", "s2", "s3"]) await need(w, slug);
    w.clock.advance(MINUTE);
    await mac.report();
    await w.all(0);
    await mac.report({ locked: true });
    const [three] = await onA(2);
    assert.deepEqual(await w.text(three, a.secret), { thread: null, kind: "group", title: "3 specs need you", body: "PRIVATE-TITLE s1, PRIVATE-TITLE s2, PRIVATE-TITLE s3" });
    assert.deepEqual(three.body, { aps: { alert: { body: "Your sessions need you." }, sound: "default", "mutable-content": 1 }, id: three.body.id, kind: "group" });
    const onB = w.apple.pushes.find((p) => p.path.endsWith("bb"))!;
    assert.deepEqual((await w.text(onB, b.secret)).title, "2 specs need you", "the muted row is not in it");

    // One more row, and then a message.
    await fetch(`${w.t.base}/agent/phones/${b.phoneId}`, { method: "DELETE", headers: bearer(AGENT_SECRET) });
    await b.phone.next("unpaired");
    await need(w, "s4");
    w.clock.advance(MINUTE);
    const four = (await onA(3)).at(-1)!;
    assert.equal((await w.text(four, a.secret)).title, "4 specs need you");
    assert.equal(four.headers["apns-collapse-id"], three.headers["apns-collapse-id"]);
    await w.say("s", 2, "PRIVATE text");
    w.clock.advance(MINUTE);
    const five = (await onA(4)).at(-1)!;
    assert.equal((await w.text(five, a.secret)).title, "4 specs need you, 1 new message");

    // The user comes back: they open rows on the Mac, answer one, and open one on the phone.
    await mac.report();
    w.clock.advance(5_000);
    await mac.seen("s");
    const quiet = (await w.all(5)).at(-1)!;
    assert.ok(silent(quiet));
    assert.equal(quiet.headers["apns-collapse-id"], three.headers["apns-collapse-id"]);
    assert.equal((await w.text(quiet, a.secret)).title, "4 specs need you");
    await mac.seen("s1");
    await w.all(6);
    await w.turn("s2", working);
    await w.all(7);
    // An open thread can show its documents, also after a new connection: only a read says that the user saw the row.
    a.phone.send({ type: "open", thread: key("s3") });
    const shown = await a.phone.next("thread");
    assert.equal((await w.h.store.phones.pushes())?.needs?.[key("s3")]?.seen, undefined);
    assert.equal((await w.all(7)).length, 7);
    a.phone.send({ type: "read", thread: key("s3"), upTo: shown.messages.at(-1)?.seq ?? 0 });
    const one = (await w.all(8)).at(-1)!;
    assert.ok(silent(one));
    assert.deepEqual([(await w.text(one, a.secret)).thread, (await w.text(one, a.secret)).title], [key("s4"), "PRIVATE-TITLE s4"]);
    const hello = async () => {
      a.phone.send(fixture("hello"));
      return (await a.phone.next("welcome")).noticeId;
    };
    assert.equal(await hello(), one.body.id);
    await mac.seen("s4");
    const clear = (await w.all(9)).at(-1)!;
    assert.deepEqual(clear.body, { aps: { "content-available": 1 }, id: one.body.id, kind: "clear" });
    assert.deepEqual([clear.headers["apns-push-type"], clear.headers["apns-priority"]], ["background", "5"]);
    assert.equal(await hello(), null);
    assert.doesNotMatch(JSON.stringify(w.apple.pushes), /PRIVATE|spec:/);
    assert.ok(!JSON.stringify([...w.t.logs, ...w.h.logs]).includes("PRIVATE"));
  });
});

test("a phone that shows no messages gets the need after a message that another phone got", { skip }, async () => {
  await world(async (w) => {
    const a = await w.phone("aa".repeat(32));
    await w.phone("bb".repeat(32));
    a.phone.send({ type: "settings", needsYou: true, messages: false });
    await eventually(async () => (await w.h.store.phones.phone(a.phoneId))?.settings.messages === false);
    await w.say("s", 2, "Hello");
    w.clock.advance(MINUTE);
    assert.ok((await w.count(1))[0].path.endsWith("bb"));
    await w.turn("s", yours);
    w.clock.advance(MINUTE);
    assert.ok((await w.count(2))[1].path.endsWith("aa"));
  });
});

test("each phone: the kind that is off gives no sound and no text, and an old message is not the text of a new need", { skip }, async () => {
  await world(async (w) => {
    const phones = { a: await w.phone("aa".repeat(32)), b: await w.phone("bb".repeat(32)), c: await w.phone("cc".repeat(32)) };
    phones.a.phone.send({ type: "settings", needsYou: true, messages: false });
    phones.b.phone.send({ type: "settings", needsYou: false, messages: true });
    await eventually(async () => (await w.h.store.phones.phone(phones.a.phoneId))?.settings.messages === false && (await w.h.store.phones.phone(phones.b.phoneId))?.settings.needsYou === false);
    const to = (pushes: Push[], name: string) => pushes.filter((p) => p.path.endsWith(name));
    await w.say("s", 2, "Started");
    w.clock.advance(MINUTE);
    assert.equal(to(await w.count(2), "aa").length, 0);
    w.clock.advance(60 * MINUTE);
    const turn = { ...yours, since: new Date(w.clock.time).toISOString() };
    await w.turn("s", turn, { statusNote: "Review the plan" });
    w.clock.advance(MINUTE);
    const pushes = await w.count(4);
    assert.equal(to(pushes, "bb").length, 1);
    for (const [name, phone] of [["aa", phones.a], ["cc", phones.c]] as const) assert.doesNotMatch((await w.text(to(pushes, name).at(-1)!, phone.secret)).body, /Started/);
    // A message while the need is open: no sound for the phone with messages off.
    w.clock.advance(60 * MINUTE);
    const more = { line: 3, event: { kind: "message", id: "s-3", text: "More", t: new Date(w.clock.time).toISOString() } };
    await w.h.mirror.sync(spec("s"), { lines: [more] as never, state: show("s"), turn: turn as never });
    await eventually(async () => (await w.h.store.phones.pushes())?.news?.[key("s")]?.body === "More");
    w.clock.advance(MINUTE);
    assert.equal(to(await w.count(6), "aa").length, 1);
  });
});

test("a need that the user saw gives no second push when the Mac app quits", { skip }, async () => {
  await world(async (w) => {
    const { phone } = await w.phone("aa".repeat(32));
    const since = new Date(w.clock.time - 5_000).toISOString();
    await w.turn("s", { ...yours, since }, { status: "blocked" });
    w.clock.advance(MINUTE);
    await w.count(1);
    phone.send({ type: "open", thread: key("s") });
    phone.send({ type: "read", thread: key("s"), upTo: (await phone.next("thread")).messages.at(-1)?.seq ?? 0 });
    await w.all(2);
    await w.h.mirror.refresh(spec("s"), { state: show("s", { status: "blocked" }), turn: null as never });
    await eventually(async () => (await w.h.store.phones.threads()).some((t) => t.facts.thread === key("s") && t.facts.turnSince === null && t.facts.turn?.needsYou));
    w.clock.advance(10 * MINUTE);
    await w.all(2);
  });
});

test("a message that is not due does not keep a row; an archived repo takes its message out", { skip }, async () => {
  await world(async (w) => {
    await w.phone("aa".repeat(32));
    const mac = await w.mac();
    await mac.report({ locked: true });
    await w.turn("s", yours);
    w.clock.advance(MINUTE);
    await w.count(1);
    await mac.report();
    await w.say("s", 2, "Hello");
    await w.turn("s", working);
    assert.equal((await w.all(2))[1].body.kind, "clear");
    await mac.archive([REPO]);
    await eventually(async () => !(await w.h.store.phones.pushes())?.news?.[key("s")]);
    await mac.report({ locked: true });
    w.clock.advance(10 * MINUTE);
    await w.all(2);
  });
});

test("a spec whose folder goes and comes back is in the notification again, with no sound", { skip }, async () => {
  await world(async (w) => {
    const { secret } = await w.phone("aa".repeat(32));
    const mac = await w.mac();
    await mac.report({ locked: true });
    await need(w, "s2");
    const turn = { ...yours, since: new Date(w.clock.time).toISOString() };
    w.clock.advance(MINUTE);
    await w.count(1);
    let sent = 1;
    for (const restart of [false, true]) {
      await w.h.mirror.gone(spec("s2"));
      assert.equal((await w.all(++sent)).at(-1)!.body.kind, "clear");
      if (restart) await w.restart();
      await w.h.mirror.sync(spec("s2"), { lines: [{ line: 1, event: { kind: "status" } }], first: true, state: show("s2"), turn: turn as never });
      const back = (await w.all(++sent)).at(-1)!;
      assert.ok(silent(back));
      assert.equal((await w.text(back, secret)).thread, key("s2"));
    }
    await need(w, "s3");
    // No report after the restart: the user counts as away after 2 minutes.
    w.clock.advance(2 * MINUTE);
    await w.count(2);
    assert.equal((await w.text(w.apple.pushes.at(-1)!, secret)).title, "2 specs need you");
  });
});

test("an unseen message stays when its folder goes and comes back", { skip }, async () => {
  await world(async (w) => {
    await w.phone("aa".repeat(32));
    const mac = await w.mac();
    await mac.report();
    await w.say("s", 2, "Hello");
    await w.h.mirror.gone(spec("s"));
    await eventually(async () => (await w.h.store.phones.pushes())?.news?.[key("s")]?.gone === "dropped");
    await mac.report({ locked: true });
    w.clock.advance(10 * MINUTE);
    await w.all(0);
    const hello = { line: 2, event: { kind: "message", id: "s-2", text: "Hello", t: new Date(w.clock.time).toISOString() } };
    await w.h.mirror.sync(spec("s"), { lines: [{ line: 1, event: { kind: "status" } }, hello] as never, first: true, state: show("s"), turn: working });
    await w.count(1);
  });
});

test("a presence or seen frame that is not valid gets an error", { skip }, async () => {
  await world(async (w) => {
    const agent = await connectAgent(w.t.base, AGENT_SECRET, { type: "hello", version: 3, wires: [3], agentVersion: "0.20.0", repos: [REPO] });
    await agent.next("welcome");
    for (const frame of [{ type: "presence" }, { type: "presence", idleMs: -1, locked: false, asleep: false, awayAfterMs: 1 }, { type: "seen", at: "x", spec: spec("s") }, { type: "seen", at: "2026-12-20T12:00:00Z" }]) {
      agent.send(frame);
      assert.equal((await agent.next("error")).frame, frame.type);
    }
    await agent.close();
  });
});
