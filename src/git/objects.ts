import { createSha1, fromHex, toHex } from "../hash.js";
import type { FileMode, GitObjectId } from "../snapshot.js";
import type { RemoteTreeEntry } from "../repository-binding.js";
import type { EncodedGitObject } from "../transport.js";

const encoder = new TextEncoder();

export type GitObjectType = EncodedGitObject["type"];

/** The `<type> <size>\0` header Git hashes in front of object content. */
export function objectHeader(type: GitObjectType, size: number): Uint8Array {
  return encoder.encode(`${type} ${size}\0`);
}

/** SHA-1 Git object id of raw object content. */
export function hashObject(type: GitObjectType, content: Uint8Array): GitObjectId {
  return createSha1().update(objectHeader(type, content.byteLength)).update(content).hex();
}

export function encodeBlob(bytes: Uint8Array): EncodedGitObject {
  return { id: hashObject("blob", bytes), type: "blob", content: bytes };
}

/**
 * The Git object id of file content. An application stores it with the
 * version a writer started from and passes it as an `expect` entry of a
 * change set.
 */
export function gitBlobId(bytes: Uint8Array): GitObjectId {
  return hashObject("blob", bytes);
}

/** One entry of a Git tree. Directories use mode "40000". */
export interface GitTreeEntry {
  name: string;
  mode: FileMode | "40000";
  id: GitObjectId;
}

/**
 * Git's tree order: byte-wise comparison of names, where a directory name
 * compares as if it ended in "/".
 */
export function compareTreeEntries(a: { name: string; mode: string }, b: { name: string; mode: string }): number {
  const left = encoder.encode(a.mode === "40000" ? `${a.name}/` : a.name);
  const right = encoder.encode(b.mode === "40000" ? `${b.name}/` : b.name);
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i++) if (left[i] !== right[i]) return left[i]! - right[i]!;
  return left.length - right.length;
}

const TREE_MODES = new Set(["100644", "100755", "40000"]);
const OBJECT_ID = /^[a-f0-9]{40}$/u;

// Code points HFS+ ignores when comparing names (Git's is_hfs_dotgit list).
const HFS_IGNORABLE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu;
// NTFS: ".git" or its 8.3 short name "git~1", then only spaces or dots, optionally an ADS ":stream".
const NTFS_DOTGIT = /^(?:\.git|git~1)[ .]*(?::.*)?$/u;

/**
 * True for any name that some filesystem resolves to `.git`, mirroring Git's
 * `is_hfs_dotgit` and `is_ntfs_dotgit` (which `git fsck --strict` reports as
 * hasDotgit). Backslash-separated parts are checked too, as Windows reads them
 * as directory separators.
 */
export function isGitDirectoryAlias(name: string): boolean {
  return name.split("\\").some((part) => {
    const lower = part.toLowerCase();
    return lower.replace(HFS_IGNORABLE, "") === ".git" || NTFS_DOTGIT.test(lower);
  });
}

/**
 * Refuses names `git fsck --strict` rejects (empty, `.`, `..`, any alias of `.git`,
 * `/`, NUL) and names that are not well-formed Unicode, which
 * `TextEncoder` would otherwise silently rewrite.
 */
function checkEntryName(name: string): void {
  if (typeof name !== "string" || name.length === 0 || name === "." || name === ".." || isGitDirectoryAlias(name)
    || name.includes("/") || name.includes("\0") || !name.isWellFormed()) {
    throw new TypeError("invalid-tree-entry-name");
  }
}

/** Encodes a tree with entries in Git's canonical order. Duplicate names are refused. */
export function encodeTree(entries: readonly GitTreeEntry[]): EncodedGitObject {
  // A file "a" and a directory "a" are not adjacent once sorted ("a" < "a.txt" < "a/"), so use a set.
  const names = new Set<string>();
  for (const entry of entries) {
    if (names.has(entry.name)) throw new TypeError("duplicate-tree-entry");
    names.add(entry.name);
    checkEntryName(entry.name);
    if (!TREE_MODES.has(entry.mode)) throw new TypeError("invalid-tree-entry-mode");
    if (typeof entry.id !== "string" || !OBJECT_ID.test(entry.id)) throw new TypeError("invalid-object-id");
  }
  const content = treeContent(entries);
  return { id: hashObject("tree", content), type: "tree", content };
}

/** The id of a tree that another writer may have made, with whatever modes and names it holds. */
export function existingTreeId(entries: readonly RemoteTreeEntry[]): GitObjectId {
  return hashObject("tree", treeContent(entries));
}

function treeContent(entries: ReadonlyArray<{ name: string; mode: string; id: GitObjectId }>): Uint8Array {
  const parts = [...entries].sort(compareTreeEntries)
    .flatMap((entry) => [encoder.encode(`${entry.mode} ${entry.name}\0`), fromHex(entry.id)]);
  const content = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) { content.set(part, offset); offset += part.length; }
  return content;
}

/** Reads the entries of raw tree content, whatever their modes. */
export function decodeTree(content: Uint8Array): Array<{ mode: string; name: string; id: GitObjectId }> {
  const entries: Array<{ mode: string; name: string; id: GitObjectId }> = [];
  const decoder = new TextDecoder();
  let offset = 0;
  while (offset < content.length) {
    const space = content.indexOf(0x20, offset);
    const nul = content.indexOf(0, space);
    if (space === -1 || nul === -1 || nul + 21 > content.length) throw new TypeError("malformed-tree");
    entries.push({
      mode: decoder.decode(content.subarray(offset, space)),
      name: decoder.decode(content.subarray(space + 1, nul)),
      id: toHex(content.subarray(nul + 1, nul + 21)),
    });
    offset = nul + 21;
  }
  return entries;
}

/** The entry kind follows from the mode; directories are always written as `40000`. */
export function remoteTreeEntry(name: string, mode: string, id: GitObjectId): RemoteTreeEntry {
  const canonical = mode.replace(/^0+/, "");
  return { name, mode: canonical, type: canonical === "40000" ? "tree" : canonical === "160000" ? "commit" : "blob", id };
}

/** The empty tree, which Git hard-codes as 4b825dc6…. */
export const EMPTY_TREE_ID: GitObjectId = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
