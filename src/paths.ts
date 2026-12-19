import { isGitDirectoryAlias } from "./git/objects.js";
import { DEFAULT_DELIVERY_BUDGET, type DeliveryBudget } from "./limits.js";

export type PathProblem =
  | "not-a-string"
  | "empty"
  | "not-nfc"
  | "ill-formed-unicode"
  | "absolute"
  | "empty-segment"
  | "dot-segment"
  | "reserved-git-name"
  | "control-character"
  | "unportable-character"
  | "trailing-dot-or-space"
  | "windows-device-name"
  | "too-long";

export type PathCheck = { ok: true; path: string } | { ok: false; problem: PathProblem };

const encoder = new TextEncoder();
const UNPORTABLE = /[<>:"|?*\\]/u;
const CONTROL = /[\u0000-\u001f\u007f]/u;
const DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/iu;
const GIT_RESERVED = new Set([".git", ".gitmodules", ".gitattributes", ".gitignore"]);

/**
 * Accepts only relative, slash-separated paths that every mainstream Git
 * client and filesystem can check out unchanged. Callers must pass NFC text:
 * the function rejects rather than normalizes, so a stored path and its
 * committed tree entry can never silently differ.
 */
export function checkPortablePath(path: unknown, budget: DeliveryBudget = DEFAULT_DELIVERY_BUDGET): PathCheck {
  if (typeof path !== "string") return { ok: false, problem: "not-a-string" };
  if (path.length === 0) return { ok: false, problem: "empty" };
  if (!path.isWellFormed()) return { ok: false, problem: "ill-formed-unicode" };
  if (path.normalize("NFC") !== path) return { ok: false, problem: "not-nfc" };
  if (path.startsWith("/")) return { ok: false, problem: "absolute" };
  if (encoder.encode(path).byteLength > budget.maxPathBytes) return { ok: false, problem: "too-long" };
  for (const segment of path.split("/")) {
    if (segment.length === 0) return { ok: false, problem: "empty-segment" };
    if (segment === "." || segment === "..") return { ok: false, problem: "dot-segment" };
    if (GIT_RESERVED.has(segment.toLowerCase()) || /^git~\d+$/iu.test(segment) || isGitDirectoryAlias(segment)) {
      return { ok: false, problem: "reserved-git-name" };
    }
    if (CONTROL.test(segment)) return { ok: false, problem: "control-character" };
    if (UNPORTABLE.test(segment)) return { ok: false, problem: "unportable-character" };
    if (/[ .]$/u.test(segment)) return { ok: false, problem: "trailing-dot-or-space" };
    if (DEVICE.test(segment)) return { ok: false, problem: "windows-device-name" };
    if (encoder.encode(segment).byteLength > budget.maxSegmentBytes) return { ok: false, problem: "too-long" };
  }
  return { ok: true, path };
}

/**
 * The key two paths collide under on case-insensitive or Unicode-folding
 * filesystems. Upper-casing is a conservative approximation of Unicode case
 * folding: it already maps "ß" to "SS"; rarer folds (such as the Kelvin sign)
 * may not collide here.
 */
export function pathCollisionKey(path: string): string {
  return path.normalize("NFC").toUpperCase().normalize("NFC");
}

/** One sibling to place. `key` is the application's stable id (e.g. a page or category id). */
export interface PathAllocationEntry {
  key: string;
  /**
   * The full logical path the application would like, before escaping. All
   * entries of one call share the same logical parent; only the last segment
   * is decided here.
   */
  logicalPath: string;
}

/** What the last committed tree assigned to one stable key. */
export interface CommittedPathAssignment {
  logicalPath: string;
  path: string;
}

/** Stable key → committed assignment. */
export type PathAssignments = ReadonlyMap<string, CommittedPathAssignment>;

/** One sibling group: the committed (already portable) parent and its children. */
export interface SiblingGroup {
  /** The parent's committed path; "" for the tree root. */
  parentPath: string;
  entries: readonly PathAllocationEntry[];
}

const EXTENSION = /^(.+?)(\.[A-Za-z0-9]{1,16})$/u;
const DEVICE_BASE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/iu;

function percent(text: string): string {
  return Array.from(encoder.encode(text), (byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("");
}

/** 32-bit FNV-1a of the key, as 8 hex digits; a stable, synchronous disambiguator. */
function keyTag(key: string): string {
  let hash = 0x811c9dc5;
  for (const byte of encoder.encode(key)) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0");
}

function splitExtension(name: string): [string, string] {
  const match = EXTENSION.exec(name);
  return match ? [match[1]!, match[2]!] : [name, ""];
}

function fitBytes(base: string, budgetBytes: number): string {
  let out = "";
  for (const char of base) {
    if (encoder.encode(out + char).byteLength > budgetBytes) break;
    out += char;
  }
  return out;
}

/**
 * Deterministically maps one logical name to a portable path segment. `%` and
 * every disallowed character are percent-encoded as UTF-8, a trailing dot or
 * space is encoded, Windows device names and Git-reserved names are suffixed
 * with `_`, and the extension (such as `.md`) is preserved. Input must be NFC
 * and well-formed; an empty name is rejected.
 */
export function portableSegment(name: string, budget: DeliveryBudget = DEFAULT_DELIVERY_BUDGET): string {
  if (name.length === 0 || !name.isWellFormed() || name.normalize("NFC") !== name) throw new TypeError("invalid-segment-name");
  if (name === "." || name === "..") return percent(name);
  let [base, extension] = splitExtension(name);
  if (isGitDirectoryAlias(name) || /^\.git(?:modules|attributes|ignore)?$/iu.test(name) || /^git~\d+$/iu.test(base)) {
    base = `${base}_`;
  }
  base = Array.from(base, (char) => /[%<>:"|?*\\/\u0000-\u001f\u007f]/u.test(char) ? percent(char) : char).join("");
  // An extension ends in [A-Za-z0-9], so only an extensionless base can end in a dot or space.
  if (extension === "") base = base.replace(/[ .]$/u, (char) => percent(char));
  const first = base.split(".")[0]!;
  if (DEVICE_BASE.test(first)) base = `${first}_${base.slice(first.length)}`;
  const room = budget.maxSegmentBytes - encoder.encode(extension).byteLength;
  if (encoder.encode(base).byteLength > room) base = `${fitBytes(base, room - 9)}~${keyTag(name)}`;
  const segment = base + extension;
  if (isGitDirectoryAlias(segment)) throw new TypeError("unportable-segment");
  return segment;
}

/**
 * Allocates committed paths for one sibling group (one call per directory,
 * parents before children). Guarantees:
 * - exactly one assignment per entry key, with `logicalPath` echoed;
 * - keys in `previous` that are not in `entries` are ignored;
 * - an entry whose key is in `previous` with the same `logicalPath` and whose
 *   committed parent is still `parentPath` keeps its committed path (sticky);
 * - otherwise only the last segment is (re)computed with `portableSegment`,
 *   the extension is preserved, and a collision under `pathCollisionKey` with
 *   a sibling is resolved by inserting `~<tag>` (derived from the key) before
 *   the extension, so existing siblings are never renamed;
 * - every resulting path starts with `parentPath`.
 * Throws on duplicate keys, entries with different logical parents, or an
 * unportable `parentPath`.
 */
export function allocatePortablePaths(group: SiblingGroup, previous: PathAssignments, budget: DeliveryBudget = DEFAULT_DELIVERY_BUDGET): Map<string, CommittedPathAssignment> {
  const { parentPath, entries } = group;
  if (parentPath !== "" && !checkPortablePath(parentPath, budget).ok) throw new TypeError("invalid-parent-path");
  const prefix = parentPath === "" ? "" : `${parentPath}/`;
  const logicalParent = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const keys = new Set<string>();
  for (const entry of entries) {
    if (keys.has(entry.key)) throw new TypeError("duplicate-key");
    keys.add(entry.key);
    if (logicalParent(entry.logicalPath) !== logicalParent(entries[0]!.logicalPath)) throw new TypeError("mixed-logical-parents");
  }
  const result = new Map<string, CommittedPathAssignment>();
  const taken = new Set<string>();
  const kept: PathAllocationEntry[] = [];
  const fresh: PathAllocationEntry[] = [];
  for (const entry of entries) {
    const prior = previous.get(entry.key);
    const sticky = prior !== undefined && prior.logicalPath === entry.logicalPath && prior.path.startsWith(prefix)
      && !prior.path.slice(prefix.length).includes("/") && checkPortablePath(prior.path, budget).ok;
    (sticky ? kept : fresh).push(entry);
  }
  const byKey = (a: PathAllocationEntry, b: PathAllocationEntry) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  // Key order makes the result independent of caller order even when `previous` itself collides.
  kept.sort(byKey);
  for (const entry of kept) {
    const path = previous.get(entry.key)!.path;
    const collision = pathCollisionKey(path);
    if (taken.has(collision)) { fresh.push(entry); continue; }
    taken.add(collision);
    result.set(entry.key, { logicalPath: entry.logicalPath, path });
  }
  fresh.sort(byKey);
  for (const entry of fresh) {
    const name = entry.logicalPath.slice(entry.logicalPath.lastIndexOf("/") + 1);
    const segment = portableSegment(name, budget);
    let path = prefix + segment;
    for (let attempt = 0; taken.has(pathCollisionKey(path)) || !checkPortablePath(path, budget).ok; attempt += 1) {
      if (attempt > 16) throw new TypeError("unallocatable-path");
      const [base, extension] = splitExtension(segment);
      const tag = `~${keyTag(attempt === 0 ? entry.key : `${entry.key}#${attempt}`)}`;
      const room = budget.maxSegmentBytes - encoder.encode(extension + tag).byteLength;
      path = prefix + fitBytes(base, room) + tag + extension;
    }
    taken.add(pathCollisionKey(path));
    result.set(entry.key, { logicalPath: entry.logicalPath, path });
  }
  return new Map(entries.map((entry) => [entry.key, result.get(entry.key)!]));
}
