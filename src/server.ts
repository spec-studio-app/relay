// The relay: an MCP server over Streamable HTTP at /mcp, protected by the
// relay's own OAuth 2.1 server, and the agent WebSocket at /agent.
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import express, { type Express, type NextFunction, type Request, type Response, type Router } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { AgentHub } from "./agent.js";
import { SingleUserProvider, type OAuthStore } from "./oauth.js";
import { randomBytes } from "node:crypto";
import { pairCodeHash } from "./pairing.js";
import { RELAY_VERSION, WIRE_VERSION } from "./version.js";
import type { PayloadKey } from "./config.js";
import {
  LOCAL_TOOLS,
  TOOLS,
  UNKNOWN_LIST_COLLECTIONS_PREFIX,
  UNKNOWN_SET_REFERENCE_PREFIX,
  UPDATE_FOR_COLLECTIONS_TEXT,
  UPDATE_FOR_REFERENCES_TEXT,
  REFERENCES_NOT_ADDED_TEXT,
  referencesDropped,
} from "./tools.js";
import { consoleLogger, type Logger } from "./log.js";
import { PairLimit } from "./pairLimit.js";
import { Board } from "./phone/board.js";
import type { ApnsClient } from "./phone/apns.js";
import { PhoneHub, type PhoneHubOptions } from "./phone/hub.js";
import { NO_PUSHES, Pushes, type Clock } from "./phone/push.js";
import { phoneRouter } from "./phone/routes.js";
import type { Attachments } from "./attachments.js";
import type { PhoneStore } from "./store/types.js";
import type { AgentBackend } from "./backend.js";
import { OFFLINE_READ_TOOLS, type OfflineReader, type ToolText } from "./offline.js";

export interface LocalTools {
  answer(tool: string, args: Record<string, unknown>): Promise<ToolText>;
}

export { PairLimit } from "./pairLimit.js";

import { DEFAULT_CALL_TIMEOUT_MS } from "./config.js";
import { STORE_UNAVAILABLE_TEXT, StoreUnavailableError } from "./store/errors.js";

/** The mark of a request whose token the relay could not check: the store was down. */
const STORE_DOWN = "relayStoreUnavailable";

export const DEFAULT_PING_INTERVAL_MS = 20_000;
/** R6.S1: a call to a sleeping Mac answers "offline" in 5 seconds or less. */
export const DEFAULT_PROBE_TIMEOUT_MS = 3_000;

export interface RelayConfig {
  /** The public origin, e.g. https://relay.example.com. It is the OAuth issuer. */
  publicUrl: string;
  loginPasswordBcrypt: string;
  callTimeoutMs?: number;
  pingIntervalMs?: number;
  probeTimeoutMs?: number;
  /** The longest wait for the secret check of an agent upgrade. */
  agentAuthTimeoutMs?: number;
  /** How often the relay looks for messages that wait for the Mac while the agent is connected. */
  pendingScanMs?: number;
  /** A scan pushes again a message that still waits this long after its push. */
  resendAfterMs?: number;
  /** Try a failed state frame again after this time. */
  stateRetryMs?: number;
  /** After an incompatible hello, keep the socket open this long before the close. */
  incompatibleCloseMs?: number;
  /** Redirect URIs that clients may register, in addition to the defaults (see oauth.ts). */
  extraRedirectUris?: string[];
  /** The clock for the agent's last-seen and start times. */
  now?: () => Date;
  log?: Logger;
  /** The store for the agent hub (the agent wire version, paired secrets). */
  agentBackend?: AgentBackend;
  /** Answers for the read tools while the Mac is offline. */
  offline?: OfflineReader;
  /** The data keys for the codec endpoints. No endpoints when not given. */
  codecDataKeys?: PayloadKey[];
  /** The origin of the Temporal Web UI (CORS for the codec endpoints). */
  uiOrigin?: string;
  /** The largest /mcp request body in bytes (1 MB when not given). */
  mcpBodyLimit?: number;
  /** The OAuth clients and token hashes. In memory when not given. */
  oauthStore?: OAuthStore;
  /** The tools that the relay answers itself (send_message, read_messages, ...). */
  localTools?: (hub: AgentHub) => LocalTools;
  /** The iPhones (docs/phone-wire.md). Without it the relay has no phone hub. */
  phones?: PhoneDeps;
}

export interface PhoneDeps {
  store: PhoneStore;
  specs: PhoneHubOptions["specs"];
  benches: PhoneHubOptions["benches"];
  attachments: Attachments;
  /** The archived repo paths that the Mac sent last, or null when it sent no list. */
  archivedRepos: () => Promise<string[] | null>;
  /** Apple's push service, or null when the relay has no APNs key. */
  apns?: Pick<ApnsClient, "send"> | null;
  /** The clock of the notifications (the tests give their own). */
  pushClock?: Clock;
}

export interface Relay {
  app: Express;
  hub: AgentHub;
  /** The hub of the iPhones, when the relay has one. */
  phoneHub: PhoneHub | null;
  /** The store is open: read what the iPhones need. Before it, each phone call reads it itself. */
  startPhones(): void;
  /** Attach the agent WebSocket upgrade handler to an HTTP server. */
  attach(server: Server): void;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  close(): void;
}

export function createRelay(config: RelayConfig): Relay {
  const log = config.log ?? consoleLogger;
  const now = config.now ?? (() => new Date());
  const publicUrl = new URL(config.publicUrl);
  const mcpUrl = new URL("/mcp", publicUrl);

  const hub = new AgentHub({
    callTimeoutMs: config.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
    pingIntervalMs: config.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS,
    probeTimeoutMs: config.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    now,
    log,
    backend: config.agentBackend,
    authTimeoutMs: config.agentAuthTimeoutMs,
    pendingScanMs: config.pendingScanMs,
    resendAfterMs: config.resendAfterMs,
    stateRetryMs: config.stateRetryMs,
    incompatibleCloseMs: config.incompatibleCloseMs,
  });
  // The provider keeps the real clock: the SDK's bearer check compares token
  // expiry with Date.now().
  const provider = new SingleUserProvider({
    loginPasswordBcrypt: config.loginPasswordBcrypt,
    store: config.oauthStore,
    extraRedirectUris: config.extraRedirectUris ?? [],
    now: () => new Date(),
    log,
  });

  const localTools = config.localTools?.(hub);

  const app = express();
  // Traefik is the one proxy in front of the relay.
  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  // Access log: method, path (no query string), status and duration only.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const start = process.hrtime.bigint();
    res.on("finish", () => {
      if (req.path === "/healthz") return;
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      log({ method: req.method, path: req.path, status: res.statusCode, ms: Math.round(ms) });
    });
    next();
  });

  // Public, so it does not say whether the Mac is online.
  app.get("/healthz", (_req, res) => {
    res.status(200).json({ ok: true });
  });

  // Pairing: a pairing code mints the agent secret. The relay keeps only its hash.
  const pairLimit = new PairLimit();
  app.get("/agent/info", (_req, res) => {
    res.json({ relayVersion: RELAY_VERSION, wireVersion: WIRE_VERSION, mcpURL: mcpUrl.href });
  });
  app.post("/agent/pair", express.json({ limit: "4kb" }), async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const backend = config.agentBackend;
    const source = req.ip ?? "unknown";
    const code = typeof req.body?.code === "string" ? req.body.code : "";
    if (!backend || code.length === 0 || code.length > 64) {
      pairLimit.fail(source);
      res.status(403).json({ error: "The relay refused the pairing code." });
      return;
    }
    const codeHash = pairCodeHash(code);
    try {
      // A source with too many wrong codes (or too many wrong codes from all
      // sources) gets a query first, which adds nothing to the workflow history.
      // A correct code always passes, so a stranger cannot block the owner.
      if (pairLimit.limited(source) && !(await backend.pairCodeValid(codeHash))) {
        log({ event: "pair_limited", status: 429 });
        res.status(429).json({ error: "Too many wrong pairing codes. Wait 15 minutes, then try again." });
        return;
      }
    } catch (error) {
      log({ event: "pair_failed" });
      res.status(503).json({ error: error instanceof StoreUnavailableError && error.message !== STORE_UNAVAILABLE_TEXT ? error.message : "The relay cannot reach its store now. Try again later." });
      return;
    }
    const secret = randomBytes(32).toString("base64url");
    const secretHash = AgentHub.secretHash(`Bearer ${secret}`)!;
    let ok: boolean;
    try {
      ok = await backend.pair(codeHash, secretHash, now());
    } catch (error) {
      log({ event: "pair_failed" });
      res.status(503).json({ error: error instanceof StoreUnavailableError && error.message !== STORE_UNAVAILABLE_TEXT ? error.message : "The relay cannot reach its store now. Try again later." });
      return;
    }
    if (!ok) {
      pairLimit.fail(source);
      log({ event: "pair_refused", status: 403 });
      res.status(403).json({ error: "The relay refused the pairing code." });
      return;
    }
    log({ event: "paired" });
    res.json({ secret, relayVersion: RELAY_VERSION, mcpURL: mcpUrl.href });
  });
  app.post("/agent/unpair", async (req: Request, res: Response) => {
    const hash = AgentHub.secretHash(req.headers.authorization);
    const backend = config.agentBackend;
    if (!hash || !backend) {
      res.status(401).end();
      return;
    }
    let removed: boolean;
    try {
      // Only a paired secret may unpair: a stranger's bearer costs a query, not an update.
      if (!(await backend.verifyAgent(hash))) {
        log({ event: "unpair_refused", status: 401 });
        res.status(401).end();
        return;
      }
      removed = await backend.unpair(hash);
    } catch (error) {
      res.status(503).json({ error: error instanceof StoreUnavailableError && error.message !== STORE_UNAVAILABLE_TEXT ? error.message : "The relay cannot reach its store now. Try again later." });
      return;
    }
    if (!removed) {
      res.status(401).end();
      return;
    }
    hub.disconnect(hash);
    log({ event: "unpaired" });
    res.status(204).end();
  });

  let phoneHub: PhoneHub | null = null;
  let board: Board | null = null;
  let pushes: Pushes | null = null;
  if (config.phones && config.agentBackend) {
    const backend = config.agentBackend;
    const phones = config.phones;
    const theBoard = (board = new Board({ store: phones.store, archivedRepos: phones.archivedRepos, log }));
    if (phones.apns) pushes = new Pushes({ store: phones.store, board: theBoard, apns: phones.apns, log, clock: phones.pushClock });
    const thePushes = pushes;
    if (thePushes) hub.listen({ mac: () => {}, archived: () => {}, presence: (report) => thePushes.presence(report), seen: (thread, at) => thePushes.seen(thread, at) });
    const theHub = (phoneHub = new PhoneHub({
      store: phones.store,
      board: theBoard,
      specs: phones.specs,
      benches: phones.benches,
      attachments: phones.attachments,
      agent: hub,
      pushes: pushes ?? NO_PUSHES,
      now,
      log,
      pingIntervalMs: config.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS,
      authTimeoutMs: config.agentAuthTimeoutMs,
    }));
    app.use(
      phoneRouter({
        store: phones.store,
        verifyAgent: (hash) => backend.verifyAgent(hash),
        relayUrl: publicUrl.href.replace(/\/$/, ""),
        now,
        log,
        connected: (id) => theHub.connected(id),
        summary: (id) => theHub.summary(id),
        paired: (id) => theBoard.startCursors(id),
      }),
    );
  }

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: publicUrl,
      resourceServerUrl: mcpUrl,
      resourceName: "Spec Studio",
    }),
  );
  app.use(provider.loginRouter());
  if (config.codecDataKeys && config.codecDataKeys.length > 0) {
    // The codec endpoints decode Temporal payloads. They load on the first
    // codec request, so a relay without Temporal never loads the Temporal SDK.
    const dataKeys = config.codecDataKeys;
    let codec: Promise<Router> | null = null;
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path !== "/codec" && !req.path.startsWith("/codec/")) return next();
      codec ??= import("./codecServer.js").then(({ codecRouter }) =>
        codecRouter({ dataKeys, uiOrigin: config.uiOrigin, provider, passwordHash: config.loginPasswordBcrypt, log }),
      );
      codec.then((router) => router(req, res, next), next);
    });
  }

  // While the store is down, the token check cannot read the tokens. The SDK
  // would answer HTTP 500; the verifier marks the request instead, and the
  // routes below answer 503 with the store's text before any tool runs.
  const bearer = requireBearerAuth({
    verifier: {
      async verifyAccessToken(token) {
        try {
          return await provider.verifyAccessToken(token);
        } catch (error) {
          if (!(error instanceof StoreUnavailableError)) throw error;
          // The SDK needs an expiry; the mark stops the request before any tool.
          return { token: "", clientId: "", scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 60, extra: { [STORE_DOWN]: error.message || STORE_UNAVAILABLE_TEXT } };
        }
      },
    },
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  });
  /**
   * The answer while the store is down. No tool runs, because the token is not
   * checked: a tool call gets the store's text as its result (so Claude AI
   * shows it). The requests that need no store (initialize, tools/list) go on.
   */
  const storeDown = (req: Request, res: Response, next: NextFunction) => {
    const down = (req as Request & { auth?: { extra?: Record<string, unknown> } }).auth?.extra?.[STORE_DOWN];
    if (!down) return next();
    // The store's own text: "moving" while the relay moves its workflows to plugin-temporal.
    const text = typeof down === "string" ? down : STORE_UNAVAILABLE_TEXT;
    log({ event: "mcp_store_unavailable", path: req.path });
    if (req.method !== "POST") {
      res.status(503).set("Retry-After", "60").json({ jsonrpc: "2.0", error: { code: -32000, message: text }, id: null });
      return;
    }
    const answer = (message: unknown) => {
      const m = (message && typeof message === "object" ? message : {}) as { id?: unknown; method?: unknown };
      if (m.id === undefined) return null;
      if (m.method === "tools/call") {
        return { jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text }], isError: true } };
      }
      return { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: text } };
    };
    const body = req.body as unknown;
    const messages = Array.isArray(body) ? body : [body];
    // initialize, tools/list and notifications read no store and run no tool:
    // they go on, so the client connects and then sees the text at its tool call.
    if (!messages.some((m) => (m as { method?: unknown } | null)?.method === "tools/call")) return next();
    const answers = (Array.isArray(body) ? body.map(answer) : [answer(body)]).filter((a) => a !== null);
    if (answers.length === 0) {
      res.status(202).end();
      return;
    }
    res.status(200).json(Array.isArray(body) ? answers : answers[0]);
  };

  const mcpJson = express.json({ limit: config.mcpBodyLimit ?? 1024 * 1024 });
  app.post("/mcp", bearer, mcpJson, storeDown, async (req: Request, res: Response) => {
    // Stateless: one server and one transport for each request.
    const server = buildMcpServer(hub, log, config.offline, localTools);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      log({ event: "mcp_error", path: "/mcp" });
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
      }
    }
  });

  // The relay is stateless, so it has no stream for server messages.
  const methodNotAllowed = (_req: Request, res: Response) => {
    res
      .status(405)
      .set("Allow", "POST")
      .json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  };
  app.get("/mcp", bearer, storeDown, methodNotAllowed);
  app.delete("/mcp", bearer, storeDown, methodNotAllowed);

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!hub.handleUpgrade(req, socket, head) && !phoneHub?.handleUpgrade(req, socket, head)) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      socket.destroy();
    }
  };

  return {
    app,
    hub,
    phoneHub,
    startPhones: () => board?.start(),
    handleUpgrade,
    attach(server: Server) {
      server.on("upgrade", handleUpgrade);
    },
    close() {
      hub.close();
      phoneHub?.close();
      pushes?.close();
      board?.close();
    },
  };
}

/**
 * The notice that starts each tool result while the last agent hello failed
 * the handshake, or null. It reads the last sync time only then.
 */
async function mismatchNotice(hub: AgentHub, offline?: OfflineReader): Promise<string | null> {
  const agent = hub.lastAgent;
  if (!agent || agent.compatible) return null;
  // undefined: the relay cannot tell the time of the last sync, so the notice leaves it out.
  let lastSync: string | null | undefined;
  try {
    lastSync = offline?.lastSyncAt ? await offline.lastSyncAt() : undefined;
  } catch {
    lastSync = undefined;
  }
  return hub.mismatchNotice(lastSync);
}

function buildMcpServer(hub: AgentHub, log: Logger, offline?: OfflineReader, localTools?: LocalTools): McpServer {
  const server = new McpServer({ name: "spec-studio", version: RELAY_VERSION });
  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: tool.inputSchema },
      async (args: Record<string, unknown>) => {
        const start = Date.now();
        let result = await hub.call(tool.name, args ?? {});
        const fromMirror = result.offline === true && offline !== undefined && OFFLINE_READ_TOOLS.has(tool.name);
        if (fromMirror) result = await offline.answer(tool.name, args ?? {}, hub.offlineText());
        // An older Spec Studio has no list_collections: say what to do.
        if (tool.name === "list_collections" && result.text.startsWith(UNKNOWN_LIST_COLLECTIONS_PREFIX)) {
          result = { ...result, text: UPDATE_FOR_COLLECTIONS_TEXT };
        }
        // An older Spec Studio has no set_reference: say what to do.
        if (tool.name === "set_reference" && result.text.startsWith(UNKNOWN_SET_REFERENCE_PREFIX)) {
          result = { ...result, text: UPDATE_FOR_REFERENCES_TEXT };
        }
        // An older Spec Studio makes the spec and drops the references with no word: say so.
        if (tool.name === "make_spec" && referencesDropped(args ?? {}, result)) {
          result = { ...result, text: `${result.text.trimEnd()}\n${REFERENCES_NOT_ADDED_TEXT}` };
        }
        log({ event: "tool_call", tool: tool.name, ok: result.ok, offline: fromMirror || undefined, ms: Date.now() - start });
        const notice = await mismatchNotice(hub, offline);
        return {
          content: [{ type: "text" as const, text: notice ? `${notice}\n${result.text}` : result.text }],
          ...(result.ok ? {} : { isError: true }),
        };
      },
    );
  }
  if (localTools) {
    for (const tool of LOCAL_TOOLS) {
      server.registerTool(
        tool.name,
        { title: tool.title, description: tool.description, inputSchema: tool.inputSchema },
        async (args: Record<string, unknown>) => {
          const start = Date.now();
          const result = await localTools.answer(tool.name, args ?? {});
          log({ event: "tool_call", tool: tool.name, ok: result.ok, ms: Date.now() - start });
          const notice = await mismatchNotice(hub, offline);
          return {
            content: [{ type: "text" as const, text: notice ? `${notice}\n${result.text}` : result.text }],
            ...(result.ok ? {} : { isError: true }),
          };
        },
      );
    }
  }
  return server;
}
