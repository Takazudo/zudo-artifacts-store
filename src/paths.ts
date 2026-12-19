import { DEFAULT_DELIVERY_BUDGET } from "./limits.js";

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
export function checkPortablePath(path: unknown, budget = DEFAULT_DELIVERY_BUDGET): PathCheck {
  if (typeof path !== "string") return { ok: false, problem: "not-a-string" };
  if (path.length === 0) return { ok: false, problem: "empty" };
  if (!path.isWellFormed()) return { ok: false, problem: "ill-formed-unicode" };
  if (path.normalize("NFC") !== path) return { ok: false, problem: "not-nfc" };
  if (path.startsWith("/")) return { ok: false, problem: "absolute" };
  if (encoder.encode(path).byteLength > budget.maxPathBytes) return { ok: false, problem: "too-long" };
  for (const segment of path.split("/")) {
    if (segment.length === 0) return { ok: false, problem: "empty-segment" };
    if (segment === "." || segment === "..") return { ok: false, problem: "dot-segment" };
    if (GIT_RESERVED.has(segment.toLowerCase()) || /^git~\d+$/iu.test(segment)) {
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
 * filesystems. Full case folding catches pairs such as "ß" and "SS".
 */
export function pathCollisionKey(path: string): string {
  return path.normalize("NFC").toUpperCase().normalize("NFC");
}

/** One tree entry to place. `key` is the application's stable id (e.g. a page or category id). */
export interface PathAllocationEntry {
  key: string;
  /** The path the application would like, before portability escaping. */
  logicalPath: string;
}

/** What the last committed tree assigned to one stable key. */
export interface CommittedPathAssignment {
  logicalPath: string;
  path: string;
}

/**
 * Input and output of `allocatePortablePaths(entries, previous)`:
 * `(entries: readonly PathAllocationEntry[], previous: PathAssignments) => PathAssignments`.
 * An entry whose key is in `previous` with the same `logicalPath` keeps its
 * committed `path`; only new keys and keys whose logical path changed are
 * escaped and de-collided. The result is stored by the application and passed
 * as `previous` next time.
 */
export type PathAssignments = ReadonlyMap<string, CommittedPathAssignment>;
