import { canonicalJson } from "./canonical.js";
import { ArtifactsStoreError } from "./errors.js";
import { checkFileRecord, checkPath, clampBudget, invalid, readVerified, SHA256 } from "./files.js";
import { encodeBlob, encodeTree, type GitTreeEntry } from "./git/objects.js";
import { DEFAULT_PUSH_BUDGET, type PushBudget } from "./limits.js";
import { pathCollisionKey } from "./paths.js";
import {
  DEFAULT_ASSET_MANIFEST_PATH, type AssetManifestV1, type FileMode, type GitObjectId, type JsonValue,
  type SnapshotByteSource, type SnapshotFile, type SnapshotManifestV1,
} from "./snapshot.js";
import type { EncodedGitObject } from "./transport.js";

export interface MaterializedEntry {
  /** "" is the root tree. */
  path: string;
  type: "blob" | "tree";
  mode: FileMode | "40000";
  id: GitObjectId;
}

export interface MaterializedTree {
  root: GitObjectId;
  /** Every blob and tree, deduplicated by id, children before parents. */
  objects: EncodedGitObject[];
  /** Every path in the tree, sorted, including "" for the root. */
  entries: MaterializedEntry[];
}

const encoder = new TextEncoder();

/** Validates an asset manifest and returns it with assets in canonical (id) order. */
export function normalizeAssetManifest(manifest: AssetManifestV1, budget: PushBudget = DEFAULT_PUSH_BUDGET): AssetManifestV1 {
  if (manifest?.schema !== "zudo-artifacts-store/asset-manifest" || manifest.version !== 1 || !Array.isArray(manifest.assets)) {
    invalid("asset-manifest-shape");
  }
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const asset of manifest.assets) {
    if (typeof asset.id !== "string" || asset.id.length === 0 || !asset.id.isWellFormed()) invalid("asset-id");
    if (ids.has(asset.id)) invalid("asset-id-duplicate");
    ids.add(asset.id);
    const key = pathCollisionKey(checkPath(asset.path, budget, "asset-path"));
    if (paths.has(key)) invalid("asset-path-collision");
    paths.add(key);
    if (!Number.isSafeInteger(asset.byteLength) || asset.byteLength < 0) invalid("asset-byte-length");
    if (typeof asset.sha256 !== "string" || !SHA256.test(asset.sha256)) invalid("asset-sha256");
    if (typeof asset.mediaType !== "string" || asset.mediaType.length === 0 || asset.mediaType.length > 255) invalid("asset-media-type");
    if (asset.meta !== undefined) {
      try {
        canonicalJson(asset.meta);
      } catch {
        invalid("asset-meta");
      }
    }
  }
  const assets = [...manifest.assets].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { schema: manifest.schema, version: 1, assets };
}

/** The exact bytes committed for an asset manifest: canonical JSON plus a final newline. */
export function encodeAssetManifest(manifest: AssetManifestV1): Uint8Array {
  const normalized = normalizeAssetManifest(manifest);
  return encoder.encode(`${canonicalJson(normalized as unknown as JsonValue)}\n`);
}

/** Distinct asset ids a snapshot references, sorted; for garbage-collection protection. */
export function referencedAssetIds(manifest: SnapshotManifestV1 | AssetManifestV1): string[] {
  const assets = "files" in manifest ? manifest.assets.assets : manifest.assets;
  return [...new Set(assets.map((asset) => asset.id))].sort();
}

interface Directory {
  files: Map<string, { mode: FileMode; id: GitObjectId }>;
  dirs: Map<string, Directory>;
}

/**
 * Builds the Git tree of a captured snapshot. Every file's bytes are read once
 * through `source` and checked against the manifest size and SHA-256; the
 * asset manifest is added as one canonical JSON file. Identical inputs always
 * produce byte-identical objects.
 */
export async function materializeTree(
  manifest: SnapshotManifestV1,
  source: SnapshotByteSource,
  options: { budget?: Partial<PushBudget> } = {},
): Promise<MaterializedTree> {
  const budget = clampBudget(options.budget);
  if (manifest?.schema !== "zudo-artifacts-store/snapshot" || manifest.version !== 1 || !Array.isArray(manifest.files)) {
    invalid("snapshot-manifest-shape");
  }
  const assetPath = checkPath(manifest.assetManifestPath ?? DEFAULT_ASSET_MANIFEST_PATH, budget, "asset-manifest-path");
  const assetBytes = encodeAssetManifest(manifest.assets);

  // Claim every path and directory prefix under its collision key first, so
  // file/directory clashes and case or Unicode aliases fail before any read.
  const claims = new Map<string, { path: string; directory: boolean }>();
  const claim = (path: string, directory: boolean) => {
    const key = pathCollisionKey(path);
    const prior = claims.get(key);
    if (prior && (prior.path !== path || !prior.directory || !directory)) invalid(`path-collision:${path}`);
    claims.set(key, { path, directory });
  };
  const planned: Array<{ path: string; mode: FileMode; file: SnapshotFile | null }> = [];
  for (const file of manifest.files) {
    const path = checkPath(file.path, budget, "file-path");
    checkFileRecord(path, file, budget);
    planned.push({ path, mode: file.mode, file });
  }
  planned.push({ path: assetPath, mode: "100644", file: null });
  for (const { path } of planned) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) claim(parts.slice(0, i).join("/"), true);
    claim(path, false);
  }

  const root: Directory = { files: new Map(), dirs: new Map() };
  const blobs = new Map<GitObjectId, EncodedGitObject>();
  const entries: MaterializedEntry[] = [];
  for (const { path, mode, file } of planned) {
    const bytes = file === null ? assetBytes : await readVerified(source, file);
    const blob = encodeBlob(bytes);
    blobs.set(blob.id, blob);
    entries.push({ path, type: "blob", mode, id: blob.id });
    const parts = path.split("/");
    let directory = root;
    for (const part of parts.slice(0, -1)) {
      let next = directory.dirs.get(part);
      if (!next) directory.dirs.set(part, next = { files: new Map(), dirs: new Map() });
      directory = next;
    }
    directory.files.set(parts.at(-1)!, { mode, id: blob.id });
  }

  const trees = new Map<GitObjectId, EncodedGitObject>();
  const build = (directory: Directory, path: string): GitObjectId => {
    const items: GitTreeEntry[] = [];
    for (const [name, child] of directory.dirs) {
      const childPath = path === "" ? name : `${path}/${name}`;
      items.push({ name, mode: "40000", id: build(child, childPath) });
    }
    for (const [name, file] of directory.files) items.push({ name, mode: file.mode, id: file.id });
    if (items.length > budget.maxEntriesPerFolder) invalid(`folder-too-large:${path}`);
    const tree = encodeTree(items);
    trees.set(tree.id, tree);
    entries.push({ path, type: "tree", mode: "40000", id: tree.id });
    return tree.id;
  };
  const rootId = build(root, "");

  const objects = [...blobs.values(), ...trees.values()];
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { root: rootId, objects, entries };
}
