// The gate in front of the relay's store (relay 0.8.1). serve builds the HTTP
// server on the gate and listens at once; the store opens behind it, which
// with RELAY_STORE=temporal includes the move of the old Temporal store's
// workflows (src/handoff/). Until the store is open, every call throws
// StoreMovingError. After it opened, only a call for a spec or bench that did
// not move yet (the retry list) throws it; the other calls go to the store.
import { StoreMovingError, StoreUnavailableError } from "./errors.js";
import { deskWorkflowId, specWorkflowId } from "../rules/types.js";
import type { BenchStore, PhoneChange, PhoneStore, RelayConfigStore, RelayStore, SpecStore, StoreIdentity } from "./types.js";

export class StoreGate {
  private store: RelayStore | null = null;
  private moving = new Set<string>();
  readonly specs: SpecStore;
  readonly benches: BenchStore;
  readonly config: RelayConfigStore;
  readonly phones: PhoneStore;
  /** The listeners of the phone changes. The store gets one listener, at its opening. */
  private readonly listeners = new Set<(change: PhoneChange) => void>();

  /**
   * @param moves true when the store's opening moves the old Temporal store's workflows
   *   (RELAY_STORE=temporal): the calls before it is open then get the "moving" text, else
   *   the text of a store that is down.
   */
  constructor(
    private readonly deployId: string,
    private readonly moves = true,
  ) {
    const spec = (ref: { repoKey: string; slug: string }) => {
      const store = this.need();
      if (this.moving.has(specWorkflowId(this.deployId, ref.repoKey, ref.slug))) {
        throw new StoreMovingError(`the spec ${ref.slug} of the repo ${ref.repoKey}`);
      }
      return store.specs;
    };
    const bench = (ref: { repoKey: string }) => {
      const store = this.need();
      if (this.moving.has(deskWorkflowId(this.deployId, ref.repoKey))) throw new StoreMovingError(`the bench of the repo ${ref.repoKey}`);
      return store.benches;
    };
    const config = () => this.need().config;
    this.specs = {
      sync: async (s, input) => spec(s).sync(s, input),
      syncFromStore: async (s, input) => {
        const specs = spec(s);
        if (!specs.syncFromStore) throw new Error("The store has no syncFromStore.");
        return specs.syncFromStore(s, input);
      },
      state: async (s) => spec(s).state(s),
      refresh: async (s, input) => spec(s).refresh(s, input),
      gone: async (s) => spec(s).gone(s),
      send: async (s, input) => spec(s).send(s, input),
      ack: async (s, seq, error) => spec(s).ack(s, seq, error),
      read: async (s, after, waitMs, unreadOnly) => spec(s).read(s, after, waitMs, unreadOnly),
      list: async (filter) => this.need().specs.list(filter),
    };
    this.benches = {
      report: async (r) => bench(r).report(r),
      get: async (d) => bench(d).get(d),
      send: async (d, input) => bench(d).send(d, input),
      ack: async (d, seq, error) => bench(d).ack(d, seq, error),
      sync: async (d, lines) => bench(d).sync(d, lines),
      read: async (d, after, waitMs, unreadOnly) => bench(d).read(d, after, waitMs, unreadOnly),
      list: async (filter) => this.need().benches.list(filter),
      movingCount: () => [...this.moving].filter((id) => id.startsWith(`desk-${this.deployId}-`)).length,
    } as BenchStore;
    this.config = {
      verifyAgent: async (hash) => config().verifyAgent(hash),
      paired: async () => config().paired(),
      pair: async (codeHash, secretHash, at) => config().pair(codeHash, secretHash, at),
      pairCodeValid: async (codeHash) => config().pairCodeValid(codeHash),
      setPairCode: async (code) => config().setPairCode(code),
      unpair: async (secretHash) => config().unpair(secretHash),
      setRepos: async (repos, at) => config().setRepos(repos, at),
      repos: async () => config().repos(),
      setArchivedRepos: async (repos, at) => config().setArchivedRepos(repos, at),
      archivedRepos: async () => config().archivedRepos(),
      getClient: async (id) => config().getClient(id),
      registerClient: async (client) => config().registerClient(client),
      markSignedIn: async (clientId) => config().markSignedIn(clientId),
      issueTokens: async (pair) => config().issueTokens(pair),
      rotateRefresh: async (oldHash, clientId, next) => config().rotateRefresh(oldHash, clientId, next),
      token: async (kind, hash) => config().token(kind, hash),
      revoke: async (hash, clientId) => config().revoke(hash, clientId),
    };
    const phones = () => this.need().phones;
    this.phones = {
      setCode: async (code) => phones().setCode(code),
      codeValid: async (hash) => phones().codeValid(hash),
      pair: async (hash, phone, at) => phones().pair(hash, phone, at),
      phoneOf: async (hash) => phones().phoneOf(hash),
      phones: async () => phones().phones(),
      phone: async (id) => phones().phone(id),
      update: async (id, change) => phones().update(id, change),
      remove: async (id) => phones().remove(id),
      thread: async (ref) => {
        if (ref.kind === "spec") spec(ref);
        else bench(ref);
        return phones().thread(ref);
      },
      threads: async () => phones().threads(),
      documents: async (s) => {
        spec(s);
        return phones().documents(s);
      },
      setDocuments: async (s, record) => {
        spec(s);
        return phones().setDocuments(s, record);
      },
      areas: async () => phones().areas(),
      setAreas: async (areas) => phones().setAreas(areas),
      macSeen: async () => phones().macSeen(),
      setMacSeen: async (at) => phones().setMacSeen(at),
      pushes: async () => phones().pushes(),
      setPushes: async (record) => phones().setPushes(record),
      watch: (listener) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
    };
  }

  /** The store is open and started: the calls go to it. */
  open(store: RelayStore): void {
    this.store = store;
    store.phones?.watch((change) => {
      for (const listener of this.listeners) listener(change);
    });
  }

  get isOpen(): boolean {
    return this.store !== null;
  }

  /** The workflow IDs of the specs and benches that did not move yet. */
  setMoving(workflowIds: Iterable<string>): void {
    this.moving = new Set(workflowIds);
  }

  movingIds(): string[] {
    return [...this.moving];
  }

  identity(): StoreIdentity | null {
    return this.store?.identity?.() ?? null;
  }

  async close(): Promise<void> {
    await this.store?.close();
  }

  private need(): RelayStore {
    if (!this.store) throw this.moves ? new StoreMovingError() : new StoreUnavailableError();
    return this.store;
  }

  /** How many specs and benches did not move yet. */
  movingCount(): number {
    return this.moving.size;
  }
}
