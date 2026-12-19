// Runs inside a fresh consumer project. Add runtime fixtures here as the public API settles;
// each one must exit non-zero on failure and print a one-line summary.
import assert from "node:assert/strict";

const root = await import("@takazudo/zudo-artifacts-store");
const node = await import("@takazudo/zudo-artifacts-store/node");
const testing = await import("@takazudo/zudo-artifacts-store/testing");
for (const [label, mod] of Object.entries({ root, node, testing })) {
  assert.ok(Object.keys(mod).length > 0, `${label} entry exports nothing`);
}
console.log("exports-load", Object.keys(root).length, Object.keys(node).length, Object.keys(testing).length);
