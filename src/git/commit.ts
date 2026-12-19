import { RESERVED_TRAILERS, type CommitInputs, type CommitTrailer, type GitSignature } from "../commit.js";
import { ArtifactsStoreError } from "../errors.js";
import type { GitObjectId, Sha256Hex } from "../snapshot.js";
import type { EncodedGitObject } from "../transport.js";
import { hashObject } from "./objects.js";

const encoder = new TextEncoder();
const OBJECT_ID = /^[0-9a-f]{40}$/;
const TRAILER_KEY = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const MAX_TIMESTAMP = 253_402_300_799; // 9999-12-31T23:59:59Z

function invalid(reason: string): never {
  throw new ArtifactsStoreError("invalid-input", reason);
}

function checkLine(value: string, reason: string): void {
  if (!value.isWellFormed() || /[\0\r\n]/.test(value)) invalid(reason);
}

function signatureLine(signature: GitSignature, reason: string): string {
  const { name, email, timestamp } = signature;
  checkLine(name, reason);
  checkLine(email, reason);
  if (/[<>]/.test(name) || /[<>\s]/.test(email) || name.trim() !== name || name.length === 0 || email.length === 0) invalid(reason);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp > MAX_TIMESTAMP) invalid(reason);
  if (signature.timezone !== undefined && signature.timezone !== "+0000") invalid(reason);
  return `${name} <${email}> ${timestamp} +0000`;
}

/**
 * The exact message bytes, trailers included. The application message is
 * kept verbatim apart from trailing whitespace, which is dropped so the
 * trailer block is always separated by exactly one blank line.
 */
export function commitMessage(message: string, trailers: readonly CommitTrailer[]): string {
  if (!message.isWellFormed() || message.includes("\0") || message.includes("\r")) invalid("invalid-commit-message");
  const body = message.replace(/\s+$/u, "");
  if (body.length === 0) invalid("invalid-commit-message");
  if (trailers.length === 0) return `${body}\n`;
  const lines = trailers.map(({ key, value }) => {
    if (!TRAILER_KEY.test(key)) invalid("invalid-commit-trailer");
    checkLine(value, "invalid-commit-trailer");
    if (value.trim() !== value || value.length === 0) invalid("invalid-commit-trailer");
    return `${key}: ${value}`;
  });
  return `${body}\n\n${lines.join("\n")}\n`;
}

/**
 * Encodes a commit exactly as `git commit-tree` writes it for the same
 * inputs, so the Worker transport and native Git agree on the id.
 */
export function encodeCommit(inputs: CommitInputs): EncodedGitObject {
  if (!OBJECT_ID.test(inputs.tree)) invalid("invalid-commit-tree");
  if (inputs.parent !== null && !OBJECT_ID.test(inputs.parent)) invalid("invalid-commit-parent");
  const header = [
    `tree ${inputs.tree}`,
    ...(inputs.parent === null ? [] : [`parent ${inputs.parent}`]),
    `author ${signatureLine(inputs.author, "invalid-commit-author")}`,
    `committer ${signatureLine(inputs.committer, "invalid-commit-committer")}`,
  ].join("\n");
  const content = encoder.encode(`${header}\n\n${commitMessage(inputs.message, inputs.trailers)}`);
  return { id: hashObject("commit", content), type: "commit", content };
}

/** What the package adds to every delivered checkpoint commit. */
export interface DeliveryCommitSource {
  operationId: string;
  snapshotDigest: Sha256Hex;
  author: GitSignature;
  committer: GitSignature;
  message: string;
  trailers: CommitTrailer[];
}

/**
 * Builds the commit inputs of one delivery intent: the application's
 * trailers followed by the package's `Zas-Operation` and `Zas-Snapshot`.
 * Applications must not use the reserved keys themselves.
 */
export function deliveryCommitInputs(source: DeliveryCommitSource, tree: GitObjectId, parent: GitObjectId | null): CommitInputs {
  const reserved = new Set(RESERVED_TRAILERS.map((key) => key.toLowerCase()));
  if (source.trailers.some(({ key }) => reserved.has(key.toLowerCase()))) invalid("reserved-commit-trailer");
  if (!/^[0-9a-f]{64}$/.test(source.snapshotDigest)) invalid("invalid-snapshot-digest");
  return {
    tree,
    parent,
    author: source.author,
    committer: source.committer,
    message: source.message,
    trailers: [
      ...source.trailers,
      { key: "Zas-Operation", value: source.operationId },
      { key: "Zas-Snapshot", value: source.snapshotDigest },
    ],
  };
}

/** Reads the tree and parent ids back out of encoded commit content. */
export function parseCommitHeader(content: Uint8Array): { tree: GitObjectId; parents: GitObjectId[] } {
  const text = new TextDecoder().decode(content.subarray(0, Math.min(content.length, 4096)));
  const end = text.indexOf("\n\n");
  const lines = (end === -1 ? text : text.slice(0, end)).split("\n");
  const tree = lines[0]?.startsWith("tree ") ? lines[0].slice(5) : "";
  if (!OBJECT_ID.test(tree)) throw new TypeError("invalid-commit-object");
  const parents = lines.filter((line) => line.startsWith("parent ")).map((line) => line.slice(7));
  return { tree, parents };
}
