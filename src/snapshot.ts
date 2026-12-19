/** Lowercase hex SHA-256 of exact bytes. */
export type Sha256Hex = string;
/** Lowercase hex SHA-1 Git object id (Artifacts repositories use sha1). */
export type GitObjectId = string;

export type FileMode = "100644" | "100755";

/** JSON values allowed in application metadata; serialized canonically. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** One file committed into the checkpoint tree. Bytes come from a `SnapshotByteSource`. */
export interface SnapshotFile {
  path: string;
  mode: FileMode;
  byteLength: number;
  sha256: Sha256Hex;
}

/**
 * One immutable asset version. Bytes stay in application object storage
 * (private R2); Git stores only this record, never a URL or credential.
 */
export interface AssetEntry {
  /** Application-opaque stable identity, already scoped to the tenant. */
  id: string;
  /** Portable path the asset takes in an export. */
  path: string;
  byteLength: number;
  sha256: Sha256Hex;
  mediaType: string;
  /** Application metadata such as dimensions or an excluded flag. */
  meta?: { [key: string]: JsonValue };
}

export interface AssetManifestV1 {
  schema: "zudo-artifacts-store/asset-manifest";
  version: 1;
  assets: AssetEntry[];
}

/**
 * The immutable unit an application captures inside its guarded transaction.
 * The asset manifest is materialized as one extra file at `assetManifestPath`.
 */
export interface SnapshotManifestV1 {
  schema: "zudo-artifacts-store/snapshot";
  version: 1;
  files: SnapshotFile[];
  assets: AssetManifestV1;
  assetManifestPath?: string;
}

export const DEFAULT_ASSET_MANIFEST_PATH = ".zudo-artifacts/assets.json";

/** Returns exactly the captured bytes of a snapshot file. */
export interface SnapshotByteSource {
  read(file: SnapshotFile): Promise<Uint8Array>;
}

/**
 * Opens asset bytes; `null` means the object is missing. Applications bind
 * the reader to an authorized scope before handing it over: it receives the
 * manifest entry, never a raw storage key. The package verifies size and hash.
 */
export interface AssetByteSource {
  open(asset: AssetEntry): Promise<ReadableStream<Uint8Array> | null>;
}
