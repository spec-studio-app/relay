// The repair after plugin-json's import of the old JSON store (its README,
// "The import of the relay's old store"). The import writes the relay's old
// records as documents, but with fewer attributes than the relay writes:
//
// - `closed-specs`: no `deployId` (the relay lists closed specs by it) and no
//   `version` in the value;
// - `specs`: no `done` (the relay finds the finished specs to close by it);
// - `relay/config`: no `deployId`.
//
// At each start the relay adds the missing attributes, with a version-checked
// write. A document that has them already is not written again, so after the
// first start this is only a list of the keys and attributes.
import type { Logger } from "../../log.js";
import type { SpecWorkflowState } from "../../rules/types.js";
import type { Docs } from "./docs.js";
import {
  CLOSED_SPECS,
  CONFIG_COLLECTION,
  CONFIG_KEY,
  SPECS,
  closedAttributes,
  configAttributes,
  specAttributes,
  type ClosedDoc,
  type ConfigDoc,
} from "./layout.js";

export interface RepairCounts {
  specs: number;
  closedSpecs: number;
  configs: number;
}

export async function repairImported(docs: Docs, deployId: string, log: Logger): Promise<RepairCounts> {
  const counts: RepairCounts = { specs: 0, closedSpecs: 0, configs: 0 };

  for (const item of await docs.listAttributes(CLOSED_SPECS, {})) {
    if (item.attributes.deployId !== undefined) continue;
    const done = await docs.update<ClosedDoc, boolean>(CLOSED_SPECS, item.key, (doc) => {
      if (!doc || doc.attributes.deployId !== undefined) return { result: false };
      const value: ClosedDoc = { ...doc.value, version: 1 };
      return { write: { value, attributes: closedAttributes(value, deployId) }, result: true };
    });
    if (done) counts.closedSpecs++;
  }

  for (const item of await docs.listAttributes(SPECS, {})) {
    if (item.attributes.done !== undefined) continue;
    const done = await docs.update<{ version: 1; state: SpecWorkflowState; lastActivityAt: number }, boolean>(SPECS, item.key, (doc) => {
      if (!doc || doc.attributes.done !== undefined || doc.value.state.deployId !== deployId) return { result: false };
      return { write: { value: doc.value, attributes: specAttributes(doc.value.state) }, result: true };
    });
    if (done) counts.specs++;
  }

  const config = await docs.get<ConfigDoc>(CONFIG_COLLECTION, CONFIG_KEY);
  if (config && config.attributes.deployId === undefined && config.value.state.deployId === deployId) {
    const done = await docs.update<ConfigDoc, boolean>(CONFIG_COLLECTION, CONFIG_KEY, (doc) => {
      if (!doc || doc.attributes.deployId !== undefined) return { result: false };
      return { write: { value: doc.value, attributes: configAttributes(deployId) }, result: true };
    });
    if (done) counts.configs++;
  }

  if (counts.specs + counts.closedSpecs + counts.configs > 0) log({ event: "imported_documents_repaired", ...counts });
  return counts;
}
