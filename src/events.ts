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

const OBJECT_ID = /^[0-9a-f]{40}$/;
const ZERO_ID = "0".repeat(40);

/** What a hint must match to be accepted. `ref` defaults to `refs/heads/main`. */
export interface PushHintExpectation {
  namespace: string;
  /** When given, only this repository's events are accepted. */
  repository?: string;
  ref?: string;
}

/**
 * Validates a `cf.artifacts.repo.pushed` event and reduces it to a hint, or
 * returns null for anything else (other event types, other namespaces,
 * repositories or refs, malformed payloads). The dedupe key is derived from
 * the ref transition, so a redelivered event, or the same push reported
 * twice, yields the same key. A hint only schedules reconciliation: the
 * remote head and the application's database stay authoritative, and
 * missing, reordered and truncated events are expected.
 */
export function normalizePushedEvent(event: unknown, expected: PushHintExpectation): NormalizedPushHint | null {
  if (typeof event !== "object" || event === null) return null;
  const candidate = event as Partial<ArtifactsPushedEventV1>;
  if (candidate.type !== "cf.artifacts.repo.pushed") return null;
  const source = candidate.source;
  const payload = candidate.payload;
  if (!source || !payload || typeof source.namespace !== "string" || typeof source.repoName !== "string") return null;
  if (source.namespace !== expected.namespace) return null;
  if (expected.repository !== undefined && source.repoName !== expected.repository) return null;
  if (typeof payload.ref !== "string" || payload.ref !== (expected.ref ?? "refs/heads/main")) return null;
  const id = (value: unknown): GitObjectId | null | undefined => {
    if (value === null || value === undefined || value === "" || value === ZERO_ID) return null;
    return typeof value === "string" && OBJECT_ID.test(value) ? value : undefined;
  };
  const before = id(payload.before);
  const after = id(payload.after);
  if (before === undefined || after === undefined) return null;
  const commits = Array.isArray(payload.commits) ? payload.commits : [];
  const commitIds = commits.map((commit) => commit?.id).filter((value): value is string => typeof value === "string" && OBJECT_ID.test(value));
  const total = typeof payload.totalCommitsCount === "number" ? payload.totalCommitsCount : commitIds.length;
  return {
    namespace: source.namespace,
    repository: source.repoName,
    ref: payload.ref,
    before,
    after,
    dedupeKey: `${source.namespace}/${source.repoName}:${payload.ref}:${before ?? ZERO_ID}..${after ?? ZERO_ID}`,
    commitIds,
    truncated: payload.commitsTruncated === true || commitIds.length < total || commitIds.length !== commits.length,
  };
}
