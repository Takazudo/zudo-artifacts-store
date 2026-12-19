import { describe, expect, it } from "vitest";
import { type DeliveryIntent, deliveryStatus, nextDeliveryState } from "../../src/delivery.js";
import { createMemoryDeliveryStore } from "../../src/testing/index.js";

const signature = { name: "Writer", email: "writer@users.noreply.invalid", timestamp: 1_766_102_400 };
const intent = (sequence: number, repositoryKey = "repo-a"): DeliveryIntent => ({
  operationId: `${repositoryKey}-op-${sequence}`, repositoryKey, destinationGeneration: 0, sequence,
  ownershipScope: "scope-1", aggregateId: repositoryKey, sourceRevision: `rev-${sequence}`, snapshotRef: `snap-${sequence}`,
  snapshotDigest: "0".repeat(64), author: signature, committer: signature, message: `Checkpoint ${sequence}`, trailers: [],
});
const sha = (n: number) => n.toString(16).padStart(40, "0");

describe("nextDeliveryState", () => {
  it("never resends a dispatched job without reconciliation", () => {
    expect(nextDeliveryState("dispatched", { type: "lease-expired" })).toBe("unknown");
    expect(nextDeliveryState("unknown", { type: "claim" })).toBeNull();
    expect(nextDeliveryState("unknown", { type: "retry-due" })).toBeNull();
    expect(nextDeliveryState("unknown", { type: "reconciled-absent" })).toBe("retry-wait");
    expect(nextDeliveryState("unknown", { type: "reconciled-present" })).toBe("delivered");
    expect(nextDeliveryState("unknown", { type: "reconciled-diverged" })).toBe("conflict");
  });

  it("only leaves retry-wait through retry-due or an operator retry", () => {
    expect(nextDeliveryState("retry-wait", { type: "claim" })).toBeNull();
    expect(nextDeliveryState("retry-wait", { type: "retry-due" })).toBe("queued");
    expect(nextDeliveryState("retry-wait", { type: "operator-retry" })).toBe("queued");
  });

  it("requeues a lease that never sent anything", () => {
    expect(nextDeliveryState("leased", { type: "lease-expired" })).toBe("queued");
  });

  it("maps refusals to distinct terminal states", () => {
    expect(nextDeliveryState("dispatched", { type: "refused", errorClass: "repository-capacity" })).toBe("repository-capacity");
    expect(nextDeliveryState("dispatched", { type: "refused", errorClass: "account-capacity" })).toBe("account-capacity");
    expect(nextDeliveryState("dispatched", { type: "refused", errorClass: "destination-conflict" })).toBe("conflict");
    expect(nextDeliveryState("dispatched", { type: "refused", errorClass: "transient" })).toBe("retry-wait");
    expect(nextDeliveryState("dispatched", { type: "refused", errorClass: "integrity" })).toBe("failed");
  });

  it("keeps delivered terminal", () => {
    expect(nextDeliveryState("delivered", { type: "operator-retry" })).toBeNull();
  });
});

describe("deliveryStatus", () => {
  it("projects every required user-visible state", () => {
    expect(deliveryStatus(null, false)).toBe("disabled");
    expect(deliveryStatus(null, true)).toBe("checkpoint-saved");
    expect(deliveryStatus("unknown", true)).toBe("delivery-pending");
    expect(deliveryStatus("delivered", true)).toBe("delivered");
    expect(deliveryStatus("failed", true)).toBe("delivery-failed");
    expect(deliveryStatus("conflict", true)).toBe("destination-conflict");
    expect(deliveryStatus("repository-capacity", true)).toBe("repository-capacity");
    expect(deliveryStatus("account-capacity", true)).toBe("account-capacity");
  });
});

describe("memory delivery store", () => {
  it("serializes one repository and lets another progress", async () => {
    const store = createMemoryDeliveryStore();
    store.enqueue(intent(1)); store.enqueue(intent(2)); store.enqueue(intent(1, "repo-b"));
    const a = await store.claim("repo-a", 0, 1000, 10);
    expect(a?.intents.map((i) => i.sequence)).toEqual([1, 2]);
    expect(await store.claim("repo-a", 10, 1000, 10)).toBeNull();
    expect(await store.claim("repo-b", 10, 1000, 10)).not.toBeNull();
  });

  it("finishes a batch with one receipt per intent, guarded by the lease token", async () => {
    const store = createMemoryDeliveryStore();
    store.enqueue(intent(1)); store.enqueue(intent(2));
    const lease = (await store.claim("repo-a", 0, 1000, 10))!;
    await store.markDispatched(lease);
    const receipts = lease.intents.map((i, n) => ({
      operationId: i.operationId, repositoryKey: "repo-a", destinationGeneration: 0,
      commit: sha(n + 1), tree: sha(100 + n), parent: n === 0 ? null : sha(n), recovered: false,
    }));
    expect(await store.finish({ ...lease, token: "stale" }, receipts)).toBe(false);
    expect(await store.finish(lease, receipts)).toBe(true);
    expect(store.head("repo-a")).toBe(sha(2));
    expect(store.job("repo-a-op-2")?.state).toBe("delivered");
  });

  it("reconciles an expired dispatched lease as absent, then resends after the retry time", async () => {
    const store = createMemoryDeliveryStore();
    store.enqueue(intent(1));
    const lease = (await store.claim("repo-a", 0, 1000, 1))!;
    await store.markDispatched(lease);
    store.enqueue(intent(2));
    expect(await store.claim("repo-a", 2000, 1000, 10)).toBeNull();
    expect(await store.due(2000, 10)).toEqual([]);
    const [unknown] = await store.needsReconciliation(2000, 10);
    expect(unknown?.intents.map((i) => i.sequence)).toEqual([1]);
    expect(await store.resolveUnknown(unknown!, { verdict: "absent", observedHead: sha(9), retryAt: 2500 })).toBe(false);
    expect(await store.resolveUnknown(unknown!, { verdict: "absent", observedHead: null, retryAt: 2500 })).toBe(true);
    expect(await store.claim("repo-a", 2400, 1000, 10)).toBeNull();
    const retry = await store.claim("repo-a", 2500, 1000, 10);
    expect(retry?.intents.map((i) => i.sequence)).toEqual([1, 2]);
  });

  it("records recovered receipts and advances the head when reconciliation finds the commit", async () => {
    const store = createMemoryDeliveryStore();
    store.enqueue(intent(1));
    const lease = (await store.claim("repo-a", 0, 1000, 1))!;
    await store.markDispatched(lease);
    await store.markUnknown(lease);
    const [unknown] = await store.needsReconciliation(0, 10);
    const receipt = { operationId: "repo-a-op-1", repositoryKey: "repo-a", destinationGeneration: 0, commit: sha(1), tree: sha(50), parent: null, recovered: true };
    expect(await store.resolveUnknown(unknown!, { verdict: "present", observedHead: sha(1), receipts: [{ ...receipt, recovered: false }] })).toBe(false);
    expect(await store.resolveUnknown(unknown!, { verdict: "present", observedHead: sha(1), receipts: [receipt] })).toBe(true);
    expect(store.head("repo-a")).toBe(sha(1));
    expect(store.job("repo-a-op-1")?.receipt?.recovered).toBe(true);
    store.enqueue(intent(2));
    expect((await store.claim("repo-a", 10, 1000, 10))?.expectedHead).toBe(sha(1));
  });

  it("turns a diverged head into a conflict that only an operator retry releases", async () => {
    const store = createMemoryDeliveryStore();
    store.enqueue(intent(1)); store.enqueue(intent(2));
    const lease = (await store.claim("repo-a", 0, 1000, 1))!;
    await store.markDispatched(lease);
    await store.markUnknown(lease);
    const [unknown] = await store.needsReconciliation(0, 10);
    expect(await store.resolveUnknown(unknown!, { verdict: "diverged", observedHead: sha(7) })).toBe(true);
    expect(store.job("repo-a-op-1")?.state).toBe("conflict");
    expect(await store.claim("repo-a", 10, 1000, 10)).toBeNull();
    expect(await store.operatorRetry("repo-a")).toBe(1);
    expect((await store.claim("repo-a", 20, 1000, 10))?.intents.map((i) => i.sequence)).toEqual([1, 2]);
  });

  it("requires a retry time for retryable failures and none for terminal ones", async () => {
    const store = createMemoryDeliveryStore();
    store.enqueue(intent(1));
    const lease = (await store.claim("repo-a", 0, 1000, 1))!;
    await expect(store.fail(lease, "transient", null)).rejects.toThrow();
    await expect(store.fail(lease, "repository-capacity", 5)).rejects.toThrow();
    expect(await store.fail(lease, "transient", 100)).toBe(true);
    expect(await store.due(99, 10)).toEqual([]);
    expect(await store.due(100, 10)).toEqual(["repo-a"]);
    expect(await store.operatorRetry("repo-a")).toBe(1);
  });

  it("never discards a queued intent when delivery fails", async () => {
    const store = createMemoryDeliveryStore();
    store.enqueue(intent(1));
    const lease = (await store.claim("repo-a", 0, 1000, 1))!;
    await store.markDispatched(lease);
    await store.fail(lease, "repository-capacity", null);
    expect(store.job("repo-a-op-1")?.state).toBe("repository-capacity");
  });
});
