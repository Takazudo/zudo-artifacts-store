import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deliveryCommitInputs, encodeCommit } from "../../../src/git/commit.js";
import { createNativeGitTransport } from "../../../src/node/index.js";
import { createSmartHttpTransport } from "../../../src/smart-http.js";
import { materializeTree } from "../../../src/snapshot-tree.js";
import type { GitTransport } from "../../../src/transport.js";
import { captureSnapshot, signature } from "../../support/delivery.js";
import { createGitSandbox, startHttpBackend, type GitSandbox, type HttpBackend } from "../../support/git.js";

const credential = { token: "test-token", expiresAt: "2999-01-01T00:00:00Z" };

describe.each([
  ["smart-http", () => createSmartHttpTransport({ timeoutMs: 300_000 })],
  ["native-git", () => createNativeGitTransport({ timeoutMs: 300_000 })],
] as Array<[string, () => GitTransport]>)("%s with trees near the delivery budget", (kind, make) => {
  let sandbox: GitSandbox;
  let backend: HttpBackend;
  beforeAll(async () => { sandbox = createGitSandbox(); backend = await startHttpBackend(sandbox); });
  afterAll(async () => { await backend.close(); sandbox.dispose(); });

  async function pushSnapshot(name: string, files: Record<string, string | Uint8Array>) {
    backend.createRepository(name);
    const snapshot = await captureSnapshot(files);
    const tree = await materializeTree(snapshot.manifest, { read: async (file) => snapshot.bytes.get(file.path)! });
    const commit = encodeCommit(deliveryCommitInputs({
      operationId: "op-1", snapshotDigest: snapshot.digest, author: signature, committer: signature, message: "Large", trailers: [],
    }, tree.root, null));
    const repository = { namespace: "test", name, generation: 0, remote: backend.url(name), branch: "main" as const };
    const outcome = await make().push({ repository, credential, expectedHead: null, intendedHead: commit.id, objects: [...tree.objects, commit] });
    expect(outcome).toEqual({ kind: "accepted", head: commit.id });
    const clone = join(sandbox.root, `clone-${name}`);
    await sandbox.gitAsync(["-c", `http.extraHeader=Authorization: Bearer ${credential.token}`, "clone", "--quiet", "--no-checkout", backend.url(name), clone]);
    sandbox.git(["fsck", "--strict", "--no-dangling"], { cwd: clone });
    return { tree, commit, clone };
  }

  it("pushes tens of thousands of objects with Unicode paths", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 30_000; i++) files[`章-${i % 300}/ページ-${i}.md`] = `# ${i}\n`;
    const { tree, clone } = await pushSnapshot(`${kind}-many`, files);
    expect(tree.objects.length).toBeGreaterThan(30_000);
    expect(sandbox.git(["ls-tree", "-r", "--name-only", "HEAD"], { cwd: clone }).split("\n")).toHaveLength(30_001);
  }, 300_000);

  it("pushes a pack close to the size budget", async () => {
    const chunk = (seed: number) => {
      const bytes = new Uint8Array(27 * 1024 * 1024);
      let state = seed;
      for (let i = 0; i < bytes.length; i++) { state = (state * 1103515245 + 12345) >>> 0; bytes[i] = state >>> 24; }
      return bytes;
    };
    const { tree } = await pushSnapshot(`${kind}-big`, { "a.bin": chunk(1), "b.bin": chunk(2) });
    expect(tree.objects.length).toBe(5);
  }, 300_000);
});
