// One workflow per deploy: the agent secret hashes, the pairing code hash, the
// OAuth clients and the token hashes, the repos from the agent's last hello,
// and the archived repos that the agent sent last.
// It keeps only hashes. Its payloads use the config key of the codec.
import {
  allHandlersFinished,
  condition,
  continueAsNew,
  defineQuery,
  defineUpdate,
  setHandler,
  workflowInfo,
} from "@temporalio/workflow";
import { checkBound, type Bound } from "./bound.js";
import { relayConfigWorkflowId, type RelayConfigState, type StoredClient, type StoredToken } from "../rules/types.js";
import * as rules from "../rules/configRules.js";
import { configDocuments, continueIntoPlugin, handoffUpdate } from "./handoff.js";
import type { TokenPair } from "../rules/configRules.js";

export { NOT_PAIRED, type TokenPair } from "../rules/configRules.js";

export const setPairCodeUpdate = defineUpdate<void, [{ hash: string; expiresAt: number }, Bound]>("pairCode");
export const pairUpdate = defineUpdate<boolean, [{ codeHash: string; secretHash: string; at: string }, Bound]>("pair");
export const unpairUpdate = defineUpdate<boolean, [{ secretHash: string }, Bound]>("unpair");
export const registerClientUpdate = defineUpdate<boolean, [StoredClient["client"], Bound]>("registerClient");
export const markSignedInUpdate = defineUpdate<void, [string, Bound]>("markSignedIn");
export const issueTokensUpdate = defineUpdate<void, [TokenPair, Bound]>("issueTokens");
/** Rotate a refresh token: the old one stops working. False when it is not valid. */
export const rotateRefreshUpdate = defineUpdate<StoredToken | null, [{ oldHash: string; clientId: string; next: TokenPair }, Bound]>(
  "rotateRefresh",
);
export const revokeUpdate = defineUpdate<void, [{ hash: string; clientId: string }, Bound]>("revoke");
export const setReposUpdate = defineUpdate<void, [{ repos: string[]; at: string }, Bound]>("setRepos");
/** The archived repos from the agent (benches frame or hello with `archivedRepos`). */
export const setArchivedReposUpdate = defineUpdate<void, [{ repos: string[]; at: string }, Bound]>("setArchivedRepos");

export const verifyAgentQuery = defineQuery<boolean, [string]>("verifyAgent");
export const tokenQuery = defineQuery<StoredToken | null, ["access" | "refresh", string]>("token");
export const clientQuery = defineQuery<StoredClient | null, [string]>("client");
export const reposQuery = defineQuery<RelayConfigState["repos"]>("repos");
export const archivedReposQuery = defineQuery<NonNullable<RelayConfigState["archivedRepos"]> | null>("archivedRepos");
export const pairedQuery = defineQuery<number>("paired");
/** True when the hash is the live pairing code. It does not use the code. */
export const pairCodeQuery = defineQuery<boolean, [string]>("pairCodeValid");

/** The whole state (the handoff fixtures of plugin-temporal compare it). */
export const configStateQuery = defineQuery<RelayConfigState>("state");

export async function relayConfigWorkflow(input: RelayConfigState): Promise<void> {
  const s = input;
  let updates = 0;
  // A start input copied from another deploy's workflow: end at once.
  if (workflowInfo().workflowId !== relayConfigWorkflowId(s.deployId)) return;

  /** True while the config moves to plugin-temporal (handoff.ts): every validator refuses. */
  let closing = false;
  /** Every update of the relay-config workflow is bound to it (see bound.ts). */
  const open = (b: Bound) => {
    checkBound(b);
    if (closing) throw new Error("The relay config is moving to plugin-temporal.");
  };
  const bound = { validator: (_: unknown, b: Bound) => open(b) };
  const sweep = () => rules.sweep(s, Date.now());
  const changed = () => {
    updates++;
    sweep();
  };
  const counted = <T>(out: { result: T; changed: boolean }): T => {
    if (out.changed) changed();
    return out.result;
  };

  setHandler(verifyAgentQuery, (hash) => rules.verifyAgent(s, hash));
  setHandler(tokenQuery, (kind, hash) => rules.token(s, kind, hash, Date.now()));
  setHandler(clientQuery, (id) => rules.client(s, id));
  setHandler(reposQuery, () => s.repos);
  setHandler(archivedReposQuery, () => s.archivedRepos ?? null);
  setHandler(pairedQuery, () => s.agents.length);
  setHandler(pairCodeQuery, (hash) => rules.pairCodeValid(s, hash, Date.now()));

  setHandler(setPairCodeUpdate, (code) => counted(rules.setPairCode(s, code)), bound);
  setHandler(pairUpdate, (input) => counted(rules.pair(s, input, Date.now())), bound);

  // The validator refuses an unpair that removes nothing, so it adds no event to the history.
  setHandler(unpairUpdate, ({ secretHash }) => counted(rules.unpair(s, secretHash)), {
    validator: ({ secretHash }, b) => {
      open(b);
      if (!rules.isPaired(s, secretHash)) throw new Error(rules.NOT_PAIRED);
    },
  });

  setHandler(registerClientUpdate, (client) => counted(rules.registerClient(s, client)), bound);
  setHandler(markSignedInUpdate, (clientId) => counted(rules.markSignedIn(s, clientId)), bound);
  setHandler(issueTokensUpdate, (pair) => counted(rules.issueTokens(s, pair)), bound);
  setHandler(rotateRefreshUpdate, (input) => counted(rules.rotateRefresh(s, input, Date.now())), bound);
  setHandler(revokeUpdate, (input) => counted(rules.revoke(s, input)), bound);
  setHandler(setReposUpdate, (repos) => counted(rules.setRepos(s, repos)), bound);
  setHandler(setArchivedReposUpdate, (archived) => counted(rules.setArchivedRepos(s, archived)), bound);

  // The handoff to plugin-temporal (handoff.ts).
  let handoff = false;
  setHandler(configStateQuery, () => s);
  setHandler(handoffUpdate, () => {
    handoff = true;
  }, { validator: (b: Bound) => open(b) });

  await condition(() => updates >= s.updateLimit || workflowInfo().continueAsNewSuggested || handoff);
  if (handoff) closing = true;
  await condition(allHandlersFinished);
  sweep();
  if (handoff) await continueIntoPlugin(workflowInfo().workflowId, configDocuments(s));
  await continueAsNew<typeof relayConfigWorkflow>(s);
}
