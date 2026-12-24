import type { ArtifactsErrorClass } from "./errors.js";
import type { PreparedCommit, PreparedCommits, PushTarget } from "./prepare.js";
import type { RemoteObjectReader } from "./repository-binding.js";
import type { GitObjectId } from "./snapshot.js";
import type { GitTransport, PushOutcome, RefusalClass, TransportCredential } from "./transport.js";

/** Proof that every commit of one push is on `refs/heads/main`. */
export interface CommitReceipt {
  head: GitObjectId;
  commits: PreparedCommit[];
  /** True when the commits were already there, so an earlier attempt landed. */
  recovered: boolean;
}

export type PushResult =
  | { kind: "committed"; receipt: CommitReceipt }
  /**
   * Proven: this attempt did not change the branch. It says nothing about an
   * earlier attempt that ended as `unknown`, which may still land.
   */
  | { kind: "refused"; errorClass: ArtifactsErrorClass }
  /**
   * The branch has moved to a commit that does not contain these. They can
   * never land any more, because every push names `base` as the old head.
   */
  | { kind: "diverged"; observedHead: GitObjectId | null }
  /** The commits may have landed. Check, then send the same commits again. */
  | { kind: "unknown" };

export type CheckResult = "committed" | "absent" | "diverged" | "unknown";

export interface PushPreparedOptions {
  transport: GitTransport;
  credential: TransportCredential;
  /** Lets a push that finds a newer head prove whether an earlier attempt is part of it. */
  remote: RemoteObjectReader;
  signal?: AbortSignal;
}

/** How far back a newer head is followed before the answer is `unknown`. */
const ANCESTRY_WALK_LIMIT = 256;

function refusalErrorClass(refusal: RefusalClass): ArtifactsErrorClass {
  switch (refusal) {
    case "repository-capacity": return "repository-capacity";
    case "account-capacity": return "account-capacity";
    case "credential": return "credential-expired";
    case "other": return "transient";
  }
}

/**
 * Looks for the prepared commits in the history of an observed head.
 * `current` says that the head was read by the push itself. Any other read may
 * be older than `base`, which shows as a history without it.
 */
async function compareWithHead(remote: RemoteObjectReader, target: PushTarget, observed: GitObjectId | null, current: boolean): Promise<CheckResult> {
  if (observed === target.head) return "committed";
  if (observed === target.base) return "absent";
  const queue = observed === null ? [] : [observed];
  const seen = new Set<GitObjectId>(queue);
  let metBase = target.base === null;
  for (let steps = 0; queue.length > 0; steps++) {
    const id = queue.shift()!;
    if (id === target.head) return "committed";
    // The prepared commits sit directly on the base, so they are never behind it.
    if (id === target.base) { metBase = true; continue; }
    if (steps >= ANCESTRY_WALK_LIMIT) return "unknown";
    const commit = await remote.readCommit(target.repository, id);
    if (!commit) return "unknown";
    for (const parent of commit.parents) if (!seen.has(parent)) { seen.add(parent); queue.push(parent); }
  }
  return metBase || current ? "diverged" : "unknown";
}

/**
 * Sends prepared commits as one push that names `base` as the expected old
 * head. It never forces. Sending the same commits again is always safe: if an
 * earlier attempt landed, this one finds it and returns `committed`.
 */
export async function pushPrepared(prepared: PreparedCommits, options: PushPreparedOptions): Promise<PushResult> {
  const committed = (recovered: boolean): PushResult => ({
    kind: "committed", receipt: { head: prepared.head, commits: prepared.commits, recovered },
  });
  let outcome: PushOutcome;
  try {
    outcome = await options.transport.push({
      repository: prepared.repository,
      credential: options.credential,
      expectedHead: prepared.base,
      intendedHead: prepared.head,
      objects: prepared.objects,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch {
    return { kind: "unknown" };
  }
  switch (outcome.kind) {
    case "accepted": return committed(false);
    case "refused": return { kind: "refused", errorClass: refusalErrorClass(outcome.refusal) };
    case "uncertain": return { kind: "unknown" };
    case "rejected-stale": {
      const observed = outcome.remoteHead;
      const state = await compareWithHead(options.remote, prepared, observed, true).catch(() => "unknown" as const);
      if (state === "committed") return committed(true);
      if (state === "diverged") return { kind: "diverged", observedHead: observed };
      return { kind: "unknown" };
    }
  }
}

/**
 * Reads whether a push landed, from the ids stored before it was sent.
 * `absent` means that the head is still `base`. It is not proof that an
 * attempt still under way will not land, so send the same commits again
 * instead of giving them up.
 */
export async function checkPrepared(target: PushTarget, options: { remote: RemoteObjectReader }): Promise<CheckResult> {
  try {
    return await compareWithHead(options.remote, target, await options.remote.readHead(target.repository), false);
  } catch {
    return "unknown";
  }
}
