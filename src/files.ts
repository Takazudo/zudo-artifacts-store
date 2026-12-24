import { ArtifactsStoreError } from "./errors.js";
import { createSha256 } from "./hash.js";
import { ARTIFACTS_PROVIDER_LIMITS, DEFAULT_PUSH_BUDGET, type PushBudget } from "./limits.js";
import { checkPortablePath } from "./paths.js";
import type { SnapshotByteSource, SnapshotFile } from "./snapshot.js";

// Checks shared by whole snapshots and change sets. Internal: not re-exported by the entry.

export const SHA256 = /^[a-f0-9]{64}$/u;

export function invalid(message: string): never {
  throw new ArtifactsStoreError("invalid-input", message);
}

export function checkPath(path: unknown, budget: PushBudget, label: string): string {
  const result = checkPortablePath(path, budget);
  if (!result.ok) invalid(`${label}:${result.problem}`);
  return result.path;
}

/** Merges overrides over the defaults; provider-backed values can be lowered, never raised past the provider limits. */
export function clampBudget(overrides: Partial<PushBudget> = {}): PushBudget {
  const merged: PushBudget = { ...DEFAULT_PUSH_BUDGET, ...overrides };
  for (const [key, value] of Object.entries(merged)) {
    if (!Number.isSafeInteger(value) || value <= 0) invalid(`budget-${key}`);
  }
  return {
    ...merged,
    maxPackBytes: Math.min(merged.maxPackBytes, ARTIFACTS_PROVIDER_LIMITS.maxPushBytes),
    maxObjectsPerPush: Math.min(merged.maxObjectsPerPush, ARTIFACTS_PROVIDER_LIMITS.maxObjectsPerPush),
    maxFileBytes: Math.min(merged.maxFileBytes, ARTIFACTS_PROVIDER_LIMITS.maxFileBytes),
    maxEntriesPerFolder: Math.min(merged.maxEntriesPerFolder, ARTIFACTS_PROVIDER_LIMITS.maxEntriesPerFolder),
  };
}

/** Checks the size, hash and mode fields of a file record before anything is read. */
export function checkFileRecord(path: string, file: Omit<SnapshotFile, "path">, budget: PushBudget): void {
  if (file.mode !== "100644" && file.mode !== "100755") invalid("file-mode");
  if (!Number.isSafeInteger(file.byteLength) || file.byteLength < 0) invalid("file-byte-length");
  if (file.byteLength > budget.maxFileBytes) invalid(`file-too-large:${path}`);
  if (typeof file.sha256 !== "string" || !SHA256.test(file.sha256)) invalid("file-sha256");
}

/** Reads a file once and refuses bytes that differ from its record. */
export async function readVerified(source: SnapshotByteSource, file: SnapshotFile): Promise<Uint8Array> {
  const bytes = await source.read(file);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== file.byteLength) {
    throw new ArtifactsStoreError("integrity", `file-size-mismatch:${file.path}`);
  }
  if (createSha256().update(bytes).hex() !== file.sha256) throw new ArtifactsStoreError("integrity", `file-hash-mismatch:${file.path}`);
  return bytes;
}
