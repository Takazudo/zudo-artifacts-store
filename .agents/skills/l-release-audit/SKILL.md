---
name: l-release-audit
description: Read-only coverage review of a proposed release or accepted revision.
---

No edits, dispatches, installs or posts. For the supplied PR or SHA, identify
the last verified npm provenance commit and last successful site deployment
separately. Compare each delivered tree with the candidate using git diff
--name-status and full patches. Include generated files, bot commits and
removed routes. Report unknown baselines as blockers.

For each affected export (default, node, testing), default, compatibility
change or migration, map evidence by path and line to docs/architecture.md,
README, English and Japanese guides, examples, templates, skills and root
CHANGELOG.md. Check consumers and package contents. List gaps, reasons,
suggested fixes and justified omissions. Classify the combined semver impact,
targets to ship or skip and changed paths needing smoke tests. Repeat after
edits and whenever either PR SHA changes. Report only.
