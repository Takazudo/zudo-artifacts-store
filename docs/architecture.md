# Architecture and contract

Status: **0.2.0**. It replaces the background delivery queue of 0.1 with commits that
the application waits for; see [Moving from 0.1](moving-from-0.1.md). A change to this
contract needs an independent review and a CHANGELOG entry.
Platform facts were checked against the Cloudflare documentation on 2026-12-19.

## Goal

Let a Workers application keep its saved versions in Git, in Cloudflare
Artifacts, and tell its user "saved" only when the commit is proven to exist.
Work in progress stays in the application's database. A save becomes one commit,
built from frozen inputs, pushed and confirmed. Importing older versions is the
same operation with several commits in one push.

The package is built from two real consumers' requirements:

- **An authoring service**: one repository per project, a nested document tree
  with Markdown, frontmatter, locales and asset records; already exports
  publications with native Git in a container.
- **A team posting app**: one repository per post, so different posts can have
  different editors; runs in a Worker with no container.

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
lower default budget (`DEFAULT_PUSH_BUDGET`) that leaves room for pack and
tree overhead.

## Transport decision

**Decision: ship a dependency-free smart HTTP receive-pack client in the default
entry, and a native `git` CLI transport in `./node`.** Both implement the same
`GitTransport` interface and must produce identical commit ids from the same
inputs.

Why:

1. The binding has no write API, so a Worker that wants to push must speak the
   Git protocol itself.
2. A push of saved versions needs only a small part of Git: loose blob, tree and commit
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

Only objects the remote does not have are sent. `prepareCommits` reads the
parent tree through a `RemoteObjectReader` (`createBindingObjectReader(binding)`),
descending only into directories whose ids differ, and omits unchanged blobs and
subtrees. Each later commit of a chain sends only objects the earlier ones did
not. The native transport also fetches the parent shallowly (`--depth=1`) and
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
An unchanged head is a refusal only if the remote answered: it rejected the ref
or returned an HTTP 4xx. After a lost connection it is `uncertain`, because the
push may still land.

**What the tests prove about both transports:**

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
  and lost responses, and a push that lands after its connection was lost.

## Package boundary

| Package provides | Application keeps |
| --- | --- |
| Snapshot, asset manifest and receipt types | Domain models and the tree layout |
| Path validation, collision keys and a deterministic escape helper | Choosing paths for its own entities |
| Canonical JSON and SHA-256 digests | Deciding what a snapshot contains |
| Git object encoding, deterministic commits, packs | Commit author mapping and message text |
| Smart HTTP and native Git transports | Authorization of every user action |
| Repository ensure/info, token issue, presence and delete states | Repository naming (helper optional), namespaces, credentials |
| Preparing commits, pushing them once, proving what landed | Storing the intended commit first, one push at a time, when to try again |
| Reading a committed file back, walking the history | The index of versions, and what a version means |
| Detecting files that changed under a writer | Merging text |
| Capacity and refusal classification | User-facing copy and recovery UI |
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

A change to the names, signatures or semantics below needs a review and a
CHANGELOG entry.

### Snapshot and assets — `src/snapshot.ts`, `src/snapshot-tree.ts`, `src/paths.ts`, `src/canonical.ts`

- `SnapshotManifestV1`, `SnapshotFile`, `AssetManifestV1`, `AssetEntry`.
  An asset entry is `{ id, path, byteLength, sha256, mediaType,
  meta? }`; `meta` carries application fields such as dimensions or an
  `excluded` flag and is serialized canonically.
- `SnapshotByteSource`, `AssetByteSource`: injected readers,
  constructed by the application already bound to the authorized scope. They
  receive the manifest entry, never a raw object key, so deduplicated or
  shared object storage cannot be reached outside that scope. The package
  verifies size and hash on every read.
- `checkPortablePath`, `pathCollisionKey`.
- `portableSegment(name)` and
  `allocatePortablePaths(group: SiblingGroup, previous: PathAssignments): Map<key, CommittedPathAssignment>`.
  **Authoritative model: one call per sibling group**, parents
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
- `canonicalJson`, `canonicalDigest`, `sha256Hex`: an application
  can hash its snapshot before its database batch.
- `snapshotManifestDigest(manifest)`: the value of the `Zas-Snapshot`
  trailer, `canonicalDigest` of a `SnapshotManifestV1` without a cast to
  `JsonValue`. Optional properties are omitted, never set to `undefined`.
- `materializeTree(manifest, source, { budget? })`: returns
  `{ root, objects, entries }`: the root tree id, every blob and tree object
  (deduplicated, children before parents) and every path with its mode and id.
  Paths are checked and claimed under `pathCollisionKey` before any byte is
  read, so traversal, `.git` aliases, case or Unicode aliases and file versus
  directory clashes fail as `invalid-input` without I/O. Each file is read once
  and checked against its manifest size and SHA-256 (`integrity` on mismatch).
  The tree checks only per-file size and entries per folder (`invalid-input`);
  per-push bytes and object counts belong to `prepareCommits`, which sees only
  the objects the remote is missing. Budget overrides may lower the defaults
  but are clamped to `ARTIFACTS_PROVIDER_LIMITS`. The asset manifest is written at
  `.zudo-artifacts/assets.json` by default.
- `normalizeAssetManifest(manifest)`, `encodeAssetManifest(manifest)`:
  validate an asset manifest and sort it by id; encode it as
  canonical JSON plus a trailing newline, the exact bytes stored in Git.
  Asset `meta` must be canonical-JSON encodable (integers only, no floats);
  anything else is `invalid-input`.
- `referencedAssetIds(manifest)`: the sorted asset ids a
  snapshot (or asset manifest) references, so the application can protect them
  (including those of a save in progress) from garbage collection.

### Commits — `src/commit.ts`

- `CommitInputs`, `GitSignature`, `CommitTrailer`. The tree,
  parent, signatures (fixed `+0000` timezone), message and trailers are all
  explicit; nothing reads the wall clock.
- Trailers are application-controlled. Actor attribution, including agent or
  token attribution, is expressed as trailers chosen by the application.
  `Zas-Operation`, `Zas-Snapshot` and `Zas-Changes` are reserved for the
  package.
- Commit and object encoding (`src/git/`) and the incremental SHA-1/SHA-256
  (`src/hash.ts`) are **internal modules, not public exports**, except `gitBlobId`.

### Repositories — `src/repository.ts`

- `ArtifactsBinding`, `ArtifactsRepoHandle`, `RepositoryIdentity`:
  structural types for the binding, so the package needs no Cloudflare type
  dependency.
- `generationRepositoryName(prefix, scopeKey, generation)` (optional).
  Applications may supply their own opaque names instead.
- `ensureRepository`, `issueToken`, `repositoryPresence`,
  `requestRepositoryDeletion` (`src/repository-binding.ts`):
  survive a lost create response by re-reading the name (`ALREADY_EXISTS`
  after a create means an earlier attempt succeeded); tokens default to a
  900-second TTL within the provider's 60 s–1 year range and are returned,
  never stored; deletion is reported as requested, not proven.
- `RemoteObjectReader` and `createBindingObjectReader(binding)`: read-only
  `readHead`, `readCommit`, `readTree` and `readBlob`. The object methods return
  `null` for a missing object. `readHead` returns `null` for an unborn branch
  and throws for a missing repository.

### Transport — `src/transport.ts`

- `GitTransport`, `PushRequest`, `PushOutcome`, `RemoteHeadObservation`,
  `RefUpdate`, `TransportCredential`, `EncodedGitObject`.
- `PushOutcome` is `accepted`, `rejected-stale`, `refused` (with a refusal
  class and proof that Git state did not change) or `uncertain`.
- `updateRefs` moves or deletes a non-branch ref (for example an application's
  "published" pointer) with an expected old value.
- `createSmartHttpTransport(options)`: options
  `fetch`, `timeoutMs` (60 s), `credentialSkewMs`, `now`, `compression`
  (`deflate` or `store`) and `refusalPatterns`. Implements `updateRefs` with
  the same expected-old guard (`atomic` for several refs, `delete-refs` for
  deletions); it refuses to touch `refs/heads/main`.
- `createNativeGitTransport(options)` (`./node`): options
  `gitPath`, `timeoutMs` (120 s), `caFile`, `scratchDir`, `credentialSkewMs`,
  `now` and `refusalPatterns`. It does not implement `updateRefs`.
- `parseRefAdvertisement`.
- `classifyRefusal(evidence, patterns?)` and `DEFAULT_REFUSAL_PATTERNS`
  (`src/refusal.ts`): capacity is decided only from text that
  names the scope (repository or account) **and** a limit being exceeded,
  **and** an unchanged remote head. Cloudflare documents no such text, so the
  default patterns are unverified guesses and can be replaced; anything that
  matches nothing is `other`, which `pushPrepared` reports as `transient`.

### Preparing — `src/prepare.ts`

- `prepareCommits({ repository, base, commits, remote?, budget? })` builds
  commits and writes nothing. `base` is the expected head, `null` for an empty
  repository. Each `CommitRequest` is `{ operationId, content, author,
  committer, message, trailers }`, and each commit builds on the one before.
- `content` is one of:
  - `{ kind: "full", manifest, files }`: the commit holds exactly these files
    plus the asset manifest.
  - `{ kind: "changes", changes, expect, files, assets?, assetManifestPath? }`:
    the parent's files with some written or deleted. Everything else is carried
    over by object id without reading its content. `assets` replaces the asset
    manifest; without it the parent's stays.
- The result is `{ kind: "prepared", prepared }` or
  `{ kind: "changed", operationId, paths }`. `changed` means that a path in
  `expect` no longer has the blob the writer started from (`null` for a file
  that did not exist). `base` may be newer than that writer's version: the
  commit is prepared as long as the expected files are the same there.
- **A path in `changes` that is missing from `expect` is overwritten without a
  question**, even if somebody else changed it meanwhile. List every path the
  writer edited, created or deleted. Leave out only files the application
  generates, such as an index, and build those again from the current head each
  time. `expect` compares contents, so a changed file mode alone isn't noticed.
- `gitBlobId(bytes)` gives the id for `expect`.
- `prepared` is `{ repository, base, head, commits, objects }`, exactly one
  push. `commits` lists `{ operationId, commit, tree, parent }` and is shorter
  than the request when the rest does not fit (`maxCommitsPerBatch`,
  `maxObjectsPerPush`, `maxPackBytes`, clamped to the provider limits with
  64 KiB left for the request's command lines). Prepare the rest on `head` once
  this push is committed. A single commit that can never fit is `invalid-input`
  (`commit-over-push-budget`).
- Deletions apply before writes, so a file can become a directory or change the
  case of its name. A written path that collides with a carried-over one under
  `pathCollisionKey` is `invalid-input`.
- Errors are `ArtifactsStoreError`: `invalid-input`, `integrity` (bytes that
  differ from their record) or `transient` (the remote could not be read).
- Commits carry the application's trailers, then `Zas-Operation:
  <operationId>`, then `Zas-Snapshot: <manifest digest>` for full contents or
  `Zas-Changes: <change set digest>` for changes.
- `readHead(remote, repository)` reads the head for the next `base`.

### Pushing — `src/push.ts`

- `pushPrepared(prepared, { transport, credential, remote, signal? })` sends one
  push and returns:

  | Result | Meaning |
  | --- | --- |
  | `committed` | The commits are on the branch. `receipt.recovered` is true when an earlier attempt had put them there |
  | `refused` | Proven: **this attempt** changed nothing. `errorClass` is `transient`, `credential-expired`, `repository-capacity` or `account-capacity` |
  | `diverged` | The branch moved to a commit that does not contain these. They can never land any more |
  | `unknown` | They may have landed |

- `checkPrepared({ repository, base, head }, { remote })` reads the remote and
  returns `committed`, `absent`, `diverged` or `unknown`. It needs only the ids
  stored before the push, not the objects.
- A newer head is followed back through all parents for up to 256 commits. If
  the prepared commits are found, the answer is `committed`. If everything down
  to `base` was read without them, it is `diverged`. A history that doesn't
  contain `base` may come from an old read, so `checkPrepared` answers
  `unknown`; only `pushPrepared`, which gets the head from the push itself,
  answers `diverged`. A walk that ends early is `unknown`.

### Reading back — `src/history.ts`

- `readCommittedFile({ remote, repository, commit, path, sha256 })` returns the
  exact bytes. A missing file, or bytes that match neither the Git id nor the
  recorded checksum, is `integrity`. A failed read is `transient`.
- Every tree read from the remote is checked against its id, here and while
  preparing. An incomplete answer is `integrity`, never a deleted file.
- `walkCommits({ remote, repository, from, until, limit? })` lists commits
  newest first with their message, trailers and signatures, stopping before
  `until`. `complete` is false when `until` was not reached, or when a merge was
  passed, because only the first parent is followed.

### Export — `src/export.ts`, `src/export-zip.ts`

- `ExportProblem`, `ExportLimits`, `AssetAuthorization`.
- `createZipExport(tree, assets, options)`:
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

- `createMemoryGitRemote(options)`: an in-memory smart HTTP
  receive-pack server exposed as a `fetch` that takes a URL or a `Request`
  (also one from another realm). It verifies the pack trailer, every object
  id, connectivity from the new head, the expected old value and
  fast-forward, and it scripts faults: `capacity-repository`,
  `capacity-account`, `drop-response` (applied, response lost),
  `truncate-response`, `move-head`, `server-error`, `refuse-text`. Tokens
  expire on the injected clock. It does not serve upload-pack.
- `createMemoryArtifactsBinding(remote)`: the binding shapes
  above over the memory remote, with a lost-create-response fault.
- `faultInjectingTransport(inner)`: `lose-response`, `throw-after-send`,
  `refuse`, `before-send`.

## Commit contract

A save has three steps. The package does the middle one and gives the
application what it needs for the others.

1. **Prepare.** In its database, the application freezes every input of the
   commit and stores the intended commit id (`prepared.head`) with `base`,
   **before** the first push.
2. **Push.** `pushPrepared` sends it.
3. **Finish.** On `committed`, the application records the version. This step
   must be safe to repeat.

Rules:

- **Preparing again from the same inputs gives the same id.** For a chain, that
  includes the list of commits: store which operations one push contains.
- **Sending the same prepared commits again is always safe.** Every push names
  the expected old head. If an earlier attempt landed, the next one finds the
  intended commit on the branch and counts as `committed`.
- **When a prepared commit may be given up.** `diverged` is always enough,
  because a push that names an old head the branch has left can't land.
  `refused` is enough only when no earlier attempt of the same commits ended as
  `unknown`: that earlier push might still land. `absent` is never enough while
  an attempt may be under way.
- **One prepared push per repository at a time.** The application enforces this,
  for example with a unique row per repository.
- If the head moved after preparing, prepare again on the new head. There is no
  force-push, and history stays linear.
- The package never decides what is saved, who may read it, how often to try
  again, or when work in progress is deleted.

After an interruption, `checkPrepared` answers from the stored ids:

| Check | Next step |
| --- | --- |
| `committed` | Finish |
| `absent` | Prepare again from the frozen inputs and push |
| `diverged` | Nothing was saved. Prepare on the new head, or stop if nobody else should write there |
| `unknown` | Ask again later |

**When the database is older than the repository**, for example after restoring a
backup, `walkCommits` lists the commits the database does not know. Put
everything the application needs to rebuild its rows into the trailers.

### Capacity and destination generations

Repository capacity is exhausted per repository; the application can rotate to
a new destination generation (a new repository) and import its versions there.
Deleting refs or repositories is never assumed to free capacity. Account
capacity stops all saves until the operator acts.

### Repositories written by 0.1

0.2 reads them and continues their history. The file layout, the asset manifest
format and the `Zas-Operation` and `Zas-Snapshot` trailers are the same, so the
same content gives the same tree.

## Assets

Asset bytes stay in private object storage. Git holds only the asset manifest:
stable id, portable path, size, SHA-256, media type and application metadata.
No URL, bearer token or signing secret is ever written to Git.

Applications must keep every asset referenced by a retained version or a
save in progress; the package exposes the referenced ids of a manifest so the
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
   content hash is something else computes SHA-256 when saving, or on first read
   for historic assets, before the entry enters a manifest.
2. **Sticky paths**: see `allocatePortablePaths` above.
3. **Unknown outcomes** send the identical commits again or are checked first;
   both are safe because of the expected old head.
4. **History is linear**: every commit has at most one parent, only
   `refs/heads/main` carries saved versions, and merge commits are not produced or
   supported.
