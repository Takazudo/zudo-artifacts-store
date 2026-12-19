# Conformance fixtures

Each case is a JSON file with snapshot files, commit inputs and the expected Git
object ids as produced by real Git (`git hash-object`, `git mktree`,
`git commit-tree`). Every tree materializer and transport must reproduce them
byte for byte. The fixtures are synthetic and contain no application data.

A case is `{ name, description, files, assets, expected }`. Each file is
`{ path, mode, utf8 }` or `{ path, mode, base64 }`. `expected` is either
`{ root, blobs }` (the root tree id and the blob id of every path, including
the canonical `.zudo-artifacts/assets.json`) or `{ error }` for input the path
policy must refuse before reading any byte. `test/unit/conformance-tree.test.ts`
runs every case through `materializeTree`.

Commit-level cases (commit ids, renames, deletions, multi-commit chains) are
added with the commit and transport work; see
`docs/architecture.md#conformance-fixtures` for the required coverage.
