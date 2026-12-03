import { after, before, beforeEach, test } from "node:test";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
type TestWorkflowEnvironment = { teardown(): Promise<void> };
import { eventually, harness, startTestServer } from "./storeHarness.js";
import { AGENT_SECRET, callTool, connectAgent, signIn } from "./helpers.js";
import { repoKeyOf, specAddress } from "../src/store/address.js";
import { BENCH_ARCHIVED_TEXT, effectiveTurn } from "../src/rules/types.js";

let env: TestWorkflowEnvironment;
before(async () => {
  env = await startTestServer();
});
after(async () => {
  await env?.teardown();
});

// Each test uses its own repos.
let REPO = "";
let OTHER = "";
beforeEach(() => {
  const id = randomBytes(4).toString("hex");
  REPO = `/Users/me/code/app-${id}`;
  OTHER = `/Users/me/code/site-${id}`;
});

function show(slug: string, over: Record<string, unknown> = {}) {
  return { slug, title: `Title of ${slug}`, stage: "build", status: "working", statusNote: `Note of ${slug}`, mode: "guided", ...over };
}

async function seed(h: Awaited<ReturnType<typeof harness>>) {
  await h.mirror.sync(specAddress(REPO, "alpha"), {
    line: 3,
    event: { kind: "note", text: "a" },
    state: show("alpha"),
    turn: { turn: "you", needsYou: true },
  });
  await h.mirror.sync(specAddress(OTHER, "beta"), {
    line: 1,
    event: { kind: "note", text: "b" },
    state: show("beta", { stage: "plan", status: "awaiting-approval" }),
    turn: { turn: "claude", needsYou: false },
  });
  await h.mirror.sync(specAddress(REPO, "gone"), { line: 1, event: { kind: "note" }, state: show("gone"), turn: null });
  await h.mirror.sync(specAddress(REPO, "gone"), {
    line: 2,
    event: { kind: "stage", to: "merged" },
    state: show("gone", { stage: "merged", status: "idle" }),
    turn: null,
  });
}

test("R5.S1: with no agent, list_specs lists the synced specs with their sync times", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await seed(h);
    // Another deploy on the same namespace: its specs do not show.
    const other = await harness(env);
    await other.mirror.sync(specAddress(REPO, "foreign"), { line: 1, event: {}, state: show("foreign"), turn: null });
    await other.close();

    const { accessToken } = await signIn(t.base);
    const result = await eventually(async () => {
      const r = await callTool(t.base, accessToken, "list_specs", {});
      return r.content[0].text.includes('"beta"') && r.content[0].text.includes('"alpha"') ? r : null;
    });
    assert.equal(result.isError, undefined);
    const [head, ...body] = result.content[0].text.split("\n");
    assert.match(head, /^The Mac is offline\. .* Each spec shows the time of its last sync/);
    const list = JSON.parse(body.join("\n"));
    const bySlug = Object.fromEntries(list.specs.map((s: any) => [s.slug, s]));
    assert.deepEqual(Object.keys(bySlug).sort(), ["alpha", "beta"]);
    assert.equal(bySlug.alpha.stage, "build");
    assert.equal(bySlug.alpha.status, "working");
    assert.equal(bySlug.alpha.note, "Note of alpha");
    assert.equal(bySlug.alpha.turn, "you");
    assert.equal(bySlug.alpha.needsYou, true);
    assert.equal(bySlug.alpha.repo, REPO);
    assert.ok(Date.parse(bySlug.alpha.syncedAt) > 0);
    assert.equal(bySlug.beta.needsYou, false);
    assert.ok(list.asOf);

    const scoped = await callTool(t.base, accessToken, "list_specs", { repo: OTHER });
    const scopedList = JSON.parse(scoped.content[0].text.split("\n").slice(1).join("\n"));
    assert.deepEqual(scopedList.specs.map((s: any) => s.slug), ["beta"]);

    const all = await eventually(async () => {
      const r = await callTool(t.base, accessToken, "list_specs", { all: true });
      return r.content[0].text.includes('"gone"') ? r : null;
    });
    assert.ok(all);
  } finally {
    await t.close();
    await h.close();
  }
});

test("R5.S2: read_spec with no agent gives the state, the events, the sync time and the note about the text", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    const spec = specAddress(REPO, "many");
    for (let line = 1; line <= 25; line++) {
      await h.mirror.sync(spec, { line, event: { kind: "note", text: `event ${line}` }, state: show("many"), turn: null });
    }
    await h.mirror.send(spec, { text: "Use the old icon." });
    const { accessToken } = await signIn(t.base);
    const result = await callTool(t.base, accessToken, "read_spec", { repo: REPO, slug: "many" });
    assert.equal(result.isError, undefined);
    const text = result.content[0].text;
    assert.match(text, /This copy of the spec is from its last sync at \d{4}-\d\d-\d\dT/);
    assert.match(text, /spec\.md and plan\.md text are not available while the Mac is offline/);
    assert.match(text, /"title": "Title of many"/);
    assert.match(text, /1 message waits for the Mac/);
    assert.ok(text.includes('{"kind":"note","text":"event 25"}'));
    assert.ok(text.includes('{"kind":"note","text":"event 6"}'));
    assert.ok(!text.includes('"event 5"'), "only the last 20 events");

    const missing = await callTool(t.base, accessToken, "read_spec", { repo: REPO, slug: "nope" });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /no copy of the spec nope/);
  } finally {
    await t.close();
    await h.close();
  }
});

test("list_repos offline gives the repos of the last hello with its time", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await h.startConfig();
    const agent = await connectAgent(t.base, AGENT_SECRET, { type: "hello", version: 3, repos: [REPO, OTHER] });
    await agent.next("welcome");
    await eventually(() => h.configStore.repos());
    await agent.close();
    const { accessToken } = await signIn(t.base);
    const result = await eventually(async () => {
      const r = await callTool(t.base, accessToken, "list_repos");
      return r.isError ? null : r;
    });
    const [head, json] = result.content[0].text.split("\n");
    assert.match(head, /^The Mac is offline\. .*This list of repos is from \d{4}-/);
    assert.ok(!/filter needs the Mac online/.test(head));
    assert.deepEqual(JSON.parse(json), [REPO, OTHER]);
    // R17.S4: the relay does not know areas, so an area filter shows all repos and says so.
    const filtered = await callTool(t.base, accessToken, "list_repos", { area: "Vendgogh" });
    const [fhead, fjson] = filtered.content[0].text.split("\n");
    assert.match(fhead, /The area filter needs the Mac online\./);
    assert.deepEqual(JSON.parse(fjson), [REPO, OTHER]);
  } finally {
    await t.close();
    await h.close();
  }
});

test("R5.S3: start_spec and make_spec with no agent fail at once with the Mac is offline", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await seed(h);
    const { accessToken } = await signIn(t.base);
    for (const [tool, args] of [
      ["start_spec", { repo: REPO, slug: "alpha" }],
      ["make_spec", { repo: REPO, title: "T", brief: "B" }],
    ] as const) {
      const started = Date.now();
      const result = await callTool(t.base, accessToken, tool, args);
      assert.ok(Date.now() - started < 5000);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /^The Mac is offline\. The relay did not see the Mac since it started at /);
    }
  } finally {
    await t.close();
    await h.close();
  }
});

test("R17.S4: offline list_specs with an area or a collection shows all specs and says the filter needs the Mac", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await seed(h);
    const { accessToken } = await signIn(t.base);
    const plain = await callTool(t.base, accessToken, "list_specs", {});
    assert.ok(!/filter needs the Mac online/.test(plain.content[0].text));
    for (const [args, word] of [
      [{ area: "Vendgogh" }, "area"],
      [{ collection: "Backend plugins" }, "collection"],
    ] as const) {
      const r = await callTool(t.base, accessToken, "list_specs", args);
      assert.equal(r.isError, undefined);
      const text = r.content[0].text as string;
      assert.match(text, new RegExp(`The ${word} filter needs the Mac online\\.`));
      assert.match(text, /"slug": "alpha"/);
      assert.match(text, /"slug": "beta"/);
    }
    const collections = await callTool(t.base, accessToken, "list_collections", {});
    assert.equal(collections.isError, true);
    assert.match(collections.content[0].text, /^The Mac is offline\. The relay did not see the Mac since it started at /);
  } finally {
    await t.close();
    await h.close();
  }
});

test("online, the read tools still go to the agent", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await seed(h);
    const agent = await connectAgent(t.base);
    agent.answer = (call) => ({ ok: true, text: `from the Mac: ${call.tool}` });
    const { accessToken } = await signIn(t.base);
    for (const tool of ["list_repos", "list_specs", "read_spec"]) {
      const result = await callTool(t.base, accessToken, tool, tool === "read_spec" ? { repo: REPO, slug: "alpha" } : {});
      assert.equal(result.content[0].text, `from the Mac: ${tool}`);
    }
    await agent.close();
  } finally {
    await t.close();
    await h.close();
  }
});

test("with no turn from the app, the offline answers derive the turn from the status like studio specs", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await h.mirror.sync(specAddress(REPO, "waiting"), {
      line: 1,
      event: { kind: "status", to: "awaiting-approval" },
      state: show("waiting", { status: "awaiting-approval" }),
      turn: null,
    });
    await h.mirror.sync(specAddress(REPO, "stuck"), { line: 1, event: { kind: "note" }, state: show("stuck", { status: "blocked" }), turn: null });
    await h.mirror.sync(specAddress(REPO, "busy"), { line: 1, event: { kind: "note" }, state: show("busy"), turn: null });
    const { accessToken } = await signIn(t.base);
    const list = await eventually(async () => {
      const r = await callTool(t.base, accessToken, "list_specs", { repo: REPO });
      const l = JSON.parse(r.content[0].text.split("\n").slice(1).join("\n"));
      return l.specs.length === 3 ? l : null;
    });
    const bySlug = Object.fromEntries(list.specs.map((s: any) => [s.slug, s]));
    assert.deepEqual([bySlug.waiting.turn, bySlug.waiting.needsYou], ["yours", true]);
    assert.deepEqual([bySlug.stuck.turn, bySlug.stuck.needsYou], ["blocked", true]);
    assert.deepEqual([bySlug.busy.turn, bySlug.busy.needsYou], ["working", false]);

    const read = await callTool(t.base, accessToken, "read_spec", { repo: REPO, slug: "waiting" });
    assert.match(read.content[0].text, /## Turn\n\nyours\. Needs the user: yes\./);
  } finally {
    await t.close();
    await h.close();
  }
});

test("offline list_specs without all leaves out a merged spec whose workflow still runs", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    const merged = specAddress(REPO, "shipped");
    await h.mirror.sync(merged, { line: 1, event: { kind: "note" }, state: show("shipped"), turn: null });
    // A message waits for the Mac, so the workflow stays open after the merge.
    await h.mirror.send(merged, { text: "Thanks." });
    await h.mirror.sync(merged, {
      line: 2,
      event: { kind: "stage", to: "merged" },
      state: show("shipped", { stage: "merged", status: "idle" }),
      turn: null,
    });
    await h.mirror.sync(specAddress(REPO, "open"), { line: 1, event: { kind: "note" }, state: show("open"), turn: null });
    const { accessToken } = await signIn(t.base);
    const slugs = async (args: Record<string, unknown>) => {
      const r = await callTool(t.base, accessToken, "list_specs", args);
      return JSON.parse(r.content[0].text.split("\n").slice(1).join("\n")).specs.map((s: any) => s.slug).sort();
    };
    // Wait until visibility shows both with all, then check the list without all.
    await eventually(async () => {
      const all = await slugs({ repo: REPO, all: true });
      return all.length === 2 && all[1] === "shipped" ? all : null;
    });
    await eventually(async () => {
      const open = await slugs({ repo: REPO });
      return open.length === 1 && open[0] === "open" ? open : null;
    });
    assert.deepEqual(await slugs({ repo: REPO }), ["open"]);
  } finally {
    await t.close();
    await h.close();
  }
});

test("R5.S3: offline list_repos also lists each desk with the time of its last state", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await h.startConfig();
    const agent = await connectAgent(t.base, AGENT_SECRET, { type: "hello", version: 3, repos: [REPO, OTHER] });
    await agent.next("welcome");
    agent.send({
      type: "benches",
      benches: [
        { repoKey: repoKeyOf(REPO), repo: REPO, open: true, turn: { turn: "idle", needsYou: false }, canMessage: true, reason: null },
        { repoKey: repoKeyOf(OTHER), repo: OTHER, open: false, turn: null, canMessage: false, reason: "Claude AI cannot message this bench. The user can turn it on in Spec Studio, Settings, Remote Relay." },
      ],
    });
    await eventually(async () => (await h.benches.list()).filter((d) => d.memo.stateAt).length === 2);
    await agent.close();
    const { accessToken } = await signIn(t.base);
    const result = await eventually(async () => {
      const r = await callTool(t.base, accessToken, "list_repos");
      return r.isError || !r.content[0].text.includes(OTHER) || !r.content[0].text.split("\n")[3]?.includes(OTHER) ? null : r;
    });
    const [head, repos, deskHead, desks] = result.content[0].text.split("\n");
    assert.match(head, /^The Mac is offline\./);
    assert.deepEqual(JSON.parse(repos), [REPO, OTHER]);
    assert.match(deskHead, /stateAt/);
    const parsed = JSON.parse(desks) as Array<Record<string, unknown>>;
    const byRepo = new Map(parsed.map((d) => [d.repo, d]));
    assert.deepEqual({ ...byRepo.get(REPO), stateAt: undefined }, {
      repo: REPO,
      open: true,
      turn: { turn: "idle", needsYou: false },
      canMessage: true,
      reason: null,
      stateAt: undefined,
    });
    assert.equal(byRepo.get(OTHER)?.open, false);
    assert.equal(byRepo.get(OTHER)?.canMessage, false);
    assert.match(String(byRepo.get(OTHER)?.reason), /cannot message this bench/);
    for (const d of parsed) assert.ok(!Number.isNaN(Date.parse(String(d.stateAt))));
    // R5.S4: list_specs shows no desk.
    const specs = await callTool(t.base, accessToken, "list_specs");
    assert.deepEqual(JSON.parse(specs.content[0].text.split("\n").slice(1).join("\n")).specs, []);
  } finally {
    await t.close();
    await h.close();
  }
});

test("R11.S2: offline list_specs leaves out only the specs of the repos that the Mac says are archived, unless archived is true", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await seed(h);
    // A third repo that is not in the hello list (added after the hello, or removed): its specs still show.
    const NEW = `${REPO}-new`;
    await h.mirror.sync(specAddress(NEW, "fresh"), { line: 1, event: { kind: "note" }, state: show("fresh"), turn: null });
    await h.startConfig();
    // The hello list has REPO only. The desks frame says that OTHER (with beta) is archived.
    const agent = await connectAgent(t.base, AGENT_SECRET, { type: "hello", version: 3, repos: [REPO] });
    await agent.next("welcome");
    agent.send({
      type: "benches",
      benches: [{ repoKey: repoKeyOf(REPO), repo: REPO, open: true, turn: null, canMessage: true, reason: null }],
      archivedRepos: [OTHER],
    });
    await eventually(() => h.configStore.archivedRepos());
    await agent.close();
    const { accessToken } = await signIn(t.base);
    const slugs = async (args: Record<string, unknown>) => {
      const r = await eventually(async () => {
        const x = await callTool(t.base, accessToken, "list_specs", args);
        return x.isError || !x.content[0].text.includes('"alpha"') || !x.content[0].text.includes('"fresh"') ? null : x;
      });
      const [, ...body] = r.content[0].text.split("\n");
      return JSON.parse(body.join("\n")).specs as Array<Record<string, unknown>>;
    };
    const plain = await slugs({});
    assert.deepEqual(plain.map((s) => s.slug).sort(), ["alpha", "fresh"]);
    assert.ok(plain.every((s) => s.archived === undefined));

    const withArchived = await slugs({ archived: true });
    const bySlug = Object.fromEntries(withArchived.map((s) => [s.slug, s]));
    assert.deepEqual(Object.keys(bySlug).sort(), ["alpha", "beta", "fresh"]);
    assert.equal(bySlug.beta.archived, true);
    assert.equal(bySlug.alpha.archived, undefined);
    assert.equal(bySlug.fresh.archived, undefined);
  } finally {
    await t.close();
    await h.close();
  }
});

test("R11.S2: a newer archived list replaces the last one: an unarchived repo's specs show again offline", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await seed(h);
    await h.startConfig();
    // The hello carries the list too.
    const agent = await connectAgent(t.base, AGENT_SECRET, { type: "hello", version: 3, repos: [REPO], archivedRepos: [OTHER] });
    await agent.next("welcome");
    await eventually(async () => (await h.configStore.archivedRepos())?.repos.includes(OTHER));
    const { accessToken } = await signIn(t.base);
    const list = async () => {
      const r = await callTool(t.base, accessToken, "list_specs", {});
      return JSON.parse(r.content[0].text.split("\n").slice(1).join("\n")).specs.map((s: any) => s.slug).sort();
    };
    await agent.close();
    assert.deepEqual(await eventually(async () => {
      const l = await list();
      return l.includes("alpha") ? l : null;
    }), ["alpha"]);

    // The user unarchives OTHER: the next desks frame has an empty list. A frame with no field keeps the list.
    const again = await connectAgent(t.base, AGENT_SECRET, { type: "hello", version: 3, repos: [REPO, OTHER] });
    await again.next("welcome");
    assert.deepEqual((await h.configStore.archivedRepos())?.repos, [OTHER]);
    again.send({ type: "benches", benches: [], archivedRepos: [] });
    await eventually(async () => (await h.configStore.archivedRepos())?.repos.length === 0);
    await again.close();
    assert.deepEqual(await eventually(async () => {
      const l = await list();
      return l.includes("beta") ? l : null;
    }), ["alpha", "beta"]);
  } finally {
    await t.close();
    await h.close();
  }
});

test("R11.S2: offline list_repos with archived true lists the archived repos that the Mac sent", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await h.startConfig();
    const agent = await connectAgent(t.base, AGENT_SECRET, { type: "hello", version: 3, repos: [REPO] });
    await agent.next("welcome");
    await eventually(() => h.configStore.repos());
    const { accessToken } = await signIn(t.base);
    // No archived list yet (an older Mac): the answer says so.
    await agent.close();
    const none = await eventually(async () => {
      const r = await callTool(t.base, accessToken, "list_repos", { archived: true });
      return r.isError ? null : r;
    });
    const [nhead, njson] = none.content[0].text.split("\n");
    assert.match(nhead, /The Mac sent no list of archived repos/);
    assert.deepEqual(JSON.parse(njson), [REPO]);

    await h.configStore.setArchivedRepos([OTHER], new Date("2026-11-20T10:00:00Z"));
    // The desk of the archived repo, as a desks frame that leaves the repo out marks it.
    await h.benches.report({ repoKey: repoKeyOf(OTHER), repo: OTHER, open: false, turn: null, canMessage: false, reason: BENCH_ARCHIVED_TEXT });
    const r = await callTool(t.base, accessToken, "list_repos", { archived: true });
    const lines = r.content[0].text.split("\n");
    assert.deepEqual(JSON.parse(lines[1]), [REPO]);
    assert.equal(lines[2], "The archived repos, from the list that the Mac sent at 2026-11-20T10:00:00.000Z:");
    assert.deepEqual(JSON.parse(lines[3]), [OTHER]);
    // With archived, the desks show the archived desk with its reason.
    const archivedDesk = (JSON.parse(lines[5]) as Array<Record<string, unknown>>).find((d) => d.repo === OTHER);
    assert.equal(archivedDesk?.reason, BENCH_ARCHIVED_TEXT);
    assert.equal(archivedDesk?.canMessage, false);
    // Without archived, the list has no archived repos and no archived desk.
    const plain = await callTool(t.base, accessToken, "list_repos", {});
    assert.ok(!plain.content[0].text.includes("archived repos"));
    assert.ok(!plain.content[0].text.includes(OTHER));
  } finally {
    await t.close();
    await h.close();
  }
});

test("R11.S2: offline list_specs filters nothing when the Mac sent no archived list", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await seed(h);
    // An older Mac: a hello with a repo list that leaves OTHER out, and no archived list.
    await h.startConfig();
    const agent = await connectAgent(t.base, AGENT_SECRET, { type: "hello", version: 3, repos: [REPO] });
    await agent.next("welcome");
    await eventually(() => h.configStore.repos());
    await agent.close();
    const { accessToken } = await signIn(t.base);
    const r = await eventually(async () => {
      const x = await callTool(t.base, accessToken, "list_specs", {});
      return x.content[0].text.includes('"beta"') && x.content[0].text.includes('"alpha"') ? x : null;
    });
    const [, ...body] = r.content[0].text.split("\n");
    const specs = JSON.parse(body.join("\n")).specs as Array<Record<string, unknown>>;
    assert.deepEqual(specs.map((s) => s.slug).sort(), ["alpha", "beta"]);
    assert.ok(specs.every((s) => s.archived === undefined));
  } finally {
    await t.close();
    await h.close();
  }
});

test("R7.S2: offline read_spec of a paused spec says that the spec is paused, with the note and the time", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await h.mirror.sync(specAddress(REPO, "held"), {
      line: 1,
      event: { kind: "note" },
      state: show("held", { paused: { at: "2026-11-01T10:00:00Z", by: "ross", note: "Waiting for the API" } }),
      turn: null,
    });
    await h.mirror.sync(specAddress(REPO, "free"), { line: 1, event: { kind: "note" }, state: show("free"), turn: null });
    const { accessToken } = await signIn(t.base);
    const paused = await callTool(t.base, accessToken, "read_spec", { repo: REPO, slug: "held" });
    assert.equal(paused.isError, undefined);
    assert.match(paused.content[0].text, /The spec is paused: Waiting for the API\. Paused at 2026-11-01T10:00:00Z\./);
    const free = await callTool(t.base, accessToken, "read_spec", { repo: REPO, slug: "free" });
    assert.ok(!/The spec is paused/.test(free.content[0].text));
  } finally {
    await t.close();
    await h.close();
  }
});

test("the fallback turn of a paused spec is paused and needs no user; a merged stage wins over the pause", () => {
  const paused = { at: "2026-11-01T10:00:00Z", by: "ross", note: "Waiting" };
  assert.deepEqual(effectiveTurn(null, show("a", { status: "awaiting-approval", paused })), { turn: "paused", needsYou: false });
  assert.deepEqual(effectiveTurn(null, show("b", { status: "blocked", paused })), { turn: "paused", needsYou: false });
  assert.deepEqual(effectiveTurn(null, show("c", { stage: "merged", status: "idle", paused })), { turn: "merged", needsYou: false });
  // A turn from the Mac still wins.
  assert.deepEqual(effectiveTurn({ turn: "yours", needsYou: true }, show("d", { paused })), { turn: "yours", needsYou: true });
  // No paused object: the status rule as before.
  assert.deepEqual(effectiveTurn(null, show("e", { status: "awaiting-approval", paused: null })), { turn: "yours", needsYou: true });
});

test("with no turn from the app, a paused spec needs no user in list_specs, read_spec and the NeedsYou attribute", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    const paused = { at: "2026-11-01T10:00:00Z", by: "ross", note: "Waiting for the API" };
    await h.mirror.sync(specAddress(REPO, "held"), {
      line: 1,
      event: { kind: "status", to: "awaiting-approval" },
      state: show("held", { status: "awaiting-approval", paused }),
      turn: null,
    });
    await h.mirror.sync(specAddress(REPO, "stuck"), {
      line: 1,
      event: { kind: "note" },
      state: show("stuck", { status: "blocked", paused }),
      turn: null,
    });
    await h.mirror.sync(specAddress(REPO, "waiting"), {
      line: 1,
      event: { kind: "note" },
      state: show("waiting", { status: "awaiting-approval" }),
      turn: null,
    });
    const { accessToken } = await signIn(t.base);
    const list = await eventually(async () => {
      const r = await callTool(t.base, accessToken, "list_specs", { repo: REPO });
      const l = JSON.parse(r.content[0].text.split("\n").slice(1).join("\n"));
      return l.specs.length === 3 ? l : null;
    });
    const bySlug = Object.fromEntries(list.specs.map((s: any) => [s.slug, s]));
    assert.deepEqual([bySlug.held.turn, bySlug.held.needsYou], ["paused", false]);
    assert.deepEqual([bySlug.stuck.turn, bySlug.stuck.needsYou], ["paused", false]);
    assert.deepEqual([bySlug.waiting.turn, bySlug.waiting.needsYou], ["yours", true]);

    const read = await callTool(t.base, accessToken, "read_spec", { repo: REPO, slug: "held" });
    assert.match(read.content[0].text, /## Turn\n\npaused\. Needs the user: no\./);
  } finally {
    await t.close();
    await h.close();
  }
});

test("offline list_specs shows the pause of a paused spec, and no pause for a merged one", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await h.mirror.sync(specAddress(REPO, "held"), {
      line: 1,
      event: { kind: "note" },
      state: show("held", { paused: { at: "2026-11-01T10:00:00Z", by: "ross", note: " Waiting for the API " } }),
      turn: null,
    });
    await h.mirror.sync(specAddress(REPO, "bare"), {
      line: 1,
      event: { kind: "note" },
      state: show("bare", { paused: { at: "2026-11-02T10:00:00Z", by: "ross" } }),
      turn: null,
    });
    await h.mirror.sync(specAddress(REPO, "shipped"), {
      line: 1,
      event: { kind: "note" },
      state: show("shipped", { stage: "merged", status: "idle", paused: { at: "2026-11-01T10:00:00Z", by: "ross", note: "Old" } }),
      turn: null,
    });
    await h.mirror.sync(specAddress(REPO, "free"), { line: 1, event: { kind: "note" }, state: show("free"), turn: null });
    const { accessToken } = await signIn(t.base);
    const list = await eventually(async () => {
      const r = await callTool(t.base, accessToken, "list_specs", { repo: REPO, all: true });
      const l = JSON.parse(r.content[0].text.split("\n").slice(1).join("\n"));
      return l.specs.length === 4 ? l : null;
    });
    const bySlug = Object.fromEntries(list.specs.map((s: any) => [s.slug, s]));
    assert.deepEqual(bySlug.held.paused, { at: "2026-11-01T10:00:00Z", note: "Waiting for the API" });
    assert.deepEqual(bySlug.bare.paused, { at: "2026-11-02T10:00:00Z", note: null });
    assert.equal(bySlug.shipped.paused, undefined);
    assert.equal(bySlug.free.paused, undefined);

    // read_spec of the merged spec does not say that it is paused.
    const read = await callTool(t.base, accessToken, "read_spec", { repo: REPO, slug: "shipped" });
    assert.ok(!/The spec is paused/.test(read.content[0].text));
  } finally {
    await t.close();
    await h.close();
  }
});

test("offline read_spec of a spec of an archived repo says that the repo is archived", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await h.startConfig();
    await h.mirror.sync(specAddress(REPO, "held"), {
      line: 1,
      event: { kind: "note" },
      state: show("held", { paused: { at: "2026-11-01T10:00:00Z", by: "ross", note: "Later" } }),
      turn: null,
    });
    await h.mirror.sync(specAddress(OTHER, "free"), { line: 1, event: { kind: "note" }, state: show("free"), turn: null });
    await h.configStore.setArchivedRepos([REPO], new Date());
    const { accessToken } = await signIn(t.base);
    const held = await callTool(t.base, accessToken, "read_spec", { repo: REPO, slug: "held" });
    assert.match(held.content[0].text, /The spec is paused: Later\. Paused at 2026-11-01T10:00:00Z\. The repo is archived\./);
    const free = await callTool(t.base, accessToken, "read_spec", { repo: OTHER, slug: "free" });
    assert.ok(!/The repo is archived/.test(free.content[0].text));
  } finally {
    await t.close();
    await h.close();
  }
});

test("the turn of a spec of an archived repo never needs the user; merged and paused still win", () => {
  const paused = { at: "2026-11-01T10:00:00Z", by: "ross" };
  assert.deepEqual(effectiveTurn(null, show("a", { status: "awaiting-approval" }), true), { turn: "archived", needsYou: false });
  assert.deepEqual(effectiveTurn(null, show("b", { status: "blocked" }), true), { turn: "archived", needsYou: false });
  assert.deepEqual(effectiveTurn(null, show("c", { stage: "merged", status: "idle" }), true), { turn: "merged", needsYou: false });
  assert.deepEqual(effectiveTurn(null, show("d", { status: "awaiting-approval", paused }), true), { turn: "paused", needsYou: false });
  assert.deepEqual(effectiveTurn(null, null, true), { turn: "archived", needsYou: false });
  // A turn from the Mac keeps its kind, with needsYou false.
  assert.deepEqual(effectiveTurn({ turn: "yours", needsYou: true }, show("e"), true), { turn: "yours", needsYou: false });
  assert.deepEqual(effectiveTurn({ turn: "working", needsYou: false }, show("f"), true), { turn: "working", needsYou: false });
  // Not archived: as before.
  assert.deepEqual(effectiveTurn({ turn: "yours", needsYou: true }, show("g")), { turn: "yours", needsYou: true });
  assert.deepEqual(effectiveTurn(null, show("h", { status: "awaiting-approval" })), { turn: "yours", needsYou: true });
});

test("offline list_specs, read_spec and read_messages give no spec of an archived repo as needing the user", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    await h.startConfig();
    // The last sync before the archive: the app's turn needs the user.
    await h.mirror.sync(specAddress(REPO, "asked"), {
      line: 1,
      event: { t: "2026-11-24T14:27:00Z", kind: "message", stage: "plan", id: "s-1", text: "Approve the plan?" },
      state: show("asked", { stage: "plan", status: "awaiting-approval" }),
      turn: { turn: "yours", needsYou: true },
    });
    // No turn from the app: the status rule would say yours.
    await h.mirror.sync(specAddress(REPO, "waiting"), {
      line: 1,
      event: { kind: "note" },
      state: show("waiting", { status: "awaiting-approval" }),
      turn: null,
    });
    // The pause line still arrived before the sync stopped.
    await h.mirror.sync(specAddress(REPO, "held"), {
      line: 1,
      event: { kind: "note" },
      state: show("held", { status: "awaiting-approval", paused: { at: "2026-11-24T14:00:00Z", by: "ross" } }),
      turn: null,
    });
    await h.configStore.setArchivedRepos([REPO], new Date());
    const { accessToken } = await signIn(t.base);
    const listed = async () => {
      const r = await callTool(t.base, accessToken, "list_specs", { repo: REPO, archived: true });
      const l = JSON.parse(r.content[0].text.split("\n").slice(1).join("\n"));
      return l.specs.length === 3 ? Object.fromEntries(l.specs.map((s: any) => [s.slug, s])) : null;
    };
    const bySlug = await eventually(listed);
    assert.deepEqual([bySlug.asked.turn, bySlug.asked.needsYou, bySlug.asked.archived], ["yours", false, true]);
    assert.deepEqual([bySlug.waiting.turn, bySlug.waiting.needsYou], ["archived", false]);
    assert.deepEqual([bySlug.held.turn, bySlug.held.needsYou], ["paused", false]);

    const read = await callTool(t.base, accessToken, "read_spec", { repo: REPO, slug: "waiting" });
    assert.match(read.content[0].text, /## Turn\n\narchived\. Needs the user: no\./);
    const asked = await callTool(t.base, accessToken, "read_spec", { repo: REPO, slug: "asked" });
    assert.match(asked.content[0].text, /## Turn\n\nyours\. Needs the user: no\./);

    // With no slug first: the message is still unread.
    const all = JSON.parse((await callTool(t.base, accessToken, "read_messages", {})).content[0].text);
    assert.deepEqual(all.specs.find((s: any) => s.slug === "asked")?.turn, { turn: "yours", needsYou: false });
    const messages = JSON.parse((await callTool(t.base, accessToken, "read_messages", { repo: REPO, slug: "asked" })).content[0].text);
    assert.deepEqual(messages.turn, { turn: "yours", needsYou: false });

    // The user unarchives the repo: the turns need the user again.
    await h.configStore.setArchivedRepos([], new Date());
    const back = await eventually(listed);
    assert.deepEqual([back.asked.turn, back.asked.needsYou], ["yours", true]);
    assert.deepEqual([back.waiting.turn, back.waiting.needsYou], ["yours", true]);
    assert.deepEqual([back.held.turn, back.held.needsYou], ["paused", false]);
  } finally {
    await t.close();
    await h.close();
  }
});

test("references R4.S4: offline list_specs and read_spec show the mirrored references; set_reference fails at once", async () => {
  const h = await harness(env);
  const t = await h.relay();
  try {
    const references = [
      { id: "1", title: "DEX ingest artifact", link: "https://claude.ai/artifact/KPMzkM9TWkVuZLNMqofLdY", status: "source", addedAt: "a" },
      { id: "2", link: "https://github.com/vendgogh/platform/pull/318", description: "The ingest PR", addedAt: "b" },
    ];
    await h.mirror.sync(specAddress(REPO, "dex"), { line: 1, event: { kind: "note" }, state: show("dex", { references }), turn: null });
    await h.mirror.sync(specAddress(REPO, "plain"), { line: 1, event: { kind: "note" }, state: show("plain"), turn: null });
    const { accessToken } = await signIn(t.base);

    await eventually(async () => {
      const list = await callTool(t.base, accessToken, "list_specs", { repo: REPO });
      const specs = JSON.parse(list.content[0].text.split("\n").slice(1).join("\n")).specs;
      const dex = specs.find((s: any) => s.slug === "dex");
      assert.deepEqual(dex.references, [
        { title: "DEX ingest artifact", link: "https://claude.ai/artifact/KPMzkM9TWkVuZLNMqofLdY", status: "source" },
        { title: "github.com · 318", link: "https://github.com/vendgogh/platform/pull/318", status: null, description: "The ingest PR" },
      ]);
      assert.equal(specs.find((s: any) => s.slug === "plain").references, undefined);
      return true;
    });

    const read = await callTool(t.base, accessToken, "read_spec", { repo: REPO, slug: "dex" });
    // The same text as the app's read_spec: the shown title of a reference with no title, and the description.
    assert.ok(
      read.content[0].text.includes(
        "## References\n\nThe outside sources of the spec. Change them with set_reference.\n\n" +
          "- DEX ingest artifact (source): https://claude.ai/artifact/KPMzkM9TWkVuZLNMqofLdY\n" +
          "- github.com · 318: https://github.com/vendgogh/platform/pull/318\n  The ingest PR",
      ),
      read.content[0].text,
    );
    const plain = await callTool(t.base, accessToken, "read_spec", { repo: REPO, slug: "plain" });
    assert.ok(!/## References/.test(plain.content[0].text));

    const set = await callTool(t.base, accessToken, "set_reference", { repo: REPO, slug: "dex", reference: "2", status: "merged" });
    assert.equal(set.isError, true);
    assert.match(set.content[0].text, /^The Mac is offline\./);
  } finally {
    await t.close();
    await h.close();
  }
});
