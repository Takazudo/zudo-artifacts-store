# Agent instructions

This repository publishes one public npm package, `@takazudo/zudo-artifacts-store`.
It is **public**: never mention private repositories, private infrastructure,
account identifiers, credentials or confidential application details in code,
fixtures, docs, issues, commit messages or CI output. Describe consumers by role
("an authoring service", "a team posting app"), not by private names.

## Read first

- `docs/architecture.md` is the contract: API surface, the app/library boundary,
  entry points, the transport decision and the commit contract. Change it
  in the same PR as any API change.
- `docs/development.md` covers commands, toolchain pins and testing tiers.

## Hard rules

- The default entry (`src/` outside `src/node/`) must run on Cloudflare Workers:
  no `node:` imports, no runtime dependencies, Web APIs only. `test/boundary`
  enforces this on the built output.
- `src/node/` may use `node:` built-ins and the `git` CLI. Nothing outside it may
  import it.
- The package never decides retention, authorization, autosave timing, or which
  application events become commits. Those belong to the application.
- Never force-push in any transport, never build a commit from anything but the
  captured inputs, and never resend a dispatched push without reconciling it.
- Ordinary tests use no network, credentials or live Cloudflare resources.
- No lifecycle scripts (`prepare`, `prepack`, `postinstall`, …) in `package.json`.
- Tests are `test/unit/**/*.test.ts` and `test/boundary/**/*.test.ts`.
- File names are kebab-case.

## Commands

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test            # unit tests
pnpm test:boundary   # builds, then checks the exports and the import graph
pnpm pack:check      # builds, then checks the npm archive file list
```

Releases follow `RELEASE.md`; do not publish from a local checkout.

## Development and release routing

After cutover, branch ordinary changes from develop and target develop,
including main back-sync. Before develop exists, target main for the migration.
Only reviewed release rounds or authorized production corrections target
main thereafter. Both PR bases run verify, engines-floor and validate.
No label or commit marker waives checks. Only main can deploy or publish.
Follow doc/AGENTS.md inside doc/. Keep these procedures out of public content.

Read the corresponding file directly if discovery is unavailable. Codex and
Grok Build Agents Window use these sources. Apply shared rules once even
when a client loads both guides. Mutations require explicit invocation.

- .agents/skills/l-release/SKILL.md (also l-make-release)
- .agents/skills/l-release-audit/SKILL.md
- .agents/skills/l-release-recover/SKILL.md
- .agents/skills/l-zudo-bump/SKILL.md
- .agents/skills/l-deps-bump/SKILL.md

Run `node scripts/agent-workflows/check.mjs` (use `--write` to regenerate
thin entries) and `node --test scripts/agent-workflows/contract.test.mjs`.
For dependency changes review both independent pnpm roots, their exact
pins and age policy. Only @takazudo/* bypasses the 24-hour minimum.
