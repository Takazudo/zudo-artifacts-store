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

- **Binding shapes** (checked against the local simulator, wrangler 4.176, on
  2026-12-19, because the binding reference page names the result types
  without listing their fields): `readCommit` returns `{ hash, treeHash,
  parents, message, author, committer, authoredAt, committedAt }` (the field is
  `treeHash`, not `tree`); `listRefs().head` is `{ target, hash }` or `null`;
  `createToken` returns `{ id, plaintext, scope, expiresAt }`. The reference
  page agrees where it says anything: `head` is "the symbolic HEAD target and
  its SHA-1, or null", tokens carry `plaintext` and `expiresAt`, and
  `readTree` accepts a tree or a commit id. The structural types in
  `src/repository.ts` follow the simulator.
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
  reclaims capacity promptly, push-time error text for capacity refusals (the
  errors page lists only REST/binding codes such as `MEMORY_LIMIT`), and event
  delivery guarantees or ordering.
- **Receive-pack capabilities** advertised by the local simulator:
  `report-status report-status-v2 delete-refs side-band-64k quiet atomic
  ofs-delta object-format=sha1`. The Worker transport uses only
  `report-status`, `side-band-64k`, `quiet` and, for multi-ref updates,
  `atomic`.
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

Only objects the remote does not have are sent. Within a batch, every commit
after the first sends only objects the earlier commits did not. For the first
commit, the runner reads the parent tree through an optional
`RemoteObjectReader` (`createBindingObjectReader(binding)`), descending only
into directories whose ids differ, and omits unchanged blobs and subtrees.
Without a reader the first commit sends its whole tree, which Git accepts.
The native transport instead fetches the parent shallowly (`--depth=1`) and
lets `git push` compute the difference.

**How the Worker transport pushes** (`createSmartHttpTransport`):

1. Refuses a credential that expires within `credentialSkewMs` (10 s) without
   any request.
2. `GET info/refs?service=git-receive-pack` with `Authorization: Bearer`.
   A 401/403 is a `credential` refusal and any other failure an `other`
   refusal, both with no Git effect because nothing was sent. If the
   advertised `refs/heads/main` is not `expectedHead`, the outcome is
   `rejected-stale` and no pack is sent.
3. `POST git-receive-pack` with one command `<expected> <intended>
   refs/heads/main` (zero id for an unborn branch), then a version 2 pack of
   whole objects, each deflated with `CompressionStream("deflate")`. There is
   no force flag in the protocol; the server applies the update only if the
   branch still has the old value.
4. `ok refs/heads/main` with `unpack ok` is `accepted`. A lost connection or
   timeout is `uncertain`, and so is a truncated or malformed report. An `ng`,
   an unpack error or a non-200 status leads to one more advertisement read:
   the intended head means `accepted`, any other head means `rejected-stale`,
   and only an unchanged head yields `refused`, classified from all the text
   the remote sent (HTTP body, side-band messages, `ng` reason). A 408 or 5xx
   after the pack was sent is `uncertain` even with an unchanged head, because
   a gateway error does not prove the update will not still land.

Both requests use `redirect: "manual"`: a 3xx is never followed, so the token
and the pack never go to another URL; before sending it is a refusal with no
Git effect, after sending it is settled as above. Advertisement and report
bodies are read up to 8 MiB; a longer answer is treated as malformed.

**How the native transport pushes** (`createNativeGitTransport`, `./node`):
a scratch bare repository per push; no user or system Git configuration
(`GIT_CONFIG_NOSYSTEM`, a private `HOME`); the bearer header and an empty
credential helper passed through `GIT_CONFIG_*` environment variables, never
argv; `ls-remote` for the expected-head check; a `--depth=1` fetch of the
parent; objects written with `hash-object` and `mktree --batch`, each id
compared with the supplied one (a mismatch is an `integrity` error); and a
plain `git push --porcelain <intended>:refs/heads/main` without any force or
lease option. The remote still checks that the branch has the old value git
advertised; in the window between the expected-head check and the push the
only update git can make is a fast-forward, so history is never rewritten.
Failures are settled with a second `ls-remote`, as in the Worker transport.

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

Names marked *(scaffolded)* or *(implemented)* exist now. The transport and
delivery task changed the frozen surface in the ways listed under
"Changes after sign-off". The names, signatures and semantics below are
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
- `snapshotManifestDigest(manifest)` *(implemented)*: the `snapshotDigest` of
  an intent, `canonicalDigest` of a `SnapshotManifestV1` without a cast to
  `JsonValue`. Optional properties are omitted, never set to `undefined`.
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
  `requestRepositoryDeletion` *(implemented, `src/repository-binding.ts`)*:
  survive a lost create response by re-reading the name (`ALREADY_EXISTS`
  after a create means an earlier attempt succeeded); tokens default to a
  900-second TTL within the provider's 60 s–1 year range and are returned,
  never stored; deletion is reported as requested, not proven.
- `RemoteObjectReader` and `createBindingObjectReader(binding)`
  *(implemented)*: read-only `readCommit` → `{ tree, parents }` and `readTree`
  over the binding, `null` for a missing object.

### Transport — `src/transport.ts`

- `GitTransport`, `PushRequest`, `PushOutcome`, `RemoteHeadObservation`,
  `RefUpdate`, `TransportCredential`, `EncodedGitObject` *(scaffolded)*.
- `PushOutcome` is `accepted`, `rejected-stale`, `refused` (with a refusal
  class and proof that Git state did not change) or `uncertain`.
- `updateRefs` moves or deletes a non-branch ref (for example an application's
  "published" pointer) with an expected old value.
- `createSmartHttpTransport(options)` *(implemented, default entry)*: options
  `fetch`, `timeoutMs` (60 s), `credentialSkewMs`, `now`, `compression`
  (`deflate` or `store`) and `refusalPatterns`. Implements `updateRefs` with
  the same expected-old guard (`atomic` for several refs, `delete-refs` for
  deletions); it refuses to touch `refs/heads/main`.
- `createNativeGitTransport(options)` *(implemented, `./node`)*: options
  `gitPath`, `timeoutMs` (120 s), `caFile`, `scratchDir`, `credentialSkewMs`,
  `now` and `refusalPatterns`. It does not implement `updateRefs`.
- `parseRefAdvertisement` *(implemented)*.
- `classifyRefusal(evidence, patterns?)` and `DEFAULT_REFUSAL_PATTERNS`
  *(implemented, `src/refusal.ts`)*: capacity is decided only from text that
  names the scope (repository or account) **and** a limit being exceeded,
  **and** an unchanged remote head. Cloudflare documents no such text, so the
  default patterns are unverified guesses and can be replaced; anything that
  matches nothing is `other`, which delivery treats as transient and
  escalates after `maxAttempts`.

### Delivery — `src/delivery.ts`

- `DeliveryIntent` *(scaffolded)*: operation id, repository key, destination
  generation, per-repository sequence, typed `ownershipScope`, `aggregateId`,
  `sourceRevision` and `snapshotRef`, the `snapshotDigest`, author, committer,
  message and trailers. Actor attribution is the author/committer identity and
  application trailers, both chosen by the application.
- `SnapshotLoader` *(scaffolded)*: `load(intent) → { manifest, files }` reads the
  snapshot captured under `snapshotRef`, never current state. The runner
  checks `snapshotManifestDigest(manifest) === intent.snapshotDigest` and each file's
  SHA-256 against the manifest, and fails the job as `integrity` on mismatch.
- `DestinationResolver` *(scaffolded)*: maps a repository key and generation
  to a `RepositoryIdentity` and a short-lived write credential, or `null` when
  Artifacts is disabled for it.
- `DeliveryReceipt`, `DeliveryLease`, `DeliveryStore`, `UnknownDelivery`,
  `ReconciliationVerdict` *(scaffolded)*.
- `nextDeliveryState`, `deliveryStatus`, `isRetryableClass` *(scaffolded)*.
- `runDeliverySlice(options: DeliverySliceOptions): Promise<DeliverySliceReport>`
  *(implemented, `src/delivery-runner.ts`)*: reconciles `needsReconciliation`,
  then claims `due` repositories, loads snapshots, builds chained commits,
  pushes, records receipts, and stops within `maxMs` and `maxRepositories` so
  it fits in `ctx.waitUntil`, an opportunistic sweep or a cron trigger. With
  no destination it hands the lease back and reports `disabled`. The report
  lists one entry per repository touched with its action (`delivered`,
  `receipt-unrecorded`, `reconciled-present|absent|diverged`, `unknown`,
  `retry-wait`, `refused`, `conflict`, `invalid`, `disabled`, `unreachable`,
  `lease-lost`), the operation ids and the error class. Commits carry the
  application's trailers followed by `Zas-Operation: <operationId>` and
  `Zas-Snapshot: <snapshotDigest>`; an application trailer with a reserved key
  fails the intent as `invalid-input`.
- `defaultRetryAt(attempt, now)`: 30 s doubling to 1 h.

### Events — `src/events.ts`

- `ArtifactsPushedEventV1`, `NormalizedPushHint` *(scaffolded)*.
- `normalizePushedEvent(event, expected)` *(implemented)*: checks type,
  namespace, optional repository and ref (default `refs/heads/main`), and
  returns null for anything else. The dedupe key is
  `<namespace>/<repo>:<ref>:<before>..<after>`, so a redelivered event gives
  the same key. Zero ids become `null`; `truncated` is set when the commit list
  is shorter than `totalCommitsCount`. A hint only schedules reconciliation.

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

- `createMemoryDeliveryStore` *(implemented)*, including `release` and attempt
  counting.
- `deliveryStoreConformance(create)` *(implemented)*: framework-agnostic
  cases every application `DeliveryStore` must pass, including `release`,
  attempts, lease expiry, reconciliation guards and operator retry. Run them
  with `for (const c of deliveryStoreConformance(make)) it(c.name, c.run)`.
  The suite never creates repository rows: the harness's `enqueue` stands in
  for the capture transaction and creates whatever a new repository key needs
  (`conformance-a`, `conformance-b`) before inserting the job. Generations may
  start at any value; set `destinationGeneration` on the harness (default 0)
  and every intent carries it.
- `createMemoryGitRemote(options)` *(implemented)*: an in-memory smart HTTP
  receive-pack server exposed as a `fetch` that takes a URL or a `Request`
  (also one from another realm). It verifies the pack trailer, every object
  id, connectivity from the new head, the expected old value and
  fast-forward, and it scripts faults: `capacity-repository`,
  `capacity-account`, `drop-response` (applied, response lost),
  `truncate-response`, `move-head`, `server-error`, `refuse-text`. Tokens
  expire on the injected clock. It does not serve upload-pack.
- `createMemoryArtifactsBinding(remote)` *(implemented)*: the binding shapes
  above over the memory remote, with a lost-create-response fault.
- `faultInjectingTransport(inner)` (`lose-response`, `throw-after-send`,
  `refuse`, `before-send`) and `faultInjectingStore(store, { failFinish,
  failMarkUnknown })` *(implemented)*.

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
pack with one ref update. Each intent gets its own receipt.

**One lease is exactly one push.** Before dispatching, the runner hands the
unsent tail of a lease back with `release(lease, keep)` when:

- the objects the remote is missing would exceed `maxObjectsPerPush` or
  `maxPackBytes` (the budget is clamped to the provider limits, with 64 KiB
  of the push limit left for the request's command lines; the pack size is
  estimated from above by the larger of zlib's stored-block size and its
  deflate worst case for every object);
- an intent's snapshot fails verification or its commit inputs are invalid
  (the intents before it are delivered; that intent alone is then failed as
  `integrity` or `invalid-input`, and the ones after it wait behind it);
- the destination generation changes inside the lease;
- the destination resolves to `null` (everything is handed back).

A single snapshot whose missing objects exceed the budget cannot be pushed and
is failed as `invalid-input` with the report reason
`snapshot-over-push-budget`.

A push is aborted at the slice deadline or one second before its lease
expires, whichever is first, and reported `uncertain`, so a slow push can never
overlap a reconciliation that already decided the commit was absent. Without a `RemoteObjectReader`, "missing" means
the whole first tree of a lease, so applications with large aggregates should
pass a reader. Because reconciliation compares the remote head with exactly the
last commit of one push, it never has to explain a partial landing.

**Bounded retries.** `DeliveryLease.attempt` counts the claims of the front
intent since it was enqueued or last requeued by `operatorRetry`. Retryable
refusals (`transient`, `credential-expired`, and unrecognised refusal text)
wait with `retryAt(attempt, now)`; from `maxAttempts` (default 8) on they are
recorded as `retry-exhausted`, a terminal class shown as `delivery-failed`,
so a real capacity refusal with undocumented wording can never retry silently
forever. A claim whose lease expired before dispatch counts as an attempt.
`release` does not: it gives back the claim of every intent it returns to
`queued` (the reference store decrements their count), because the runner
releases only for reasons that say nothing about the remote. The conformance
suite checks both.

### States

```text
queued ──claim──▶ leased ──dispatch──▶ dispatched ──acknowledged──▶ delivered
  ▲                 │                     │
  │ released / lease-expired (unsent)     ├─ lease-expired / outcome-unknown ─▶ unknown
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
| `claim(key, now, leaseMs, max)` | Moves due `retry-wait` jobs and expired leases first (unsent → `queued`, dispatched → `unknown`), then leases the oldest `queued` prefix; serialized per repository; reports `attempt` |
| `release(lease, keep)` | Before `markDispatched` only: keeps the first `keep` (≥ 0) intents and returns the rest to `queued` (event `released`), not counting their claim as an attempt; `keep` 0 ends the lease; lease token |
| `markDispatched(lease)` | Fences the point after which only reconciliation may resend; lease token |
| `finish(lease, receipts)` | One receipt per intent, in order; moves the stored head; lease token and expected head |
| `markUnknown(lease)` | Lost or ambiguous outcome; lease token |
| `fail(lease, class, retryAt)` | `retryAt` is required for retryable classes and `null` for terminal ones, so `retry-wait` always has a next-attempt time; lease token |
| `due(now, limit)` | Repositories with a claimable front job |
| `needsReconciliation(now, limit)` | Repositories whose front jobs are `unknown`, with the stored head they were built on |
| `resolveUnknown(unknown, verdict)` | Applies `present` (recovered receipts, head advances), `absent` (`retry-wait` at `retryAt`, only if the observed head equals the stored head) or `diverged` (conflict); guarded on the operation ids still being `unknown` and the stored head |
| `operatorRetry(key)` | Explicit retry: requeues the front `retry-wait`, conflict, capacity and failed jobs; never touches `unknown` or delivered jobs |

`./testing` exports `deliveryStoreConformance`, which every production store
should run. Each call after `claim` is guarded as listed. Applications implement the port on their own tables and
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
Commit chains live in `fixtures/conformance/commits/` and are checked against a
chain rebuilt by real Git (`git add`, `write-tree`, `commit-tree`) on every
run.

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

## Changes after sign-off

Agreed with the program coordinator on 2026-12-19 while implementing transport
and delivery:

1. **Binding types corrected** to the observed shapes (`treeHash`,
   `listRefs().head` as `{ target, hash } | null`, `createToken` with `id` and
   `scope`); see "Binding shapes" above.
2. **`DeliveryStore.release(lease, keep)`** added, with the `released` event
   (`leased → queued`), so one lease is always exactly one push.
3. **`DeliverySliceOptions.remote?: RemoteObjectReader`** and
   `createBindingObjectReader` added; also `maxAttempts?`.
4. **`runDeliverySlice` returns `DeliverySliceReport`.**
5. **`DeliveryLease.attempt`** added (required: every store reports it, so the
   runner can always bound retries).
6. **Unrecognised refusals stay transient but are bounded**: the new
   `ArtifactsErrorClass` `retry-exhausted` (projected as `delivery-failed`)
   records a retryable refusal that reached `maxAttempts`. Capacity text
   patterns are unverified and overridable.
