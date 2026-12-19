import type { JsonValue, Sha256Hex, SnapshotManifestV1 } from "./snapshot.js";

/**
 * Canonical JSON: object keys sorted by UTF-16 code unit, no whitespace,
 * numbers must be safe integers (anything else is rejected) so a
 * digest never depends on float formatting.
 */
export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("canonical-json-non-integer");
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    if (!value.isWellFormed()) throw new TypeError("canonical-json-ill-formed-string");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => {
    const item = value[key];
    if (item === undefined) throw new TypeError("canonical-json-undefined");
    return `${canonicalJson(key)}:${canonicalJson(item)}`;
  }).join(",")}}`;
}

export async function sha256Hex(bytes: Uint8Array | string): Promise<Sha256Hex> {
  const data: Uint8Array<ArrayBuffer> = typeof bytes === "string" ? new TextEncoder().encode(bytes) : new Uint8Array(bytes);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Worker-safe digest of a canonical JSON value, for capture-time integrity. */
export function canonicalDigest(value: JsonValue): Promise<Sha256Hex> {
  return sha256Hex(canonicalJson(value));
}

/**
 * The `snapshotDigest` of a delivery intent: `canonicalDigest` of the captured
 * manifest, typed so callers need no cast to `JsonValue`. Optional properties
 * must be omitted, not set to `undefined`.
 */
export function snapshotManifestDigest(manifest: SnapshotManifestV1): Promise<Sha256Hex> {
  return canonicalDigest(manifest as unknown as JsonValue);
}
