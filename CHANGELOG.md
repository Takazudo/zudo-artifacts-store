# Changelog

All notable changes to `@takazudo/zudo-artifacts-store` are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
the package follows [Semantic Versioning](https://semver.org/). Until 1.0.0, a
minor release may contain breaking changes; they are always listed under
**Breaking**.

## Unreleased

### Added

### Changed

### Deprecated

### Removed

### Fixed

### Security

### Breaking

## 0.1.1 (2026-12-23)

### Fixed

- The packaged README no longer says the package is unpublished. It links to the
  documentation site and shows the npm install command. The library code is
  unchanged from 0.1.0.

## 0.1.0 (2026-12-19)

### Added

- Package scaffold with three entries: the Worker-safe default entry, `./node`
  and `./testing`.
- Contract types for snapshot and asset manifests, deterministic commit inputs,
  the Git transport seam, delivery intents, receipts and leases, the
  `cf.artifacts.repo.pushed` event, and export problems.
- Portable path validation and collision keys, `portableSegment` and the
  sticky, sibling-group `allocatePortablePaths`, canonical JSON with SHA-256
  digests, and the optional generation-based repository name helper.
- The delivery state machine (`nextDeliveryState`), its user-visible status
  projection (`deliveryStatus`), the complete `DeliveryStore` port including
  reconciliation (`needsReconciliation`, `resolveUnknown`), `operatorRetry`
  and a required `release` that does not consume an attempt, a required
  `DeliveryLease.attempt`, the `retry-exhausted` `ArtifactsErrorClass`, the
  `released` `DeliveryEvent`, and the `SnapshotLoader` and
  `DestinationResolver` ports.
- An in-memory `DeliveryStore` reference implementation in `./testing`.
- The API contract in `docs/architecture.md`.
- `materializeTree`, `normalizeAssetManifest`, `encodeAssetManifest` and
  `referencedAssetIds`: deterministic Git trees from a captured snapshot, with
  path, collision, size, SHA-256 and budget checks before or during reads.
- `createZipExport`: a streaming zip export with ZIP64, CRC-32, per-entry
  SHA-256 verification, authorization and limits checked before any byte, and
  an export report that lists missing assets instead of substituting bytes.
- Tree conformance fixtures checked against real Git.
- `createSmartHttpTransport`: a dependency-free Git smart HTTP receive-pack
  client for Workers (protocol v1, `report-status`, side-band, a version 2
  pack without deltas, expected-head checks before and after sending, no
  force), with `updateRefs` for guarded non-branch refs, and
  `parseRefAdvertisement`.
- `createNativeGitTransport` in `./node`: the reference transport over the
  `git` CLI, with credentials kept out of argv and every object id checked.
- `runDeliverySlice` and `DeliverySliceReport`: bounded slices that reconcile
  unknown outcomes first, deliver each lease as exactly one push of chained
  commits with per-intent receipts, split batches to the delivery budget, and
  isolate snapshots that fail verification.
- `classifyRefusal` and `DEFAULT_REFUSAL_PATTERNS`, `normalizePushedEvent`,
  `ensureRepository`, `issueToken`, `repositoryPresence`,
  `requestRepositoryDeletion`, `RemoteObjectReader` and
  `createBindingObjectReader`. The binding types use `treeHash`, and
  `listRefs().head` is `{ target, hash } | null`.
- `./testing`: `createMemoryGitRemote` (whose `fetch` accepts a `Request`
  from another realm, such as a Workers runtime simulator),
  `createMemoryArtifactsBinding`, `faultInjectingTransport`,
  `faultInjectingStore` and `deliveryStoreConformance`.
- Commit-chain conformance fixtures checked against real Git.
- `snapshotManifestDigest(manifest)`: the intent's `snapshotDigest` from a
  `SnapshotManifestV1` without a cast to `JsonValue`.
- `DeliveryStoreUnderTest.destinationGeneration`: the conformance suite runs
  at any starting destination generation (default 0) and documents that the
  harness's `enqueue` creates the repository rows.
- A conformance case that an expired unsent lease consumes an attempt and
  `release` does not.
