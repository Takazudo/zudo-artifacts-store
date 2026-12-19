import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CommitInputs } from "../../../src/commit.js";
import { encodeCommit } from "../../../src/git/commit.js";
import { encodeBlob, encodeTree, type GitTreeEntry } from "../../../src/git/objects.js";
import type { RepositoryIdentity } from "../../../src/repository.js";
import { createSmartHttpTransport } from "../../../src/smart-http.js";
import type { EncodedGitObject } from "../../../src/transport.js";
import { createGitSandbox, startHttpBackend, type GitSandbox, type HttpBackend } from "../../support/git.js";

const encoder = new TextEncoder();
const signature = { name: "Checkpoint Writer", email: "writer@users.noreply.invalid", timestamp: 1_766_102_400 };
const credential = { token: "test-token", expiresAt: "2999-01-01T00:00:00Z" };

interface Built { objects: EncodedGitObject[]; tree: string }

/** Builds nested trees from a flat path map, returning every object children-first. */
function buildTree(files: Record<string, { text: string; mode?: "100644" | "100755" }>): Built {
  const objects = new Map<string, EncodedGitObject>();
  const build = (prefix: string): string => {
    const entries: GitTreeEntry[] = [];
    const dirs = new Set<string>();
    for (const [path, file] of Object.entries(files)) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash === -1) {
        const blob = encodeBlob(encoder.encode(file.text));
        objects.set(blob.id, blob);
        entries.push({ name: rest, mode: file.mode ?? "100644", id: blob.id });
      } else dirs.add(rest.slice(0, slash));
    }
    for (const dir of dirs) entries.push({ name: dir, mode: "40000", id: build(`${prefix}${dir}/`) });
    const tree = encodeTree(entries);
    objects.set(tree.id, tree);
    return tree.id;
  };
  const tree = build("");
  return { objects: [...objects.values()], tree };
}

function commitInputs(tree: string, parent: string | null, message: string): CommitInputs {
  return {
    tree, parent, author: signature, committer: { ...signature, name: "zudo-artifacts-store" }, message,
    trailers: [{ key: "Checkpoint-Id", value: "cp-1" }, { key: "Zas-Operation", value: "op-1" }],
  };
}

describe("smart HTTP transport against git http-backend", () => {
  let sandbox: GitSandbox;
  let backend: HttpBackend;
  const repository = (name: string): RepositoryIdentity => ({ namespace: "test", name, generation: 0, remote: backend.url(name), branch: "main" });

  beforeAll(async () => {
    sandbox = createGitSandbox();
    backend = await startHttpBackend(sandbox);
  });
  afterAll(async () => {
    await backend.close();
    sandbox.dispose();
  });

  it("matches git commit-tree byte for byte", () => {
    const work = join(sandbox.root, "commit-tree");
    sandbox.git(["init", "--quiet", "--bare", work]);
    const built = buildTree({ "日本語/ノート.md": { text: "こんにちは\n" }, "a b/c.txt": { text: "x" }, "run.sh": { text: "#!/bin/sh\n", mode: "100755" } });
    for (const object of built.objects) {
      const id = object.type === "blob"
        ? sandbox.git(["hash-object", "-w", "-t", "blob", "--stdin"], { cwd: work, input: object.content })
        : sandbox.git(["hash-object", "-w", "-t", object.type, "--stdin"], { cwd: work, input: object.content });
      expect(id).toBe(object.id);
    }
    const inputs = commitInputs(built.tree, null, "最初のチェックポイント\n\n本文の行\n  インデント");
    const commit = encodeCommit(inputs);
    const message = new TextDecoder().decode(commit.content).split("\n\n").slice(1).join("\n\n");
    const native = sandbox.git(["commit-tree", built.tree, "-F", "-"], {
      cwd: work,
      input: message,
      env: {
        GIT_AUTHOR_NAME: signature.name, GIT_AUTHOR_EMAIL: signature.email, GIT_AUTHOR_DATE: `${signature.timestamp} +0000`,
        GIT_COMMITTER_NAME: "zudo-artifacts-store", GIT_COMMITTER_EMAIL: signature.email, GIT_COMMITTER_DATE: `${signature.timestamp} +0000`,
      },
    });
    expect(native).toBe(commit.id);
  });

  it("pushes a chain of commits, then real git clones and fscks it", async () => {
    backend.createRepository("chain");
    const transport = createSmartHttpTransport();
    const first = buildTree({ "README.md": { text: "# 日本語\n" }, "docs/ページ.md": { text: "一\n" } });
    const c1 = encodeCommit(commitInputs(first.tree, null, "One"));
    const second = buildTree({ "README.md": { text: "# 日本語\n" }, "docs/ページ.md": { text: "二\n" }, "docs/新しい/深い.md": { text: "三" } });
    const c2 = encodeCommit(commitInputs(second.tree, c1.id, "Two"));
    const objects = [...first.objects, c1, ...second.objects.filter((o) => !first.objects.some((p) => p.id === o.id)), c2];

    expect(await transport.readRemoteHead(repository("chain"), credential)).toEqual({ head: null, expectedShape: true });
    const outcome = await transport.push({ repository: repository("chain"), credential, expectedHead: null, intendedHead: c2.id, objects });
    expect(outcome).toEqual({ kind: "accepted", head: c2.id });
    expect((await transport.readRemoteHead(repository("chain"), credential)).head).toBe(c2.id);

    const clone = join(sandbox.root, "clone-chain");
    await sandbox.gitAsync(["-c", `http.extraHeader=Authorization: Bearer ${credential.token}`, "clone", "--quiet", backend.url("chain"), clone]);
    sandbox.git(["fsck", "--strict", "--no-dangling"], { cwd: clone });
    expect(sandbox.git(["rev-list", "HEAD"], { cwd: clone }).split("\n")).toEqual([c2.id, c1.id]);
    expect(readFileSync(join(clone, "docs/新しい/深い.md"), "utf8")).toBe("三");
  });

  it("rejects a stale expected head without sending a pack", async () => {
    backend.createRepository("stale");
    const transport = createSmartHttpTransport();
    const built = buildTree({ "a.md": { text: "a" } });
    const c1 = encodeCommit(commitInputs(built.tree, null, "One"));
    await transport.push({ repository: repository("stale"), credential, expectedHead: null, intendedHead: c1.id, objects: [...built.objects, c1] });
    const other = encodeCommit(commitInputs(built.tree, null, "Elsewhere"));
    backend.requests.length = 0;
    const outcome = await transport.push({ repository: repository("stale"), credential, expectedHead: null, intendedHead: other.id, objects: [...built.objects, other] });
    expect(outcome).toEqual({ kind: "rejected-stale", remoteHead: c1.id });
    expect(backend.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  it("refuses an expired or rejected credential before sending", async () => {
    backend.createRepository("auth");
    const transport = createSmartHttpTransport();
    const built = buildTree({ "a.md": { text: "a" } });
    const c1 = encodeCommit(commitInputs(built.tree, null, "One"));
    const request = { repository: repository("auth"), expectedHead: null, intendedHead: c1.id, objects: [...built.objects, c1] };
    expect(await transport.push({ ...request, credential: { token: "test-token", expiresAt: "2000-01-01T00:00:00Z" } }))
      .toEqual({ kind: "refused", refusal: "credential", gitEffect: "none" });
    expect(await transport.push({ ...request, credential: { token: "wrong", expiresAt: "2999-01-01T00:00:00Z" } }))
      .toEqual({ kind: "refused", refusal: "credential", gitEffect: "none" });
  });

  it("reports a lost response after the push landed as uncertain", async () => {
    backend.createRepository("lost");
    const transport = createSmartHttpTransport();
    const built = buildTree({ "a.md": { text: "a" } });
    const c1 = encodeCommit(commitInputs(built.tree, null, "One"));
    backend.intercept = (request) => (request.method === "POST" ? "drop-response" : null);
    try {
      const outcome = await transport.push({ repository: repository("lost"), credential, expectedHead: null, intendedHead: c1.id, objects: [...built.objects, c1] });
      expect(outcome.kind).toBe("uncertain");
    } finally {
      backend.intercept = undefined;
    }
    expect((await transport.readRemoteHead(repository("lost"), credential)).head).toBe(c1.id);
  });

  it("classifies a capacity refusal only with an unchanged head", async () => {
    backend.createRepository("full");
    const transport = createSmartHttpTransport();
    const built = buildTree({ "a.md": { text: "a" } });
    const c1 = encodeCommit(commitInputs(built.tree, null, "One"));
    backend.intercept = (request) => (request.method === "POST" ? { status: 413, body: "repository storage limit exceeded" } : null);
    try {
      expect(await transport.push({ repository: repository("full"), credential, expectedHead: null, intendedHead: c1.id, objects: [...built.objects, c1] }))
        .toEqual({ kind: "refused", refusal: "repository-capacity", gitEffect: "none" });
    } finally {
      backend.intercept = undefined;
    }
  });

  it("rejects a commit whose parent the remote does not have and leaves the head", async () => {
    backend.createRepository("fsck");
    const transport = createSmartHttpTransport();
    const built = buildTree({ "a.md": { text: "a" } });
    const orphanParent = "1".repeat(40);
    const c1 = encodeCommit(commitInputs(built.tree, orphanParent, "Bad"));
    const outcome = await transport.push({ repository: repository("fsck"), credential, expectedHead: null, intendedHead: c1.id, objects: [...built.objects, c1] });
    expect(outcome).toEqual({ kind: "refused", refusal: "other", gitEffect: "none" });
  });
});
