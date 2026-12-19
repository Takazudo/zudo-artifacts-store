# Architecture and contract

Status: **frozen for 0.1.0** (signed off 2026-12-19). Changes after this point need the
same review and a CHANGELOG entry.
Platform facts were checked against the Cloudflare documentation on 2026-12-19.

## Goal

Give Workers applications permanent, Git-backed checkpoint history without making
editing depend on Git. Editing stays in the application's database. Only an
explicit checkpoint, captured as an immutable snapshot plus a durable delivery
intent, ever becomes a Git commit, and delivery happens asynchronously.

The package is built from two real consumers' requirements:

- **An authoring service**: one repository per project, a nested document tree
  with Markdown, frontmatter, locales and asset records; already exports
  publications with native Git in a container.
- **A team posting app**: one repository per post, so different posts can have
  different editors; runs in a Worker with no container; must work unchanged
  when no Artifacts binding is configured.

Anything only one consumer might need someday is left out.

## Cloudflare Artifacts: what the platform actually provides

Source: the Artifacts docs (Workers binding, Git protocol, limits, pricing,
local development, event subscriptions).

- **The Workers binding cannot write.** Namespace methods are `create`, `get`,
  `list`, `import` and `delete`. A repository handle offers `info`,
  `createToken(scope, ttl)`, `listTokens`, `revokeToken`, `fork`, `log`,
  `listRefs`, `readCommit`, `readTree`, `readBlob` and `readFile`. There is no
  method that creates a blob, tree, commit or ref.
- **Writes go through Git smart HTTP.** Push is `git-receive-pack`, protocol v1
  only (no v2 receive-pack). Fetch is `git-upload-pack` v1 or v2, with shallow
  fetches but no partial clone (`filter`) or `include-tag`.
- **Remote and auth.** `https://<account>.artifacts.cloudflare.net/git/<namespace>/<repo>.git`,
  with a repository token as a Bearer header or as the Basic-auth password.
  Tokens are `read` or `write` scoped and carry a TTL.
- **Limits** (Workers Paid; Free in parentheses): 1 GB per repository created on
  or after 2026-09-29 (32 MB); 1 TB per account (100 MB); 64 MiB per push;
  50,000 objects per push; 32 MiB per file; 1 MiB of ref updates per push;
  100,000 entries per folder; unlimited repositories (1,000); unlimited
  operations (1,000 per day).
- **Pricing** (Paid): 10,000 operations a month included, then $0.15 per 1,000;
  1 GB-month storage included, then $0.50 per GB-month. Content reads count
  100:1 and token operations 5:1. Per-repository pricing is announced but not
  active.
- **Not documented, so not assumed:** whether deleting a ref or repository
  reclaims capacity promptly, push-time error text for capacity refusals, and
  event delivery guarantees or ordering.
- **Local simulator:** `wrangler dev`, the Vite plugin and the Workers Vitest
  integration run a local Artifacts simulator that supports real `git` push and
  clone over loopback (Git ≥ 2.32, Wrangler ≥ 4.163). Events are not published
  to queues locally.

The constants live in `src/limits.ts` (`ARTIFACTS_PROVIDER_LIMITS`), next to a
lower default budget (`DEFAULT_DELIVERY_BUDGET`) that leaves room for pack and
tree overhead.

## Transport decision

**Decision: ship a dependency-free smart HTTP receive-pack client in the default
entry, and a native `git` CLI transport in `./node`.** Both implement the same
`GitTransport` interface and must produce identical commit ids from the same
inputs.

Why:

1. The binding has no write API, so a Worker that wants to push must speak the
   Git protocol itself.
2. A checkpoint push needs only a small part of Git: loose blob, tree and commit
   objects, a pack without deltas, one ref update with an expected old value,
   and `report-status`. That is a few hundred lines of Web-standard code
   (`crypto.subtle` or an incremental SHA-1, `CompressionStream("deflate")`,
   `fetch`), with no file system and no clone.
3. A general Git library would need an in-memory file system and a fetch before
   every push (an extra billed operation), and brings far more code than the
   push path uses.
4. A permanent container only to run `git push` would add cost and an extra
   deployment for a consumer that has no other use for one.
5. Native Git remains the reference implementation and the right choice on
   hosts that already run Node, so conformance tests compare both.

Only objects the remote does not have are sent. The transport learns the
parent's tree through the binding's `readTree` (or from the application's last
receipt and a cached tree inventory) and omits unchanged blobs and subtrees.

**Proof required before 0.1.0** (tracked by the transport task):

- push one and many chained commits to a local `git http-backend` and to the
  Artifacts local simulator, then `git clone` and `git fsck --strict` the result
  with real Git;
- identical commit ids from the Worker transport, the native transport and
  `git commit-tree`;
- Japanese and other Unicode paths, nested trees, renames, deletions and
  executable bits;
- trees near the budget: tens of thousands of objects and pushes close to the
  pack size limit;
- refusal paths: stale expected head, expired token, capacity text, truncated
  and lost responses.

## Package boundary

| Package provides | Application keeps |
| --- | --- |
| Snapshot, asset manifest and receipt types | Domain models and the tree layout |
| Path validation, collision keys and a deterministic escape helper | Choosing paths for its own entities |
| Canonical JSON and SHA-256 digests | Deciding what a snapshot contains |
| Git object encoding, deterministic commits, packs | Commit author mapping and message text |
| Smart HTTP and native Git transports | Authorization of every user action |
| Repository ensure/info, token issue, presence and delete states | Repository naming (helper optional), namespaces, credentials |
| Delivery state machine, leases, backoff, reconciliation rules | Database schema and the transaction that captures intents |
| A `DeliveryStore` port and an in-memory implementation | The production `DeliveryStore` on its database |
| Bounded, resumable delivery slices | Scheduling (`ctx.waitUntil`, sweep, cron) |
| Capacity and refusal classification | User-facing copy and recovery UI |
| `repo.pushed` event normalization and deduplication | Event subscription wiring |
| Streaming zip export with integrity checks | Who may export, retention, deletion |
| In-memory binding, remote and fault injection | Product-level browser tests |

Encryption, autosave schedules, conflict resolution, retention and publication
behavior never enter the package.

## Entry points and runtime compatibility

| Entry | Workers (workerd) | Node ≥ 22.12 | Browser | Notes |
| --- | --- | --- | --- | --- |
| `.` | yes | yes | yes | Web APIs only; no `node:` imports; no runtime dependencies |
| `./node` | no | yes | no | May use `node:child_process`, `node:fs`, the `git` CLI |
| `./testing` | yes | yes | yes | Pure in-memory fakes; usable with Vitest, `node --test` and workerd |

The default entry requires `fetch`, `crypto.subtle`, `CompressionStream`,
`ReadableStream`, `TextEncoder` and `String.prototype.isWellFormed`. The package
is ESM only, has `sideEffects: false`, and ships `.d.ts` files for every entry.
`test/boundary` checks the built import graph on every change.

## Public API

Names marked *(scaffolded)* exist now; the rest are planned and owned by the
snapshot and transport tasks. The names, signatures and semantics below are
frozen for 0.1.0; a change needs the same review and a CHANGELOG entry.

### Snapshot and assets — `src/snapshot.ts`, `src/snapshot-tree.ts`, `src/paths.ts`, `src/canonical.ts`

- `SnapshotManifestV1`, `SnapshotFile`, `AssetManifestV1`, `AssetEntry`
  *(scaffolded)*. An asset entry is `{ id, path, byteLength, sha256, mediaType,
  meta? }`; `meta` carries application fields such as dimensions or an
  `excluded` flag and is serialized canonically.
- `SnapshotByteSource`, `AssetByteSource` *(scaffolded)*: injected readers,
  constructed by the application already bound to the authorized scope. They
  receive the manifest entry, never a raw object key, so deduplicated or
  shared object storage cannot be reached outside that scope. The package
  verifies size and hash on every read.
- `checkPortablePath`, `pathCollisionKey` *(scaffolded)*.
- `portableSegment(name)` and
  `allocatePortablePaths(group: SiblingGroup, previous: PathAssignments): Map<key, CommittedPathAssignment>`
  *(scaffolded)*. **Authoritative model: one call per sibling group**, parents
  before children. `group` is `{ parentPath, entries }`: `parentPath` is the
  parent's already committed path (`""` for the root), and each entry is
  `{ key, logicalPath }`, where `key` is the application's stable id (a page or
  category id, never a path) and all `logicalPath`s share one logical parent.
  `PathAssignments` is `ReadonlyMap<key, { logicalPath, path }>`. Guarantees:
  - exactly one assignment per entry key, with `logicalPath` echoed;
  - keys in `previous` that are not in `entries` are ignored, not errors;
  - **sticky**: an entry whose key is in `previous` with the same
    `logicalPath`, still directly under `parentPath`, keeps its committed path;
  - otherwise only the **last segment** is computed by `portableSegment`, the
    extension (such as `.md`) is preserved, and a collision with a sibling under
    `pathCollisionKey` inserts `~<8 hex>` derived from the key before the
    extension, so existing siblings are never renamed;
  - every result path starts with `parentPath/`, so a child's committed prefix
    always equals its parent's committed path;
  - the result does not depend on entry order; duplicate keys and mixed logical
    parents throw.

  `portableSegment` percent-encodes `%` and every unportable character as
  UTF-8, encodes a trailing dot or space, suffixes Windows device names and
  Git-reserved names with `_` (`con.md` → `con_.md`), and shortens over-long
  names with a stable `~<8 hex>` tag while keeping the extension.
- `canonicalJson`, `canonicalDigest`, `sha256Hex` *(scaffolded)*: an application
  hashes its snapshot before its database batch; delivery re-hashes the stored
  rows and refuses a mismatch as an integrity error.
- `materializeTree(manifest, source, { budget? })` *(implemented)*: returns
  `{ root, objects, entries }`: the root tree id, every blob and tree object
  (deduplicated, children before parents) and every path with its mode and id.
  Paths are checked and claimed under `pathCollisionKey` before any byte is
  read, so traversal, `.git` aliases, case or Unicode aliases and file versus
  directory clashes fail as `invalid-input` without I/O. Each file is read once
  and checked against its manifest size and SHA-256 (`integrity` on mismatch).
  The tree checks only per-file size and entries per folder (`invalid-input`);
  per-push bytes and object counts belong to the push builder, which sees only
  the objects the remote is missing. Budget overrides may lower the defaults
  but are clamped to `ARTIFACTS_PROVIDER_LIMITS`. The asset manifest is written at
  `.zudo-artifacts/assets.json` by default.
- `normalizeAssetManifest(manifest)`, `encodeAssetManifest(manifest)`
  *(implemented)*: validate an asset manifest and sort it by id; encode it as
  canonical JSON plus a trailing newline, the exact bytes stored in Git.
  Asset `meta` must be canonical-JSON encodable (integers only, no floats);
  anything else is `invalid-input`.
- `referencedAssetIds(manifest)` *(implemented)*: the sorted asset ids a
  snapshot (or asset manifest) references, so the application can protect them
  (including those of queued intents) from garbage collection.

### Commits — `src/commit.ts`

- `CommitInputs`, `GitSignature`, `CommitTrailer` *(scaffolded)*. The tree,
  parent, signatures (fixed `+0000` timezone), message and trailers are all
  explicit; nothing reads the wall clock.
- Trailers are application-controlled. Actor attribution, including agent or
  token attribution, is expressed as trailers chosen by the application.
  `Zas-Operation` and `Zas-Snapshot` are reserved for the package.
- Commit and object encoding (`src/git/`) and the incremental SHA-1/SHA-256
  (`src/hash.ts`) are **internal modules, not public exports**, in 0.1.0. They
  are shared by tree materialization and the transports inside the package.

### Repositories — `src/repository.ts`

- `ArtifactsBinding`, `ArtifactsRepoHandle`, `RepositoryIdentity` *(scaffolded)*:
  structural types for the binding, so the package needs no Cloudflare type
  dependency.
- `generationRepositoryName(prefix, scopeKey, generation)` *(scaffolded,
  optional)*. Applications may supply their own opaque names instead.
- `ensureRepository`, `issueToken`, `repositoryPresence`,
  `requestRepositoryDeletion` *(planned)*: survive a lost create response by
  re-reading the name; treat deletion as requested, not proven.

### Transport — `src/transport.ts`

- `GitTransport`, `PushRequest`, `PushOutcome`, `RemoteHeadObservation`,
  `RefUpdate`, `TransportCredential`, `EncodedGitObject` *(scaffolded)*.
- `PushOutcome` is `accepted`, `rejected-stale`, `refused` (with a refusal
  class and proof that Git state did not change) or `uncertain`.
- `updateRefs` moves or deletes a non-branch ref (for example an application's
  "published" pointer) with an expected old value.
- `createSmartHttpTransport({ fetch })` *(planned, default entry)*,
  `createNativeGitTransport(options)` *(planned, `./node`)*.
- `parseRefAdvertisement`, `classifyRefusal` *(planned)*: capacity is decided
  only from unambiguous provider text **and** an unchanged remote head;
  anything else is an ordinary transient failure.

### Delivery — `src/delivery.ts`

- `DeliveryIntent` *(scaffolded)*: operation id, repository key, destination
  generation, per-repository sequence, typed `ownershipScope`, `aggregateId`,
  `sourceRevision` and `snapshotRef`, the `snapshotDigest`, author, committer,
  message and trailers. Actor attribution is the author/committer identity and
  application trailers, both chosen by the application.
- `SnapshotLoader` *(scaffolded)*: `load(intent) → { manifest, files }` reads the
  snapshot captured under `snapshotRef`, never current state. The runner
  checks `canonicalDigest(manifest) === intent.snapshotDigest` and each file's
  SHA-256 against the manifest, and fails the job as `integrity` on mismatch.
- `DestinationResolver` *(scaffolded)*: maps a repository key and generation
  to a `RepositoryIdentity` and a short-lived write credential, or `null` when
  Artifacts is disabled for it.
- `DeliveryReceipt`, `DeliveryLease`, `DeliveryStore`, `UnknownDelivery`,
  `ReconciliationVerdict` *(scaffolded)*.
- `nextDeliveryState`, `deliveryStatus`, `isRetryableClass` *(scaffolded)*.
- `runDeliverySlice(options: DeliverySliceOptions)` *(planned; options type
  scaffolded)*: reconciles `needsReconciliation`, then claims `due`
  repositories, loads snapshots, builds chained commits, pushes, records
  receipts, and stops within `maxMs` and `maxRepositories` so it fits in
  `ctx.waitUntil`, an opportunistic sweep or a cron trigger. With no
  destination it does nothing and reports `disabled`.

### Events — `src/events.ts`

- `ArtifactsPushedEventV1`, `NormalizedPushHint` *(scaffolded)*.
- `normalizePushedEvent(event, expected)` *(planned)*: checks namespace,
  repository and ref, returns a dedupe key, and tolerates truncated commit
  lists. A hint only schedules reconciliation.

### Export — `src/export.ts`, `src/export-zip.ts`

- `ExportProblem`, `ExportLimits`, `AssetAuthorization` *(scaffolded)*.
- `createZipExport(tree, assets, options)` *(implemented)*:
  `tree` is `{ manifest, files }` (an `ExportSnapshot`), `assets` is the
  scope-bound `AssetByteSource`, and `options` is `ZipExportOptions`
  (`modifiedAt`, `authorize?`, `limits?`, `reportPath?`, `forceZip64?`). It
  resolves to `{ stream, report }`.
  - Before any byte: paths, collisions, `DEFAULT_EXPORT_LIMITS` (200,000
    entries, 64 GiB total, 8 GiB per entry, all overridable) and `authorize` for
    every asset. A failure or denial refuses the whole export as `invalid-input`.
  - The archive is a streaming zip: stored entries, UTF-8 names, data
    descriptors, CRC-32, and ZIP64 records whenever a size, offset or count
    needs them. Entries are in path order and `modifiedAt` is fixed, so the
    same snapshot gives a byte-identical archive whatever the manifest order.
    Memory is bounded by one snapshot file, one asset chunk and the central
    directory. On an integrity error or a consumer cancel, the open asset body
    is cancelled.
  - The report path and its parent directories are reserved; a snapshot path
    that clashes with them refuses the export.
  - Hashing runs in JavaScript at roughly 30 MB/s of CPU, so a multi-gigabyte
    export exceeds default Worker CPU limits. Raise the limit or run very
    large exports through `./node` or a container.
  - Every byte is checked against the manifest size and SHA-256 while it
    streams. A missing asset is skipped and reported as `asset-missing`; a size
    or hash mismatch errors the stream as `integrity`. It never substitutes
    newer bytes for a historic asset.
  - The last entry is an `ExportReport` at `.zudo-artifacts/export-report.json`
    (`complete`, counts and `problems`); `report` resolves to the same value.

### Testing — `./testing`

- `createMemoryDeliveryStore` *(scaffolded)*.
- `createMemoryArtifactsBinding`, `createMemoryGitRemote` (an in-memory
  receive-pack/upload-pack server) and `faultInjectingTransport` *(planned)*:
  lost response, push accepted but receipt lost, head moved, capacity refusal,
  expired token, truncated response.

## Delivery contract

### Capture

The application captures, in **one guarded database transaction**, the
immutable snapshot (or a reference to an already immutable content root) and a
`DeliveryIntent`: operation id, repository key, destination generation,
per-repository sequence, snapshot digest, author, committer, message and
trailers. A delayed commit is never built from mutable current state.

The application decides which actions produce intents. Autosaves, permission
changes, restore safety records and edits to historical labels must not produce
intents unless they change checkpointed content. Equivalent content reuses the
existing checkpoint.

### Ordering and batching

Delivery is serialized per repository by the store's `claim`, and independent
repositories progress in parallel. A lease holds the oldest outstanding prefix
of intents. The runner loads each intent's captured snapshot through the
`SnapshotLoader` and verifies it. The commits are chained: the first commit's
parent is `lease.expectedHead`, which is the stored head the store advanced
with the last receipt (`null` before the first delivery), and each later
commit's parent is the previous commit of the batch. They are pushed in one
pack with one ref update. The batch is split so each push stays within the delivery
budget. Each intent gets its own receipt.

### States

```text
queued ──claim──▶ leased ──dispatch──▶ dispatched ──acknowledged──▶ delivered
  ▲                 │                     │
  │       lease-expired (nothing sent)    ├─ lease-expired / outcome-unknown ─▶ unknown
  └─────────────────┘                     │                                      │
                                          └─ refused ─▶ retry-wait │ conflict │  ├─ reconciled-present ─▶ delivered
                                                        repository-capacity │    ├─ reconciled-absent ──▶ retry-wait
                                                        account-capacity │       └─ reconciled-diverged ─▶ conflict
                                                        failed
retry-wait ──retry-due──▶ queued
conflict, *-capacity, failed ──operator-retry──▶ queued
```

Rules:

- Once a lease is **dispatched**, the push may have landed. An expired lease or
  a lost response moves the jobs to **unknown**. Unknown jobs are never resent
  blindly: reconciliation reads the remote head and checks whether the exact
  intended commit is the head or an ancestor of it.
- Reconciliation has exactly three verdicts. **Present**: the intended commit
  is the remote head or an ancestor of it, so the jobs are delivered.
  **Absent**: the remote head is still the expected parent, so nothing landed;
  because commit inputs are deterministic, resending the same commits is safe.
  **Diverged**: any other head is a **destination conflict**; the package never
  force-pushes.
- This is the package's answer to "unknown never auto-resends": an unknown job
  is never resent on its own. It is resent only after a reconciliation has
  proven the remote head is still the expected parent.
- **Refused** outcomes need proof that Git state did not change. Capacity is
  reported only for unambiguous provider text with an unchanged head.
- No state discards an intent. Terminal failures wait for an explicit operator
  retry, a new destination generation, or an application decision.

User-visible projection (`deliveryStatus`): `draft-saved` (application state
before any checkpoint), `checkpoint-saved`, `delivery-pending`, `delivered`,
`delivery-failed`, `destination-conflict`, `repository-capacity`,
`account-capacity`, and `disabled` when the installation has no Artifacts
destination.

### Store port

| Method | Purpose and guard |
| --- | --- |
| `claim(key, now, leaseMs, max)` | Moves due `retry-wait` jobs and expired leases first (unsent → `queued`, dispatched → `unknown`), then leases the oldest `queued` prefix; serialized per repository |
| `markDispatched(lease)` | Fences the point after which only reconciliation may resend; lease token |
| `finish(lease, receipts)` | One receipt per intent, in order; moves the stored head; lease token and expected head |
| `markUnknown(lease)` | Lost or ambiguous outcome; lease token |
| `fail(lease, class, retryAt)` | `retryAt` is required for retryable classes and `null` for terminal ones, so `retry-wait` always has a next-attempt time; lease token |
| `due(now, limit)` | Repositories with a claimable front job |
| `needsReconciliation(now, limit)` | Repositories whose front jobs are `unknown`, with the stored head they were built on |
| `resolveUnknown(unknown, verdict)` | Applies `present` (recovered receipts, head advances), `absent` (`retry-wait` at `retryAt`, only if the observed head equals the stored head) or `diverged` (conflict); guarded on the operation ids still being `unknown` and the stored head |
| `operatorRetry(key)` | Explicit retry: requeues the front `retry-wait`, conflict, capacity and failed jobs; never touches `unknown` or delivered jobs |

Each call after `claim` is guarded as listed. Applications implement the port on their own tables and
compose it into their own statements. The package does not ship a database
schema in 0.1.0.

### Reconciliation signals

`cf.artifacts.repo.pushed` events, when subscribed, only schedule a
reconciliation. The authoritative sources are the application's database and
the remote head. Missing, duplicated, reordered and truncated events are
expected.

### Capacity and destination generations

Repository capacity is exhausted per repository; the application can rotate to
a new destination generation (a new repository) and replay from its receipts.
Deleting refs or repositories is never assumed to free capacity. Account
capacity stops all delivery for the account until the operator acts.

## Assets

Asset bytes stay in private object storage. Git holds only the asset manifest:
stable id, portable path, size, SHA-256, media type and application metadata.
No URL, bearer token or signing secret is ever written to Git.

Applications must keep every asset referenced by a retained checkpoint or a
queued intent; the package exposes the referenced ids of a manifest so the
application can protect them from garbage collection. An export resolves each
asset through the injected reader, checks its size and hash, and reports a
missing or mismatched object rather than substituting other bytes. Cloned Git
repositories can retain history the application later deletes; applications
document that in their deletion flow.

## Read-only acquisition

The application authorizes the requester for the **complete** history of the
repository, then the package issues a short-lived `read` token for that one
repository. Tokens are returned to the caller and never persisted.

## Repository layout

```text
src/                Worker-safe default entry (no node: imports)
src/node/           Node-only entry (native git transport)
src/testing/        In-memory fakes for both runtimes
test/unit/          Unit tests (Vitest)
test/boundary/      Built-output checks: exports, import graph, runtime import
fixtures/conformance/  Golden inputs and expected Git object ids
scripts/            Build and pack checks used by package scripts
docs/               This contract and development notes
```

## Conformance fixtures

`fixtures/conformance/` holds JSON cases, each with snapshot files (bytes as
UTF-8 or base64), commit inputs and the expected blob, tree and commit ids as
produced by real `git hash-object`, `git mktree` and `git commit-tree`. Every
transport and the tree materializer must reproduce them exactly. Cases cover:
Japanese and other Unicode names, nested directories, sort order of names that
differ only by a trailing `/`, executable files, empty files, renames,
deletions, a multi-commit chain, and paths rejected by the path policy.

## Decisions recorded at sign-off

1. **Asset entry core** is `{id, path, byteLength, sha256, mediaType, meta?}`.
   `sha256` is always bare lowercase hex SHA-256 of the exact bytes; adapters
   strip any application prefix. An application whose stored
   content hash is something else computes SHA-256 at capture, or on first read
   for historic assets, before the entry enters a manifest.
2. **Sticky paths**: see `allocatePortablePaths` above.
3. **Unknown outcomes** resend only after reconciliation proves the remote head
   is still the expected parent; see the state rules.
4. **History is linear**: every commit has at most one parent, only
   `refs/heads/main` carries checkpoints, and merge commits are not produced or
   supported.
