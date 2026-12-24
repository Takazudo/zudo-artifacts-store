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

/** The inputs of one commit before its tree and parent are known. */
export interface CommitSource {
  operationId: string;
  /** Which trailer pins the content: a whole snapshot or a change set. */
  contentTrailer: "Zas-Snapshot" | "Zas-Changes";
  contentDigest: Sha256Hex;
  author: GitSignature;
  committer: GitSignature;
  message: string;
  trailers: CommitTrailer[];
}

/**
 * Builds the commit inputs: the application's trailers followed by the
 * package's own. Applications must not use the reserved keys themselves.
 */
export function commitInputs(source: CommitSource, tree: GitObjectId, parent: GitObjectId | null): CommitInputs {
  const reserved = new Set(RESERVED_TRAILERS.map((key) => key.toLowerCase()));
  if (source.trailers.some(({ key }) => reserved.has(key.toLowerCase()))) invalid("reserved-commit-trailer");
  if (!/^[0-9a-f]{64}$/.test(source.contentDigest)) invalid("invalid-content-digest");
  return {
    tree,
    parent,
    author: source.author,
    committer: source.committer,
    message: source.message,
    trailers: [
      ...source.trailers,
      { key: "Zas-Operation", value: source.operationId },
      { key: source.contentTrailer, value: source.contentDigest },
    ],
  };
}

/**
 * Splits a message written by `commitMessage` into its text and trailers.
 * Only a last paragraph made entirely of `Key: value` lines counts as
 * trailers, and never the first paragraph.
 */
export function splitCommitMessage(raw: string): { message: string; trailers: CommitTrailer[] } {
  const text = raw.replace(/\s+$/u, "");
  const split = text.lastIndexOf("\n\n");
  if (split === -1) return { message: text, trailers: [] };
  const trailers: CommitTrailer[] = [];
  for (const line of text.slice(split + 2).split("\n")) {
    const match = /^([A-Za-z0-9][A-Za-z0-9-]{0,63}): (.+)$/u.exec(line);
    if (!match) return { message: text, trailers: [] };
    trailers.push({ key: match[1]!, value: match[2]! });
  }
  return { message: text.slice(0, split).replace(/\s+$/u, ""), trailers };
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

/** Decodes a commit written by `encodeCommit`. */
export function decodeCommit(content: Uint8Array): {
  tree: GitObjectId; parents: GitObjectId[]; author: GitSignature; committer: GitSignature; message: string;
} {
  const text = new TextDecoder().decode(content);
  const end = text.indexOf("\n\n");
  const header = text.slice(0, end).split("\n");
  const signature = (role: string): GitSignature => {
    const match = new RegExp(`^${role} (.*) <([^<>]*)> (\\d+) [+-]\\d{4}$`).exec(header.find((line) => line.startsWith(`${role} `)) ?? "");
    if (!match) throw new TypeError("invalid-commit-object");
    return { name: match[1]!, email: match[2]!, timestamp: Number(match[3]) };
  };
  return { ...parseCommitHeader(content), author: signature("author"), committer: signature("committer"), message: text.slice(end + 2) };
}
