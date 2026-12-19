# Conformance fixtures

Each case is a JSON file with snapshot files, commit inputs and the expected Git
object ids as produced by real Git (`git hash-object`, `git mktree`,
`git commit-tree`). Every tree materializer and transport must reproduce them
byte for byte. The fixtures are synthetic and contain no application data.

Cases are added with the snapshot and transport work; see
`docs/architecture.md#conformance-fixtures` for the required coverage.
