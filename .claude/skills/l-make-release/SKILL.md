---
name: l-make-release
description: "Plan, rehearse, publish, verify or resume a release of @takazudo/zudo-artifacts-store through protected Linux CI and npm trusted publishing. Use for 'make release', 'l-make-release', 'release the package', 'publish X.Y.Z', release status or a stalled release."
argument-description: "Optional: patch | minor | major | X.Y.Z (no argument: judge patch or minor from the Unreleased notes), status, dry-run, resume, --confirm (stop before publication)"
---

# /l-make-release

Shared by Claude Code (`.claude/skills/l-make-release`) and Codex/agents
(`.codex/skills/l-make-release`, `.agents/skills/l-make-release` are links to this
directory). Read [RELEASE.md](../../../RELEASE.md) in full before the first mutation and
follow it; where this file and RELEASE.md differ, RELEASE.md wins.

## Start and resume

Always begin with `node scripts/release/release.mjs status` (add `--version X.Y.Z`
once the target is known) and continue from its `next` step. Run it again after any
interruption or context compaction. The state lives on GitHub and npm, never in local
notes, so a resumed session repeats no completed step.

## Arguments

- `status`: report status and stop.
- `dry-run`: run RELEASE.md steps up to the verified dry-run for the version already on
  `main`, report the evidence and stop.
- No argument, `patch`, `minor` or `X.Y.Z`: an authorized release. Run every step
  through publication and verification without further prompts.
- `major`, or `### Breaking` notes: ask the owner once for the exact version and pass it
  as `--major-approved`. Do not proceed without it.
- `--confirm`: after the verified dry-run, present version, revision, rehearsal run,
  SHA-256 and file count, and publish only after an explicit yes.
- `resume`: same as starting; `status` says where to continue.

## Agent notes

- Prepare from a clean checkout of current `origin/main`. The release PR uses the
  `release/vX.Y.Z` branch the script creates; merge it with a regular merge once the
  `verify` check is green.
- `dry-run` and `publish` dispatch through `gh api` and wait in the foreground for up to
  an hour; run them in the background in long sessions and never end the turn waiting.
- Never run `npm publish`, `npm login`, `npm dist-tag` or `npm unpublish`, never re-run a
  failed publish job, and never dispatch publish twice for one version. On any failure
  after the publish step started, run `verify` and report its verdict.
- Stop and report on drift (main moved, CI red, registry changed, digest mismatch),
  permission errors or anything RELEASE.md does not cover. Never change repository, npm
  or environment settings.

## Report

Use verdict headings. Include the version, merged revision, release PR, dry-run and
publish run URLs, archive SHA-256 and SHA-512 integrity, the provenance URL, and the
public install result, or the exact step that stopped and why.
