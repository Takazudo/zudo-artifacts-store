import { describe, expect, it } from "vitest";
import { encodePack, estimatePackBytes, zlibStore } from "../../src/git/pack.js";
import { encodeBlob } from "../../src/git/objects.js";
import { classifyRefusal } from "../../src/refusal.js";
import {
  createBindingObjectReader, ensureRepository, issueToken, repositoryPresence, requestRepositoryDeletion,
} from "../../src/repository-binding.js";
import { prepareCommits } from "../../src/prepare.js";
import { pushPrepared } from "../../src/push.js";
import { createSmartHttpTransport } from "../../src/smart-http.js";
import { createMemoryArtifactsBinding, createMemoryGitRemote, inflateZlib } from "../../src/testing/index.js";
import { commit, full, signature } from "../support/repository.js";

const a = "a".repeat(40);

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
  it("follows the pages of the ref list to the branch", async () => {
    const remote = createMemoryGitRemote();
    const inner = createMemoryArtifactsBinding(remote);
    const { name, remote: url } = await ensureRepository(inner, "post-1");
    const pages = (last: Array<{ name: string; hash: string }>, stuck = false) => ({
      ...inner,
      get: async (repository: string) => ({
        ...await inner.get(repository),
        listRefs: async ({ cursor }: { cursor?: string } = {}) => cursor && !stuck
          ? { head: null, refs: last.map((ref) => ({ ...ref, shortName: "", kind: "branch" })), cursor: null }
          : { head: null, refs: [{ name: "refs/heads/main-old", shortName: "", kind: "branch", hash: "b".repeat(40) }], cursor: "next" },
      }),
    }) as unknown as typeof inner;
    const repository = { namespace: "default", name, generation: 0, remote: url, branch: "main" as const };
    expect(await createBindingObjectReader(pages([{ name: "refs/heads/main", hash: a }])).readHead(repository)).toBe(a);
    expect(await createBindingObjectReader(pages([])).readHead(repository)).toBeNull();
    await expect(createBindingObjectReader(pages([], true)).readHead(repository)).rejects.toThrow("ref-list-stuck");
  });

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

  it("reads heads, commits, trees and blobs through the binding shape", async () => {
    const git = createMemoryGitRemote();
    const binding = createMemoryArtifactsBinding(git);
    const { remote } = await ensureRepository(binding, "post-1");
    const reader = createBindingObjectReader(binding);
    const repository = { namespace: "default", name: "post-1", generation: 0, remote, branch: "main" as const };
    expect(await reader.readHead(repository)).toBeNull();
    expect(await reader.readCommit(repository, a)).toBeNull();
    expect(await reader.readBlob(repository, a)).toBeNull();
    expect(await reader.readCommit({ ...repository, name: "missing" }, a)).toBeNull();
    await expect(reader.readHead({ ...repository, name: "missing" })).rejects.toThrow();

    const result = await prepareCommits({ repository, base: null, commits: [commit("1", await full({ "a.md": "本文" }))], remote: reader });
    if (result.kind !== "prepared") throw new Error(result.kind);
    await pushPrepared(result.prepared, {
      transport: createSmartHttpTransport({ fetch: git.fetch }), credential: await issueToken(binding, "post-1", "write"), remote: reader,
    });
    const head = await reader.readHead(repository);
    expect(head).toBe(result.prepared.head);
    const stored = (await reader.readCommit(repository, head!))!;
    expect(stored).toMatchObject({ parents: [], author: signature, committer: { name: "zudo-artifacts-store" } });
    const entry = (await reader.readTree(repository, stored.tree))!.find((item) => item.name === "a.md")!;
    expect(entry).toMatchObject({ mode: "100644", type: "blob" });
    expect(new TextDecoder().decode((await reader.readBlob(repository, entry.id))!)).toBe("本文");
  });
});
