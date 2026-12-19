/**
 * Cloudflare Artifacts limits as published at
 * https://developers.cloudflare.com/artifacts/platform/limits/ (read 2026-12-19).
 * They are provider facts, not package policy: re-check before relying on them.
 */
export const ARTIFACTS_PROVIDER_LIMITS = Object.freeze({
  maxPushBytes: 64 * 1024 * 1024,
  maxObjectsPerPush: 50_000,
  maxFileBytes: 32 * 1024 * 1024,
  maxRefUpdateBytesPerPush: 1024 * 1024,
  maxEntriesPerFolder: 100_000,
  // The docs say "1 GB" and "32 MB" without defining the unit; decimal is the conservative reading.
  paidRepositoryBytes: 1000 * 1000 * 1000,
  freeRepositoryBytes: 32 * 1000 * 1000,
  verifiedOn: "2026-12-19",
});

/**
 * Package defaults kept below the provider limits so pack headers, trees,
 * commits and compression overhead never push a valid snapshot over them.
 * Applications may lower these, never raise them past the provider values.
 */
export const DEFAULT_DELIVERY_BUDGET = Object.freeze({
  maxPackBytes: 60 * 1024 * 1024,
  maxObjectsPerPush: 45_000,
  maxFileBytes: 31 * 1024 * 1024,
  maxCommitsPerBatch: 64,
  maxPathBytes: 1024,
  maxSegmentBytes: 255,
  maxEntriesPerFolder: 10_000,
});

export type DeliveryBudget = { readonly [K in keyof typeof DEFAULT_DELIVERY_BUDGET]: number };
