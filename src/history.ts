import type { CommitTrailer, GitSignature } from "./commit.js";
import { ArtifactsStoreError } from "./errors.js";
import { splitCommitMessage } from "./git/commit.js";
import { gitBlobId } from "./git/objects.js";
import { createSha256 } from "./hash.js";
import { requireObject, requireTree } from "./remote-read.js";
import type { RemoteObjectReader } from "./repository-binding.js";
import type { RepositoryIdentity } from "./repository.js";
import type { GitObjectId, Sha256Hex } from "./snapshot.js";

export interface ReadCommittedFileOptions {
  remote: RemoteObjectReader;
  repository: RepositoryIdentity;
  commit: GitObjectId;
  path: string;
  /** SHA-256 the application recorded for the file. */
  sha256: Sha256Hex;
}

/**
 * Returns the exact bytes a commit holds at a path. Throws `integrity` when
 * the file is not in the commit or differs from the recorded checksum, and
 * `transient` when the remote could not be read.
 */
export async function readCommittedFile(options: ReadCommittedFileOptions): Promise<Uint8Array> {
  const { remote, repository, path } = options;
  const names = path.split("/");
  let id = (await requireObject(() => remote.readCommit(repository, options.commit), "commit")).tree;
  for (const [index, name] of names.entries()) {
    const wanted = index === names.length - 1 ? "blob" : "tree";
    const tree = id;
    const entry = (await requireTree(remote, repository, tree)).find((item) => item.name === name);
    if (entry?.type !== wanted) throw new ArtifactsStoreError("integrity", `committed-file-missing:${path}`);
    id = entry.id;
  }
  const bytes = await requireObject(() => remote.readBlob(repository, id), "blob");
  if (gitBlobId(bytes) !== id || createSha256().update(bytes).hex() !== options.sha256) {
    throw new ArtifactsStoreError("integrity", `committed-file-mismatch:${path}`);
  }
  return bytes;
}

export interface CommittedCommit {
  id: GitObjectId;
  tree: GitObjectId;
  parents: GitObjectId[];
  author: GitSignature;
  committer: GitSignature;
  /** Without the trailer lines. */
  message: string;
  /** The application's trailers, then the package's own `Zas-` trailers. */
  trailers: CommitTrailer[];
}

export interface WalkCommitsOptions {
  remote: RemoteObjectReader;
  repository: RepositoryIdentity;
  /** The first commit returned, usually the head. */
  from: GitObjectId;
  /** Stop before this commit; `null` walks to the first commit of the repository. */
  until: GitObjectId | null;
  /** Default 1000. */
  limit?: number;
}

/**
 * Lists commits newest first along the linear history, for rebuilding an
 * application's index. It follows the first parent. `complete` is false when
 * `until` was not reached: either the limit ended the walk (continue from the
 * last commit's parent), or `until` is not part of this history. It is also
 * false past a merge, whose other parents are not listed.
 */
export async function walkCommits(options: WalkCommitsOptions): Promise<{ commits: CommittedCommit[]; complete: boolean }> {
  const commits: CommittedCommit[] = [];
  const limit = options.limit ?? 1000;
  let current: GitObjectId | null = options.from;
  let merged = false;
  while (current !== null && current !== options.until && commits.length < limit) {
    const id: GitObjectId = current;
    const commit = await requireObject(() => options.remote.readCommit(options.repository, id), "commit");
    commits.push({
      id, tree: commit.tree, parents: commit.parents, author: commit.author, committer: commit.committer, ...splitCommitMessage(commit.message),
    });
    if (commit.parents.length > 1) merged = true;
    current = commit.parents[0] ?? null;
  }
  return { commits, complete: current === options.until && !merged };
}
