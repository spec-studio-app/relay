// The address of a spec: its repo key (a hash of the home repo's path) and slug.
import { createHash } from "node:crypto";
import type { BenchKind, SpecAddress } from "../rules/types.js";

/** The first 12 hex characters of the SHA-256 of the home repo's path. */
export function repoKeyOf(repoPath: string): string {
  const path = repoPath.length > 1 ? repoPath.replace(/\/+$/, "") : repoPath;
  return createHash("sha256").update(path, "utf8").digest("hex").slice(0, 12);
}

export function specAddress(repo: string, slug: string): SpecAddress {
  return { repoKey: repoKeyOf(repo), slug, repo };
}

/**
 * The key of a bench that is not a repo bench (a scope bench): `chat-<id>`,
 * `view-<id>`, `area-<id>` or `workspace`. It has no slash, so no spec key can be it, and
 * no 12-hex repo key can be it.
 */
export const SCOPE_KEY = /^(?:(?:chat|view|area)-[A-Za-z0-9-]{1,64}|workspace)$/;

/** The kind of a scope key, or null when the key is not a scope key. */
export function scopeKindOf(key: string): BenchKind | null {
  if (!SCOPE_KEY.test(key)) return null;
  if (key === "workspace") return "workspace";
  if (key.startsWith("chat-")) return "chat";
  return key.startsWith("view-") ? "view" : "area";
}
