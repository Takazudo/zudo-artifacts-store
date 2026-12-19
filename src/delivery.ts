import type { CommitTrailer, GitSignature } from "./commit.js";
import type { ArtifactsErrorClass } from "./errors.js";
import type { GitObjectId, Sha256Hex } from "./snapshot.js";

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
  /** Canonical digest of the captured snapshot, re-verified before delivery. */
  snapshotDigest: Sha256Hex;
  author: GitSignature;
  committer: GitSignature;
  message: string;
  trailers: CommitTrailer[];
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
 * deterministic commit may already be there.
 */
export function nextDeliveryState(state: DeliveryJobState, event: DeliveryEvent): DeliveryJobState | null {
  switch (state) {
    case "queued":
    case "retry-wait":
      if (event.type === "claim") return "leased";
      if (state === "retry-wait" && event.type === "retry-due") return "queued";
      return null;
    case "leased":
      if (event.type === "dispatch") return "dispatched";
      // Nothing was sent, so an expired or refused-before-send lease is safe to requeue.
      if (event.type === "lease-expired") return "queued";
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
}

/**
 * Persistence port. Applications implement it on their own database (D1),
 * composing each call into their own guarded statements. Every method after
 * `claim` must be a no-op when the lease token no longer matches.
 */
export interface DeliveryStore {
  /** Claims the oldest outstanding prefix for one repository, or null. Serializes per repository. */
  claim(repositoryKey: string, now: number, leaseMs: number, maxIntents: number): Promise<DeliveryLease | null>;
  /** Records that bytes may leave the process. After this, only reconciliation may resend. */
  markDispatched(lease: DeliveryLease): Promise<boolean>;
  /** Stores receipts and the new head atomically, guarded on lease token and expectedHead. */
  finish(lease: DeliveryLease, receipts: DeliveryReceipt[]): Promise<boolean>;
  markUnknown(lease: DeliveryLease): Promise<boolean>;
  fail(lease: DeliveryLease, errorClass: ArtifactsErrorClass, retryAt: number | null): Promise<boolean>;
  /** Repositories with work due at `now`, oldest first. */
  due(now: number, limit: number): Promise<string[]>;
}
