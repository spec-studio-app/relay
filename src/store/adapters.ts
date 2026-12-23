// The views of a store that the relay's parts use: the agent hub's backend
// and the OAuth provider's store. They work with either store.
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthStore } from "../oauth.js";
import type { AgentBackend } from "../backend.js";
import type { Attachments } from "../attachments.js";
import { SpecDocuments } from "../documents.js";
import type { Logger } from "../log.js";
import type { BenchAddress, BenchMessage, Message, SpecAddress, StoredClient } from "../rules/types.js";
import type { BenchStore, PhoneStore, RelayConfigStore, SpecStore, StoreIdentity } from "./types.js";
import { repoKeyOf } from "./address.js";

/** The OAuth provider's store in the relay's config store (R9.S4 of studio-relay). */
export function storeOAuthStore(store: RelayConfigStore): OAuthStore {
  return {
    async getClient(clientId) {
      const stored = await store.getClient(clientId);
      return stored ? (stored.client as unknown as OAuthClientInformationFull) : undefined;
    },
    registerClient: (client) => store.registerClient(client as unknown as StoredClient["client"]),
    markSignedIn: (clientId) => store.markSignedIn(clientId),
    saveTokens: (pair) => store.issueTokens(pair),
    accessToken: (hash) => store.token("access", hash),
    rotateRefresh: (oldHash, clientId, next) => store.rotateRefresh(oldHash, clientId, next),
    revoke: (hash, clientId) => store.revoke(hash, clientId),
  };
}

/** The agent hub's backend on a store. */
export function storeAgentBackend(deps: {
  specs: SpecStore;
  config: RelayConfigStore;
  attachments: Attachments;
  /** The benches. Without it the relay does not say that it knows benches. */
  benches?: BenchStore;
  /** The store's plugin and storeId (the plugin store). Without it the relay refuses linesInStore frames. */
  identity?: () => StoreIdentity | null;
  /** The iPhones. Without it the relay does not say that it has a phone hub. */
  phones?: Pick<PhoneStore, "setAreas" | "documents" | "setDocuments">;
  log?: Logger;
}): AgentBackend {
  const benches = deps.benches;
  const identity = deps.identity;
  const specs = deps.specs;
  // The documents need both: the store has the lists, and the bucket has the bytes.
  const documents = deps.phones && deps.attachments.enabled ? new SpecDocuments({ store: deps.phones, specs, attachments: deps.attachments, ...(deps.log ? { log: deps.log } : {}) }) : null;
  return {
    ...(identity && specs.syncFromStore
      ? {
          store: identity,
          async syncFromStore(spec, input) {
            // An older app sends no toLine: for a spec of an archived repo, the
            // archived list's time is the latest cut that the relay knows.
            if (input.toLine !== undefined) return specs.syncFromStore!(spec, input);
            const archived = await deps.config.archivedRepos().catch(() => null);
            const cut = archived?.repos.some((path) => repoKeyOf(path) === spec.repoKey) ? archived.at : undefined;
            return specs.syncFromStore!(spec, { ...input, ...(cut ? { archivedCut: cut } : {}) });
          },
        }
      : {}),
    ...(benches
      ? {
          benches: {
            async report(reports) {
              await Promise.all(reports.map((report) => benches.report(report)));
            },
            ack: async (bench, seq, error) => {
              await benches.ack(bench, seq, error);
            },
            sync: (bench, lines) => benches.sync(bench, lines),
            list: async () => (await benches.list()).map((d) => ({ repoKey: d.repoKey, repo: d.memo.repo, reason: d.memo.reason })),
            uploadUrl: (bench, filename, contentType, size) =>
              deps.attachments.uploadUrl({ ...bench, bench: true }, filename, contentType, size),
            async pendingForMac() {
              const listed = await benches.list({ pendingForMac: true });
              const out: Array<{ bench: BenchAddress; message: BenchMessage }> = [];
              for (const item of listed) {
                const state = await benches.get(item);
                if (!state) continue;
                for (const message of [...state.mac.messages].sort((a, b) => a.seq - b.seq)) {
                  out.push({ bench: state.bench, message });
                }
              }
              return out;
            },
          },
        }
      : {}),
    ...(documents
      ? {
          documents: {
            list: (spec, list) => documents.list(spec, list),
            uploadUrl: (spec, sha256, filename, contentType, size) => documents.uploadUrl(spec, sha256, filename, contentType, size),
          },
        }
      : {}),
    ...(deps.phones ? { areas: (areas) => deps.phones!.setAreas(areas) } : {}),
    uploadUrl: (spec, filename, contentType, size) => deps.attachments.uploadUrl(spec, filename, contentType, size),
    downloadUrl: (objectKey) => deps.attachments.downloadUrl(objectKey),
    verifyAgent: (hash) => deps.config.verifyAgent(hash),
    hello: (repos, at) => deps.config.setRepos(repos, at),
    archivedRepos: (repos, at) => deps.config.setArchivedRepos(repos, at),
    pair: (codeHash, secretHash, at) => deps.config.pair(codeHash, secretHash, at),
    unpair: (secretHash) => deps.config.unpair(secretHash),
    pairCodeValid: (codeHash) => deps.config.pairCodeValid(codeHash),
    sync: (spec, input) => deps.specs.sync(spec, input),
    gone: (spec) => deps.specs.gone(spec),
    state: (spec, state, turn) => deps.specs.refresh(spec, { state, turn }),
    ack: async (spec, seq, error) => {
      await deps.specs.ack(spec, seq, error);
    },
    async pendingForMac() {
      const listed = await deps.specs.list({ pendingForMac: true });
      const out: Array<{ spec: SpecAddress; message: Message }> = [];
      for (const item of listed) {
        const state = await deps.specs.state(item);
        if (!state) continue;
        for (const message of [...state.mac.messages].sort((a, b) => a.seq - b.seq)) {
          out.push({ spec: state.spec, message });
        }
      }
      return out;
    },
  };
}
