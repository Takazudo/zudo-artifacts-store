import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ArtifactsStoreError } from "../../src/errors.js";
import {
  encodeAssetManifest, materializeTree, normalizeAssetManifest, referencedAssetIds,
} from "../../src/snapshot-tree.js";
import type { AssetEntry, FileMode, SnapshotManifestV1 } from "../../src/snapshot.js";

const encoder = new TextEncoder();
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const repo = mkdtempSync(join(tmpdir(), "zas-tree-"));
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_INDEX_FILE: join(repo, "test-index") };
const git = (args: string[], input?: Uint8Array | string) => execFileSync("git", args, { cwd: repo, input, env }).toString().trim();
git(["init", "--bare", "--quiet", "--object-format=sha1", "."]);
afterAll(() => rmSync(repo, { recursive: true, force: true }));

function snapshot(files: Record<string, string | Uint8Array>, assets: AssetEntry[] = [], modes: Record<string, FileMode> = {}) {
  const bytes = new Map(Object.entries(files).map(([path, value]) => [path, typeof value === "string" ? encoder.encode(value) : value]));
  const manifest: SnapshotManifestV1 = {
    schema: "zudo-artifacts-store/snapshot", version: 1,
    files: [...bytes].map(([path, data]) => ({ path, mode: modes[path] ?? "100644", byteLength: data.byteLength, sha256: sha256(data) })),
    assets: { schema: "zudo-artifacts-store/asset-manifest", version: 1, assets },
  };
  const source = { read: async (file: { path: string }) => bytes.get(file.path)! };
  return { manifest, source, bytes };
}

/** The root tree real Git writes for the same files (plus the asset manifest). */
function gitRoot(bytes: Map<string, Uint8Array>, manifest: SnapshotManifestV1, modes: Record<string, FileMode> = {}) {
  const all = new Map(bytes);
  all.set(".zudo-artifacts/assets.json", encodeAssetManifest(manifest.assets));
  rmSync(env.GIT_INDEX_FILE, { force: true });
  // One process for all blobs: starting git once per file takes a minute for the large tree.
  const dir = mkdtempSync(join(repo, "blobs-"));
  const files = [...all.values()].map((data, index) => { const file = join(dir, String(index)); writeFileSync(file, data); return file; });
  const ids = git(["hash-object", "-w", "--no-filters", "--stdin-paths"], `${files.join("\n")}\n`).split("\n");
  const lines = [...all.keys()].map((path, index) => `${modes[path] ?? "100644"} ${ids[index]}\t${path}\0`).join("");
  git(["update-index", "-z", "--index-info"], lines);
  return git(["write-tree"]);
}

const asset = (id: string, path: string, data = "x"): AssetEntry => ({
  id, path, byteLength: encoder.encode(data).byteLength, sha256: sha256(encoder.encode(data)), mediaType: "image/png",
});

describe("materializeTree", () => {
  it("produces the same root tree as git write-tree for nested, Unicode and executable files", async () => {
    const modes: Record<string, FileMode> = { "bin/run.sh": "100755" };
    const { manifest, source, bytes } = snapshot({
      "README.md": "# Title\n",
      "docs/ページ/日本語.md": "本文\n",
      "docs/a.md": "a", "docs/a-b.md": "ab", "docs/a/inner.md": "inner",
      "bin/run.sh": "#!/bin/sh\n",
      "empty.txt": "",
    }, [asset("img-1", "assets/写真.png")], modes);
    const tree = await materializeTree(manifest, source);
    expect(tree.root).toBe(gitRoot(bytes, manifest, modes));
    for (const object of tree.objects) {
      expect(git(["hash-object", "-t", object.type, "--stdin"], object.content)).toBe(object.id);
    }
    expect(tree.entries.find((e) => e.path === "")?.id).toBe(tree.root);
    expect(tree.entries.find((e) => e.path === "bin/run.sh")?.mode).toBe("100755");
  });

  it("is byte-identical for repeated and reordered inputs", async () => {
    const a = snapshot({ "x/1.md": "1", "x/2.md": "2", "y.md": "y" }, [asset("b", "b.png"), asset("a", "a.png")]);
    const b = snapshot({ "y.md": "y", "x/2.md": "2", "x/1.md": "1" }, [asset("a", "a.png"), asset("b", "b.png")]);
    const one = await materializeTree(a.manifest, a.source);
    const two = await materializeTree(b.manifest, b.source);
    expect(two.root).toBe(one.root);
    expect(two.objects.map((o) => o.id).sort()).toEqual(one.objects.map((o) => o.id).sort());
  });

  it("changes only the affected subtrees on rename, delete and replacement", async () => {
    const base = await materializeTree(...Object.values(snapshot({ "a/x.md": "x", "b/y.md": "y" })).slice(0, 2) as [SnapshotManifestV1, never]);
    const renamed = await materializeTree(...Object.values(snapshot({ "a/x.md": "x", "b/z.md": "y" })).slice(0, 2) as [SnapshotManifestV1, never]);
    const replaced = await materializeTree(...Object.values(snapshot({ "a/x.md": "x2", "b/y.md": "y" })).slice(0, 2) as [SnapshotManifestV1, never]);
    const deleted = await materializeTree(...Object.values(snapshot({ "a/x.md": "x" })).slice(0, 2) as [SnapshotManifestV1, never]);
    const id = (tree: typeof base, path: string) => tree.entries.find((e) => e.path === path)?.id;
    expect(id(renamed, "a")).toBe(id(base, "a"));
    expect(id(renamed, "b")).not.toBe(id(base, "b"));
    expect(id(replaced, "b")).toBe(id(base, "b"));
    expect(id(replaced, "a")).not.toBe(id(base, "a"));
    expect(id(deleted, "b")).toBeUndefined();
    expect(new Set([base.root, renamed.root, replaced.root, deleted.root]).size).toBe(4);
  });

  it("deduplicates identical blobs", async () => {
    const { manifest, source } = snapshot({ "a.md": "same", "b.md": "same" });
    const tree = await materializeTree(manifest, source);
    expect(tree.objects.filter((o) => o.type === "blob")).toHaveLength(2); // one content blob + asset manifest
  });

  it.each([
    ["../escape.md"], ["/abs.md"], ["a/./b.md"], [".git/config"], ["a\\b.md"], ["con"], ["e\u0301.md"],
  ])("rejects the malicious or unportable path %j with a typed error", async (path) => {
    const { manifest, source } = snapshot({ [path]: "x" });
    await expect(materializeTree(manifest, source)).rejects.toMatchObject({ errorClass: "invalid-input" });
  });

  it.each([
    [{ "Readme.md": "a", "README.md": "b" }],
    [{ "straße.md": "a", "STRASSE.md": "b" }],
    [{ "a": "file", "a/b.md": "child" }],
    [{ "Docs/a.md": "a", "docs/b.md": "b" }],
    [{ ".zudo-artifacts/assets.json": "spoof" }],
  ])("rejects ambiguous paths %j", async (files) => {
    const { manifest, source } = snapshot(files);
    await expect(materializeTree(manifest, source)).rejects.toMatchObject({ errorClass: "invalid-input" });
  });

  it("refuses bytes that differ from the captured size or hash", async () => {
    const { manifest, source } = snapshot({ "a.md": "captured" });
    await expect(materializeTree(manifest, { read: async () => encoder.encode("CAPTURED") }))
      .rejects.toMatchObject({ errorClass: "integrity" });
    await expect(materializeTree(manifest, { read: async () => encoder.encode("short") }))
      .rejects.toMatchObject({ errorClass: "integrity" });
    await expect(materializeTree(manifest, source)).resolves.toBeDefined();
  });

  it("enforces the push budget", async () => {
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`dir/${i}.md`, `${i}`]));
    const { manifest, source } = snapshot(files);
    await expect(materializeTree(manifest, source, { budget: { maxEntriesPerFolder: 20 } }))
      .rejects.toMatchObject({ errorClass: "invalid-input" });
    await expect(materializeTree(manifest, source, { budget: { maxFileBytes: 1 } }))
      .rejects.toMatchObject({ errorClass: "invalid-input" });
    await expect(materializeTree(manifest, source, { budget: { maxFileBytes: 0 } }))
      .rejects.toMatchObject({ errorClass: "invalid-input" });
  });

  it("leaves push-size limits to the push builder, which sees only new objects", async () => {
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`dir/${i}.md`, `${i}`]));
    const { manifest, source } = snapshot(files);
    const tree = await materializeTree(manifest, source, { budget: { maxObjectsPerPush: 10, maxPackBytes: 10 } });
    expect(tree.objects.length).toBeGreaterThan(10);
  });

  it("never lets a budget override exceed the provider limits", async () => {
    const big = new Uint8Array(32 * 1024 * 1024 + 1);
    const { manifest, source } = snapshot({ "big.bin": big });
    await expect(materializeTree(manifest, source, { budget: { maxFileBytes: 1024 ** 3 } }))
      .rejects.toMatchObject({ errorClass: "invalid-input", message: expect.stringContaining("file-too-large") });
  });

  it("handles a large tree within the budget", async () => {
    const files: Record<string, string> = {};
    for (let d = 0; d < 50; d++) for (let f = 0; f < 200; f++) files[`section-${d}/ページ-${f}.md`] = `${d}-${f}\n`;
    const { manifest, source, bytes } = snapshot(files);
    const tree = await materializeTree(manifest, source);
    expect(tree.objects).toHaveLength(10_000 + 1 + 50 + 1 + 1); // blobs, asset manifest, sections, .zudo-artifacts, root
    expect(tree.root).toBe(gitRoot(bytes, manifest));
  }, 60_000);
});

describe("asset manifests", () => {
  it("refuses metadata that canonical JSON cannot encode as invalid-input", () => {
    const bad = { schema: "zudo-artifacts-store/asset-manifest" as const, version: 1 as const, assets: [{ ...asset("a", "a.png"), meta: { ratio: 1.5 } }] };
    expect(() => normalizeAssetManifest(bad)).toThrow(ArtifactsStoreError);
    expect(() => normalizeAssetManifest(bad)).toThrow(expect.objectContaining({ errorClass: "invalid-input" }));
  });

  it("serializes canonically regardless of asset order and meta key order", () => {
    const one = encodeAssetManifest({ schema: "zudo-artifacts-store/asset-manifest", version: 1, assets: [
      { ...asset("b", "b.png"), meta: { width: 10, excluded: false } }, asset("a", "a.png"),
    ] });
    const two = encodeAssetManifest({ schema: "zudo-artifacts-store/asset-manifest", version: 1, assets: [
      asset("a", "a.png"), { ...asset("b", "b.png"), meta: { excluded: false, width: 10 } },
    ] });
    expect(one).toEqual(two);
    expect(new TextDecoder().decode(one).endsWith("}\n")).toBe(true);
  });

  it("never embeds anything but the declared fields", () => {
    const text = new TextDecoder().decode(encodeAssetManifest({ schema: "zudo-artifacts-store/asset-manifest", version: 1, assets: [asset("a", "a.png")] }));
    expect(Object.keys(JSON.parse(text).assets[0]).sort()).toEqual(["byteLength", "id", "mediaType", "path", "sha256"]);
  });

  it.each([
    [[asset("a", "a.png"), asset("a", "b.png")]],
    [[asset("a", "x.png"), asset("b", "X.PNG")]],
    [[{ ...asset("a", "a.png"), sha256: "ZZ" }]],
    [[asset("a", "../a.png")]],
  ])("rejects invalid asset lists", (assets) => {
    expect(() => normalizeAssetManifest({ schema: "zudo-artifacts-store/asset-manifest", version: 1, assets }))
      .toThrow(ArtifactsStoreError);
  });

  it("lists referenced asset ids", () => {
    const { manifest } = snapshot({}, [asset("z", "z.png"), asset("a", "a.png")]);
    expect(referencedAssetIds(manifest)).toEqual(["a", "z"]);
  });
});
