import { canonicalDigest, snapshotManifestDigest } from "./canonical.js";
import type { CommitTrailer, GitSignature } from "./commit.js";
import { checkFileRecord, checkPath, clampBudget, invalid, readVerified } from "./files.js";
import { TreeEditor } from "./git/change-set.js";
import { commitInputs, encodeCommit, type CommitSource } from "./git/commit.js";
import { decodeTree, encodeBlob, remoteTreeEntry } from "./git/objects.js";
import { estimatePackBytes } from "./git/pack.js";
import { ARTIFACTS_PROVIDER_LIMITS, type PushBudget } from "./limits.js";
import { readRemote, requireObject } from "./remote-read.js";
import type { RemoteObjectReader, RemoteTreeEntry } from "./repository-binding.js";
import type { RepositoryIdentity } from "./repository.js";
import { encodeAssetManifest, materializeTree, normalizeAssetManifest, type MaterializedTree } from "./snapshot-tree.js";
import {
  DEFAULT_ASSET_MANIFEST_PATH, type AssetManifestV1, type GitObjectId, type JsonValue, type Sha256Hex,
  type SnapshotByteSource, type SnapshotFile, type SnapshotManifestV1,
} from "./snapshot.js";
import type { EncodedGitObject } from "./transport.js";

/** One file of a change set: new content for a path, or its deletion. */
export type FileChange =
  | { path: string; file: Omit<SnapshotFile, "path"> }
  | { path: string; delete: true };

/** The blob a writer started from (`gitBlobId` of its bytes); `null` when the path did not exist. */
export interface ExpectedFile {
  path: string;
  id: GitObjectId | null;
}

/** The commit holds exactly these files, whatever its parent holds. */
export interface FullContent {
  kind: "full";
  manifest: SnapshotManifestV1;
  files: SnapshotByteSource;
}

/**
 * The commit holds its parent's files with these changes. Every other file is
 * carried over by object id without reading its content.
 */
export interface ChangeSetContent {
  kind: "changes";
  /** At most one entry per path. Deleting a path that has no file changes nothing. */
  changes: FileChange[];
  /**
   * What the writer started from. The commit is prepared only when each path
   * still has this blob in the parent. Leave out files the application
   * generates anew from the parent, such as an index.
   */
  expect: ExpectedFile[];
  files: SnapshotByteSource;
  /** Replaces the asset manifest. Without it, the parent's manifest is carried over. */
  assets?: AssetManifestV1;
  assetManifestPath?: string;
}

/**
 * One commit to prepare. Everything here must be frozen before the first
 * push, because preparing again must give the same commit id.
 */
export interface CommitRequest {
  /** Idempotency key; written into the commit as `Zas-Operation`. */
  operationId: string;
  content: FullContent | ChangeSetContent;
  author: GitSignature;
  committer: GitSignature;
  message: string;
  trailers: CommitTrailer[];
}

export interface PreparedCommit {
  operationId: string;
  commit: GitObjectId;
  tree: GitObjectId;
  parent: GitObjectId | null;
}

/** The ids that identify one push. An application stores these before the first push. */
export interface PushTarget {
  repository: RepositoryIdentity;
  /** The head the commits were built on; `null` for an empty repository. */
  base: GitObjectId | null;
  /** The last prepared commit. */
  head: GitObjectId;
}

/** A chain of commits ready to be sent as exactly one push. Nothing has been written yet. */
export interface PreparedCommits extends PushTarget {
  /**
   * In order. It is shorter than the request when the rest would not fit in
   * one push; prepare the rest on `head` once this push is committed.
   */
  commits: PreparedCommit[];
  objects: EncodedGitObject[];
}

export interface PrepareCommitsOptions {
  repository: RepositoryIdentity;
  /** The expected head; `null` for an empty repository. */
  base: GitObjectId | null;
  /** Applied in order, each on top of the one before. */
  commits: CommitRequest[];
  /**
   * Reads what the repository already holds. Required for change sets on an
   * existing head. For full contents it only keeps unchanged objects out of
   * the push.
   */
  remote?: RemoteObjectReader;
  budget?: Partial<PushBudget>;
}

export type PrepareResult =
  | { kind: "prepared"; prepared: PreparedCommits }
  /** The parent no longer holds what the writer of `operationId` started from. */
  | { kind: "changed"; operationId: string; paths: string[] };

const REMOTE_TREE_READ_LIMIT = 256;
/** Covers the receive-pack command and flush lines that precede the pack in the request body. */
const PUSH_REQUEST_MARGIN_BYTES = 64 * 1024;

/**
 * Collects the ids of objects the remote already has under `parentTree`,
 * reading only directories whose content differs from the new tree.
 */
async function remoteKnownObjects(
  readTree: (id: GitObjectId) => Promise<RemoteTreeEntry[]>, parentTree: GitObjectId, tree: MaterializedTree,
): Promise<Set<GitObjectId>> {
  const known = new Set<GitObjectId>();
  const ours = new Map(tree.entries.map((entry) => [entry.path, entry]));
  const coverPrefix = (path: string) => {
    for (const entry of tree.entries) if (path === "" || entry.path === path || entry.path.startsWith(`${path}/`)) known.add(entry.id);
  };
  const queue: Array<{ path: string; id: GitObjectId }> = [{ path: "", id: parentTree }];
  for (let reads = 0; queue.length > 0; reads++) {
    const { path, id } = queue.shift()!;
    known.add(id);
    if (ours.get(path)?.id === id) { coverPrefix(path); continue; }
    if (reads >= REMOTE_TREE_READ_LIMIT) break;
    for (const entry of await readTree(id)) {
      known.add(entry.id);
      const child = path === "" ? entry.name : `${path}/${entry.name}`;
      if (entry.type === "tree" && ours.get(child)?.type === "tree") queue.push({ path: child, id: entry.id });
    }
  }
  return known;
}

function changeSetDigest(content: ChangeSetContent): Promise<Sha256Hex> {
  const changes = content.changes
    .map((change): { [key: string]: JsonValue } => ("delete" in change
      ? { path: change.path, delete: true }
      : { path: change.path, mode: change.file.mode, byteLength: change.file.byteLength, sha256: change.file.sha256 }))
    .sort((a, b) => (a.path! < b.path! ? -1 : 1));
  return canonicalDigest({
    schema: "zudo-artifacts-store/change-set",
    version: 1,
    changes,
    ...(content.assets ? {
      assets: normalizeAssetManifest(content.assets) as unknown as JsonValue,
      assetManifestPath: content.assetManifestPath ?? DEFAULT_ASSET_MANIFEST_PATH,
    } : {}),
  });
}

/**
 * Builds commits without writing anything. The result depends only on the
 * options, so preparing the same frozen inputs again gives the same ids.
 *
 * Throws an `ArtifactsStoreError`: `invalid-input` for content that can never
 * be committed, `integrity` for bytes that differ from their record, and
 * `transient` when the remote could not be read.
 */
export async function prepareCommits(options: PrepareCommitsOptions): Promise<PrepareResult> {
  const { repository, base, commits, remote } = options;
  if (commits.length === 0) invalid("no-commits");
  const clamped = clampBudget(options.budget);
  const budget: PushBudget = {
    ...clamped, maxPackBytes: Math.min(clamped.maxPackBytes, ARTIFACTS_PROVIDER_LIMITS.maxPushBytes - PUSH_REQUEST_MARGIN_BYTES),
  };

  /** Trees built here, so that a later change set can start from an earlier commit of the chain. */
  const localTrees = new Map<GitObjectId, Uint8Array>();
  const readTree = async (id: GitObjectId): Promise<RemoteTreeEntry[]> => {
    const local = localTrees.get(id);
    if (local) return decodeTree(local).map((entry) => remoteTreeEntry(entry.name, entry.mode, entry.id));
    if (!remote) invalid("change-set-needs-remote");
    return requireObject(() => remote.readTree(repository, id), "tree");
  };

  let baseTree: GitObjectId | null = null;
  if (base !== null && remote) baseTree = (await requireObject(() => remote.readCommit(repository, base), "base-commit")).tree;

  const available = new Set<GitObjectId>();
  let comparedWithBase = false;
  const prepared: PreparedCommit[] = [];
  const objects: EncodedGitObject[] = [];
  let packBytes = 0;
  let parent = base;
  let parentTree = baseTree;

  for (const request of commits.slice(0, budget.maxCommitsPerBatch)) {
    const { content } = request;
    let root: GitObjectId;
    let built: EncodedGitObject[];
    let pinned: Pick<CommitSource, "contentTrailer" | "contentDigest">;
    if (content.kind === "full") {
      const tree = await materializeTree(content.manifest, content.files, { budget });
      if (baseTree !== null && !comparedWithBase) {
        comparedWithBase = true;
        for (const id of await remoteKnownObjects(readTree, baseTree, tree)) available.add(id);
      }
      root = tree.root;
      built = tree.objects;
      pinned = { contentTrailer: "Zas-Snapshot", contentDigest: await snapshotManifestDigest(content.manifest) };
    } else {
      if (parent !== null && parentTree === null) invalid("change-set-needs-remote");
      const result = await applyChangeSet(content, new TreeEditor(parentTree, readTree, budget), budget);
      if (result.kind === "changed") return { kind: "changed", operationId: request.operationId, paths: result.paths };
      root = result.root;
      built = result.objects;
      pinned = { contentTrailer: "Zas-Changes", contentDigest: await changeSetDigest(content) };
    }
    const commit = encodeCommit(commitInputs({
      operationId: request.operationId, ...pinned, author: request.author, committer: request.committer,
      message: request.message, trailers: request.trailers,
    }, root, parent));

    const added = [...built.filter((object) => !available.has(object.id)), commit];
    const addedBytes = estimatePackBytes(added);
    if (objects.length + added.length > budget.maxObjectsPerPush || packBytes + addedBytes > budget.maxPackBytes) {
      if (prepared.length === 0) invalid("commit-over-push-budget");
      break;
    }
    for (const object of built) {
      available.add(object.id);
      if (object.type === "tree") localTrees.set(object.id, object.content);
    }
    objects.push(...added);
    packBytes += addedBytes;
    prepared.push({ operationId: request.operationId, commit: commit.id, tree: root, parent });
    parent = commit.id;
    parentTree = root;
  }
  return { kind: "prepared", prepared: { repository, base, head: parent!, commits: prepared, objects } };
}

async function applyChangeSet(content: ChangeSetContent, tree: TreeEditor, budget: PushBudget):
  Promise<{ kind: "applied"; root: GitObjectId; objects: EncodedGitObject[] } | { kind: "changed"; paths: string[] }> {
  const assetPath = content.assets ? checkPath(content.assetManifestPath ?? DEFAULT_ASSET_MANIFEST_PATH, budget, "asset-manifest-path") : null;
  const assetBytes = content.assets ? encodeAssetManifest(content.assets) : null;
  const paths = new Set<string>(assetPath === null ? [] : [assetPath]);
  for (const change of content.changes) {
    const path = checkPath(change.path, budget, "change-path");
    if (paths.has(path)) invalid(`change-path-duplicate:${path}`);
    paths.add(path);
    if (!("delete" in change)) checkFileRecord(path, change.file, budget);
  }

  const expected = new Set<string>();
  const changed: string[] = [];
  for (const { path, id } of content.expect) {
    checkPath(path, budget, "expect-path");
    if (expected.has(path)) invalid(`expect-path-duplicate:${path}`);
    expected.add(path);
    if (await tree.blobAt(path) !== id) changed.push(path);
  }
  if (changed.length > 0) return { kind: "changed", paths: changed.sort() };

  // Deletions first, so a file can become a directory or change the case of its name.
  for (const change of content.changes) if ("delete" in change) await tree.delete(change.path);
  const blobs = new Map<GitObjectId, EncodedGitObject>();
  for (const change of content.changes) {
    if ("delete" in change) continue;
    const blob = encodeBlob(await readVerified(content.files, { path: change.path, ...change.file }));
    blobs.set(blob.id, blob);
    await tree.write(change.path, change.file.mode, blob.id);
  }
  if (assetPath !== null && assetBytes !== null) {
    const blob = encodeBlob(assetBytes);
    blobs.set(blob.id, blob);
    await tree.write(assetPath, "100644", blob.id);
  }
  const { root, trees } = tree.build();
  return { kind: "applied", root, objects: [...blobs.values(), ...trees] };
}

/** Reads the current head for the next `prepareCommits`. */
export function readHead(remote: RemoteObjectReader, repository: RepositoryIdentity): Promise<GitObjectId | null> {
  return readRemote(() => remote.readHead(repository));
}
