# Development

## Toolchain

| Tool | Pin | Where |
| --- | --- | --- |
| Node.js | 26.15.1 for development and CI | `.node-version`, `mise.toml` |
| pnpm | 12.30.1 (corepack, with integrity) | `packageManager` in `package.json`, `mise.toml` |
| TypeScript | 7.1.2 | `devDependencies` |
| Vitest | 5.1.2 | `devDependencies` |
| mdx-formatter | 2.0.0 | `devDependencies` |

Consumers need Node ≥ 22.12 or a current Workers runtime (`engines.node`).
Dependencies are exact versions and installs use the frozen lockfile:

```sh
mise install   # or use Node from .node-version and run corepack enable
pnpm install --frozen-lockfile
```

## Scripts

The first five scripts are the interface CI and the release workflow rely on. Do
not rename them or add lifecycle scripts. CI also runs `pnpm format:md:check`.

| Script | What it does |
| --- | --- |
| `pnpm build` | Deletes `dist/` and compiles `src/` to ESM plus declarations |
| `pnpm typecheck` | Type-checks sources, tests and config without emitting |
| `pnpm test` | Unit tests in `test/unit` |
| `pnpm test:boundary` | Builds, then checks the exports map, the import graph of each entry and a runtime import |
| `pnpm pack:check` | Builds, then checks the `npm pack` file list against an allowlist |
| `pnpm format:md` | Formats Markdown and MDX with `@takazudo/mdx-formatter` |
| `pnpm format:md:check` | Fails when Markdown or MDX is not formatted |

## Testing tiers

1. **Unit** (`test/unit`): pure functions, preparing and pushing against the
   in-memory remote, and a repository written by the published 0.1.1. No network.
2. **Boundary** (`test/boundary`): the built package as a consumer sees it.
3. **Git conformance** (`test/unit/git/`, `test/unit/conformance-*.test.ts`):
   both transports push to the real `git http-backend` on a loopback port
   (`test/support/git.ts`), then real `git clone` and `git fsck --strict`
   check the result. Covers chains, incremental pushes, Unicode paths,
   executable bits, stale heads, rejected and expired credentials, lost
   responses, capacity text from a `pre-receive` hook, about 30,000 objects and
   a pack of about 54 MiB. Needs Git ≥ 2.32 and no credentials. Commands that
   talk to the in-process HTTP server must use `gitAsync`, because a
   synchronous child process blocks the event loop that serves it.
4. **Consumers on the built output** (`test/boundary/`):
   - `worker-fixture.test.ts` runs `test/fixtures/worker/worker.mjs` in
     `wrangler dev` with the **local Artifacts simulator** (no `remote`, no
     account, loopback only), commits through the Worker transport, loses a
     response and recovers it, reads files back, then clones and fscks with real Git.
   - `node-fixture.test.ts` runs `test/fixtures/node/consumer.mjs` in plain
     Node and checks that the native and Worker transports produce identical
     commit ids.

   `wrangler` is a dev dependency for this tier only. Its `esbuild` and
   `workerd` install scripts are denied in `pnpm-workspace.yaml`; the fixture
   works without them.
5. **Fresh consumers** (release workflow): install the packed archive into an
   empty Node project and an empty Worker project.

Ordinary CI never contacts live Cloudflare resources or uses credentials.
