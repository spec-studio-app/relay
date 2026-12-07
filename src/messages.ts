// The tools send_message, read_messages, upload_attachment, list_chats and list_benches.
// They use the spec store and the bench store, with the Mac online or offline.
// A repo with a slug means the spec; a repo with no slug means the repo's
// bench; a bench name means a view, area or Workspace bench (a scope bench).
import { repoKeyOf, scopeKindOf } from "./store/address.js";
import { BenchNotFoundError, BenchRefusedError, SpecClosingError, SpecDroppedError, SpecNotFoundError, StoreMovingError, StoreRefusedError, StoreUnavailableError } from "./store/errors.js";
import type { BenchStore, SpecStore } from "./store/types.js";
import type { ToolText } from "./offline.js";
import type { Attachment, BenchAddress, BenchMessage, BenchScope, BenchState, Message, SpecAddress, StatusChange, Turn } from "./rules/types.js";
import type { ReadResult } from "./rules/specRules.js";
import { BENCH_ARCHIVED_REFUSAL, BENCH_ARCHIVED_TEXT, BENCH_GONE_TEXT, SCOPE_BENCH_GONE_TEXT, effectiveTurn, pauseOf } from "./rules/types.js";
import { limitText, NO_BUCKET_TEXT, type AttachmentOwner, type Attachments } from "./attachments.js";

export const READ_WAIT_MS = 20_000;
const POLL_MS = 1000;

export interface MessageToolsOptions {
  specs: SpecStore;
  /** Push a new message to the Mac when the agent is connected. */
  push: (spec: SpecAddress, message: Message) => void;
  /** The benches. Without it a slug is required. */
  benches?: BenchStore;
  /** Push a new bench message to the Mac. False when no agent that takes bench messages is connected. */
  pushBench?: (bench: BenchAddress, message: BenchMessage) => boolean;
  /** True when the connected Mac takes bench messages, false when it does not, null when no Mac is connected. */
  macTakesBenches?: () => boolean | null;
  /** The repo paths of the Mac's last hello, or null. */
  helloRepos?: () => Promise<string[] | null>;
  /** The archived repo paths that the Mac sent last, or null when it sent no list. */
  archivedRepos?: () => Promise<string[] | null>;
  attachments: Attachments;
  /** How long read_messages waits for a new message (tests set less). */
  waitMs?: number;
  /** The time of the newest sync of any spec, for the "no synced spec" error. */
  lastSyncAt?: () => Promise<string | null>;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The line of a send_message answer and an offline read_spec for a spec of an archived repo. */
export const ARCHIVED_REPO_TEXT = BENCH_ARCHIVED_TEXT;

/** The refusal text of a bench: an archived bench says how to message it again. */
function benchRefusal(reason: string): string {
  if (reason === BENCH_ARCHIVED_TEXT) return BENCH_ARCHIVED_REFUSAL;
  // A current app sends no bench of a repo: the bench became a chat.
  if (reason === BENCH_GONE_TEXT) return `${reason} ${BENCH_NOW_CHAT_TEXT}`;
  return reason;
}

/** The note after the gone text of a repo bench: a current Spec Studio has chats in place of the bench of a repo. */
export const BENCH_NOW_CHAT_TEXT =
  "A current Spec Studio has chats in place of the bench of a repo. Call list_chats and give the chat argument.";

/** The tool's text when the relay has no bench for the repo. */
export function noBenchText(repo: string): string {
  return `The relay has no bench for the repo "${repo}". Call list_repos for the repo paths.`;
}

/** The tool's text when the connected Mac runs a Spec Studio that does not take bench messages. */
export const OLD_APP_BENCH_TEXT =
  "The Spec Studio on the Mac does not take bench messages. Update Spec Studio on the Mac to message a bench.";

/** The answer of list_benches when the Mac reported no scope bench. */
export const NO_SCOPE_BENCHES_TEXT =
  "The Mac reported no view, area or Workspace bench. An older Spec Studio reports none.";

/** The answer of list_chats when the Mac reported no chat. */
export const NO_CHATS_TEXT = "The Mac reported no chat. An older Spec Studio reports none.";

/** The tool's text when no chat has the name or the address. */
export function noChatText(name: string): string {
  return `The Mac reported no chat with the title or address "${name}". Call list_chats for the chats.`;
}

/** The chat argument of send_message, read_messages and upload_attachment: the address or the title. `bench` is the old alias. */
function chatArg(args: Record<string, unknown>): string | undefined {
  return str(args.chat) ?? str(args.bench);
}

/**
 * The tool's text when the old bench argument finds no entry. The argument is
 * an alias of chat, so the text points to list_chats first: list_benches shows no chat.
 */
export function noScopeBenchText(name: string): string {
  return `The Mac reported no chat or bench with the name "${name}". Call list_chats for the chats, or list_benches for the benches of an older Spec Studio.`;
}

/** A scope bench as a refusal names it: "<kind> <name>". */
function scopeLabel(scope: BenchScope): string {
  return `${scope.kind} ${scope.name}`;
}

/** A name as a bench argument compares it: no case, and single spaces. */
function nameKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

/** The order of the kinds in list_benches. */
const KIND_ORDER = { workspace: 0, area: 1, view: 2, chat: 3 } as const;

/** The last part of a repo path: its name. */
function repoName(path: string): string {
  const parts = path.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] ?? path;
}

/** A scope bench as an answer names it: its name and kind, and for a chat its address, which tells two chats with one title apart. */
function scopeShown(scope: BenchScope, repoKey: string): { name: string; kind: string; chat?: string } {
  return { name: scope.name, kind: scope.kind, ...(scope.kind === "chat" ? { chat: repoKey } : {}) };
}

/**
 * A bench message as read_messages shows it: its repo and "bench": true in
 * place of the spec. A message of a scope bench has its name and kind (and a
 * chat its address) in place of the repo.
 */
function shownBench(message: BenchMessage, repo: string | undefined, scope?: BenchScope, repoKey?: string) {
  return {
    seq: message.seq,
    id: message.id,
    from: message.from,
    bench: true as const,
    ...(scope ? scopeShown(scope, repoKey ?? message.bench.repoKey) : { repo: repo ?? message.bench.repo ?? null }),
    text: message.text,
    ...(message.replyTo ? { replyTo: message.replyTo } : {}),
    ...(message.attachments ? { attachments: message.attachments } : {}),
    createdAt: message.createdAt,
  };
}

/** The text of a read whose spec changed after the thread's newest message. */
export const STALE_TEXT = "The spec changed after the last message. Use read_spec for the current state.";

/** The spec's latest status change and turn, and the stale text when the spec changed after the thread's newest message. */
export function freshness(result: ReadResult): { changed: StatusChange | null; turn: Turn | null; stale?: string } {
  return {
    changed: result.changed ?? null,
    turn: result.turn ?? null,
    ...(result.stale === true ? { stale: STALE_TEXT } : {}),
  };
}

/** A message as read_messages shows it. */
function shown(message: Message, repo: string | undefined) {
  return {
    seq: message.seq,
    id: message.id,
    from: message.from,
    spec: { repo: repo ?? null, slug: message.spec.slug },
    stage: message.stage,
    text: message.text,
    ...(message.replyTo ? { replyTo: message.replyTo } : {}),
    ...(message.attachments ? { attachments: message.attachments } : {}),
    createdAt: message.createdAt,
  };
}

export class MessageTools {
  constructor(private readonly o: MessageToolsOptions) {}

  private get waitMs(): number {
    return this.o.waitMs ?? READ_WAIT_MS;
  }

  async answer(tool: string, args: Record<string, unknown>): Promise<ToolText> {
    try {
      if (tool === "send_message") return await this.send(args);
      if (tool === "read_messages") return await this.read(args);
      if (tool === "upload_attachment") return await this.upload(args);
      if (tool === "list_chats") return await this.listChats();
      if (tool === "list_benches") return await this.listBenches();
      return { ok: false, text: `The relay has no tool ${tool}.` };
    } catch (error) {
      if (error instanceof SpecDroppedError) {
        return { ok: false, text: `${error.message} It takes no more messages.` };
      }
      if (error instanceof SpecClosingError) {
        return { ok: false, text: `${error.message} It takes no more messages.` };
      }
      if (error instanceof SpecNotFoundError) {
        return { ok: false, text: `The relay has no synced spec with this repo and slug. ${await this.lastSyncText()} Check them with list_specs.` };
      }
      if (error instanceof BenchRefusedError) return { ok: false, text: benchRefusal(error.message) };
      if (error instanceof BenchNotFoundError) {
        const name = chatArg(args);
        const missing = str(args.chat) ? noChatText(name!) : name ? noScopeBenchText(name) : "";
        return { ok: false, text: missing || (await this.noBench(str(args.repo) ?? "")) };
      }
      if (error instanceof StoreUnavailableError) return { ok: false, text: error.message };
      if (error instanceof StoreRefusedError) return { ok: false, text: `The relay's store refused the call: ${error.message}` };
      return { ok: false, text: "The relay cannot reach its store now. Try again later." };
    }
  }

  /** The time of the last sync of any spec, so a caller can tell a stopped sync from a wrong slug. */
  private async lastSyncText(): Promise<string> {
    if (!this.o.lastSyncAt) return "";
    try {
      const at = await this.o.lastSyncAt();
      return at ? `The last sync of any spec was at ${at}.` : "No spec has synced to this relay.";
    } catch {
      return "";
    }
  }

  /**
   * No bench for the repo: an old app on the Mac (it has the repo, but sends no
   * benches frame), or a repo that the Mac does not have.
   */
  private async noBench(repo: string): Promise<string> {
    if (this.o.macTakesBenches?.() !== false) return noBenchText(repo);
    const repos = (await this.o.helloRepos?.()) ?? [];
    const known = repos.some((path) => path === repo || repoKeyOf(path) === repoKeyOf(repo) || repoName(path) === repo);
    return known ? OLD_APP_BENCH_TEXT : noBenchText(repo);
  }

  /**
   * The bench of a repo: by its path, or by its name when one bench has that
   * name. By name, an active bench wins over an archived bench. Null when the
   * relay has no bench for the repo.
   */
  private async findBench(repo: string): Promise<BenchState | null> {
    const benches = this.o.benches!;
    const byPath = await benches.get({ repoKey: repoKeyOf(repo) });
    if (byPath) return byPath;
    if (repo.includes("/")) return null;
    // Bench records stay after a repo moves or leaves Spec Studio: a name
    // matches only the benches of the Mac's last benches frame, and the archived benches.
    const named = (await benches.list()).filter(
      (d) => d.memo.repo && repoName(d.memo.repo) === repo && d.memo.reason !== BENCH_GONE_TEXT,
    );
    // An archived bench matches only when no active bench has the name, so that
    // its archived answer still works by name.
    const active = named.filter((d) => d.memo.reason !== BENCH_ARCHIVED_TEXT);
    const matches = active.length > 0 ? active : named;
    if (matches.length > 1) {
      throw new BenchRefusedError(`More than one repo has the name "${repo}". Give the repo path from list_repos.`);
    }
    if (matches.length === 1) return benches.get({ repoKey: matches[0].repoKey });
    // A bench on the retry list of the move to plugin-temporal is not in the list yet (src/store/gate.ts).
    const moving = (benches as { movingCount?: () => number }).movingCount?.() ?? 0;
    if (moving > 0) throw new StoreMovingError(`the benches of ${moving} repo(s), maybe the bench of "${repo}",`);
    return null;
  }

  /**
   * The scope benches that the Mac reported in its last benches frame: each
   * view, area and Workspace bench with its name, kind and reach.
   */
  private async scopeBenches() {
    const listed = await this.o.benches!.list();
    return listed.flatMap((d) =>
      scopeKindOf(d.repoKey) && d.memo.scope && d.memo.reason !== SCOPE_BENCH_GONE_TEXT ? [{ repoKey: d.repoKey, memo: d.memo, scope: d.memo.scope }] : [],
    );
  }

  /**
   * The scope bench with this name (no case), or "<kind> <name>". Two matches
   * are a refusal that names each bench; no match is the tool's error text.
   */
  private async findScopeBench(name: string, chat = false): Promise<{ state: BenchState; scope: BenchScope } | string> {
    const noMatch = chat ? noChatText(name) : noScopeBenchText(name);
    const want = nameKey(name);
    const listed = await this.scopeBenches();
    // An address always finds its one entry, even when a title is the same text.
    const byAddress = listed.filter((d) => d.repoKey.toLowerCase() === want);
    const matches =
      byAddress.length > 0
        ? byAddress
        : listed.filter((d) => nameKey(d.scope.name) === want || nameKey(scopeLabel(d.scope)) === want);
    if (matches.length > 1) {
      // Chats often have the same title ("New chat"): only the address tells them apart.
      if (matches.some((d) => d.scope.kind === "chat")) {
        const each = matches
          .map((d) => (d.scope.kind === "chat" ? `"${d.scope.name}" (${d.repoKey})` : `"${scopeLabel(d.scope)}"`))
          .sort();
        const first = matches.find((d) => d.scope.kind === "chat")!.repoKey;
        throw new BenchRefusedError(
          `More than one chat has the title "${name}": ${each.join(", ")}. Give the address, for example ${first}.`,
        );
      }
      const names = matches.map((d) => `"${scopeLabel(d.scope)}"`).sort();
      throw new BenchRefusedError(
        `More than one bench has the name "${name}": ${names.join(", ")}. Give the kind and the name, for example ${names[0]}.`,
      );
    }
    if (matches.length === 0) return noMatch;
    const state = await this.o.benches!.get({ repoKey: matches[0].repoKey });
    if (!state) return noMatch;
    return { state, scope: state.scope ?? matches[0].scope };
  }

  /** The check of a bench argument: no repo and no slug with it, and a relay with benches. Null when it is valid. */
  private benchArgText(args: Record<string, unknown>): string | null {
    if (str(args.repo) || str(args.slug)) {
      return str(args.chat)
        ? "Give the chat or the repo, not both. A chat takes no slug."
        : "Give the bench or the repo, not both. A bench takes no slug.";
    }
    if (!this.o.benches) return "The relay keeps no benches.";
    return null;
  }

  /** list_chats: the chats that the Mac reported, each with its title, state, touched repos and address. */
  private async listChats(): Promise<ToolText> {
    if (!this.o.benches) return { ok: false, text: "The relay keeps no chats." };
    const chats = (await this.scopeBenches())
      .filter((d) => d.scope.kind === "chat")
      .map((d) => ({
        chat: d.repoKey,
        title: d.scope.name,
        touched: d.scope.touched ?? [],
        reach: d.scope.reach,
        open: d.memo.open,
        turn: d.memo.turn,
        canMessage: d.memo.canMessage,
        ...(d.memo.canMessage ? {} : { reason: d.memo.reason }),
        stateAt: d.memo.stateAt,
      }))
      .sort((a, b) => a.title.localeCompare(b.title) || a.chat.localeCompare(b.chat));
    if (chats.length === 0) return { ok: true, text: NO_CHATS_TEXT };
    return { ok: true, text: JSON.stringify({ chats }, null, 2) };
  }

  /** list_benches: the view, area and Workspace entries of an older app (an alias of list_chats for old kinds). */
  private async listBenches(): Promise<ToolText> {
    if (!this.o.benches) return { ok: false, text: "The relay keeps no benches." };
    const benches = (await this.scopeBenches())
      .filter((d) => d.scope.kind !== "chat")
      .map((d) => ({
        bench: d.scope.name,
        kind: d.scope.kind,
        reach: d.scope.reach,
        open: d.memo.open,
        turn: d.memo.turn,
        canMessage: d.memo.canMessage,
        ...(d.memo.canMessage ? {} : { reason: d.memo.reason }),
        stateAt: d.memo.stateAt,
      }))
      .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.bench.localeCompare(b.bench));
    if (benches.length === 0) return { ok: true, text: NO_SCOPE_BENCHES_TEXT };
    return { ok: true, text: JSON.stringify({ benches }, null, 2) };
  }

  /** The attachments of a message, from their object keys. A string is the tool's error. */
  private async attachmentsOf(args: Record<string, unknown>, owner: AttachmentOwner, what: string): Promise<Attachment[] | string> {
    const keys = Array.isArray(args.attachments) ? args.attachments.filter((k): k is string => typeof k === "string") : [];
    const attachments: Attachment[] = [];
    if (keys.length > 0 && !this.o.attachments.enabled) return NO_BUCKET_TEXT;
    for (const key of keys) {
      const found = this.o.attachments.belongsTo(key, owner) ? await this.o.attachments.describe(key) : null;
      if (!found) return `The relay has no attachment ${key} for this ${what}. Upload it with upload_attachment.`;
      attachments.push(found);
    }
    return attachments;
  }

  private async send(args: Record<string, unknown>): Promise<ToolText> {
    const repo = str(args.repo);
    const slug = str(args.slug);
    const text = str(args.text);
    const name = chatArg(args);
    if (name) {
      const refused = this.benchArgText(args);
      if (refused) return { ok: false, text: refused };
      if (!text) return { ok: false, text: `Give the ${str(args.chat) ? "chat" : "bench"} and the text.` };
      return this.sendToScopeBench(name, text, args);
    }
    if (!slug && this.o.benches) {
      if (!repo || !text) return { ok: false, text: "Give the repo and the text." };
      return this.sendToBench(repo, text, args);
    }
    if (!repo || !slug || !text) return { ok: false, text: "Give the repo, the slug and the text." };
    const spec: SpecAddress = { repoKey: repoKeyOf(repo), slug, repo };
    const attachments = await this.attachmentsOf(args, spec, "spec");
    if (typeof attachments === "string") return { ok: false, text: attachments };
    const { seq, message } = await this.o.specs.send(spec, {
      text,
      replyTo: str(args.replyTo),
      ...(attachments.length > 0 ? { attachments } : {}),
    });
    this.o.push(spec, message);
    const paused = await this.pausedText(spec);
    const archived = await this.isArchived(spec.repoKey);
    const lines = [paused, archived ? ARCHIVED_REPO_TEXT : null].filter((line): line is string => line !== null);
    return {
      ok: true,
      text:
        JSON.stringify({
          seq,
          id: message.id,
          spec: { repo, slug },
          createdAt: message.createdAt,
          ...(paused ? { paused: true } : {}),
          ...(archived ? { archived: true } : {}),
        }) + lines.map((line) => `\n${line}`).join(""),
    };
  }

  /**
   * The freshness of a read. The workflow's turn does not know the archived
   * list: a spec of an archived repo never needs the user.
   */
  private async freshness(spec: { repoKey: string; slug: string }, result: ReadResult): Promise<ReturnType<typeof freshness>> {
    const fresh = freshness(result);
    if (!(await this.isArchived(spec.repoKey))) return fresh;
    try {
      const state = await this.o.specs.state({ repoKey: spec.repoKey, slug: spec.slug });
      if (state) return { ...fresh, turn: effectiveTurn(state.turn, state.state, true) };
    } catch {
      // The turn of the read, with needsYou false.
    }
    return { ...fresh, turn: fresh.turn ? { turn: fresh.turn.turn, needsYou: false } : { turn: "archived", needsYou: false } };
  }

  /** True when the repo is in the archived list that the Mac sent last. A store error gives false: the message is stored. */
  private async isArchived(repoKey: string): Promise<boolean> {
    try {
      const archived = (await this.o.archivedRepos?.()) ?? [];
      return archived.some((path) => repoKeyOf(path) === repoKey);
    } catch {
      return false;
    }
  }

  /**
   * "The spec is paused: <note>" when the mirrored state of the spec has a
   * `paused` field and the spec is not merged, else null. A store error gives
   * null: the message is stored.
   */
  private async pausedText(spec: SpecAddress): Promise<string | null> {
    try {
      const state = await this.o.specs.state({ repoKey: spec.repoKey, slug: spec.slug });
      const paused = pauseOf(state?.state ?? null);
      if (!paused) return null;
      return paused.note ? `The spec is paused: ${paused.note}` : "The spec is paused.";
    } catch {
      return null;
    }
  }

  /** send_message with no slug: the message goes to the repo's bench. */
  private async sendToBench(repo: string, text: string, args: Record<string, unknown>): Promise<ToolText> {
    const state = await this.findBench(repo);
    if (!state) return { ok: false, text: await this.noBench(repo) };
    if (!state.canMessage) throw new BenchRefusedError(state.reason);
    const bench: BenchAddress = state.bench;
    const attachments = await this.attachmentsOf(args, { ...bench, bench: true }, "bench");
    if (typeof attachments === "string") return { ok: false, text: attachments };
    const { seq, message } = await this.o.benches!.send(bench, {
      text,
      replyTo: str(args.replyTo),
      ...(attachments.length > 0 ? { attachments } : {}),
    });
    const pushed = this.o.pushBench?.(bench, message) ?? false;
    const path = bench.repo ?? repo;
    const note = pushed
      ? `The message is queued for the bench of the repo ${path}.`
      : `The message is queued for the bench of the repo ${path}. It waits for the Mac, and the Mac takes it after it connects.`;
    return {
      ok: true,
      text: JSON.stringify({ seq, id: message.id, bench: { repo: path }, createdAt: message.createdAt, note }),
    };
  }

  /** send_message with a bench name: the message goes to that view, area or Workspace bench. */
  private async sendToScopeBench(name: string, text: string, args: Record<string, unknown>): Promise<ToolText> {
    const found = await this.findScopeBench(name, !!str(args.chat));
    if (typeof found === "string") return { ok: false, text: found };
    const { state, scope } = found;
    if (!state.canMessage) throw new BenchRefusedError(state.reason);
    const bench: BenchAddress = { repoKey: state.bench.repoKey };
    const attachments = await this.attachmentsOf(args, { ...bench, bench: true }, scope.kind === "chat" ? "chat" : "bench");
    if (typeof attachments === "string") return { ok: false, text: attachments };
    const { seq, message } = await this.o.benches!.send(bench, {
      text,
      replyTo: str(args.replyTo),
      ...(attachments.length > 0 ? { attachments } : {}),
    });
    const pushed = this.o.pushBench?.(bench, message) ?? false;
    const label = scope.kind === "chat" ? `the chat ${scope.name} (${bench.repoKey})` : `the ${scope.kind} bench ${scope.name}`;
    const note = pushed
      ? `The message is queued for ${label}.`
      : `The message is queued for ${label}. It waits for the Mac, and the Mac takes it after it connects.`;
    return {
      ok: true,
      text: JSON.stringify({ seq, id: message.id, bench: scopeShown(scope, state.bench.repoKey), createdAt: message.createdAt, note }),
    };
  }

  /** read_messages with a bench name: the messages of that bench after the cursor. */
  private async readScopeBench(name: string, args: Record<string, unknown>): Promise<ToolText> {
    const found = await this.findScopeBench(name, !!str(args.chat));
    if (typeof found === "string") return { ok: false, text: found };
    const { state, scope } = found;
    const after = typeof args.after === "number" ? args.after : undefined;
    const result = await this.o.benches!.read({ repoKey: state.bench.repoKey }, after, this.waitMs);
    const messages = await this.withUrls(result.messages.map((m) => shownBench(m, undefined, scope, state.bench.repoKey)));
    const cursor = messages.length > 0 ? messages[messages.length - 1].seq : (after ?? 0);
    return {
      ok: true,
      text: JSON.stringify({ bench: scopeShown(scope, state.bench.repoKey), stateAt: result.stateAt, cursor, messages }, null, 2),
    };
  }

  private async read(args: Record<string, unknown>): Promise<ToolText> {
    const repo = str(args.repo);
    const slug = str(args.slug);
    const name = chatArg(args);
    if (name) {
      const refused = this.benchArgText(args);
      if (refused) return { ok: false, text: refused };
      return this.readScopeBench(name, args);
    }
    if (!slug && repo && this.o.benches) return this.readBench(repo, args);
    if (slug) {
      if (!repo) return { ok: false, text: "Give the repo with the slug." };
      const after = typeof args.after === "number" ? args.after : undefined;
      const spec = { repoKey: repoKeyOf(repo), slug };
      const result = await this.o.specs.read(spec, after, this.waitMs);
      const messages = await this.withUrls(result.messages.map((m) => shown(m, repo)));
      const cursor = messages.length > 0 ? messages[messages.length - 1].seq : (after ?? 0);
      return {
        ok: true,
        text: JSON.stringify(
          { spec: { repo, slug }, stage: result.stage, syncedAt: result.syncedAt, ...(await this.freshness(spec, result)), cursor, messages },
          null,
          2,
        ),
      };
    }
    return this.readAll(repo);
  }

  /** read_messages with a repo and no slug: the messages of the repo's bench after the cursor. */
  private async readBench(repo: string, args: Record<string, unknown>): Promise<ToolText> {
    const state = await this.findBench(repo);
    if (!state) return { ok: false, text: await this.noBench(repo) };
    const after = typeof args.after === "number" ? args.after : undefined;
    const result = await this.o.benches!.read(state.bench, after, this.waitMs);
    const path = state.bench.repo ?? repo;
    const messages = await this.withUrls(result.messages.map((m) => shownBench(m, path)));
    const cursor = messages.length > 0 ? messages[messages.length - 1].seq : (after ?? 0);
    return {
      ok: true,
      text: JSON.stringify({ bench: { repo: path }, stateAt: result.stateAt, cursor, messages }, null, 2),
    };
  }

  /** Add a signed download URL (15 minutes) to each attachment with an object key. */
  private async withUrls<T extends { attachments?: Attachment[] }>(messages: T[]): Promise<T[]> {
    if (!this.o.attachments.enabled) return messages;
    return Promise.all(
      messages.map(async (m) => {
        if (!m.attachments) return m;
        const attachments = await Promise.all(
          m.attachments.map(async (a) => {
            const url = a.objectKey ? await this.o.attachments.downloadUrl(a.objectKey).catch(() => null) : null;
            return url ? { ...a, url } : a;
          }),
        );
        return { ...m, attachments };
      }),
    );
  }

  private async upload(args: Record<string, unknown>): Promise<ToolText> {
    const repo = str(args.repo);
    const slug = str(args.slug);
    const filename = str(args.filename);
    const contentType = str(args.contentType);
    // Wrapped base64 (for example 76-character lines) is valid: drop the whitespace first.
    const base64 = str(args.base64)?.replace(/\s+/g, "");
    const name = chatArg(args);
    if (name) {
      const refused = this.benchArgText(args);
      if (refused) return { ok: false, text: refused };
    }
    const toBench = !slug && this.o.benches !== undefined;
    if (!filename || !contentType || !base64 || (!name && (!repo || (!slug && !toBench)))) {
      return {
        ok: false,
        text: name
          ? `Give the ${str(args.chat) ? "chat" : "bench"}, the filename, the contentType and the base64 contents.`
          : toBench
            ? "Give the repo, the filename, the contentType and the base64 contents."
            : "Give the repo, the slug, the filename, the contentType and the base64 contents.",
      };
    }
    if (!this.o.attachments.enabled) return { ok: false, text: NO_BUCKET_TEXT };
    const max = this.o.attachments.maxBytes;
    // Check the size before the decode: base64 is 4 characters for 3 bytes.
    const estimate = Math.floor((base64.replace(/=+$/, "").length * 3) / 4);
    if (estimate > max) return { ok: false, text: `The file is ${estimate} bytes. ${limitText(max)}` };
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(base64)) {
      return { ok: false, text: "The base64 contents are not valid." };
    }
    const body = Buffer.from(base64, "base64");
    if (body.length > max) return { ok: false, text: `The file is ${body.length} bytes. ${limitText(max)}` };
    let owner: AttachmentOwner;
    if (name) {
      const found = await this.findScopeBench(name, !!str(args.chat));
      if (typeof found === "string") return { ok: false, text: found };
      owner = { repoKey: found.state.bench.repoKey, bench: true };
    } else if (slug) {
      const spec: SpecAddress = { repoKey: repoKeyOf(repo!), slug, repo: repo! };
      if (!(await this.o.specs.state(spec))) throw new SpecNotFoundError();
      owner = spec;
    } else {
      const state = await this.findBench(repo!);
      if (!state) return { ok: false, text: await this.noBench(repo!) };
      owner = { ...state.bench, bench: true };
    }
    const attachment = await this.o.attachments.upload(owner, filename, contentType, body);
    return { ok: true, text: JSON.stringify(attachment) };
  }

  /**
   * The unread messages of every spec of this deploy (PendingForCoordinator).
   * With no repo, the unread messages of every bench too.
   */
  private async readAll(repo: string | undefined): Promise<ToolText> {
    const end = Date.now() + this.waitMs;
    for (;;) {
      const listed = await this.o.specs.list({
        pendingForCoordinator: true,
        repoKey: repo ? repoKeyOf(repo) : undefined,
      });
      const specs: Array<
        { repo: string | null; slug: string; stage: string; cursor: number } & ReturnType<typeof freshness>
      > = [];
      const benches: Array<{ repo: string | null; cursor: number } | { name: string; kind: string; chat?: string; cursor: number }> = [];
      const messages: Array<ReturnType<typeof shown> | ReturnType<typeof shownBench>> = [];
      for (const item of listed) {
        const result = await this.o.specs.read(item, undefined, 0, true).catch(() => null);
        if (!result || result.messages.length === 0) continue;
        const path = item.memo?.repo ?? undefined;
        messages.push(...result.messages.map((m) => shown(m, path)));
        specs.push({
          repo: path ?? null,
          slug: item.slug,
          stage: result.stage,
          ...(await this.freshness(item, result)),
          cursor: result.messages[result.messages.length - 1].seq,
        });
      }
      if (!repo && this.o.benches) {
        for (const item of await this.o.benches.list({ pendingForCoordinator: true })) {
          const result = await this.o.benches.read(item, undefined, 0, true).catch(() => null);
          if (!result || result.messages.length === 0) continue;
          const cursor = result.messages[result.messages.length - 1].seq;
          // A scope bench shows its name and kind in place of the repo.
          const scope = scopeKindOf(item.repoKey) ? item.memo.scope : undefined;
          if (scope) {
            messages.push(...result.messages.map((m) => shownBench(m, undefined, scope, item.repoKey)));
            benches.push({ ...scopeShown(scope, item.repoKey), cursor });
            continue;
          }
          const path = item.memo.repo ?? undefined;
          messages.push(...result.messages.map((m) => shownBench(m, path)));
          benches.push({ repo: path ?? null, cursor });
        }
      }
      if (messages.length > 0 || Date.now() >= end) {
        messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const body = this.o.benches ? { specs, benches, messages: await this.withUrls(messages) } : { specs, messages: await this.withUrls(messages) };
        return { ok: true, text: JSON.stringify(body, null, 2) };
      }
      await sleep(Math.min(POLL_MS, Math.max(0, end - Date.now())));
    }
  }
}
