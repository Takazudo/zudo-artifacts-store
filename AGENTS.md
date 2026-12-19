# Agent instructions

This repository publishes one public npm package, `@takazudo/zudo-artifacts-store`.
It is **public**: never mention private repositories, private infrastructure,
account identifiers, credentials or confidential application details in code,
fixtures, docs, issues, commit messages or CI output. Describe consumers by role
("an authoring service", "a team posting app"), not by private names.

## Read first

- `docs/architecture.md` is the contract: API surface, the app/library boundary,
  entry points, the transport decision and the delivery state machine. Change it
  in the same PR as any API change.
- `docs/development.md` covers commands, toolchain pins and testing tiers.

## Hard rules

- The default entry (`src/` outside `src/node/`) must run on Cloudflare Workers:
  no `node:` imports, no runtime dependencies, Web APIs only. `test/boundary`
  enforces this on the built output.
- `src/node/` may use `node:` built-ins and the `git` CLI. Nothing outside it may
  import it.
- The package never decides retention, authorization, autosave timing, or which
  application events become checkpoints. Those belong to the application.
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
