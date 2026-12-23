// The documents of a spec: the Mac sends the full list, the relay answers with
// the hashes that the bucket does not have, and the Mac uploads them with
// signed URLs and sends the list again (docs/phone-wire.md). The list is in
// the phone store, the bytes are in the bucket.
//
// The log has no path and no object key.
import type { Attachments, UploadUrlAnswer } from "./attachments.js";
import type { Logger } from "./log.js";
import { NO_OPEN_SPEC_TEXT, mergeDocuments, planDocuments, takesDocuments, type DocumentEntry, type NeededObject } from "./rules/documentRules.js";
import type { SpecAddress } from "./rules/types.js";
import { KeyQueue } from "./store/plugin/docs.js";
import type { PhoneStore, SpecStore } from "./store/types.js";

export type DocumentsAnswer = { ok: true; missing: string[] } | { ok: false; text: string };

/** How many objects the relay looks for, or removes, at the same time. */
const AT_ONCE = 8;
const BUCKET_TEXT = "The relay cannot reach the bucket now.";

async function each<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += AT_ONCE) await Promise.all(items.slice(i, i + AT_ONCE).map(work));
}

export class SpecDocuments {
  /** The lists of one spec apply one after the other: a removal never meets a newer list that uses the object. */
  private readonly queue = new KeyQueue();

  constructor(
    private readonly o: {
      store: Pick<PhoneStore, "documents" | "setDocuments">;
      specs: Pick<SpecStore, "state">;
      attachments: Attachments;
      log?: Logger;
    },
  ) {}

  /** The full list of a spec from the Mac. */
  list(spec: SpecAddress, wanted: DocumentEntry[]): Promise<DocumentsAnswer> {
    return this.queue.run(`${spec.repoKey}/${spec.slug}`, () => this.apply(spec, wanted));
  }

  private async apply(spec: SpecAddress, wanted: DocumentEntry[]): Promise<DocumentsAnswer> {
    const { store, attachments } = this.o;
    const record = takesDocuments(await this.o.specs.state(spec)) ? await store.documents(spec) : null;
    if (!record) return { ok: false, text: NO_OPEN_SPEC_TEXT };
    const plan = planDocuments(record, wanted, attachments.maxBytes, (entry) => attachments.documentKey(spec, entry.sha256, entry.path));
    const sizes = new Map<string, number>();
    const look = async ({ objectKey }: NeededObject) => {
      if (sizes.has(objectKey)) return;
      const stored = await attachments.describe(objectKey);
      if (stored) sizes.set(objectKey, stored.size);
    };
    const there = (o: NeededObject) => sizes.get(o.objectKey) === o.size;
    try {
      await each([...plan.byHash.values()], async (objects) => {
        for (const object of objects) {
          await look(object);
          if (there(object)) return;
        }
      });
      // An old version stays only when its object is there too.
      const old = wanted.flatMap((entry) => (plan.byHash.get(entry.sha256)?.some(there) ? [] : (plan.old.get(entry.path) ?? [])));
      await each(old, async ({ objectKey, size }) => (objectKey ? look({ objectKey, size }) : undefined));
    } catch {
      this.o.log?.({ event: "documents_bucket_failed" });
      return { ok: false, text: BUCKET_TEXT };
    }
    const { documents, missing, unused } = mergeDocuments(record, wanted, plan, attachments.maxBytes, there);
    // The record names each object that the bucket can have: after a stop of the
    // relay, or an upload that no list confirmed, the next list removes it.
    const asked = missing.flatMap((sha256) => (plan.byHash.get(sha256) ?? []).map((object) => object.objectKey));
    const next = { epoch: record.epoch, documents };
    if (!(await store.setDocuments(spec, { ...next, unused: [...unused, ...asked] }))) return { ok: false, text: NO_OPEN_SPEC_TEXT };
    if (unused.length === 0) return { ok: true, missing };
    // The new list is in the store: no phone gets these objects from it any more.
    const failed: string[] = [];
    await each(unused, (objectKey) => attachments.remove(objectKey).catch(() => void failed.push(objectKey)));
    // The next list tries again. The end of the spec removes what is left.
    if (failed.length > 0) this.o.log?.({ event: "documents_remove_failed", count: failed.length });
    await store.setDocuments(spec, { ...next, unused: [...failed, ...asked] }).catch(() => false);
    return { ok: true, missing };
  }

  /** A signed PUT URL for a document. A spec that takes no documents gets none, so no object stays after its end. */
  async uploadUrl(spec: SpecAddress, sha256: string, filename: string, contentType: string, size: number): Promise<UploadUrlAnswer> {
    if (!takesDocuments(await this.o.specs.state(spec))) return { ok: false, text: NO_OPEN_SPEC_TEXT };
    return this.o.attachments.documentUploadUrl(spec, sha256, filename, contentType, size);
  }
}
