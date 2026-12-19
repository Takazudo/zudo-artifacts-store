import { createSha1, fromHex } from "../hash.js";
import type { FileMode, GitObjectId } from "../snapshot.js";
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
export function compareTreeEntries(a: GitTreeEntry, b: GitTreeEntry): number {
  const left = encoder.encode(a.mode === "40000" ? `${a.name}/` : a.name);
  const right = encoder.encode(b.mode === "40000" ? `${b.name}/` : b.name);
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i++) if (left[i] !== right[i]) return left[i]! - right[i]!;
  return left.length - right.length;
}

const TREE_MODES = new Set(["100644", "100755", "40000"]);
const OBJECT_ID = /^[a-f0-9]{40}$/u;

/**
 * Refuses names `git fsck --strict` rejects (empty, `.`, `..`, `.git` in any
 * case, `/`, NUL) and names that are not well-formed Unicode, which
 * `TextEncoder` would otherwise silently rewrite.
 */
function checkEntryName(name: string): void {
  if (typeof name !== "string" || name.length === 0 || name === "." || name === ".." || name.toLowerCase() === ".git"
    || name.includes("/") || name.includes("\0") || !name.isWellFormed()) {
    throw new TypeError("invalid-tree-entry-name");
  }
}

/** Encodes a tree with entries in Git's canonical order. Duplicate names are refused. */
export function encodeTree(entries: readonly GitTreeEntry[]): EncodedGitObject {
  const sorted = [...entries].sort(compareTreeEntries);
  const parts: Uint8Array[] = [];
  let size = 0;
  // A file "a" and a directory "a" are not adjacent once sorted ("a" < "a.txt" < "a/"), so use a set.
  const names = new Set<string>();
  for (const entry of sorted) {
    if (names.has(entry.name)) throw new TypeError("duplicate-tree-entry");
    names.add(entry.name);
    checkEntryName(entry.name);
    if (!TREE_MODES.has(entry.mode)) throw new TypeError("invalid-tree-entry-mode");
    if (typeof entry.id !== "string" || !OBJECT_ID.test(entry.id)) throw new TypeError("invalid-object-id");
    const head = encoder.encode(`${entry.mode} ${entry.name}\0`);
    const id = fromHex(entry.id);
    parts.push(head, id);
    size += head.length + id.length;
  }
  const content = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { content.set(part, offset); offset += part.length; }
  return { id: hashObject("tree", content), type: "tree", content };
}

/** The empty tree, which Git hard-codes as 4b825dc6…. */
export const EMPTY_TREE_ID: GitObjectId = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
