---
name: l-release
description: Explicitly plan, rehearse, ship or resume a protected release.
disable-model-invocation: true
---

Read RELEASE.md in full from the repository root before any mutation.
It controls authorization, commands and reporting. Always start with
`node scripts/release/release.mjs status`, including after interruption.
Repeat with `--version X.Y.Z` when known. Follow its next step subject to
the remote round and delivery checks in that manual.

- status only reports. Plan only inspects. dry-run stops at verified
  rehearsal of the version already on main.
- Explicit release without a choice uses reviewed notes. Accept patch,
  minor, major or X.Y.Z. Obtain exact breaking approval as --major-approved.
- resume uses l-release-recover and retains all original constraints.
- --confirm requires the owner's yes after presenting version, revision,
  rehearsal run, SHA-256 and file count. Never infer yes from resume.

Use l-release-audit before edits and again on the final PR. Monitor long
dispatches in the background through completion (up to one hour). Never
publish locally, login to npm, change tags or settings, or retry publication.
Report verdict headings, merged SHA, version, PR and run links, archive
digests, provenance URL and public install result or the precise hold.
