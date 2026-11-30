// The errors of a store. Both stores throw the same ones.
import { CLOSING_TEXT, BENCH_OFF_TEXT, DROPPED_TEXT } from "../rules/types.js";

export class TimeoutError extends Error {
  constructor() {
    super("The store did not answer in time.");
  }
}

export class SpecNotFoundError extends Error {
  constructor() {
    super("The relay has no synced spec with this repo and slug.");
  }
}

/** The spec is finished and the store removes its data: it takes no more updates. */
export class SpecClosingError extends Error {
  constructor() {
    super(CLOSING_TEXT);
  }
}

/** The spec no longer exists on the Mac: it takes no messages. */
export class SpecDroppedError extends Error {
  constructor() {
    super(DROPPED_TEXT);
  }
}

/** The relay has no record of the repo's bench: the agent never sent it. */
export class BenchNotFoundError extends Error {
  constructor() {
    super("The relay has no bench for this repo.");
  }
}

/** Claude AI cannot message the bench. The message is the bench's reason. */
export class BenchRefusedError extends Error {
  constructor(reason: string | null) {
    super(reason || BENCH_OFF_TEXT);
  }
}

/** The text of StoreUnavailableError: the tools answer it while the store is down. */
export const STORE_UNAVAILABLE_TEXT = "The relay's store is not available. Try again in a minute.";

/** The store does not answer now: a plugin that restarts, or a write that lost too many races. */
export class StoreUnavailableError extends Error {
  /** The store's own reason for the log (for example the plugin's text). The message stays the user's text. */
  reason?: string;
  constructor(message: string = STORE_UNAVAILABLE_TEXT, reason?: string) {
    super(message);
    if (reason) this.reason = reason;
  }
}

/** The text while the relay moves its old Temporal store's workflows to plugin-temporal. */
export const STORE_MOVING_TEXT = "The relay moves its workflows to plugin-temporal. Try again in a minute.";

/**
 * The relay moves its workflows to plugin-temporal (src/handoff/): the whole
 * store before the relay-config workflow moved, then one spec or bench that is
 * still on the retry list. The tools answer it as they answer a store that is down.
 */
export class StoreMovingError extends StoreUnavailableError {
  constructor(what?: string) {
    super(what ? `The relay moves ${what} to plugin-temporal. Try again in a minute.` : STORE_MOVING_TEXT);
  }
}

/** The store refused the call, for example a value over the plugin's size limit. The message is the store's reason. */
export class StoreRefusedError extends Error {}
