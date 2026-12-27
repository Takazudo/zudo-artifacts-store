---
name: l-deps-bump
description: Coordinate dependency maintenance and native advisory review in one pass.
disable-model-invocation: true
---

Run `node scripts/agent-workflows/dependencies.mjs` once with supplied
filters and --dry-run. It inventories once, captures baseline native reports
and includes the local l-zudo-bump plan once. Stop on auth, network or
invalid report errors. Dry-run ends with proposals only, without installs,
copies or writes. Use the first-party review checklist without rerunning it.

For each lock root inspect pnpm outdated --json (npm outdated --json for
npm roots), release notes and published remediation versions. Reconcile
patch/minor candidates, peer ranges and transitive fixes with that same
plan. No unrelated majors, force fixes, blanket overrides, suppressed
advisories or relaxed policy. Preserve scoped exceptions.

After explicit approval apply the combined edits once per root, including
consumer and generated changes. Install once there with its pinned manager
(never npm install in pnpm roots). Verify lock diff and run relevant root
and docs checks. Repeat pnpm audit --json there (npm audit --json for npm).
Compare advisory IDs, severity, affected paths and fixes against baseline.
Report versions, reasons, tests, remaining advisories and blocked fixes
separately. No release.
