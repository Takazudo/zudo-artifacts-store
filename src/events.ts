import type { GitObjectId } from "./snapshot.js";

/**
 * `cf.artifacts.repo.pushed` as documented at
 * https://developers.cloudflare.com/artifacts/guides/event-subscriptions/ (2026-12-19).
 * Delivery guarantees and ordering are not documented, so events are only a
 * reconciliation hint and never replace reading the remote head.
 */
export interface ArtifactsPushedEventV1 {
  type: "cf.artifacts.repo.pushed";
  source: { type: string; namespace: string; repoName: string };
  metadata: { accountId: string; eventSubscriptionId: string; eventSchemaVersion: number; eventTimestamp: string };
  payload: {
    ref: string;
    before: GitObjectId;
    after: GitObjectId;
    totalCommitsCount: number;
    commitsTruncated: boolean;
    commits: Array<{ id: GitObjectId; parents: GitObjectId[]; messageTruncated: boolean }>;
  };
}

/** A validated hint: some push moved `ref` of this repository from `before` to `after`. */
export interface NormalizedPushHint {
  namespace: string;
  repository: string;
  ref: string;
  before: GitObjectId | null;
  after: GitObjectId | null;
  /** Stable key for deduplication across redelivery. */
  dedupeKey: string;
  commitIds: GitObjectId[];
  truncated: boolean;
}
