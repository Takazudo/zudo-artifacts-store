import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { EMPTY_TREE_ID, compareTreeEntries, encodeBlob, encodeTree, hashObject } from "../../src/git/objects.js";

const repo = mkdtempSync(join(tmpdir(), "zas-objects-"));
const git = (args: string[], input?: Uint8Array | string) =>
  execFileSync("git", args, { cwd: repo, input, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" } }).toString().trim();
git(["init", "--bare", "--quiet", "--object-format=sha1", "."]);
afterAll(() => rmSync(repo, { recursive: true, force: true }));

const text = (value: string) => new TextEncoder().encode(value);

describe("Git object encoding matches real Git", () => {
  it.each([
    ["empty", new Uint8Array()],
    ["ascii", text("hello\n")],
    ["japanese", text("こんにちは、世界\n")],
    ["binary", Uint8Array.from({ length: 300 }, (_, i) => i % 256)],
  ])("blob: %s", (_, bytes) => {
    expect(encodeBlob(bytes).id).toBe(git(["hash-object", "-w", "--stdin"], bytes));
  });

  it("produces the canonical empty tree", () => {
    expect(encodeTree([]).id).toBe(EMPTY_TREE_ID);
    expect(git(["mktree"], "")).toBe(EMPTY_TREE_ID);
  });

  it("orders names the way git mktree does, including directories that sort as name/", () => {
    const blob = git(["hash-object", "-w", "--stdin"], "x");
    const sub = git(["mktree"], `100644 blob ${blob}\tinner.md\n`);
    const entries = [
      { name: "a.md", mode: "100644" as const, id: blob },
      { name: "a", mode: "40000" as const, id: sub },
      { name: "a-b", mode: "100644" as const, id: blob },
      { name: "ページ.md", mode: "100644" as const, id: blob },
      { name: "Z", mode: "100755" as const, id: blob },
      { name: "a0", mode: "100644" as const, id: blob },
    ];
    const listing = entries.map((e) => `${e.mode === "40000" ? "040000 tree" : `${e.mode} blob`} ${e.id}\t${e.name}`).join("\n") + "\n";
    const expected = git(["mktree"], listing);
    expect(encodeTree(entries).id).toBe(expected);
    expect(encodeTree([...entries].reverse()).id).toBe(expected);
    expect(git(["-c", "core.quotePath=false", "ls-tree", expected]).split("\n").map((line) => line.split("\t")[1]))
      .toEqual([...entries].sort(compareTreeEntries).map((e) => e.name));
  });

  it("hashes commits identically to git commit-tree", () => {
    const content = text("tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nauthor A <a@example.invalid> 1766102400 +0000\ncommitter A <a@example.invalid> 1766102400 +0000\n\nCheckpoint\n");
    expect(hashObject("commit", content)).toBe(git(["hash-object", "-t", "commit", "-w", "--stdin"], content));
  });

  it("writes trees that pass git fsck --strict", () => {
    const blob = git(["hash-object", "-w", "--stdin"], "x");
    const exec = git(["hash-object", "-w", "--stdin"], "#!/bin/sh\n");
    const inner = encodeTree([{ name: "ページ.md", mode: "100644", id: blob }]);
    const root = encodeTree([
      { name: "a", mode: "40000", id: inner.id }, { name: "a.b", mode: "100644", id: blob },
      { name: "a-b", mode: "100644", id: blob }, { name: "run.sh", mode: "100755", id: exec },
    ]);
    for (const tree of [inner, root]) expect(git(["hash-object", "-t", "tree", "-w", "--stdin"], tree.content)).toBe(tree.id);
    const commit = git(["commit-tree", root.id, "-m", "fsck"]);
    git(["update-ref", "refs/heads/main", commit]);
    expect(() => git(["fsck", "--strict", "--no-dangling"])).not.toThrow();
  });

  it.each([".", "..", ".git", ".GIT", "", "a/b", "nul\0", "\ud800x"])("refuses the entry name %j", (name) => {
    expect(() => encodeTree([{ name, mode: "100644", id: EMPTY_TREE_ID }])).toThrow();
  });

  it.each(["100664", "120000", "160000", "040000"])("refuses the mode %s", (mode) => {
    expect(() => encodeTree([{ name: "a", mode: mode as "100644", id: EMPTY_TREE_ID }])).toThrow();
  });

  it("refuses duplicate and invalid entry names", () => {
    const id = EMPTY_TREE_ID;
    expect(() => encodeTree([{ name: "a", mode: "100644", id }, { name: "a", mode: "100644", id }])).toThrow();
    expect(() => encodeTree([{ name: "a/b", mode: "100644", id }])).toThrow();
    // Not adjacent after sorting: "a" < "a.b" < "a/". git fsck --strict reports duplicateEntries.
    expect(() => encodeTree([{ name: "a", mode: "100644", id }, { name: "a.b", mode: "100644", id }, { name: "a", mode: "40000", id }])).toThrow();
    expect(() => encodeTree([{ name: "a", mode: "100644", id: "zz" }])).toThrow();
  });
});
