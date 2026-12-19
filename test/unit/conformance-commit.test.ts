import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { CommitTrailer, GitSignature } from "../../src/commit.js";
import { encodeAssetManifest, materializeTree } from "../../src/snapshot-tree.js";
import { encodeCommit } from "../../src/git/commit.js";
import { DEFAULT_ASSET_MANIFEST_PATH, type AssetEntry, type FileMode, type SnapshotManifestV1 } from "../../src/snapshot.js";
import { createGitSandbox } from "../support/git.js";

interface FixtureFile { path: string; mode: FileMode; utf8?: string; base64?: string }
interface FixtureCommit {
  files: FixtureFile[];
  assets: AssetEntry[];
  author: GitSignature;
  committer: GitSignature;
  message: string;
  trailers: CommitTrailer[];
  expected?: { root: string; commit: string };
}
interface Fixture { name: string; description: string; commits: FixtureCommit[] }

const dir = join(import.meta.dirname, "../../fixtures/conformance/commits");
const cases = readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as Fixture);
const bytesOf = (file: FixtureFile) => (file.base64 !== undefined ? new Uint8Array(Buffer.from(file.base64, "base64")) : new TextEncoder().encode(file.utf8 ?? ""));
const sandbox = createGitSandbox();
afterAll(() => sandbox.dispose());

/** The same chain built only by real Git: a work tree, `git add`, `write-tree` and `commit-tree`. */
function gitChain(fixture: Fixture): Array<{ root: string; commit: string }> {
  const work = join(sandbox.root, fixture.name);
  sandbox.git(["init", "--quiet", work]);
  let parent: string | null = null;
  const result: Array<{ root: string; commit: string }> = [];
  for (const commit of fixture.commits) {
    sandbox.git(["rm", "-r", "--quiet", "--cached", "--ignore-unmatch", "."], { cwd: work });
    for (const entry of readdirSync(work)) if (entry !== ".git") rmSync(join(work, entry), { recursive: true });
    const files = [...commit.files.map((f) => ({ path: f.path, mode: f.mode, bytes: bytesOf(f) })),
      { path: DEFAULT_ASSET_MANIFEST_PATH, mode: "100644" as const, bytes: encodeAssetManifest({ schema: "zudo-artifacts-store/asset-manifest", version: 1, assets: commit.assets }) }];
    for (const file of files) {
      mkdirSync(dirname(join(work, file.path)), { recursive: true });
      writeFileSync(join(work, file.path), file.bytes);
      chmodSync(join(work, file.path), file.mode === "100755" ? 0o755 : 0o644);
    }
    sandbox.git(["-c", "core.fileMode=true", "add", "--all", "."], { cwd: work });
    const root = sandbox.git(["write-tree"], { cwd: work });
    const message = `${commit.message}\n${commit.trailers.length ? `\n${commit.trailers.map((t) => `${t.key}: ${t.value}`).join("\n")}\n` : ""}`;
    const id = sandbox.git(["commit-tree", root, ...(parent ? ["-p", parent] : []), "-F", "-"], {
      cwd: work, input: message,
      env: {
        GIT_AUTHOR_NAME: commit.author.name, GIT_AUTHOR_EMAIL: commit.author.email, GIT_AUTHOR_DATE: `${commit.author.timestamp} +0000`,
        GIT_COMMITTER_NAME: commit.committer.name, GIT_COMMITTER_EMAIL: commit.committer.email, GIT_COMMITTER_DATE: `${commit.committer.timestamp} +0000`,
      },
    });
    result.push({ root, commit: id });
    parent = id;
  }
  return result;
}

describe("conformance fixtures: commit chains", () => {
  it("has cases", () => expect(cases.length).toBeGreaterThan(0));

  it.each(cases.map((fixture) => [fixture.name, fixture] as const))("%s", async (_name, fixture) => {
    const reference = gitChain(fixture);
    let parent: string | null = null;
    for (const [index, commit] of fixture.commits.entries()) {
      const bytes = new Map(commit.files.map((file) => [file.path, bytesOf(file)]));
      const manifest: SnapshotManifestV1 = {
        schema: "zudo-artifacts-store/snapshot", version: 1,
        files: commit.files.map((file) => ({ path: file.path, mode: file.mode, byteLength: bytes.get(file.path)!.byteLength, sha256: createHash("sha256").update(bytes.get(file.path)!).digest("hex") })),
        assets: { schema: "zudo-artifacts-store/asset-manifest", version: 1, assets: commit.assets },
      };
      const tree = await materializeTree(manifest, { read: async (file) => bytes.get(file.path)! });
      const encoded = encodeCommit({ tree: tree.root, parent, author: commit.author, committer: commit.committer, message: commit.message, trailers: commit.trailers });
      expect({ root: tree.root, commit: encoded.id }).toEqual(reference[index]);
      expect({ root: tree.root, commit: encoded.id }).toEqual(commit.expected);
      parent = encoded.id;
    }
  });
});
