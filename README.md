<a href="https://zudo-artifacts-store.zudolab.dev/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Takazudo/zudo-artifacts-store/main/doc/public/img/brand/zudo-artifacts-store-08-lockup-white.svg">
    <img src="https://raw.githubusercontent.com/Takazudo/zudo-artifacts-store/main/doc/public/img/brand/zudo-artifacts-store-08-lockup.svg" alt="Artifacts Store documentation" width="420">
  </picture>
</a>

# zudo-artifacts-store

Git-backed checkpoint delivery, versioned asset manifests and portable exports
for [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/), built
for Cloudflare Workers applications.

[English documentation](https://zudo-artifacts-store.zudolab.dev/) · [日本語ドキュメント](https://zudo-artifacts-store.zudolab.dev/ja/)

Install [0.1.0 from npm](https://www.npmjs.com/package/@takazudo/zudo-artifacts-store) with `npm install @takazudo/zudo-artifacts-store@0.1.0`.

## What it does

An application keeps editing in its own database. When a user saves an explicit
checkpoint, the application captures an immutable snapshot and a delivery
intent in the same transaction. This package then delivers those intents to
one Artifacts Git repository per aggregate, in order and in the background:

- deterministic trees and commits, so a retried push produces the same commit id;
- expected-head protection and no force-push;
- reconciliation of lost acknowledgements before any retry;
- batching of several checkpoints into one push, with a receipt per commit;
- distinct repository and account capacity outcomes;
- asset manifests in Git, with the bytes kept in private object storage;
- portable exports that verify every asset byte.

It never decides what becomes a checkpoint, who may read it, or what is kept.

## Entry points

| Import | Runtime | Contents |
| --- | --- | --- |
| `@takazudo/zudo-artifacts-store` | Workers, Node ≥ 22.12, browsers | Contracts, snapshot and commit helpers, smart HTTP transport, delivery, events, export |
| `@takazudo/zudo-artifacts-store/node` | Node only | Native `git` CLI transport |
| `@takazudo/zudo-artifacts-store/testing` | Workers and Node | In-memory stores and remotes for tests |

## Documentation

- [Architecture and contract](docs/architecture.md)
- [Development](docs/development.md)
- [Changelog](CHANGELOG.md)

## License

MIT.
