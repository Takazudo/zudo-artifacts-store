import type { GitObjectId } from "./snapshot.js";
import type { RepositoryIdentity } from "./repository.js";

/** A short-lived scoped credential. Never persisted, logged or committed. */
export interface TransportCredential {
  token: string;
  expiresAt: string;
}

/** One encoded Git object ready for a pack. */
export interface EncodedGitObject {
  id: GitObjectId;
  type: "blob" | "tree" | "commit";
  /** Raw object content without the "<type> <size>\0" header. */
  content: Uint8Array;
}

export interface PushRequest {
  repository: RepositoryIdentity;
  credential: TransportCredential;
  /** The remote head this push was built on; `null` for an unborn branch. */
  expectedHead: GitObjectId | null;
  /** The last commit of the batch; the branch moves from expectedHead to it. */
  intendedHead: GitObjectId;
  objects: AsyncIterable<EncodedGitObject> | Iterable<EncodedGitObject>;
  signal?: AbortSignal;
}

export type RefusalClass = "repository-capacity" | "account-capacity" | "credential" | "other";

/**
 * Outcome of one push attempt as the transport observed it. `uncertain`
 * means the request may have landed; callers reconcile before retrying.
 */
export type PushOutcome =
  | { kind: "accepted"; head: GitObjectId }
  | { kind: "rejected-stale"; remoteHead: GitObjectId | null }
  | { kind: "refused"; refusal: RefusalClass; gitEffect: "none" }
  | { kind: "uncertain"; reason: "network" | "timeout" | "malformed-response" };

export interface RemoteHeadObservation {
  /** `null` when the branch is unborn. */
  head: GitObjectId | null;
  /** False when HEAD does not point at refs/heads/main or extra refs make the shape unexpected. */
  expectedShape: boolean;
}

/**
 * The seam every Git implementation satisfies: the Worker-native smart HTTP
 * client in the default entry and the native `git` CLI in `./node`.
 */
export interface GitTransport {
  readonly id: string;
  readRemoteHead(repository: RepositoryIdentity, credential: TransportCredential, signal?: AbortSignal): Promise<RemoteHeadObservation>;
  push(request: PushRequest): Promise<PushOutcome>;
  /** Moves non-branch refs to objects already on the remote; no pack is sent. */
  updateRefs?(repository: RepositoryIdentity, credential: TransportCredential, updates: RefUpdate[], signal?: AbortSignal): Promise<PushOutcome>;
}

/**
 * A guarded update of a ref other than the checkpoint branch, such as an
 * application's "published" pointer. `next: null` deletes the ref. Deleting a
 * ref never reclaims provider storage.
 */
export interface RefUpdate {
  ref: string;
  expectedOld: GitObjectId | null;
  next: GitObjectId | null;
}
