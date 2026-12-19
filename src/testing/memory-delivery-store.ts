import type { DeliveryIntent, DeliveryJobState, DeliveryLease, DeliveryReceipt, DeliveryStore } from "../delivery.js";
import { nextDeliveryState } from "../delivery.js";
import type { ArtifactsErrorClass } from "../errors.js";
import type { GitObjectId } from "../snapshot.js";

interface Job {
  intent: DeliveryIntent;
  state: DeliveryJobState;
  retryAt: number;
  receipt: DeliveryReceipt | null;
  errorClass: ArtifactsErrorClass | null;
}

interface Repo {
  head: GitObjectId | null;
  lease: { token: string; expiresAt: number; operationIds: string[] } | null;
}

export interface MemoryDeliveryStore extends DeliveryStore {
  enqueue(intent: DeliveryIntent): void;
  job(operationId: string): Readonly<Job> | undefined;
  head(repositoryKey: string): GitObjectId | null;
  /** Applies a reconciliation verdict to every unknown job of a repository. */
  reconcile(repositoryKey: string, verdict: "present" | "absent" | "diverged", head?: GitObjectId | null): void;
}

/** Reference implementation of the DeliveryStore contract for tests; not for production. */
export function createMemoryDeliveryStore(): MemoryDeliveryStore {
  const jobs = new Map<string, Job>();
  const repos = new Map<string, Repo>();
  let tokens = 0;

  const repo = (key: string): Repo => {
    let value = repos.get(key);
    if (!value) repos.set(key, value = { head: null, lease: null });
    return value;
  };
  const move = (job: Job, event: Parameters<typeof nextDeliveryState>[1]) => {
    const next = nextDeliveryState(job.state, event);
    if (next === null) throw new Error(`illegal-transition:${job.state}:${event.type}`);
    job.state = next;
  };
  const leased = (lease: DeliveryLease) => {
    const current = repos.get(lease.repositoryKey)?.lease;
    return current && current.token === lease.token ? current : null;
  };
  const ordered = (key: string) => [...jobs.values()]
    .filter((job) => job.intent.repositoryKey === key)
    .sort((a, b) => a.intent.sequence - b.intent.sequence);

  return {
    enqueue(intent) {
      if (jobs.has(intent.operationId)) return;
      jobs.set(intent.operationId, { intent, state: "queued", retryAt: 0, receipt: null, errorClass: null });
    },
    job: (id) => jobs.get(id),
    head: (key) => repos.get(key)?.head ?? null,
    async claim(key, now, leaseMs, maxIntents) {
      const target = repo(key);
      if (target.lease && target.lease.expiresAt > now) return null;
      if (target.lease) {
        for (const id of target.lease.operationIds) {
          const job = jobs.get(id)!;
          if (job.state === "leased" || job.state === "dispatched") move(job, { type: "lease-expired" });
        }
        target.lease = null;
      }
      const pending = ordered(key).filter((job) => job.state !== "delivered");
      // Delivery is strictly ordered: anything not claimable at the front blocks the rest.
      const prefix: Job[] = [];
      for (const job of pending) {
        if (job.state === "retry-wait" && job.retryAt <= now) move(job, { type: "retry-due" });
        if (job.state !== "queued" || prefix.length >= maxIntents) break;
        prefix.push(job);
      }
      if (prefix.length === 0) return null;
      const token = `lease-${++tokens}`;
      for (const job of prefix) move(job, { type: "claim" });
      target.lease = { token, expiresAt: now + leaseMs, operationIds: prefix.map((job) => job.intent.operationId) };
      return { repositoryKey: key, token, expiresAt: now + leaseMs, expectedHead: target.head, intents: prefix.map((job) => job.intent) };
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
      receipts.forEach((receipt, index) => {
        const job = jobs.get(current.operationIds[index]!)!;
        if (receipt.operationId !== job.intent.operationId) throw new Error("receipt-order-mismatch");
        move(job, { type: "acknowledged" });
        job.receipt = receipt;
      });
      target.head = receipts.at(-1)!.commit;
      target.lease = null;
      return true;
    },
    async markUnknown(lease) {
      const current = leased(lease);
      if (!current) return false;
      for (const id of current.operationIds) move(jobs.get(id)!, { type: "outcome-unknown" });
      repo(lease.repositoryKey).lease = null;
      return true;
    },
    async fail(lease, errorClass, retryAt) {
      const current = leased(lease);
      if (!current) return false;
      for (const id of current.operationIds) {
        const job = jobs.get(id)!;
        move(job, { type: "refused", errorClass });
        job.errorClass = errorClass;
        job.retryAt = retryAt ?? Number.POSITIVE_INFINITY;
      }
      repo(lease.repositoryKey).lease = null;
      return true;
    },
    async due(now, limit) {
      const keys = new Set<string>();
      for (const job of [...jobs.values()].sort((a, b) => a.intent.sequence - b.intent.sequence)) {
        if (job.state === "queued" || (job.state === "retry-wait" && job.retryAt <= now)) keys.add(job.intent.repositoryKey);
      }
      return [...keys].slice(0, limit);
    },
    reconcile(key, verdict, head) {
      for (const job of ordered(key)) {
        if (job.state !== "unknown") continue;
        move(job, { type: verdict === "present" ? "reconciled-present" : verdict === "absent" ? "reconciled-absent" : "reconciled-diverged" });
        if (verdict === "absent") job.retryAt = 0;
      }
      if (verdict === "present" && head !== undefined) repo(key).head = head;
    },
  };
}
