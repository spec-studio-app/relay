// The handoff to plugin-temporal (https://github.com/spec-studio-app/plugin-temporal,
// HANDOFF.md). An open relay workflow continues as new into the plugin's
// workflow type, with the same workflow ID and task queue, and passes its
// state as the plugin's documents. The plugin knows no relay rule: the
// documents and their attributes are the ones that the relay's plugin store
// writes (src/store/plugin/layout.ts), so the store reads them as its own.
//
// This file runs in the workflow sandbox: keep it free of Node APIs.
import { defineUpdate, makeContinueAsNewFunc } from "@temporalio/workflow";
import type { Bound } from "./bound.js";
import type { BenchState, RelayConfigState, SpecWorkflowState } from "../rules/types.js";
import { configDocument, legacyDeskDocument, specDocument, type LaidOut } from "../store/plugin/layout.js";

/** The plugin's workflow type. */
export const PLUGIN_WORKFLOW_TYPE = "SpecStudioEntity";

export type HandoffDoc = LaidOut<unknown>;

export interface HandoffInput {
  handoff: { version: 1; workflowId: string; documents: HandoffDoc[] };
}

/** Ask an open relay workflow to continue as new into the plugin. */
export const handoffUpdate = defineUpdate<void, [Bound]>("handoff");

/** The spec's document. Its grace period starts again at the handoff (Date.now() is the workflow task's time). */
export function specDocuments(s: SpecWorkflowState): HandoffDoc[] {
  return [specDocument(s, Date.now())];
}

export function benchDocuments(s: BenchState): HandoffDoc[] {
  return [legacyDeskDocument(s)];
}

export function configDocuments(s: RelayConfigState): HandoffDoc[] {
  return [configDocument(s)];
}

/** Continue as new into the plugin's workflow. It never returns. */
export async function continueIntoPlugin(workflowId: string, documents: HandoffDoc[]): Promise<never> {
  const toPlugin = makeContinueAsNewFunc<(input: HandoffInput) => Promise<void>>({ workflowType: PLUGIN_WORKFLOW_TYPE });
  return toPlugin({ handoff: { version: 1, workflowId, documents } });
}
