# Development

## Toolchain

| Tool | Pin | Where |
| --- | --- | --- |
| Node.js | 26.15.1 for development and CI | `.node-version` |
| pnpm | 12.30.1 (corepack, with integrity) | `packageManager` in `package.json` |
| TypeScript | 5.9.3 | `devDependencies` |
| Vitest | 4.1.12 | `devDependencies` |

Consumers need Node ≥ 22.12 or a current Workers runtime (`engines.node`).
Dependencies are exact versions and installs use the frozen lockfile:

```sh
corepack enable
pnpm install --frozen-lockfile
```

## Scripts

These five scripts are the interface CI and the release workflow rely on. Do not
rename them or add lifecycle scripts.

| Script | What it does |
| --- | --- |
| `pnpm build` | Deletes `dist/` and compiles `src/` to ESM plus declarations |
| `pnpm typecheck` | Type-checks sources, tests and config without emitting |
| `pnpm test` | Unit tests in `test/unit` |
| `pnpm test:boundary` | Builds, then checks the exports map, the import graph of each entry and a runtime import |
| `pnpm pack:check` | Builds, then checks the `npm pack` file list against an allowlist |

## Testing tiers

1. **Unit** (`test/unit`): pure functions, the state machine and the in-memory
   store. No network.
2. **Boundary** (`test/boundary`): the built package as a consumer sees it.
3. **Git conformance** (planned with the transport work): pushes to a local
   `git http-backend` and checks the result with real `git clone` and
   `git fsck --strict`; needs Git ≥ 2.32 and no credentials.
4. **Artifacts simulator** (planned): a Worker fixture under the Workers Vitest
   integration with the local Artifacts simulator. Never uses `remote = true`.
5. **Fresh consumers** (release workflow): install the packed archive into an
   empty Node project and an empty Worker project.

Ordinary CI never contacts live Cloudflare resources or uses credentials.
