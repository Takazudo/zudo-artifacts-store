---
name: l-zudo-bump
description: Plan or explicitly apply reviewed first-party dependency updates.
disable-model-invocation: true
---

Run `node scripts/agent-workflows/resolve-bumps.mjs --json` at root.
Forward all (default), exact scoped names, --dry-run and --json. In a
composite use its existing plan instead. Never install, copy, save plans,
edit pins or commit in dry-run. Stop on incomplete inventory or lookups.

Review each root and separate peer compatibility, overrides, catalogs,
aliases and templates. Inspect ZUDO_DEPS_PINS.md if present, generated
resources and vendored code even with zero proposals. Compare published
notes and package diffs for user impact. Resolve stale tags, graduation and
incompatible changes with the owner. Keep exact, caret and tilde intent.

Only after explicit approval save the reviewed JSON outside the tree and
repeat with the same filters and --apply FILE. Adapt consumers, coordinated
pins and derived files, install with pinned pnpm in each affected root,
review lock changes and repeat frozen installs. Run AGENTS.md checks there
including doc/AGENTS.md as applicable. Report before/after versions, reasons,
checks and unresolved work. No release.
