import type { GitObjectId } from "./snapshot.js";

/** A Git identity. Use a display name and a non-personal address; never a member's real email. */
export interface GitSignature {
  name: string;
  email: string;
  /** Seconds since the Unix epoch, fixed at capture time. */
  timestamp: number;
  /** Fixed "+0000" keeps commits reproducible across hosts. */
  timezone?: "+0000";
}

/** A `Key: value` trailer. Keys are ASCII tokens; values are a single line. */
export interface CommitTrailer {
  key: string;
  value: string;
}

/**
 * Everything that determines a commit id, frozen before the first push.
 * Rebuilding from these inputs after any retry yields the same id.
 */
export interface CommitInputs {
  tree: GitObjectId;
  parent: GitObjectId | null;
  author: GitSignature;
  committer: GitSignature;
  /** Subject plus optional body, already normalized by the application. */
  message: string;
  /** Application-controlled trailers, e.g. version number, source revision, actor. */
  trailers: CommitTrailer[];
}

/** Trailer keys the package itself writes; applications must not reuse them. */
export const RESERVED_TRAILERS = Object.freeze(["Zas-Operation", "Zas-Snapshot", "Zas-Changes"] as const);
