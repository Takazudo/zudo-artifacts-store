import type { AssetEntry } from "./snapshot.js";

/** Why an export could not include an asset. Exports never substitute newer bytes. */
export type ExportProblem =
  | { kind: "asset-missing"; assetId: string; path: string }
  | { kind: "asset-size-mismatch"; assetId: string; path: string; expected: number; actual: number }
  | { kind: "asset-hash-mismatch"; assetId: string; path: string }
  | { kind: "path-rejected"; path: string };

export interface ExportLimits {
  maxEntries: number;
  maxTotalBytes: number;
  maxEntryBytes: number;
}

/** Decides per asset whether the caller may read it; applied to every retrieval. */
export type AssetAuthorization = (asset: AssetEntry) => Promise<boolean>;
