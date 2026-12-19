/**
 * Structural view of the Cloudflare Artifacts Workers binding as documented at
 * https://developers.cloudflare.com/artifacts/api/workers-binding/ (2026-12-19).
 * The binding manages repositories and tokens and reads objects; it has no
 * method that writes commits or refs. Writes go through Git receive-pack.
 */
export interface ArtifactsTokenResult {
  plaintext: string;
  expiresAt: string;
}

export interface ArtifactsRepoInfo {
  name: string;
  remote: string;
  defaultBranch: string;
}

export interface ArtifactsTreeEntry {
  name: string;
  path?: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  hash: string;
}

export interface ArtifactsRepoHandle extends Disposable {
  info(): Promise<ArtifactsRepoInfo>;
  createToken(scope?: "read" | "write", ttlSeconds?: number): Promise<ArtifactsTokenResult>;
  revokeToken(tokenOrId: string): Promise<boolean>;
  listRefs(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<{
    head?: string | null;
    refs: Array<{ name: string; hash: string; peeledHash?: string }>;
    cursor?: string | null;
  }>;
  readCommit(hash: string): Promise<{ hash: string; tree: string; parents: string[]; message: string } | null>;
  readTree(hash: string): Promise<ArtifactsTreeEntry[] | null>;
}

export interface ArtifactsBinding {
  create(name: string, options?: { readOnly?: boolean; description?: string; setDefaultBranch?: string }): Promise<{
    name: string;
    remote: string;
    defaultBranch: string;
    token?: string;
  }>;
  get(name: string): Promise<ArtifactsRepoHandle>;
  delete(name: string): Promise<boolean>;
}

/**
 * Where one aggregate's history lives. `generation` changes only when the
 * application rotates to a fresh repository (for example after capacity is
 * exhausted); deleting refs is never assumed to reclaim provider storage.
 */
export interface RepositoryIdentity {
  namespace: string;
  name: string;
  generation: number;
  remote: string;
  branch: "main";
}

export const REPOSITORY_BRANCH = "refs/heads/main";

const NAME_PREFIX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,30}$/;
const SCOPE_KEY = /^[a-f0-9]{16,64}$/;

/**
 * Optional helper for applications that do not supply their own opaque name:
 * `<prefix>-<scopeKey>` for generation 0 and `<prefix>-<scopeKey>-g<n>` after
 * each rotation, within the provider's 63-character name limit. `scopeKey`
 * must already be a hex digest so no tenant identifier appears in the name.
 */
export function generationRepositoryName(prefix: string, scopeKey: string, generation: number): string {
  if (!NAME_PREFIX.test(prefix) || !SCOPE_KEY.test(scopeKey)
    || !Number.isSafeInteger(generation) || generation < 0 || generation > 9999) {
    throw new TypeError("invalid-repository-name-input");
  }
  const base = `${prefix}-${scopeKey}`.slice(0, 57);
  return generation === 0 ? base : `${base}-g${generation}`;
}
