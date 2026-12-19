import type {
  DeliveryEvent, DeliveryIntent, DeliveryJobState, DeliveryLease, DeliveryReceipt, DeliveryStore,
  ReconciliationVerdict, UnknownDelivery,
} from "../delivery.js";
import { isRetryableClass, nextDeliveryState } from "../delivery.js";
import type { ArtifactsErrorClass } from "../errors.js";
import type { GitObjectId } from "../snapshot.js";

export interface MemoryDeliveryJob {
  intent: DeliveryIntent;
  state: DeliveryJobState;
  retryAt: number | null;
  receipt: DeliveryReceipt | null;
  errorClass: ArtifactsErrorClass | null;
  /** Claims since enqueue or the last operator retry. */
  attempts: number;
}

interface Repo {
  head: GitObjectId | null;
  lease: { token: string; expiresAt: number; operationIds: string[] } | null;
}

/**
 * Reference implementation of the `DeliveryStore` contract for tests. Only
 * `enqueue` (the application's capture transaction) and the read helpers are
 * extra; every state change goes through the port.
 */
export interface MemoryDeliveryStore extends DeliveryStore {
  enqueue(intent: DeliveryIntent): void;
  job(operationId: string): Readonly<MemoryDeliveryJob> | undefined;
  head(repositoryKey: string): GitObjectId | null;
}

export function createMemoryDeliveryStore(): MemoryDeliveryStore {
  const jobs = new Map<string, MemoryDeliveryJob>();
  const repos = new Map<string, Repo>();
  let tokens = 0;

  const repo = (key: string): Repo => {
    let value = repos.get(key);
    if (!value) repos.set(key, value = { head: null, lease: null });
    return value;
  };
  const move = (job: MemoryDeliveryJob, event: DeliveryEvent) => {
    const next = nextDeliveryState(job.state, event);
    if (next === null) throw new Error(`illegal-transition:${job.state}:${event.type}`);
    job.state = next;
  };
  const leased = (lease: DeliveryLease) => {
    const current = repos.get(lease.repositoryKey)?.lease;
    return current && current.token === lease.token ? current : null;
  };
  const outstanding = (key: string) => [...jobs.values()]
    .filter((job) => job.intent.repositoryKey === key && job.state !== "delivered")
    .sort((a, b) => a.intent.sequence - b.intent.sequence);
  /** Settles an expired lease: unsent jobs requeue, dispatched jobs become unknown. */
  const expire = (key: string, now: number) => {
    const target = repo(key);
    if (!target.lease || target.lease.expiresAt > now) return;
    for (const id of target.lease.operationIds) {
      const job = jobs.get(id)!;
      if (job.state === "leased" || job.state === "dispatched") move(job, { type: "lease-expired" });
    }
    target.lease = null;
  };
  const release = (key: string) => { repo(key).lease = null; };

  return {
    enqueue(intent) {
      if (jobs.has(intent.operationId)) return;
      jobs.set(intent.operationId, { intent, state: "queued", retryAt: null, receipt: null, errorClass: null, attempts: 0 });
    },
    job: (id) => jobs.get(id),
    head: (key) => repos.get(key)?.head ?? null,

    async claim(key, now, leaseMs, maxIntents) {
      expire(key, now);
      const target = repo(key);
      if (target.lease) return null;
      // Delivery is strictly ordered: anything not claimable at the front blocks the rest.
      const prefix: MemoryDeliveryJob[] = [];
      for (const job of outstanding(key)) {
        if (job.state === "retry-wait" && job.retryAt !== null && job.retryAt <= now) move(job, { type: "retry-due" });
        if (job.state !== "queued" || prefix.length >= maxIntents) break;
        prefix.push(job);
      }
      if (prefix.length === 0) return null;
      const token = `lease-${++tokens}`;
      for (const job of prefix) { move(job, { type: "claim" }); job.attempts += 1; }
      target.lease = { token, expiresAt: now + leaseMs, operationIds: prefix.map((job) => job.intent.operationId) };
      return {
        repositoryKey: key, token, expiresAt: now + leaseMs, expectedHead: target.head,
        intents: prefix.map((job) => job.intent), attempt: prefix[0]!.attempts,
      };
    },

    async release(lease, keep) {
      const current = leased(lease);
      if (!current || !Number.isSafeInteger(keep) || keep < 0 || keep > current.operationIds.length) return false;
      if (current.operationIds.some((id) => jobs.get(id)!.state !== "leased")) return false;
      for (const id of current.operationIds.slice(keep)) {
        const job = jobs.get(id)!;
        move(job, { type: "released" });
        // An intent that was never attempted does not keep the claim on its count.
        job.attempts = Math.max(0, job.attempts - 1);
      }
      current.operationIds = current.operationIds.slice(0, keep);
      if (keep === 0) release(lease.repositoryKey);
      return true;
    },

    async markDispatched(lease) {
      const current = leased(lease);
      if (!current) return false;
      for (const id of current.operationIds) move(jobs.get(id)!, { type: "dispatch" });
      return true;
    },

    async finish(lease, receipts) {
      const current = leased(lease);
      const target = repo(lease.repositoryKey);
      if (!current || target.head !== lease.expectedHead || receipts.length !== current.operationIds.length) return false;
      if (receipts.some((receipt, index) => receipt.operationId !== current.operationIds[index])) return false;
      receipts.forEach((receipt, index) => {
        const job = jobs.get(current.operationIds[index]!)!;
        move(job, { type: "acknowledged" });
        job.receipt = receipt;
      });
      target.head = receipts.at(-1)!.commit;
      release(lease.repositoryKey);
      return true;
    },

    async markUnknown(lease) {
      const current = leased(lease);
      if (!current) return false;
      for (const id of current.operationIds) move(jobs.get(id)!, { type: "outcome-unknown" });
      release(lease.repositoryKey);
      return true;
    },

    async fail(lease, errorClass, retryAt) {
      const current = leased(lease);
      if (!current) return false;
      if (isRetryableClass(errorClass) !== (retryAt !== null)) throw new TypeError("retry-at-required-for-retryable-only");
      for (const id of current.operationIds) {
        const job = jobs.get(id)!;
        move(job, { type: "refused", errorClass });
        job.errorClass = errorClass;
        job.retryAt = retryAt;
      }
      release(lease.repositoryKey);
      return true;
    },

    async due(now, limit) {
      const keys: string[] = [];
      for (const key of repos.keys()) expire(key, now);
      const fronts = [...new Set([...jobs.values()].map((job) => job.intent.repositoryKey))]
        .map((key) => outstanding(key)[0])
        .filter((job): job is MemoryDeliveryJob => job !== undefined && !repo(job.intent.repositoryKey).lease)
        .filter((job) => job.state === "queued" || (job.state === "retry-wait" && job.retryAt !== null && job.retryAt <= now))
        .sort((a, b) => a.intent.sequence - b.intent.sequence);
      for (const job of fronts) if (keys.length < limit) keys.push(job.intent.repositoryKey);
      return keys;
    },

    async needsReconciliation(now, limit) {
      const result: UnknownDelivery[] = [];
      const keys = new Set([...jobs.values()].map((job) => job.intent.repositoryKey));
      for (const key of keys) {
        expire(key, now);
        const unknown: DeliveryIntent[] = [];
        for (const job of outstanding(key)) {
          if (job.state !== "unknown") break;
          unknown.push(job.intent);
        }
        if (unknown.length > 0) result.push({ repositoryKey: key, expectedHead: repo(key).head, intents: unknown });
      }
      return result.sort((a, b) => a.intents[0]!.sequence - b.intents[0]!.sequence).slice(0, limit);
    },

    async resolveUnknown(unknown, verdict: ReconciliationVerdict) {
      const target = repo(unknown.repositoryKey);
      const ids = unknown.intents.map((intent) => intent.operationId);
      const current = ids.map((id) => jobs.get(id));
      const front = outstanding(unknown.repositoryKey).slice(0, ids.length).map((job) => job.intent.operationId);
      if (target.lease || target.head !== unknown.expectedHead || current.some((job) => job?.state !== "unknown")
        || front.join("\n") !== ids.join("\n")) return false;
      if (verdict.verdict === "present") {
        const { receipts } = verdict;
        if (receipts.length !== ids.length || receipts.some((receipt, index) => receipt.operationId !== ids[index] || !receipt.recovered)) return false;
        current.forEach((job, index) => { move(job!, { type: "reconciled-present" }); job!.receipt = receipts[index]!; });
        target.head = receipts.at(-1)!.commit;
      } else if (verdict.verdict === "absent") {
        if (verdict.observedHead !== unknown.expectedHead) return false;
        for (const job of current) { move(job!, { type: "reconciled-absent" }); job!.retryAt = verdict.retryAt; }
      } else {
        for (const job of current) { move(job!, { type: "reconciled-diverged" }); job!.errorClass = "destination-conflict"; }
      }
      return true;
    },

    async operatorRetry(key) {
      let count = 0;
      for (const job of outstanding(key)) {
        if (job.state === "unknown" || job.state === "leased" || job.state === "dispatched") break;
        if (job.state === "queued") continue;
        move(job, { type: "operator-retry" });
        job.retryAt = null;
        job.errorClass = null;
        job.attempts = 0;
        count += 1;
      }
      return count;
    },
  };
}
