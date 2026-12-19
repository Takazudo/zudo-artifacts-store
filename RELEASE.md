# Releasing @takazudo/zudo-artifacts-store

This file is the canonical release procedure. The `l-make-release` skill
(`.claude/skills/l-make-release`, linked from `.codex/skills` and `.agents/skills`)
follows it, and `scripts/release/release.mjs` performs its deterministic steps.

Publication happens only in `.github/workflows/publish-zudo-artifacts-store.yml`
on protected `main`, through npm trusted publishing (GitHub OIDC). There is no npm
token anywhere, and nobody publishes from a local checkout or a Cloud shell.

## Authority

- An explicit request to release (with or without a version) authorizes the whole
  procedure below: release PR, merge, dry-run, publication and verification. No
  recurring browser or npm approval is needed.
- A request for status, a plan or a dry-run authorizes only that step.
- `--confirm` stops after the verified dry-run and waits for the owner's yes before
  publication.
- A breaking release needs the owner's explicit decision on the exact version, recorded
  as `--major-approved <version>`. This applies to every major bump and, before 1.0.0, to
  any release whose notes contain a `### Breaking` section.
- Never move `latest`, unpublish, deprecate, change npm or repository settings, or
  re-run a publish job. Those belong to the owner.

## Version policy

`CHANGELOG.md` keeps reviewed notes under `## Unreleased` with Keep a Changelog
subsections. With no explicit choice, the release script judges the bump:

| Unreleased notes | Bump |
| --- | --- |
| `Breaking` | explicit decision required (minor before 1.0.0, major after) |
| `Added`, `Changed`, `Deprecated` or `Removed` | minor |
| only `Fixed` or `Security` | patch |

An explicit `patch`, `minor`, `major` or stable `X.Y.Z` overrides the judgment. Only
stable versions are released, and every release must exceed every public version.
The registration placeholders (`0.0.0-bootstrap.N` and npm's own `0.0.0-stage`
reservation, see below) are ignored. A registry 404 for the package is accepted only for its first
release (CHANGELOG.md records exactly that one version); for any later release it fails closed.

## Toolchain

GitHub-hosted `ubuntu-24.04`. Node comes from `.node-version`. pnpm comes from
`packageManager` and is verified against its SHA-512 hash. npm 11.21.3 is pinned by
integrity in `scripts/release/setup-toolchain.sh`. Every Action is pinned by commit SHA.

## Procedure

Start every session, and restart after any interruption, with

```sh
node scripts/release/release.mjs status [--version X.Y.Z]
```

It reads `main`, its CI, open release PRs, earlier release runs and the registry, and
prints the next safe step. `resume --version X.Y.Z` prints the same for a known target.

1. **Plan.** `node scripts/release/release.mjs plan [patch|minor|major|X.Y.Z]` prints
   the base version, the target and the reason. Stop on unreviewed or empty notes.
2. **Prepare.** From a clean checkout at the current `origin/main`, run
   `node scripts/release/release.mjs prepare [choice]`. It creates `release/vX.Y.Z`,
   sets `package.json` `version` and moves the Unreleased notes under `## X.Y.Z (date)`.
   Review the diff, commit `release: X.Y.Z`, push and open a PR to `main`.
3. **Merge.** Wait for the required `verify` check on the PR head and merge under the
   normal branch policy (regular merge). Then wait for the CI push run on the merge
   commit to succeed.
4. **Dry-run.** `node scripts/release/release.mjs dry-run --version X.Y.Z` dispatches
   the release workflow in `dry-run` mode on the exact `main` revision, waits, downloads
   `release-<run>-1` and verifies `evidence.json` (run, attempt, revision, version, CI run,
   inventory, SHA-256, SHA-512 integrity and the consumer checks) against the archive. It
   prints the rehearsal run ID and the archive SHA-256. A dry-run may precede the
   one-time npm setup; publication needs the trusted publisher. The evidence stays in the run's
   artifact for 30 days and in the local evidence directory.
5. **Publish.** `node scripts/release/release.mjs publish --version X.Y.Z --rehearsal <run> --digest <sha256>`
   rechecks the rehearsal and the registry, refuses if an earlier publish attempt reached
   npm, dispatches `publish` once and waits. In the workflow:
   - `prepare` (read-only) rechecks main, CI, registry and the rehearsal, rebuilds,
     retests and requires the rebuilt archive to be byte-identical to the rehearsed one;
   - `publish` (environment `npm-release`, the only job with `id-token: write`) rechecks
     everything and runs `npm publish ./package.tgz --tag latest --access public --provenance`
     once, with no retries and no token. It installs only the pinned npm, not pnpm;
   - `verify` (also after a failed or cancelled publish job) reads the registry back (GET only): version, `latest`, SHA-512 integrity
     and the SLSA provenance subject, workflow, ref and commit, then installs the version
     from the public registry into fresh consumers, compares the installed bytes with the
     archive and runs the consumer checks.
6. **Report.** `node scripts/release/release.mjs verify --version X.Y.Z` prints the
   read-only verdict. Record the version, revision, run IDs, SHA-256, integrity and
   provenance URL in the release tracking issue.

## Consumer checks

`scripts/release/consumer-smoke.mjs` runs on every CI build, every rehearsal and after
publication. In fresh projects outside the workspace it installs the archive (or the
registry version), compares installed files with the archive, imports `.`, `./node` and
`./testing` in Node, checks that the Worker-resolved default entry reaches no Node
built-in and no undeclared dependency, type-checks all three entries under `nodenext`
and `bundler` resolution, and runs `scripts/release/fixtures/*.mjs`. The file allowlist
is checked by `pnpm pack:check` and again by the release gates. A non-required CI job, `engines-floor`, runs the same
consumer imports and fixtures on the `engines.node` floor.

## Ambiguous outcomes

A publish step that errors does not prove that nothing was published, and a missing
registry entry right after a success can be propagation delay.

- Never dispatch publish again, re-run a job, overwrite a version or move `latest` to
  repair a result.
- Run `node scripts/release/release.mjs verify --version X.Y.Z`. It reads the original
  run and the registry only. `published` means done. `absent` means re-check later and
  report to the owner if it stays absent; only the owner can decide that a new publish
  attempt is safe. `foreign`, `present-not-latest` or `present-no-provenance` means stop
  and report.
- A defect in released bytes is fixed forward with a new reviewed version.

## One-time operator setup

Done once by the operator in the browser; not part of any release.

1. Register the package name on npm if npm requires the package to exist before a
   trusted publisher can be added. Use a placeholder version `0.0.0-bootstrap.0` that
   contains only a README, never release code under it, and keep it separate from 0.1.0.
2. npm trusted publisher for `@takazudo/zudo-artifacts-store`: GitHub Actions, owner
   `Takazudo`, repository `zudo-artifacts-store`, workflow
   `publish-zudo-artifacts-store.yml`, environment `npm-release`. In the package
   settings, require two-factor authentication and disallow tokens. Do not add a
   separate dist-tag management permission.
3. GitHub environment `npm-release`: deployment branches limited to `main`, no required
   reviewer, no secrets or variables.
4. Protect `main`: pull request required, required status check `verify` from GitHub
   Actions, branches up to date, no bypass, no force pushes, no deletion.
