import { ArtifactsStoreError } from "./errors.js";
import { encodeTree, type GitTreeEntry } from "./git/objects.js";
import type { RemoteObjectReader, RemoteTreeEntry } from "./repository-binding.js";
import type { RepositoryIdentity } from "./repository.js";
import type { GitObjectId } from "./snapshot.js";

// Internal: not re-exported by the entry.

/** Reports any failure to read the remote as `transient`, so callers can tell it from a refusal of their input. */
export async function readRemote<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ArtifactsStoreError) throw error;
    throw new ArtifactsStoreError("transient", "remote-read-failed");
  }
}

/** An object that a known commit refers to must exist; not finding it is a read problem, not an answer. */
export async function requireObject<T>(read: () => Promise<T | null>, label: string): Promise<T> {
  const value = await readRemote(read);
  if (value === null) throw new ArtifactsStoreError("transient", `remote-object-missing:${label}`);
  return value;
}

/** A tree checked against its id, so a short answer can't pass for a directory with fewer files. */
export async function requireTree(remote: RemoteObjectReader, repository: RepositoryIdentity, id: GitObjectId): Promise<RemoteTreeEntry[]> {
  const entries = await requireObject(() => remote.readTree(repository, id), "tree");
  if (treeId(entries) !== id) throw new ArtifactsStoreError("integrity", `remote-tree-mismatch:${id}`);
  return entries;
}

function treeId(entries: RemoteTreeEntry[]): GitObjectId | null {
  try {
    return encodeTree(entries as GitTreeEntry[]).id;
  } catch {
    return null;
  }
}
