import { ArtifactsStoreError } from "./errors.js";
import type { ArtifactsBinding, ArtifactsRepoHandle, RepositoryIdentity } from "./repository.js";
import type { GitObjectId } from "./snapshot.js";
import type { TransportCredential } from "./transport.js";

/** Remote tree entry as seen through a reader. */
export interface RemoteTreeEntry {
  name: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  id: GitObjectId;
}

/**
 * Read-only access to objects already on the remote. Delivery uses it to send
 * only missing objects and to prove ancestry during reconciliation. Every
 * method returns null for an object it cannot find.
 */
export interface RemoteObjectReader {
  readCommit(repository: RepositoryIdentity, id: GitObjectId): Promise<{ tree: GitObjectId; parents: GitObjectId[] } | null>;
  readTree(repository: RepositoryIdentity, id: GitObjectId): Promise<RemoteTreeEntry[] | null>;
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
    readCommit: (repository, id) => guard(() => withHandle(binding, repository.name, async (handle) => {
      const commit = await handle.readCommit(id);
      return commit ? { tree: commit.treeHash, parents: [...commit.parents] } : null;
    })),
    readTree: (repository, id) => guard(() => withHandle(binding, repository.name, async (handle) => {
      const entries = await handle.readTree(id);
      return entries ? entries.map((entry) => ({ name: entry.name, mode: entry.mode, type: entry.type, id: entry.hash })) : null;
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
 * Issues a short-lived repository token. Delivery wants `write` with a TTL
 * just longer than one slice; read-only acquisition wants `read`. The token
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
