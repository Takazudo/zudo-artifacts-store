import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CommitInputs } from "../../../src/commit.js";
import { encodeCommit } from "../../../src/git/commit.js";
import { encodeBlob, encodeTree, type GitTreeEntry } from "../../../src/git/objects.js";
import type { RepositoryIdentity } from "../../../src/repository.js";
import { createNativeGitTransport } from "../../../src/node/index.js";
import { createSmartHttpTransport } from "../../../src/smart-http.js";
import type { EncodedGitObject, GitTransport } from "../../../src/transport.js";
import { writeFileSync, chmodSync } from "node:fs";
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

const transports: Array<[string, () => GitTransport]> = [
  ["smart-http", () => createSmartHttpTransport()],
  ["native-git", () => createNativeGitTransport()],
];

describe.each(transports)("%s transport against git http-backend", (kind, make) => {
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
    const work = join(sandbox.root, `commit-tree-${kind}`);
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
    backend.createRepository(`${kind}-chain`);
    const transport = make();
    const first = buildTree({ "README.md": { text: "# 日本語\n" }, "docs/ページ.md": { text: "一\n" } });
    const c1 = encodeCommit(commitInputs(first.tree, null, "One"));
    const second = buildTree({ "README.md": { text: "# 日本語\n" }, "docs/ページ.md": { text: "二\n" }, "docs/新しい/深い.md": { text: "三" } });
    const c2 = encodeCommit(commitInputs(second.tree, c1.id, "Two"));
    const objects = [...first.objects, c1, ...second.objects.filter((o) => !first.objects.some((p) => p.id === o.id)), c2];

    expect(await transport.readRemoteHead(repository(`${kind}-chain`), credential)).toEqual({ head: null, expectedShape: true });
    const outcome = await transport.push({ repository: repository(`${kind}-chain`), credential, expectedHead: null, intendedHead: c2.id, objects });
    expect(outcome).toEqual({ kind: "accepted", head: c2.id });
    expect((await transport.readRemoteHead(repository(`${kind}-chain`), credential)).head).toBe(c2.id);

    const clone = join(sandbox.root, `clone-${kind}`);
    await sandbox.gitAsync(["-c", `http.extraHeader=Authorization: Bearer ${credential.token}`, "clone", "--quiet", backend.url(`${kind}-chain`), clone]);
    sandbox.git(["fsck", "--strict", "--no-dangling"], { cwd: clone });
    expect(sandbox.git(["rev-list", "HEAD"], { cwd: clone }).split("\n")).toEqual([c2.id, c1.id]);
    expect(readFileSync(join(clone, "docs/新しい/深い.md"), "utf8")).toBe("三");
  });

  it("pushes onto an existing head with only the missing objects", async () => {
    backend.createRepository(`${kind}-incremental`);
    const transport = make();
    const first = buildTree({ "keep/大きい.md": { text: "unchanged\n".repeat(1000) }, "edit.md": { text: "1" } });
    const c1 = encodeCommit(commitInputs(first.tree, null, "One"));
    await transport.push({ repository: repository(`${kind}-incremental`), credential, expectedHead: null, intendedHead: c1.id, objects: [...first.objects, c1] });
    const second = buildTree({ "keep/大きい.md": { text: "unchanged\n".repeat(1000) }, "edit.md": { text: "2" }, "run.sh": { text: "#!/bin/sh\n", mode: "100755" } });
    const c2 = encodeCommit(commitInputs(second.tree, c1.id, "Two"));
    const missing = second.objects.filter((o) => !first.objects.some((p) => p.id === o.id));
    expect(missing.length).toBeLessThan(second.objects.length);
    expect(await transport.push({ repository: repository(`${kind}-incremental`), credential, expectedHead: c1.id, intendedHead: c2.id, objects: [...missing, c2] }))
      .toEqual({ kind: "accepted", head: c2.id });
    const clone = join(sandbox.root, `clone-incremental-${kind}`);
    await sandbox.gitAsync(["-c", `http.extraHeader=Authorization: Bearer ${credential.token}`, "clone", "--quiet", backend.url(`${kind}-incremental`), clone]);
    sandbox.git(["fsck", "--strict", "--no-dangling"], { cwd: clone });
    expect(sandbox.git(["ls-files", "-s", "run.sh"], { cwd: clone })).toMatch(/^100755 /);
  });

  it("rejects a stale expected head without sending a pack", async () => {
    backend.createRepository(`${kind}-stale`);
    const transport = make();
    const built = buildTree({ "a.md": { text: "a" } });
    const c1 = encodeCommit(commitInputs(built.tree, null, "One"));
    await transport.push({ repository: repository(`${kind}-stale`), credential, expectedHead: null, intendedHead: c1.id, objects: [...built.objects, c1] });
    const other = encodeCommit(commitInputs(built.tree, null, "Elsewhere"));
    backend.requests.length = 0;
    const outcome = await transport.push({ repository: repository(`${kind}-stale`), credential, expectedHead: null, intendedHead: other.id, objects: [...built.objects, other] });
    expect(outcome).toEqual({ kind: "rejected-stale", remoteHead: c1.id });
    expect(backend.requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  it("refuses an expired or rejected credential before sending", async () => {
    backend.createRepository(`${kind}-auth`);
    const transport = make();
    const built = buildTree({ "a.md": { text: "a" } });
    const c1 = encodeCommit(commitInputs(built.tree, null, "One"));
    const request = { repository: repository(`${kind}-auth`), expectedHead: null, intendedHead: c1.id, objects: [...built.objects, c1] };
    expect(await transport.push({ ...request, credential: { token: "test-token", expiresAt: "2000-01-01T00:00:00Z" } }))
      .toEqual({ kind: "refused", refusal: "credential", gitEffect: "none" });
    expect(await transport.push({ ...request, credential: { token: "wrong", expiresAt: "2999-01-01T00:00:00Z" } }))
      .toEqual({ kind: "refused", refusal: "credential", gitEffect: "none" });
  });

  it("reports a lost response after the push landed as uncertain", async () => {
    backend.createRepository(`${kind}-lost`);
    const transport = make();
    const built = buildTree({ "a.md": { text: "a" } });
    const c1 = encodeCommit(commitInputs(built.tree, null, "One"));
    backend.intercept = (request) => (request.method === "POST" ? "drop-response" : null);
    try {
      const outcome = await transport.push({ repository: repository(`${kind}-lost`), credential, expectedHead: null, intendedHead: c1.id, objects: [...built.objects, c1] });
      // The Worker transport reports what it saw; the native one re-reads the remote and can prove the landing.
      expect(kind === "smart-http" ? ["uncertain"] : ["uncertain", "accepted"]).toContain(outcome.kind);
    } finally {
      backend.intercept = undefined;
    }
    expect((await transport.readRemoteHead(repository(`${kind}-lost`), credential)).head).toBe(c1.id);
  });

  it("reports a lost connection as uncertain when the push lands only afterwards", async () => {
    backend.createRepository(`${kind}-late`);
    const transport = make();
    const built = buildTree({ "a.md": { text: "a" } });
    const c1 = encodeCommit(commitInputs(built.tree, null, "One"));
    backend.intercept = (request) => (request.method === "POST" ? "land-later" : null);
    try {
      expect(await transport.push({ repository: repository(`${kind}-late`), credential, expectedHead: null, intendedHead: c1.id, objects: [...built.objects, c1] }))
        .toEqual({ kind: "uncertain", reason: "network" });
    } finally {
      backend.intercept = undefined;
    }
    expect((await transport.readRemoteHead(repository(`${kind}-late`), credential)).head).toBeNull();
    for (const land of backend.delayed.splice(0)) await land();
    expect((await transport.readRemoteHead(repository(`${kind}-late`), credential)).head).toBe(c1.id);
  });

  it("classifies capacity text from the remote only with an unchanged head", async () => {
    const dir = backend.createRepository(`${kind}-hook`);
    const hook = join(dir, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'error: repository storage limit exceeded' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    const transport = make();
    const built = buildTree({ "a.md": { text: "a" } });
    const c1 = encodeCommit(commitInputs(built.tree, null, "One"));
    expect(await transport.push({ repository: repository(`${kind}-hook`), credential, expectedHead: null, intendedHead: c1.id, objects: [...built.objects, c1] }))
      .toEqual({ kind: "refused", refusal: "repository-capacity", gitEffect: "none" });
    expect((await transport.readRemoteHead(repository(`${kind}-hook`), credential)).head).toBeNull();
  });

  it.runIf(kind === "smart-http")("classifies an HTTP capacity refusal only with an unchanged head", async () => {
    backend.createRepository(`${kind}-full`);
    const transport = make();
    const built = buildTree({ "a.md": { text: "a" } });
    const c1 = encodeCommit(commitInputs(built.tree, null, "One"));
    backend.intercept = (request) => (request.method === "POST" ? { status: 413, body: "repository storage limit exceeded" } : null);
    try {
      expect(await transport.push({ repository: repository(`${kind}-full`), credential, expectedHead: null, intendedHead: c1.id, objects: [...built.objects, c1] }))
        .toEqual({ kind: "refused", refusal: "repository-capacity", gitEffect: "none" });
    } finally {
      backend.intercept = undefined;
    }
  });

  it("treats a gateway error after sending as uncertain, not as a refusal", async () => {
    backend.createRepository(`${kind}-gateway`);
    const transport = make();
    const built = buildTree({ "a.md": { text: "a" } });
    const c1 = encodeCommit(commitInputs(built.tree, null, "One"));
    backend.intercept = (request) => (request.method === "POST" ? { status: 502, body: "bad gateway" } : null);
    try {
      expect(await transport.push({ repository: repository(`${kind}-gateway`), credential, expectedHead: null, intendedHead: c1.id, objects: [...built.objects, c1] }))
        .toEqual({ kind: "uncertain", reason: "malformed-response" });
    } finally {
      backend.intercept = undefined;
    }
  });

  it.runIf(kind === "smart-http")("refuses redirects instead of following them with the token", async () => {
    backend.createRepository(`${kind}-redirect`);
    backend.createRepository(`${kind}-elsewhere`);
    const transport = make();
    const built = buildTree({ "a.md": { text: "a" } });
    const c1 = encodeCommit(commitInputs(built.tree, null, "One"));
    const target = `/${kind}-elsewhere.git`;
    for (const method of ["GET", "POST"]) {
      backend.requests.length = 0;
      backend.intercept = (request) => (request.method === method && request.path.startsWith(`/${kind}-redirect.git`)
        ? { status: 307, body: "", headers: { location: `/git${target}${request.path.replace(`/${kind}-redirect.git`, "")}` } } : null);
      try {
        const outcome = await transport.push({ repository: repository(`${kind}-redirect`), credential, expectedHead: null, intendedHead: c1.id, objects: [...built.objects, c1] });
        expect(outcome.kind === "refused" || outcome.kind === "uncertain").toBe(true);
      } finally {
        backend.intercept = undefined;
      }
      expect(backend.requests.some((request) => request.path.startsWith(target))).toBe(false);
    }
    expect((await transport.readRemoteHead(repository(`${kind}-elsewhere`), credential)).head).toBeNull();
  });

  it("rejects a commit whose parent the remote does not have and leaves the head", async () => {
    backend.createRepository(`${kind}-fsck`);
    const transport = make();
    const built = buildTree({ "a.md": { text: "a" } });
    const orphanParent = "1".repeat(40);
    const c1 = encodeCommit(commitInputs(built.tree, orphanParent, "Bad"));
    const outcome = await transport.push({ repository: repository(`${kind}-fsck`), credential, expectedHead: null, intendedHead: c1.id, objects: [...built.objects, c1] });
    expect(outcome).toEqual({ kind: "refused", refusal: "other", gitEffect: "none" });
  });
});
