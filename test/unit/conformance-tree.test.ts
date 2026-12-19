import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { materializeTree } from "../../src/snapshot-tree.js";
import type { AssetEntry, FileMode, SnapshotManifestV1 } from "../../src/snapshot.js";

interface FixtureFile { path: string; mode: FileMode; utf8?: string; base64?: string }
interface Fixture {
  name: string;
  files: FixtureFile[];
  assets: AssetEntry[];
  expected: { root: string; blobs: Record<string, string> } | { error: string };
}

const dir = join(import.meta.dirname, "../../fixtures/conformance");
const cases = readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as Fixture);
const bytesOf = (file: FixtureFile) => file.base64 !== undefined ? new Uint8Array(Buffer.from(file.base64, "base64")) : new TextEncoder().encode(file.utf8 ?? "");

describe("conformance fixtures: tree materialization", () => {
  it("has cases", () => expect(cases.length).toBeGreaterThan(5));

  it.each(cases.map((fixture) => [fixture.name, fixture] as const))("%s", async (_name, fixture) => {
    const bytes = new Map(fixture.files.map((file) => [file.path, bytesOf(file)]));
    let reads = 0;
    const manifest: SnapshotManifestV1 = {
      schema: "zudo-artifacts-store/snapshot", version: 1,
      files: fixture.files.map((file) => ({
        path: file.path, mode: file.mode, byteLength: bytes.get(file.path)!.byteLength,
        sha256: createHash("sha256").update(bytes.get(file.path)!).digest("hex"),
      })),
      assets: { schema: "zudo-artifacts-store/asset-manifest", version: 1, assets: fixture.assets },
    };
    const source = { read: async (file: { path: string }) => { reads += 1; return bytes.get(file.path)!; } };
    if ("error" in fixture.expected) {
      await expect(materializeTree(manifest, source)).rejects.toMatchObject({ errorClass: fixture.expected.error });
      expect(reads).toBe(0);
      return;
    }
    const tree = await materializeTree(manifest, source);
    expect(tree.root).toBe(fixture.expected.root);
    for (const [path, id] of Object.entries(fixture.expected.blobs)) {
      expect(tree.entries.find((entry) => entry.path === path)?.id).toBe(id);
    }
  });
});
