# Changelog

All notable changes to `@takazudo/zudo-artifacts-store` are recorded here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
the package follows [Semantic Versioning](https://semver.org/). Until 1.0.0, a
minor release may contain breaking changes; they are always listed under
**Breaking**.

## Unreleased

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
  reconciliation (`needsReconciliation`, `resolveUnknown`) and `operatorRetry`,
  and the `SnapshotLoader` and `DestinationResolver` ports.
- An in-memory `DeliveryStore` reference implementation in `./testing`.
- The frozen 0.1.0 contract in `docs/architecture.md`.
- `materializeTree`, `normalizeAssetManifest`, `encodeAssetManifest` and
  `referencedAssetIds`: deterministic Git trees from a captured snapshot, with
  path, collision, size, SHA-256 and budget checks before or during reads.
- `createZipExport`: a streaming zip export with ZIP64, CRC-32, per-entry
  SHA-256 verification, authorization and limits checked before any byte, and
  an export report that lists missing assets instead of substituting bytes.
- Tree conformance fixtures checked against real Git.

### Changed

### Deprecated

### Removed

### Fixed

### Security

### Breaking
