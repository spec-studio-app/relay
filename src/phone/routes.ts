// The HTTP routes of the iPhones (docs/phone-wire.md): the Mac makes a pairing
// code, lists the phones and removes one with its agent secret; a phone pairs
// with the code, and unpairs itself with its own secret. The relay keeps only
// the hash of a phone's secret, in another document than the agent secrets,
// so a phone's secret opens nothing but the phone routes.
import { randomBytes } from "node:crypto";
import express, { type Request, type Response, type Router } from "express";
import { AgentHub } from "../agent.js";
import type { Logger } from "../log.js";
import { PairLimit } from "../pairLimit.js";
import { newPairCode, pairCodeHash } from "../pairing.js";
import { PHONE_CODE_TTL_MS } from "../rules/phoneRules.js";
import { STORE_UNAVAILABLE_TEXT, StoreUnavailableError } from "../store/errors.js";
import type { PhoneStore } from "../store/types.js";
import { RELAY_VERSION } from "../version.js";

export interface PhoneRoutesOptions {
  store: PhoneStore;
  verifyAgent(hash: string): Promise<boolean>;
  /** The public URL of the relay, with no slash at the end. */
  relayUrl: string;
  now: () => Date;
  log: Logger;
  /** True when the phone has an open socket. */
  connected?: (phoneId: string) => boolean;
  /** The widget's data for this phone. */
  summary?: (phoneId: string) => Promise<object>;
  /** After a new phone paired. */
  paired?: (phoneId: string) => Promise<void>;
}

const MAX_NAME = 100;

/** The name of a phone from a frame or a request, or null. */
export function phoneName(value: unknown): string | null {
  const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, MAX_NAME) : "";
  return name || null;
}

export function phoneRouter(o: PhoneRoutesOptions): Router {
  const router = express.Router();
  const limit = new PairLimit(undefined, () => o.now().getTime());

  const unavailable = (res: Response, error: unknown) => {
    o.log({ event: "phone_store_unavailable" });
    const text = error instanceof StoreUnavailableError ? error.message : STORE_UNAVAILABLE_TEXT;
    res.status(503).set("Retry-After", "60").json({ error: text });
  };

  /** Run the handler for a paired Mac. Else 401, or 503 when the store is not available. */
  const forMac = (handler: (req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const hash = AgentHub.secretHash(req.headers.authorization);
    try {
      if (!hash || !(await o.verifyAgent(hash))) {
        res.status(401).end();
        return;
      }
      await handler(req, res);
    } catch (error) {
      unavailable(res, error);
    }
  };

  /** Run the handler for a paired phone. Else 401, or 503 when the store is not available. */
  const forPhone = (handler: (phoneId: string, req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const hash = AgentHub.secretHash(req.headers.authorization);
    try {
      const phoneId = hash ? await o.store.phoneOf(hash) : null;
      if (!phoneId) {
        res.status(401).end();
        return;
      }
      await handler(phoneId, req, res);
    } catch (error) {
      unavailable(res, error);
    }
  };

  router.post(
    "/agent/phones/code",
    forMac(async (_req, res) => {
      const code = newPairCode();
      const expiresAt = o.now().getTime() + PHONE_CODE_TTL_MS;
      await o.store.setCode({ hash: pairCodeHash(code), expiresAt });
      o.log({ event: "phone_code_made" });
      res.json({ code, expiresAt: new Date(expiresAt).toISOString(), relay: o.relayUrl });
    }),
  );

  router.get(
    "/agent/phones",
    forMac(async (_req, res) => {
      const phones = await o.store.phones();
      res.json({
        phones: phones.map((p) => ({ id: p.id, name: p.name, pairedAt: p.pairedAt, lastSeenAt: p.lastSeenAt, connected: o.connected?.(p.id) ?? false })),
      });
    }),
  );

  router.delete(
    "/agent/phones/:id",
    forMac(async (req, res) => {
      // The hub closes the phone's sockets when the store forgets it.
      const removed = await o.store.remove(String(req.params.id));
      if (removed) o.log({ event: "phone_removed", by: "mac" });
      res.status(removed ? 204 : 404).end();
    }),
  );

  router.post("/phone/pair", express.json({ limit: "4kb" }), async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const source = req.ip ?? "unknown";
    const code = typeof req.body?.code === "string" ? req.body.code : "";
    const refuse = () => {
      limit.fail(source);
      o.log({ event: "phone_pair_refused", status: 403 });
      res.status(403).json({ error: "The relay refused the pairing code." });
    };
    if (code.length === 0 || code.length > 64) return refuse();
    const codeHash = pairCodeHash(code);
    try {
      // As for a Mac: a source with too many wrong codes still pairs with the correct one.
      if (limit.limited(source) && !(await o.store.codeValid(codeHash))) {
        o.log({ event: "phone_pair_limited", status: 429 });
        res.status(429).json({ error: "Too many wrong pairing codes. Wait 15 minutes, then try again." });
        return;
      }
      const secret = randomBytes(32).toString("base64url");
      const phone = await o.store.pair(codeHash, { hash: AgentHub.secretHash(`Bearer ${secret}`)!, name: phoneName(req.body?.name) ?? "iPhone" }, o.now());
      if (!phone) return refuse();
      await o.paired?.(phone.id).catch(() => o.log({ event: "phone_paired_hook_failed" }));
      o.log({ event: "phone_paired" });
      res.json({ secret, phoneId: phone.id, relayVersion: RELAY_VERSION });
    } catch (error) {
      unavailable(res, error);
    }
  });

  router.get(
    "/phone/summary",
    forPhone(async (phoneId, _req, res) => {
      if (!o.summary) return void res.status(404).end();
      res.json(await o.summary(phoneId));
    }),
  );

  router.get(
    "/phone/notice/:id",
    forPhone(async (phoneId, req, res) => {
      const notice = (await o.store.phone(phoneId))?.notices.find((n) => n.id === req.params.id);
      if (!notice) return void res.status(404).end();
      res.json({ thread: notice.thread, kind: notice.kind, title: notice.title, body: notice.body });
    }),
  );

  router.post(
    "/phone/unpair",
    forPhone(async (phoneId, _req, res) => {
      await o.store.remove(phoneId);
      o.log({ event: "phone_removed", by: "phone" });
      res.status(204).end();
    }),
  );

  return router;
}
