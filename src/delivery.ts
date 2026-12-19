import type { CommitTrailer, GitSignature } from "./commit.js";
import type { ArtifactsErrorClass } from "./errors.js";
import type { DeliveryBudget } from "./limits.js";
import type { RepositoryIdentity } from "./repository.js";
import type { RemoteObjectReader } from "./repository-binding.js";
import type { GitTransport, TransportCredential } from "./transport.js";
import type { GitObjectId, Sha256Hex, SnapshotByteSource, SnapshotManifestV1 } from "./snapshot.js";

/**
 * Durable delivery intent, written by the application in the same guarded
 * transaction that captures the immutable snapshot. Nothing here may be read
 * from mutable current state later.
 */
export interface DeliveryIntent {
  /** Idempotency key; unique per intended commit. */
  operationId: string;
  /** Application key of the destination repository (one per aggregate). */
  repositoryKey: string;
  destinationGeneration: number;
  /** Strictly increasing per repository; fixes commit order. */
  sequence: number;
  /** Opaque application scope that owns the aggregate (tenant, team or owner id). */
  ownershipScope: string;
  /** Opaque application id of the aggregate (project, post). */
  aggregateId: string;
  /** Opaque application revision the snapshot was captured from. */
  sourceRevision: string;
  /** Opaque handle the application's `SnapshotLoader` resolves to the captured snapshot. */
  snapshotRef: string;
  /**
   * `snapshotManifestDigest` (`canonicalDigest`) of the captured `SnapshotManifestV1`. The manifest lists
   * every file's SHA-256 and the full asset inventory, so this one digest pins
   * the tree bytes and the assets.
   */
  snapshotDigest: Sha256Hex;
  /** Actor attribution lives here and in `trailers`; both are chosen by the application. */
  author: GitSignature;
  committer: GitSignature;
  message: string;
  trailers: CommitTrailer[];
}

/**
 * Resolves an intent to the immutable snapshot captured with it. It must read
 * the captured rows or objects named by `snapshotRef`, never current state.
 * The runner re-hashes the manifest against `snapshotDigest` and every file
 * against its manifest SHA-256, and refuses a mismatch as `integrity`.
 */
export interface SnapshotLoader {
  load(intent: DeliveryIntent): Promise<{ manifest: SnapshotManifestV1; files: SnapshotByteSource }>;
}

/** Proof that one intent became one commit on the destination branch. */
export interface DeliveryReceipt {
  operationId: string;
  repositoryKey: string;
  destinationGeneration: number;
  commit: GitObjectId;
  tree: GitObjectId;
  parent: GitObjectId | null;
  /** True when the commit was found by reconciliation rather than a direct acknowledgement. */
  recovered: boolean;
}

export type DeliveryJobState =
  | "queued"
  | "leased"
  | "dispatched"
  | "unknown"
  | "delivered"
  | "retry-wait"
  | "conflict"
  | "repository-capacity"
  | "account-capacity"
  | "failed";

export type DeliveryEvent =
  | { type: "claim" }
  | { type: "dispatch" }
  | { type: "acknowledged" }
  | { type: "lease-expired" }
  | { type: "released" }
  | { type: "outcome-unknown" }
  | { type: "reconciled-present" }
  | { type: "reconciled-absent" }
  | { type: "reconciled-diverged" }
  | { type: "refused"; errorClass: ArtifactsErrorClass }
  | { type: "retry-due" }
  | { type: "operator-retry" };

/**
 * The single transition table. A dispatched or unknown job is never resent
 * blindly: it must first be reconciled against the remote head, because the
 * deterministic commit may already be there. `retry-wait` reaches `leased`
 * only through `retry-due` and `queued`, so backoff cannot be skipped.
 */
export function nextDeliveryState(state: DeliveryJobState, event: DeliveryEvent): DeliveryJobState | null {
  switch (state) {
    case "queued":
      return event.type === "claim" ? "leased" : null;
    case "retry-wait":
      return event.type === "retry-due" || event.type === "operator-retry" ? "queued" : null;
    case "leased":
      if (event.type === "dispatch") return "dispatched";
      // Nothing was sent, so an expired or refused-before-send lease is safe to requeue.
      if (event.type === "lease-expired" || event.type === "released") return "queued";
      if (event.type === "refused") return refusedState(event.errorClass);
      return null;
    case "dispatched":
      if (event.type === "acknowledged") return "delivered";
      if (event.type === "lease-expired" || event.type === "outcome-unknown") return "unknown";
      if (event.type === "refused") return refusedState(event.errorClass);
      return null;
    case "unknown":
      if (event.type === "reconciled-present") return "delivered";
      if (event.type === "reconciled-absent") return "retry-wait";
      if (event.type === "reconciled-diverged") return "conflict";
      return null;
    case "conflict":
    case "repository-capacity":
    case "account-capacity":
    case "failed":
      return event.type === "operator-retry" ? "queued" : null;
    case "delivered":
      return null;
  }
}

/** Error classes that wait in `retry-wait` and therefore require a next-attempt time. */
export function isRetryableClass(errorClass: ArtifactsErrorClass): boolean {
  return errorClass === "transient" || errorClass === "credential-expired";
}

function refusedState(errorClass: ArtifactsErrorClass): DeliveryJobState {
  switch (errorClass) {
    case "repository-capacity": return "repository-capacity";
    case "account-capacity": return "account-capacity";
    case "destination-conflict": return "conflict";
    case "transient":
    case "credential-expired": return "retry-wait";
    default: return "failed";
  }
}

/** The user-visible states the brief requires, plus `disabled` for installations without Artifacts. */
export type CheckpointDeliveryStatus =
  | "draft-saved"
  | "checkpoint-saved"
  | "delivery-pending"
  | "delivered"
  | "delivery-failed"
  | "destination-conflict"
  | "repository-capacity"
  | "account-capacity"
  | "disabled";

export function deliveryStatus(job: DeliveryJobState | null, enabled: boolean): CheckpointDeliveryStatus {
  if (!enabled) return "disabled";
  if (job === null) return "checkpoint-saved";
  switch (job) {
    case "queued":
    case "leased":
    case "dispatched":
    case "unknown":
    case "retry-wait":
      return "delivery-pending";
    case "delivered": return "delivered";
    case "conflict": return "destination-conflict";
    case "repository-capacity": return "repository-capacity";
    case "account-capacity": return "account-capacity";
    case "failed": return "delivery-failed";
  }
}

/** A claimed, ordered prefix of one repository's outstanding intents. */
export interface DeliveryLease {
  repositoryKey: string;
  /** Fencing token; every write below is guarded on it. */
  token: string;
  expiresAt: number;
  /** The head recorded by the last receipt, or null before the first delivery. */
  expectedHead: GitObjectId | null;
  intents: DeliveryIntent[];
  /**
   * How many times the front intent has been claimed since it was enqueued or
   * last requeued by `operatorRetry`, this claim included (so at least 1).
   * The runner uses it for backoff and to stop retrying a recurring refusal.
   */
  attempt: number;
}

/**
 * The result of reading the remote after an unknown outcome. The runner
 * recomputes the deterministic commits of the unknown intents and compares
 * them with `observedHead`:
 * - `present`: the last intended commit is the head or an ancestor of it;
 *   `receipts` (all `recovered: true`) cover every unknown intent in order.
 * - `absent`: `observedHead` still equals the stored head (the expected
 *   parent), so nothing landed and resending the same commits is safe.
 * - `diverged`: any other head; a destination conflict. Never force-pushed.
 */
export type ReconciliationVerdict =
  | { verdict: "present"; observedHead: GitObjectId; receipts: DeliveryReceipt[] }
  | { verdict: "absent"; observedHead: GitObjectId | null; retryAt: number }
  | { verdict: "diverged"; observedHead: GitObjectId | null };

/** The unknown prefix of one repository, as stored, for reconciliation. */
export interface UnknownDelivery {
  repositoryKey: string;
  /** The stored head the unknown push was built on. */
  expectedHead: GitObjectId | null;
  intents: DeliveryIntent[];
}

/**
 * Persistence port. Applications implement it on their own database (D1),
 * composing each call into their own guarded statements. Lease methods are
 * no-ops (returning false) when the lease token no longer matches; the
 * reconciliation and retry methods are guarded on the stored state they name.
 */
export interface DeliveryStore {
  /**
   * Claims the oldest outstanding prefix of `queued` intents for one
   * repository, first moving due `retry-wait` jobs to `queued` and expired
   * leases to `queued` (never dispatched) or `unknown` (dispatched).
   * Returns null when the front job is not claimable. Serializes per repository.
   */
  claim(repositoryKey: string, now: number, leaseMs: number, maxIntents: number): Promise<DeliveryLease | null>;
  /**
   * Before `markDispatched` only: keeps the first `keep` (0 or more) leased
   * intents and returns the rest to `queued`, untouched and unsent. With
   * `keep` 0 the lease ends. Guarded on the lease token and on no job of the
   * lease being dispatched. One lease is always exactly one push, so the
   * runner uses this to fit the delivery budget, to isolate a snapshot that
   * fails verification, to stop at a destination-generation boundary and to
   * hand work back when the destination is disabled. Unlike an expired
   * unsent lease, a release does not consume an attempt: the returned
   * intents' next claim reports the same `attempt` as before this claim.
   */
  release(lease: DeliveryLease, keep: number): Promise<boolean>;
  /** Records that bytes may leave the process. After this, only reconciliation may resend. */
  markDispatched(lease: DeliveryLease): Promise<boolean>;
  /** Stores receipts and the new head atomically, guarded on lease token and expectedHead. */
  finish(lease: DeliveryLease, receipts: DeliveryReceipt[]): Promise<boolean>;
  markUnknown(lease: DeliveryLease): Promise<boolean>;
  /**
   * Records a refusal. `retryAt` is required (a time) for retryable classes
   * (`isRetryableClass`) and must be null for terminal ones.
   */
  fail(lease: DeliveryLease, errorClass: ArtifactsErrorClass, retryAt: number | null): Promise<boolean>;
  /** Repositories with claimable work at `now`, oldest first. */
  due(now: number, limit: number): Promise<string[]>;
  /**
   * Repositories whose front jobs are `unknown`, including dispatched leases
   * expired by `now`, oldest front job first. Each entry is the maximal
   * leading run of `unknown` jobs.
   */
  needsReconciliation(now: number, limit: number): Promise<UnknownDelivery[]>;
  /**
   * Applies a verdict to exactly the unknown intents of `unknown`, which must
   * be the front of the repository's outstanding queue, guarded on their
   * operation ids, that front position, and the stored head still equal to
   * `unknown.expectedHead`. `present` stores the receipts and moves the head
   * to the last receipt's commit.
   */
  resolveUnknown(unknown: UnknownDelivery, verdict: ReconciliationVerdict): Promise<boolean>;
  /**
   * An explicit operator or user retry: moves the front job and every later
   * job in a terminal or `retry-wait` state back to `queued`. Never touches
   * `unknown` or delivered jobs. Returns the number of jobs requeued.
   */
  operatorRetry(repositoryKey: string): Promise<number>;
}

/**
 * Resolves where a repository's intents go and issues a short-lived write
 * credential. Returning null means Artifacts is disabled or not configured for
 * it; the runner then leaves the intents untouched and reports `disabled`.
 */
export interface DestinationResolver {
  resolve(repositoryKey: string, destinationGeneration: number): Promise<{
    repository: RepositoryIdentity;
    credential: TransportCredential;
  } | null>;
}

/**
 * Inputs of `runDeliverySlice(options)`. Each slice first
 * reconciles `needsReconciliation`, then claims `due` repositories, loads each
 * intent's captured snapshot through `snapshots`, builds the chained commits
 * (the first parent is `lease.expectedHead`, the stored head from the last
 * receipt; each later parent is the previous commit of the batch), pushes and
 * records receipts, stopping within `maxMs` and `maxRepositories`.
 */
export interface DeliverySliceOptions {
  store: DeliveryStore;
  transport: GitTransport;
  snapshots: SnapshotLoader;
  destinations: DestinationResolver;
  budget?: Partial<DeliveryBudget>;
  now: () => number;
  maxMs: number;
  maxRepositories: number;
  leaseMs: number;
  /** Backoff for retryable failures; returns the next attempt time. Default 30 s doubling to 1 h. */
  retryAt?: (attempt: number, now: number) => number;
  /**
   * A retryable refusal on this attempt or later is recorded as
   * `retry-exhausted` (shown as delivery-failed) instead of waiting again.
   * Default 8.
   */
  maxAttempts?: number;
  /**
   * Optional read access to remote objects (for example
   * `createBindingObjectReader(env.ARTIFACTS)`). With it, a batch sends only
   * objects missing from the parent tree and reconciliation can prove that an
   * intended commit is an ancestor of a newer head. Without it, the first
   * commit of a batch sends its whole tree and any head other than the
   * expected parent or the intended commit is treated as diverged.
   */
  remote?: RemoteObjectReader;
  signal?: AbortSignal;
}
