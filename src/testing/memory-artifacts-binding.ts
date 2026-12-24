import { decodeCommit } from "../git/commit.js";
import type { ArtifactsBinding, ArtifactsRepoHandle, ArtifactsTreeEntry } from "../repository.js";
import { REPOSITORY_BRANCH } from "../repository.js";
import type { MemoryGitRemote } from "./memory-git-remote.js";

class MemoryArtifactsError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ArtifactsError";
  }
}

export interface MemoryArtifactsBindingOptions {
  namespace?: string;
  /** Makes the next `create` succeed and then throw, as if its response was lost. */
  loseNextCreateResponse?: boolean;
}

export interface MemoryArtifactsBinding extends ArtifactsBinding {
  loseNextCreateResponse(): void;
}

/**
 * A structural stand-in for the Artifacts Workers binding, backed by a
 * `MemoryGitRemote`. Shapes follow the local simulator (wrangler 4.176):
 * `readCommit` returns `treeHash`, `listRefs().head` is `{ target, hash }`.
 */
export function createMemoryArtifactsBinding(remote: MemoryGitRemote, options: MemoryArtifactsBindingOptions = {}): MemoryArtifactsBinding {
  const namespace = options.namespace ?? "default";
  const names = new Map<string, string>();
  let loseCreate = options.loseNextCreateResponse ?? false;
  let tokenIds = 0;
  const tokens = new Map<string, string>();

  const handle = (name: string): ArtifactsRepoHandle => {
    const identity = names.get(name)!;
    const repository = { namespace, name, generation: 0, remote: identity, branch: "main" as const };
    return {
      async info() {
        if (!names.has(name)) throw new MemoryArtifactsError("NOT_FOUND", `Repository not found: ${name}.`);
        return { name, remote: identity, defaultBranch: "main" };
      },
      async createToken(scope = "write", ttlSeconds = 3600) {
        if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 31_536_000) throw new MemoryArtifactsError("INVALID_TTL", "invalid ttl");
        const credential = remote.issueCredential(ttlSeconds * 1000);
        const id = `tok_${++tokenIds}`;
        tokens.set(id, credential.token);
        return { id, plaintext: credential.token, scope, expiresAt: credential.expiresAt };
      },
      async revokeToken(tokenOrId) {
        const token = tokens.get(tokenOrId) ?? tokenOrId;
        remote.revokeCredential(token);
        return true;
      },
      async listRefs() {
        const refs = [...remote.refs(name).entries()].map(([refName, hash]) => ({
          name: refName, shortName: refName.replace(/^refs\/(?:heads|tags)\//, ""), kind: refName.startsWith("refs/heads/") ? "branch" : "other", hash,
        }));
        const head = remote.head(name);
        return { head: head === null ? null : { target: REPOSITORY_BRANCH, hash: head }, refs, cursor: null };
      },
      async readCommit(hash) {
        if (!/^[0-9a-f]{40}$/.test(hash)) throw new MemoryArtifactsError("INVALID_INPUT", "Invalid hash");
        const object = remote.object(name, hash);
        if (!object || object.type !== "commit") return null;
        const { tree, parents, author, committer, message } = decodeCommit(object.content);
        return {
          hash, treeHash: tree, parents, message: message.replace(/\n$/, ""),
          author: { name: author.name, email: author.email }, committer: { name: committer.name, email: committer.email },
          authoredAt: author.timestamp, committedAt: committer.timestamp,
        };
      },
      async readTree(hash) {
        if (!/^[0-9a-f]{40}$/.test(hash)) throw new MemoryArtifactsError("INVALID_INPUT", "Invalid hash");
        const entries = await remote.reader.readTree(repository, hash);
        return entries ? entries.map((entry): ArtifactsTreeEntry => ({ name: entry.name, mode: entry.mode, type: entry.type, hash: entry.id })) : null;
      },
      async readBlob(hash) {
        if (!/^[0-9a-f]{40}$/.test(hash)) throw new MemoryArtifactsError("INVALID_INPUT", "Invalid hash");
        const bytes = await remote.reader.readBlob(repository, hash);
        return bytes ? new Blob([bytes as Uint8Array<ArrayBuffer>]) : null;
      },
      [Symbol.dispose]() {},
    };
  };

  return {
    loseNextCreateResponse() { loseCreate = true; },
    async create(name) {
      if (names.has(name)) throw new MemoryArtifactsError("ALREADY_EXISTS", `Repository already exists: ${name}.`);
      const identity = remote.createRepository(namespace, name);
      names.set(name, identity.remote);
      if (loseCreate) { loseCreate = false; throw new TypeError("network connection lost"); }
      const token = remote.issueCredential(3600_000);
      return { name, remote: identity.remote, defaultBranch: "main", token: token.token };
    },
    async get(name) {
      if (!names.has(name)) throw new MemoryArtifactsError("NOT_FOUND", `Repository not found: ${name}.`);
      return handle(name);
    },
    async delete(name) {
      return names.delete(name);
    },
  };
}
