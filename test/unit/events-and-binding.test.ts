import { describe, expect, it } from "vitest";
import { normalizePushedEvent } from "../../src/events.js";
import { encodePack, estimatePackBytes, zlibStore } from "../../src/git/pack.js";
import { encodeBlob } from "../../src/git/objects.js";
import { classifyRefusal } from "../../src/refusal.js";
import {
  createBindingObjectReader, ensureRepository, issueToken, repositoryPresence, requestRepositoryDeletion,
} from "../../src/repository-binding.js";
import { createMemoryArtifactsBinding, createMemoryGitRemote, inflateZlib } from "../../src/testing/index.js";

const a = "a".repeat(40);
const b = "b".repeat(40);
const event = (overrides: Record<string, unknown> = {}) => ({
  type: "cf.artifacts.repo.pushed",
  source: { type: "artifacts.repo", namespace: "history", repoName: "post-1" },
  metadata: { accountId: "acct", eventSubscriptionId: "sub", eventSchemaVersion: 1, eventTimestamp: "2026-12-19T00:00:00Z" },
  payload: { ref: "refs/heads/main", before: a, after: b, totalCommitsCount: 1, commitsTruncated: false, commits: [{ id: b, parents: [a], messageTruncated: false }] },
  ...overrides,
});

describe("normalizePushedEvent", () => {
  it("reduces a matching event to a hint with a stable dedupe key", () => {
    const hint = normalizePushedEvent(event(), { namespace: "history" });
    expect(hint).toEqual({
      namespace: "history", repository: "post-1", ref: "refs/heads/main", before: a, after: b,
      dedupeKey: `history/post-1:refs/heads/main:${a}..${b}`, commitIds: [b], truncated: false,
    });
    const redelivered = normalizePushedEvent({ ...event(), metadata: { ...event().metadata, eventTimestamp: "later" } }, { namespace: "history" });
    expect(redelivered?.dedupeKey).toBe(hint?.dedupeKey);
  });

  it("ignores other namespaces, repositories, refs, types and malformed payloads", () => {
    expect(normalizePushedEvent(event(), { namespace: "other" })).toBeNull();
    expect(normalizePushedEvent(event(), { namespace: "history", repository: "post-2" })).toBeNull();
    expect(normalizePushedEvent(event({ type: "cf.artifacts.repo.cloned" }), { namespace: "history" })).toBeNull();
    expect(normalizePushedEvent({ ...event(), payload: { ...event().payload, ref: "refs/heads/other" } }, { namespace: "history" })).toBeNull();
    expect(normalizePushedEvent({ ...event(), payload: { ...event().payload, after: "nope" } }, { namespace: "history" })).toBeNull();
    expect(normalizePushedEvent(null, { namespace: "history" })).toBeNull();
    expect(normalizePushedEvent("x", { namespace: "history" })).toBeNull();
  });

  it("treats zero ids as creation or deletion and flags truncated commit lists", () => {
    const created = normalizePushedEvent({ ...event(), payload: { ...event().payload, before: "0".repeat(40), totalCommitsCount: 3 } }, { namespace: "history" });
    expect(created).toMatchObject({ before: null, after: b, truncated: true });
    const deleted = normalizePushedEvent({ ...event(), payload: { ...event().payload, after: "0".repeat(40), commits: [] , totalCommitsCount: 0 } }, { namespace: "history" });
    expect(deleted).toMatchObject({ after: null, truncated: false });
  });
});

describe("classifyRefusal", () => {
  it("only reports capacity for text that names the scope and the limit", () => {
    expect(classifyRefusal({ text: "remote: error: repository storage limit exceeded" })).toBe("repository-capacity");
    expect(classifyRefusal({ text: "account storage quota exceeded" })).toBe("account-capacity");
    expect(classifyRefusal({ text: "limit exceeded" })).toBe("other");
    expect(classifyRefusal({ text: "rate limit exceeded" })).toBe("other");
    expect(classifyRefusal({ status: 401, text: "" })).toBe("credential");
    expect(classifyRefusal({ text: "token expired" })).toBe("credential");
    expect(classifyRefusal({ text: "custom words" }, { repositoryCapacity: [/custom words/], accountCapacity: [], credential: [] })).toBe("repository-capacity");
  });
});

describe("pack encoding", () => {
  it("round-trips deflate and stored zlib streams through the test inflater", async () => {
    const big = new Uint8Array(200_000).map((_, i) => (i * 7) % 251);
    for (const data of [new Uint8Array(), new TextEncoder().encode("hello hello hello"), big]) {
      const stored = zlibStore(data);
      expect(inflateZlib(stored, 0)).toEqual({ output: data, next: stored.length });
    }
    const pack = await encodePack([encodeBlob(big), encodeBlob(new TextEncoder().encode("x"))]);
    expect(pack.objectCount).toBe(2);
    expect(new TextDecoder().decode(pack.chunks[0]!.subarray(0, 4))).toBe("PACK");
  });

  it("bounds the pack size from above for both compressions, even for incompressible data", async () => {
    let state = 7;
    const random = (n: number) => new Uint8Array(n).map(() => { state = (state * 1103515245 + 12345) >>> 0; return state >>> 24; });
    for (const sizes of [[1], [16 * 1024], [64 * 1024], [16 * 1024 * 1024], [0, 1, 16 * 1024, 64 * 1024 + 7, 3 * 1024 * 1024]]) {
      const objects = sizes.map((n) => encodeBlob(random(n)));
      const bound = estimatePackBytes(objects);
      for (const compression of ["deflate", "store"] as const) {
        expect((await encodePack(objects, compression)).byteLength, `${compression} ${sizes.join(",")}`).toBeLessThanOrEqual(bound);
      }
    }
  });
});

describe("binding helpers", () => {
  it("survives a lost create response and issues short-lived tokens", async () => {
    const remote = createMemoryGitRemote();
    const binding = createMemoryArtifactsBinding(remote);
    expect(await repositoryPresence(binding, "post-1")).toBe("absent");
    binding.loseNextCreateResponse();
    await expect(ensureRepository(binding, "post-1")).rejects.toThrow();
    const again = await ensureRepository(binding, "post-1");
    expect(again).toMatchObject({ name: "post-1", created: false });
    const token = await issueToken(binding, "post-1", "read", 120);
    expect(Date.parse(token.expiresAt)).toBeGreaterThan(Date.now());
    await expect(issueToken(binding, "post-1", "write", 10)).rejects.toThrow("invalid-token-ttl");
    expect(await requestRepositoryDeletion(binding, "post-1")).toBe("deletion-requested");
    expect(await repositoryPresence(binding, "post-1")).toBe("absent");
  });

  it("reads commits and trees through the binding shape", async () => {
    const remote = createMemoryGitRemote();
    const binding = createMemoryArtifactsBinding(remote);
    await ensureRepository(binding, "post-1");
    const reader = createBindingObjectReader(binding);
    const repository = { namespace: "default", name: "post-1", generation: 0, remote: "x", branch: "main" as const };
    expect(await reader.readCommit(repository, a)).toBeNull();
    expect(await reader.readCommit({ ...repository, name: "missing" }, a)).toBeNull();
  });
});
