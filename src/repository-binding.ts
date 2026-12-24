import type { GitSignature } from "./commit.js";
import { ArtifactsStoreError } from "./errors.js";
import { remoteTreeEntry } from "./git/objects.js";
import { REPOSITORY_BRANCH, type ArtifactsBinding, type ArtifactsRepoHandle, type RepositoryIdentity } from "./repository.js";
import type { GitObjectId } from "./snapshot.js";
import type { TransportCredential } from "./transport.js";

/** Remote tree entry as seen through a reader. */
export interface RemoteTreeEntry {
  name: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  id: GitObjectId;
}

/** A commit as stored on the remote. `message` includes the trailer lines. */
export interface RemoteCommit {
  tree: GitObjectId;
  parents: GitObjectId[];
  author: GitSignature;
  committer: GitSignature;
  message: string;
}

/**
 * Read-only access to a remote repository. Preparing uses it to carry
 * unchanged files over and to send only missing objects, checking uses it to
 * prove what landed, and reading a committed file back goes through it. The
 * object methods return null for an object they cannot find.
 */
export interface RemoteObjectReader {
  /** The commit `refs/heads/main` points at, or null while the branch is unborn. */
  readHead(repository: RepositoryIdentity): Promise<GitObjectId | null>;
  readCommit(repository: RepositoryIdentity, id: GitObjectId): Promise<RemoteCommit | null>;
  readTree(repository: RepositoryIdentity, id: GitObjectId): Promise<RemoteTreeEntry[] | null>;
  readBlob(repository: RepositoryIdentity, id: GitObjectId): Promise<Uint8Array | null>;
}

function errorCode(error: unknown): string | number | undefined {
  return typeof error === "object" && error !== null && "code" in error ? (error as { code: string | number }).code : undefined;
}

const isNotFound = (error: unknown) => { const code = errorCode(error); return code === "NOT_FOUND" || code === 10200; };
const isAlreadyExists = (error: unknown) => { const code = errorCode(error); return code === "ALREADY_EXISTS" || code === 10201; };

async function withHandle<T>(binding: ArtifactsBinding, name: string, fn: (handle: ArtifactsRepoHandle) => Promise<T>): Promise<T> {
  const handle = await binding.get(name);
  try {
    return await fn(handle);
  } finally {
    const dispose = (handle as Partial<Disposable>)[Symbol.dispose];
    if (typeof dispose === "function") dispose.call(handle);
  }
}

/** A `RemoteObjectReader` backed by the Workers binding. Reads are billed at the content-read rate. */
export function createBindingObjectReader(binding: ArtifactsBinding): RemoteObjectReader {
  const guard = async <T>(fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  };
  return {
    // A missing repository is an error here, not an unborn branch.
    readHead: (repository) => withHandle(binding, repository.name, async (handle) => {
      let cursor: string | null | undefined;
      do {
        const page = await handle.listRefs({ prefix: REPOSITORY_BRANCH, ...(cursor ? { cursor } : {}) });
        const found = page.refs.find((ref) => ref.name === REPOSITORY_BRANCH);
        if (found) return found.hash;
        if (page.cursor && page.cursor === cursor) throw new ArtifactsStoreError("transient", "ref-list-stuck");
        cursor = page.cursor;
      } while (cursor);
      return null;
    }),
    readCommit: (repository, id) => guard(() => withHandle(binding, repository.name, async (handle) => {
      const commit = await handle.readCommit(id);
      if (!commit) return null;
      return {
        tree: commit.treeHash,
        parents: [...commit.parents],
        author: { name: commit.author.name, email: commit.author.email, timestamp: commit.authoredAt },
        committer: { name: commit.committer.name, email: commit.committer.email, timestamp: commit.committedAt },
        message: commit.message,
      };
    })),
    readTree: (repository, id) => guard(() => withHandle(binding, repository.name, async (handle) => {
      const entries = await handle.readTree(id);
      return entries ? entries.map((entry) => remoteTreeEntry(entry.name, entry.mode, entry.hash)) : null;
    })),
    readBlob: (repository, id) => guard(() => withHandle(binding, repository.name, async (handle) => {
      const blob = await handle.readBlob(id);
      return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
    })),
  };
}

/**
 * Returns the repository, creating it if it does not exist. A lost create
 * response is survived by reading the name again: `ALREADY_EXISTS` after a
 * create means an earlier attempt (or a concurrent one) succeeded.
 */
export async function ensureRepository(binding: ArtifactsBinding, name: string, options: { description?: string } = {}):
  Promise<{ name: string; remote: string; created: boolean }> {
  try {
    const info = await withHandle(binding, name, (handle) => handle.info());
    return { name: info.name, remote: info.remote, created: false };
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  try {
    const created = await binding.create(name, { setDefaultBranch: "main", ...(options.description ? { description: options.description } : {}) });
    return { name: created.name, remote: created.remote, created: true };
  } catch (error) {
    if (!isAlreadyExists(error)) throw error;
    const info = await withHandle(binding, name, (handle) => handle.info());
    return { name: info.name, remote: info.remote, created: false };
  }
}

export const MIN_TOKEN_TTL_SECONDS = 60;
export const MAX_TOKEN_TTL_SECONDS = 31_536_000;

/**
 * Issues a short-lived repository token. A push wants `write` with a TTL
 * just longer than its deadline; read-only acquisition wants `read`. The token
 * is returned to the caller and never stored by the package.
 */
export async function issueToken(binding: ArtifactsBinding, name: string, scope: "read" | "write", ttlSeconds = 900): Promise<TransportCredential> {
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < MIN_TOKEN_TTL_SECONDS || ttlSeconds > MAX_TOKEN_TTL_SECONDS) {
    throw new ArtifactsStoreError("invalid-input", "invalid-token-ttl");
  }
  const token = await withHandle(binding, name, (handle) => handle.createToken(scope, ttlSeconds));
  return { token: token.plaintext, expiresAt: token.expiresAt };
}

export async function repositoryPresence(binding: ArtifactsBinding, name: string): Promise<"present" | "absent"> {
  try {
    await withHandle(binding, name, (handle) => handle.info());
    return "present";
  } catch (error) {
    if (isNotFound(error)) return "absent";
    throw error;
  }
}

/**
 * Asks the provider to delete a repository. The result is a request, not a
 * proof: callers confirm absence later and never assume capacity is freed.
 */
export async function requestRepositoryDeletion(binding: ArtifactsBinding, name: string): Promise<"deletion-requested" | "absent"> {
  try {
    return (await binding.delete(name)) ? "deletion-requested" : "absent";
  } catch (error) {
    if (isNotFound(error)) return "absent";
    throw error;
  }
}
