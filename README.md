<a href="https://zudo-artifacts-store.zudolab.dev/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Takazudo/zudo-artifacts-store/main/doc/public/img/brand/zudo-artifacts-store-08-lockup-white.svg">
    <img src="https://raw.githubusercontent.com/Takazudo/zudo-artifacts-store/main/doc/public/img/brand/zudo-artifacts-store-08-lockup.svg" alt="Artifacts Store documentation" width="420">
  </picture>
</a>

# zudo-artifacts-store

Saved versions as confirmed Git commits, versioned asset manifests and portable
exports for [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/), built
for Cloudflare Workers applications.

[English documentation](https://zudo-artifacts-store.zudolab.dev/) · [日本語ドキュメント](https://zudo-artifacts-store.zudolab.dev/ja/)

Install [from npm](https://www.npmjs.com/package/@takazudo/zudo-artifacts-store) with `npm install @takazudo/zudo-artifacts-store`.

## What it does

An application keeps work in progress in its own database. When a user saves,
the application freezes the content, and this package turns it into one commit
in an Artifacts Git repository and proves that it is there:

- deterministic trees and commits, so trying again gives the same commit id;
- expected-head protection and no force-push;
- a clear answer after a lost response: committed, absent, diverged or unknown;
- single saves and imports of a whole history on the same core;
- changes to single files on top of the current head, with conflict detection;
- reading a saved file back with its checksum;
- distinct repository and account capacity outcomes;
- asset manifests in Git, with the bytes kept in private object storage;
- portable exports that verify every asset byte.

It never decides what is saved, who may read it, or what is kept.

## Entry points

| Import | Runtime | Contents |
| --- | --- | --- |
| `@takazudo/zudo-artifacts-store` | Workers, Node ≥ 22.12, browsers | Preparing, pushing, checking and reading commits, smart HTTP transport, export |
| `@takazudo/zudo-artifacts-store/node` | Node only | Native `git` CLI transport |
| `@takazudo/zudo-artifacts-store/testing` | Workers and Node | In-memory remotes and faults for tests |

## Documentation

- [Architecture and contract](docs/architecture.md)
- [Moving from 0.1](docs/moving-from-0.1.md)
- [Development](docs/development.md)
- [Changelog](CHANGELOG.md)

## License

MIT.
