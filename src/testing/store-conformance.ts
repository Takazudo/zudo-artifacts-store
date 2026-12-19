import type { DeliveryIntent, DeliveryJobState, DeliveryReceipt, DeliveryStore } from "../delivery.js";
import type { GitObjectId } from "../snapshot.js";

/**
 * What a conformance run needs from an application's store besides the
 * port: the capture step (`enqueue`, the application's transaction) and
 * read-backs of job state and the stored head.
 *
 * The suite never creates repository rows. `enqueue` stands in for the
 * application's capture transaction, so it must create whatever the store
 * needs for a repository it has not seen yet (a repository or destination
 * row at `intent.destinationGeneration`, an empty head) before inserting the
 * job. Cases use the repository keys `conformance-a` and `conformance-b`.
 */
export interface DeliveryStoreUnderTest {
  store: DeliveryStore;
  /**
   * The destination generation every intent carries. Generations may start
   * at any value; defaults to 0. Each case uses one generation throughout.
   */
  destinationGeneration?: number;
  enqueue(intent: DeliveryIntent): Promise<void> | void;
  state(operationId: string): Promise<DeliveryJobState | undefined> | DeliveryJobState | undefined;
  head(repositoryKey: string): Promise<GitObjectId | null> | GitObjectId | null;
}

export interface DeliveryStoreConformanceCase {
  name: string;
  run(): Promise<void>;
}

class ConformanceFailure extends Error {
  override name = "DeliveryStoreConformanceFailure";
}

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new ConformanceFailure(message);
}

const id = (n: number) => n.toString(16).padStart(40, "0");
const signature = { name: "Conformance", email: "conformance@users.noreply.invalid", timestamp: 1_766_102_400 };

type IntentFactory = (sequence: number, repositoryKey?: string) => DeliveryIntent;

function makeIntent(sequence: number, repositoryKey: string, destinationGeneration: number): DeliveryIntent {
  return {
    operationId: `${repositoryKey}-op-${sequence}`, repositoryKey, destinationGeneration, sequence,
    ownershipScope: "scope", aggregateId: repositoryKey, sourceRevision: `rev-${sequence}`, snapshotRef: `snap-${sequence}`,
    snapshotDigest: "0".repeat(64), author: signature, committer: signature, message: `Checkpoint ${sequence}`, trailers: [],
  };
}

function receipts(intents: DeliveryIntent[], first: number, parent: GitObjectId | null, recovered = false): DeliveryReceipt[] {
  return intents.map((item, index) => ({
    operationId: item.operationId, repositoryKey: item.repositoryKey, destinationGeneration: item.destinationGeneration,
    commit: id(first + index), tree: id(1000 + first + index), parent: index === 0 ? parent : id(first + index - 1), recovered,
  }));
}

/**
 * Framework-agnostic conformance cases for a `DeliveryStore`. Run each case
 * with a fresh store from `create`, for example
 * `for (const c of deliveryStoreConformance(make)) it(c.name, c.run)`.
 * Times are small integers; the store must not read the wall clock.
 */
export function deliveryStoreConformance(create: () => Promise<DeliveryStoreUnderTest> | DeliveryStoreUnderTest): DeliveryStoreConformanceCase[] {
  const cases: Array<[string, (t: DeliveryStoreUnderTest, intent: IntentFactory) => Promise<void>]> = [
    ["claims the oldest queued prefix and serializes a repository", async (t, intent) => {
      for (const item of [intent(1), intent(2), intent(3), intent(1, "conformance-b")]) await t.enqueue(item);
      const lease = await t.store.claim("conformance-a", 0, 1000, 2);
      check(lease?.intents.map((i) => i.sequence).join() === "1,2", "claim returns the oldest prefix up to max");
      check(lease.expectedHead === null && lease.attempt === 1, "first claim has a null head and attempt 1");
      check(await t.store.claim("conformance-a", 10, 1000, 10) === null, "a leased repository cannot be claimed again");
      check(await t.store.claim("conformance-b", 10, 1000, 10) !== null, "another repository progresses");
    }],
    ["guards finish on the lease token, the order of receipts and the expected head", async (t, intent) => {
      for (const item of [intent(1), intent(2)]) await t.enqueue(item);
      const lease = (await t.store.claim("conformance-a", 0, 1000, 10))!;
      check(await t.store.markDispatched(lease), "markDispatched succeeds with the lease");
      const good = receipts(lease.intents, 1, null);
      check(!await t.store.finish({ ...lease, token: `${lease.token}-stale` }, good), "a stale token cannot finish");
      check(!await t.store.finish(lease, [...good].reverse()), "receipts out of order are refused");
      check(!await t.store.finish(lease, good.slice(0, 1)), "a receipt for every leased intent is required");
      check(await t.store.finish(lease, good), "finish succeeds");
      check(await t.head("conformance-a") === id(2), "the head moves to the last receipt");
      check(await t.state("conformance-a-op-2") === "delivered", "jobs are delivered");
    }],
    ["releases the unsent tail of a lease back to the queue", async (t, intent) => {
      for (const item of [intent(1), intent(2), intent(3)]) await t.enqueue(item);
      const lease = (await t.store.claim("conformance-a", 0, 1000, 10))!;
      check(!await t.store.release({ ...lease, token: `${lease.token}-stale` }, 1), "a stale token cannot release");
      check(await t.store.release(lease, 1), "release keeps a prefix");
      check(await t.state("conformance-a-op-2") === "queued" && await t.state("conformance-a-op-3") === "queued", "the tail is queued again");
      const kept = { ...lease, intents: lease.intents.slice(0, 1) };
      check(await t.store.markDispatched(kept), "the kept prefix can be dispatched");
      check(!await t.store.release(kept, 0), "nothing can be released after dispatch");
      check(await t.store.finish(kept, receipts(kept.intents, 1, null)), "the kept prefix finishes alone");
      const next = await t.store.claim("conformance-a", 10, 1000, 10);
      check(next?.intents.map((i) => i.sequence).join() === "2,3" && next.expectedHead === id(1), "the released tail is claimed next on the new head");
      check(next.attempt === 1, "a released intent's claim does not count as an attempt");
    }],
    ["ends a lease when everything is released", async (t, intent) => {
      await t.enqueue(intent(1));
      const lease = (await t.store.claim("conformance-a", 0, 1000, 10))!;
      check(await t.store.release(lease, 0), "release(0) succeeds");
      check(await t.state("conformance-a-op-1") === "queued", "the job is queued");
      check((await t.store.claim("conformance-a", 1, 1000, 10))?.attempt === 1, "the repository can be claimed again at once, still attempt 1");
    }],
    ["counts an expired unsent lease as an attempt but not a release", async (t, intent) => {
      await t.enqueue(intent(1));
      check((await t.store.claim("conformance-a", 0, 100, 10))?.attempt === 1, "the first claim is attempt 1");
      const expired = await t.store.claim("conformance-a", 200, 100, 10);
      check(expired?.attempt === 2, "a claim after an unsent lease expired is attempt 2");
      check(await t.store.release(expired, 0), "release(0) succeeds");
      const released = await t.store.claim("conformance-a", 201, 100, 10);
      check(released?.attempt === 2, "a claim after a release keeps attempt 2: release gives the claim back");
      check(await t.store.release(released, 0) && (await t.store.claim("conformance-a", 202, 100, 10))?.attempt === 2, "repeated releases never consume attempts");
    }],
    ["requeues an expired unsent lease and makes an expired dispatched lease unknown", async (t, intent) => {
      await t.enqueue(intent(1));
      await t.enqueue(intent(1, "conformance-b"));
      const unsent = (await t.store.claim("conformance-a", 0, 100, 10))!;
      const sent = (await t.store.claim("conformance-b", 0, 100, 10))!;
      await t.store.markDispatched(sent);
      check((await t.store.claim("conformance-a", 200, 100, 10))?.attempt === 2, "an expired unsent lease is claimable and counts attempts");
      check(!await t.store.markDispatched(unsent), "the old lease is fenced off");
      check(await t.store.claim("conformance-b", 200, 100, 10) === null, "an expired dispatched lease is never reclaimed");
      const pending = await t.store.needsReconciliation(200, 10);
      check(pending.length === 1 && pending[0]!.repositoryKey === "conformance-b" && pending[0]!.expectedHead === null, "it needs reconciliation");
      check(await t.state("conformance-b-op-1") === "unknown", "the job is unknown");
    }],
    ["applies reconciliation verdicts only to the stored unknown front", async (t, intent) => {
      for (const item of [intent(1), intent(2)]) await t.enqueue(item);
      const lease = (await t.store.claim("conformance-a", 0, 1000, 1))!;
      await t.store.markDispatched(lease);
      await t.store.markUnknown(lease);
      const [unknown] = await t.store.needsReconciliation(0, 10);
      check(unknown !== undefined && unknown.intents.length === 1, "one unknown intent");
      check(await t.store.claim("conformance-a", 0, 1000, 10) === null, "nothing behind an unknown job is claimable");
      check(!await t.store.resolveUnknown(unknown, { verdict: "absent", observedHead: id(9), retryAt: 50 }), "absent needs the head unchanged");
      check(!await t.store.resolveUnknown(unknown, { verdict: "present", observedHead: id(1), receipts: receipts(unknown.intents, 1, null, false) }), "present needs recovered receipts");
      check(await t.store.resolveUnknown(unknown, { verdict: "present", observedHead: id(1), receipts: receipts(unknown.intents, 1, null, true) }), "present applies");
      check(!await t.store.resolveUnknown(unknown, { verdict: "diverged", observedHead: id(3) }), "a verdict cannot be applied twice");
      check(await t.head("conformance-a") === id(1), "the head moved");
    }],
    ["resends after an absent verdict only at the retry time", async (t, intent) => {
      await t.enqueue(intent(1));
      const lease = (await t.store.claim("conformance-a", 0, 1000, 1))!;
      await t.store.markDispatched(lease);
      await t.store.markUnknown(lease);
      const [unknown] = await t.store.needsReconciliation(0, 10);
      check(await t.store.resolveUnknown(unknown!, { verdict: "absent", observedHead: null, retryAt: 50 }), "absent applies");
      check(await t.store.claim("conformance-a", 49, 1000, 10) === null, "not before retryAt");
      check((await t.store.due(50, 10)).includes("conformance-a"), "due at retryAt");
      check((await t.store.claim("conformance-a", 50, 1000, 10))?.intents[0]?.sequence === 1, "claimable at retryAt");
    }],
    ["requires a retry time exactly for retryable failures", async (t, intent) => {
      await t.enqueue(intent(1));
      const lease = (await t.store.claim("conformance-a", 0, 1000, 1))!;
      let threw = false;
      try { await t.store.fail(lease, "transient", null); } catch { threw = true; }
      check(threw, "a retryable failure without retryAt is rejected");
      check(await t.store.fail(lease, "transient", 100), "a retryable failure with retryAt is recorded");
      check(await t.state("conformance-a-op-1") === "retry-wait", "the job waits");
    }],
    ["keeps terminal failures until an operator retry, which resets attempts", async (t, intent) => {
      for (const item of [intent(1), intent(2)]) await t.enqueue(item);
      const lease = (await t.store.claim("conformance-a", 0, 1000, 1))!;
      await t.store.markDispatched(lease);
      check(await t.store.fail(lease, "repository-capacity", null), "a capacity failure is recorded");
      check(await t.state("conformance-a-op-1") === "repository-capacity", "the job keeps its capacity state");
      check(await t.state("conformance-a-op-2") === "queued", "later intents are kept, not discarded");
      check(await t.store.claim("conformance-a", 10, 1000, 10) === null, "a terminal front blocks the repository");
      check(await t.store.operatorRetry("conformance-a") === 1, "operatorRetry requeues the terminal job");
      const again = await t.store.claim("conformance-a", 20, 1000, 10);
      check(again?.intents.length === 2 && again.attempt === 1, "both intents are claimable, attempts reset");
    }],
    ["never requeues unknown or delivered jobs on operator retry", async (t, intent) => {
      await t.enqueue(intent(1));
      const lease = (await t.store.claim("conformance-a", 0, 1000, 1))!;
      await t.store.markDispatched(lease);
      await t.store.markUnknown(lease);
      check(await t.store.operatorRetry("conformance-a") === 0, "an unknown front is untouched");
      check(await t.state("conformance-a-op-1") === "unknown", "still unknown");
    }],
  ];
  return cases.map(([name, body]) => ({
    name,
    run: async () => {
      const t = await create();
      const generation = t.destinationGeneration ?? 0;
      await body(t, (sequence, repositoryKey = "conformance-a") => makeIntent(sequence, repositoryKey, generation));
    },
  }));
}
