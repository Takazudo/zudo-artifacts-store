import { canonicalDigest } from "./canonical.js";
import type {
  DeliveryIntent, DeliveryLease, DeliveryReceipt, DeliverySliceOptions, DestinationResolver, ReconciliationVerdict, UnknownDelivery,
} from "./delivery.js";
import { isRetryableClass } from "./delivery.js";
import { ArtifactsStoreError, type ArtifactsErrorClass } from "./errors.js";
import { deliveryCommitInputs, encodeCommit } from "./git/commit.js";
import { estimatePackBytes } from "./git/pack.js";
import { ARTIFACTS_PROVIDER_LIMITS, DEFAULT_DELIVERY_BUDGET, type DeliveryBudget } from "./limits.js";
import type { RemoteObjectReader } from "./repository-binding.js";
import type { RepositoryIdentity } from "./repository.js";
import { materializeTree, type MaterializedTree } from "./snapshot-tree.js";
import type { GitObjectId, JsonValue } from "./snapshot.js";
import type { EncodedGitObject, PushOutcome, RefusalClass, TransportCredential } from "./transport.js";

export type DeliverySliceAction =
  | "delivered"
  | "receipt-unrecorded"
  | "reconciled-present"
  | "reconciled-absent"
  | "reconciled-diverged"
  | "unknown"
  | "retry-wait"
  | "refused"
  | "conflict"
  | "invalid"
  | "disabled"
  | "unreachable"
  | "lease-lost";

export interface DeliverySliceEntry {
  repositoryKey: string;
  action: DeliverySliceAction;
  /** The intents the action applied to, in order. */
  operationIds: string[];
  errorClass?: ArtifactsErrorClass;
  /** A machine-readable detail, e.g. `snapshot-over-push-budget`, when there is one. */
  reason?: string;
}

/**
 * What one slice did. `outcome` is `disabled` when every repository it
 * touched had no destination, `idle` when there was nothing to do, `deadline`
 * or `aborted` when it stopped early, otherwise `done`.
 */
export interface DeliverySliceReport {
  outcome: "done" | "idle" | "disabled" | "deadline" | "aborted";
  entries: DeliverySliceEntry[];
}

const ANCESTRY_WALK_LIMIT = 256;
const REMOTE_TREE_READ_LIMIT = 256;
/** Leave this much of a lease unused before dispatching, so a slow push cannot outlive it unnoticed. */
const LEASE_SAFETY_MS = 1_000;
const PUSH_REQUEST_MARGIN_BYTES = 64 * 1024;

export function defaultRetryAt(attempt: number, now: number): number {
  return now + Math.min(30_000 * 2 ** Math.max(0, attempt - 1), 3_600_000);
}

interface BuiltCommit {
  intent: DeliveryIntent;
  tree: MaterializedTree;
  commit: EncodedGitObject;
  parent: GitObjectId | null;
  /** Objects this commit adds to the push. */
  objects: EncodedGitObject[];
}

interface BuildResult {
  commits: BuiltCommit[];
  /** Why building stopped before the end of the intents, if it did. */
  stop?: { reason: "budget" | "generation" } | { reason: "error"; errorClass: ArtifactsErrorClass; detail: string };
}

function errorClassOf(error: unknown): ArtifactsErrorClass {
  return error instanceof ArtifactsStoreError ? error.errorClass : "transient";
}

function refusalErrorClass(refusal: RefusalClass): ArtifactsErrorClass {
  switch (refusal) {
    case "repository-capacity": return "repository-capacity";
    case "account-capacity": return "account-capacity";
    case "credential": return "credential-expired";
    case "other": return "transient";
  }
}

/**
 * Collects the ids of objects the remote already has under `parentTree`,
 * reading only directories whose content differs from the new tree.
 */
async function remoteKnownObjects(
  reader: RemoteObjectReader, repository: RepositoryIdentity, parentTree: GitObjectId, tree: MaterializedTree,
): Promise<Set<GitObjectId>> {
  const known = new Set<GitObjectId>();
  const ours = new Map(tree.entries.map((entry) => [entry.path, entry]));
  const coverPrefix = (path: string) => {
    for (const entry of tree.entries) if (path === "" || entry.path === path || entry.path.startsWith(`${path}/`)) known.add(entry.id);
  };
  const queue: Array<{ path: string; id: GitObjectId }> = [{ path: "", id: parentTree }];
  let reads = 0;
  while (queue.length > 0) {
    const { path, id } = queue.shift()!;
    known.add(id);
    if (ours.get(path)?.id === id) { coverPrefix(path); continue; }
    if (reads++ >= REMOTE_TREE_READ_LIMIT) break;
    const entries = await reader.readTree(repository, id);
    if (!entries) continue;
    for (const entry of entries) {
      known.add(entry.id);
      const child = path === "" ? entry.name : `${path}/${entry.name}`;
      const mine = ours.get(child);
      if (entry.type === "tree" && mine?.type === "tree") queue.push({ path: child, id: entry.id });
    }
  }
  return known;
}

async function isAncestor(reader: RemoteObjectReader, repository: RepositoryIdentity, target: GitObjectId, from: GitObjectId): Promise<boolean> {
  let current: GitObjectId | undefined = from;
  for (let steps = 0; current !== undefined && steps < ANCESTRY_WALK_LIMIT; steps++) {
    if (current === target) return true;
    const commit = await reader.readCommit(repository, current);
    if (!commit) return false;
    current = commit.parents[0];
  }
  return false;
}

/**
 * Runs one bounded delivery slice: reconcile unknown outcomes first, then
 * deliver due repositories, each lease as exactly one push.
 */
export async function runDeliverySlice(options: DeliverySliceOptions): Promise<DeliverySliceReport> {
  const { store, transport, snapshots, destinations, now } = options;
  const merged: DeliveryBudget = { ...DEFAULT_DELIVERY_BUDGET, ...options.budget };
  // Overrides may lower the budget, never raise a push past the provider limits.
  const budget: DeliveryBudget = {
    ...merged,
    // The margin covers the receive-pack command and flush lines that precede the pack in the request body.
    maxPackBytes: Math.min(merged.maxPackBytes, ARTIFACTS_PROVIDER_LIMITS.maxPushBytes - PUSH_REQUEST_MARGIN_BYTES),
    maxObjectsPerPush: Math.min(merged.maxObjectsPerPush, ARTIFACTS_PROVIDER_LIMITS.maxObjectsPerPush),
    maxCommitsPerBatch: Math.max(1, Math.floor(merged.maxCommitsPerBatch)),
  };
  const retryAt = options.retryAt ?? defaultRetryAt;
  const maxAttempts = options.maxAttempts ?? 8;
  const deadline = now() + options.maxMs;
  const entries: DeliverySliceEntry[] = [];
  let touched = 0;
  let enabled = 0;
  let stopped: "deadline" | "aborted" | null = null;

  const record = (repositoryKey: string, action: DeliverySliceAction, intents: DeliveryIntent[], errorClass?: ArtifactsErrorClass, reason?: string) => {
    entries.push({
      repositoryKey, action, operationIds: intents.map((intent) => intent.operationId),
      ...(errorClass ? { errorClass } : {}), ...(reason ? { reason } : {}),
    });
  };
  const canContinue = () => {
    if (options.signal?.aborted) { stopped = "aborted"; return false; }
    if (now() >= deadline) { stopped = "deadline"; return false; }
    return touched < options.maxRepositories;
  };
  /** Aborts at the slice deadline or, for a push, before its lease could expire, whichever comes first. */
  const signal = (leaseExpiresAt = Number.POSITIVE_INFINITY) => {
    const remaining = Math.max(1, Math.min(deadline, leaseExpiresAt - LEASE_SAFETY_MS) - now());
    const timeout = AbortSignal.timeout(remaining);
    return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  };

  async function resolve(resolver: DestinationResolver, key: string, generation: number):
    Promise<{ repository: RepositoryIdentity; credential: TransportCredential } | null | "error"> {
    try {
      return await resolver.resolve(key, generation);
    } catch {
      return "error";
    }
  }

  async function build(intents: DeliveryIntent[], expectedHead: GitObjectId | null, repository: RepositoryIdentity, limitBudget: boolean): Promise<BuildResult> {
    const commits: BuiltCommit[] = [];
    const available = new Set<GitObjectId>();
    let objectCount = 0;
    let packBytes = 0;
    let parent = expectedHead;
    for (let index = 0; index < intents.length; index++) {
      const intent = intents[index]!;
      if (intent.destinationGeneration !== intents[0]!.destinationGeneration) return { commits, stop: { reason: "generation" } };
      let tree: MaterializedTree;
      let commit: EncodedGitObject;
      try {
        const { manifest, files } = await snapshots.load(intent);
        if (await canonicalDigest(manifest as unknown as JsonValue) !== intent.snapshotDigest) {
          throw new ArtifactsStoreError("integrity", "snapshot-digest-mismatch");
        }
        tree = await materializeTree(manifest, files, { budget });
        commit = encodeCommit(deliveryCommitInputs(intent, tree.root, parent));
      } catch (error) {
        return { commits, stop: { reason: "error", errorClass: errorClassOf(error), detail: error instanceof Error ? error.message : "error" } };
      }
      if (index === 0 && parent !== null && options.remote) {
        try {
          const parentCommit = await options.remote.readCommit(repository, parent);
          if (parentCommit) for (const id of await remoteKnownObjects(options.remote, repository, parentCommit.tree, tree)) available.add(id);
        } catch {
          // Without the remote view, send the whole tree; correctness does not depend on it.
        }
      }
      const objects = tree.objects.filter((object) => !available.has(object.id));
      objects.push(commit);
      const nextCount = objectCount + objects.length;
      const nextBytes = packBytes + estimatePackBytes(objects);
      if (limitBudget && (nextCount > budget.maxObjectsPerPush || nextBytes > budget.maxPackBytes)) {
        if (index === 0) return { commits, stop: { reason: "error", errorClass: "invalid-input", detail: "snapshot-over-push-budget" } };
        return { commits, stop: { reason: "budget" } };
      }
      objectCount = nextCount;
      packBytes = nextBytes;
      for (const object of tree.objects) available.add(object.id);
      available.add(commit.id);
      commits.push({ intent, tree, commit, parent, objects });
      parent = commit.id;
    }
    return { commits };
  }

  const receiptsOf = (commits: BuiltCommit[], recovered: boolean): DeliveryReceipt[] => commits.map((built) => ({
    operationId: built.intent.operationId,
    repositoryKey: built.intent.repositoryKey,
    destinationGeneration: built.intent.destinationGeneration,
    commit: built.commit.id,
    tree: built.tree.root,
    parent: built.parent,
    recovered,
  }));

  async function reconcile(unknown: UnknownDelivery): Promise<void> {
    const key = unknown.repositoryKey;
    const destination = await resolve(destinations, key, unknown.intents[0]!.destinationGeneration);
    if (destination === null) { record(key, "disabled", unknown.intents); return; }
    enabled++;
    if (destination === "error") { record(key, "unreachable", unknown.intents, "transient"); return; }
    let observed: GitObjectId | null;
    try {
      observed = (await transport.readRemoteHead(destination.repository, destination.credential, signal())).head;
    } catch (error) {
      record(key, "unreachable", unknown.intents, errorClassOf(error));
      return;
    }
    const built = await build(unknown.intents, unknown.expectedHead, destination.repository, false);
    if (built.stop) {
      // The captured snapshot no longer verifies; the commit cannot be recomputed, so it stays unknown for an operator.
      record(key, "invalid", unknown.intents, built.stop.reason === "error" ? built.stop.errorClass : "integrity",
        built.stop.reason === "error" ? built.stop.detail : undefined);
      return;
    }
    const last = built.commits.at(-1)!.commit.id;
    let verdict: ReconciliationVerdict;
    if (observed === unknown.expectedHead) {
      verdict = { verdict: "absent", observedHead: observed, retryAt: now() };
    } else if (observed !== null && (observed === last
      || (options.remote !== undefined && await isAncestor(options.remote, destination.repository, last, observed).catch(() => false)))) {
      verdict = { verdict: "present", observedHead: observed, receipts: receiptsOf(built.commits, true) };
    } else {
      verdict = { verdict: "diverged", observedHead: observed };
    }
    const applied = await store.resolveUnknown(unknown, verdict);
    const action = applied ? (`reconciled-${verdict.verdict}` as const) : "lease-lost";
    record(key, action, unknown.intents, verdict.verdict === "diverged" ? "destination-conflict" : undefined);
  }

  async function failLease(lease: DeliveryLease, errorClass: ArtifactsErrorClass): Promise<ArtifactsErrorClass> {
    let effective = errorClass;
    let at: number | null = null;
    if (isRetryableClass(errorClass)) {
      if (lease.attempt >= maxAttempts) effective = "retry-exhausted";
      else at = retryAt(lease.attempt, now());
    }
    await store.fail(lease, effective, at);
    return effective;
  }

  async function deliver(key: string): Promise<void> {
    let lease = await store.claim(key, now(), options.leaseMs, budget.maxCommitsPerBatch);
    if (!lease) return;
    const destination = await resolve(destinations, key, lease.intents[0]!.destinationGeneration);
    if (destination === null) {
      await store.release(lease, 0);
      record(key, "disabled", lease.intents);
      return;
    }
    enabled++;
    if (destination === "error") {
      const errorClass = await failLease(lease, "transient");
      record(key, "retry-wait", lease.intents, errorClass);
      return;
    }
    const built = await build(lease.intents, lease.expectedHead, destination.repository, true);
    if (built.commits.length === 0) {
      // The front intent itself cannot be built: isolate it and fail only it.
      const errorClass = built.stop?.reason === "error" ? built.stop.errorClass : "invalid-input";
      const detail = built.stop?.reason === "error" ? built.stop.detail : undefined;
      if (!await store.release(lease, 1)) { record(key, "lease-lost", lease.intents); return; }
      lease = { ...lease, intents: lease.intents.slice(0, 1) };
      const recorded = await failLease(lease, errorClass);
      record(key, isRetryableClass(errorClass) && recorded !== "retry-exhausted" ? "retry-wait" : "invalid", lease.intents, recorded, detail);
      return;
    }
    if (built.commits.length < lease.intents.length) {
      if (!await store.release(lease, built.commits.length)) { record(key, "lease-lost", lease.intents); return; }
      lease = { ...lease, intents: lease.intents.slice(0, built.commits.length) };
    }
    if (now() >= lease.expiresAt - LEASE_SAFETY_MS) {
      await store.release(lease, 0);
      record(key, "lease-lost", lease.intents);
      return;
    }
    if (!await store.markDispatched(lease)) { record(key, "lease-lost", lease.intents); return; }

    const last = built.commits.at(-1)!.commit.id;
    let outcome: PushOutcome;
    try {
      outcome = await transport.push({
        repository: destination.repository,
        credential: destination.credential,
        expectedHead: lease.expectedHead,
        intendedHead: last,
        objects: built.commits.flatMap((commit) => commit.objects),
        signal: signal(lease.expiresAt),
      });
    } catch {
      outcome = { kind: "uncertain", reason: "network" };
    }
    // A concurrent earlier attempt may have landed exactly these commits.
    if (outcome.kind === "rejected-stale" && outcome.remoteHead === last) outcome = { kind: "accepted", head: last };

    switch (outcome.kind) {
      case "accepted": {
        const finished = await store.finish(lease, receiptsOf(built.commits, false)).catch(() => false);
        // Unrecorded receipts are recovered by reconciliation once the lease expires.
        record(key, finished ? "delivered" : "receipt-unrecorded", lease.intents);
        return;
      }
      case "rejected-stale":
        await store.fail(lease, "destination-conflict", null);
        record(key, "conflict", lease.intents, "destination-conflict");
        return;
      case "refused": {
        const errorClass = await failLease(lease, refusalErrorClass(outcome.refusal));
        record(key, isRetryableClass(errorClass) ? "retry-wait" : "refused", lease.intents, errorClass);
        return;
      }
      case "uncertain":
        await store.markUnknown(lease);
        record(key, "unknown", lease.intents);
        return;
    }
  }

  for (const unknown of await store.needsReconciliation(now(), options.maxRepositories)) {
    if (!canContinue()) break;
    touched++;
    await reconcile(unknown);
  }
  if (stopped === null && touched < options.maxRepositories) {
    for (const key of await store.due(now(), options.maxRepositories - touched)) {
      if (!canContinue()) break;
      touched++;
      await deliver(key);
    }
  }
  if (stopped) return { outcome: stopped, entries };
  if (entries.length === 0) return { outcome: "idle", entries };
  return { outcome: enabled === 0 ? "disabled" : "done", entries };
}
