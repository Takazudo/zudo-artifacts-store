import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  available, checkInventory, isFirstRelease, classify, judge, name, nextVersion, parseChangelog, promoteChangelog, provenance, published,
  releasable, repositoryUrl, sha256, sha512Integrity, target, verifyEvidence, verifyRehearsalRun, workflowPath,
} from "../lib.mjs";
import { plan } from "../release.mjs";

const pkg = version => ({
  name, version, private: false, license: "MIT", type: "module", files: ["dist"],
  repository: { type: "git", url: repositoryUrl },
  publishConfig: { access: "public", registry: "https://registry.npmjs.org/" },
  scripts: { build: "tsc" },
  exports: {
    ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
    "./node": { types: "./dist/node.d.ts", import: "./dist/node.js" },
    "./testing": { types: "./dist/testing.d.ts", import: "./dist/testing.js" },
    "./package.json": "./package.json",
  },
});
const SHA = "a".repeat(40);
const log = body => `# Changelog\n\n## Unreleased\n\n${body}\n## 0.1.0 (2026-12-20)\n\n- First.\n`;

test("nextVersion bumps and refuses to go backwards", () => {
  assert.equal(nextVersion("0.1.0", "patch"), "0.1.1");
  assert.equal(nextVersion("0.1.3", "minor"), "0.2.0");
  assert.equal(nextVersion("0.9.9", "major"), "1.0.0");
  assert.equal(nextVersion("0.0.0", "0.1.0"), "0.1.0");
  assert.throws(() => nextVersion("0.2.0", "0.1.9"));
  assert.throws(() => nextVersion("0.2.0", "0.3.0-next.1"));
});

test("judge picks patch or minor and demands a decision for breaking notes", () => {
  assert.equal(judge(parseChangelog(log("### Fixed\n\n- A fix.\n")), "0.1.0").choice, "patch");
  assert.equal(judge(parseChangelog(log("### Fixed\n\n- A fix.\n\n### Added\n\n- New.\n")), "0.1.0").choice, "minor");
  assert.equal(judge(parseChangelog(log("### Breaking\n\n- Gone.\n")), "0.1.0").choice, null);
  assert.throws(() => judge(parseChangelog(log("### Added\n\n")), "0.1.0"), /Unreleased/);
  assert.throws(() => parseChangelog(log("### Misc\n\n- x\n")), /unknown/);
});

test("plan requires explicit approval for breaking and major releases", () => {
  assert.equal(plan("0.1.0", log("### Added\n\n- New.\n")).version, "0.2.0");
  assert.throws(() => plan("0.1.0", log("### Breaking\n\n- Gone.\n")), /explicit/);
  assert.throws(() => plan("0.1.0", log("### Breaking\n\n- Gone.\n"), "minor"), /major-approved 0.2.0/);
  assert.equal(plan("0.1.0", log("### Breaking\n\n- Gone.\n"), "minor", "0.2.0").version, "0.2.0");
  assert.throws(() => plan("1.2.0", log("### Fixed\n\n- x\n"), "major"), /major-approved 2.0.0/);
});

test("promoteChangelog moves Unreleased notes under the version", () => {
  const out = promoteChangelog(log("### Added\n\n- New.\n"), "0.1.0", "0.2.0", "2026-12-21");
  assert.match(out, /## Unreleased\n\n### Added\n\n### Changed\n\n### Deprecated\n\n### Removed\n\n### Fixed\n\n### Security\n\n### Breaking\n\n## 0\.2\.0 \(2026-12-21\)\n\n### Added\n\n- New\.\n\n## 0\.1\.0/);
  assert.throws(() => promoteChangelog(log("### Added\n\n- New.\n"), "0.0.9", "0.2.0", "2026-12-21"), /latest CHANGELOG/);
  const sparse = promoteChangelog(log("### Added\n\n- New.\n\n### Changed\n\nProse only.\n\n### Fixed\n\n- Fix.\n"), "0.1.0", "0.2.0", "2026-12-21");
  assert.match(sparse, /## 0\.2\.0 \(2026-12-21\)\n\n### Added\n\n- New\.\n\n### Fixed\n\n- Fix\.\n\n## 0\.1\.0/);
  assert.ok(parseChangelog(promoteChangelog(log("### Added\n\n- New.\n"), "0.1.0", "0.2.0", "2026-12-21")).empty);
  const first = promoteChangelog("## Unreleased\n\n### Added\n\n- All.\n", "0.0.0", "0.1.0", "2026-12-21");
  assert.match(first, /## 0\.1\.0 \(2026-12-21\)\n\n### Added\n\n- All\./);
});

test("releasable enforces the public manifest contract", () => {
  releasable(pkg("0.1.0"), "0.1.0");
  assert.throws(() => releasable(pkg("0.0.0"), "0.0.0"), /unversioned/);
  assert.throws(() => releasable({ ...pkg("0.1.0"), private: true }, "0.1.0"), /private/);
  assert.throws(() => releasable({ ...pkg("0.1.0"), scripts: { prepare: "x" } }, "0.1.0"), /prepare/);
  const noTypes = pkg("0.1.0");
  noTypes.exports["./node"] = { import: "./dist/node.js" };
  assert.throws(() => releasable(noTypes, "0.1.0"), /types/);
});

test("checkInventory rejects forbidden files and missing export targets", () => {
  const files = ["package/package.json", "package/LICENSE", "package/README.md", ...["index", "node", "testing"].flatMap(f => [`package/dist/${f}.js`, `package/dist/${f}.d.ts`])];
  assert.deepEqual(checkInventory(pkg("0.1.0"), files), []);
  assert.match(checkInventory(pkg("0.1.0"), [...files, "package/.env"]).join(), /forbidden/);
  assert.match(checkInventory(pkg("0.1.0"), files.filter(f => f !== "package/dist/node.d.ts")).join(), /\.\/node \(types\)/);
});

test("target binds repository, main, protection, attempt and publish inputs", () => {
  const base = { repository: "Takazudo/zudo-artifacts-store", ref: "refs/heads/main", head: SHA, sha: SHA, attempt: "1", version: "0.1.0", mode: "dry-run", protectedRef: "true", runId: "9" };
  target(base, pkg("0.1.0"));
  assert.throws(() => target({ ...base, head: "b".repeat(40) }, pkg("0.1.0")), /current main/);
  assert.throws(() => target({ ...base, attempt: "2" }, pkg("0.1.0")), /fresh dispatch/);
  assert.throws(() => target({ ...base, protectedRef: "false" }, pkg("0.1.0")), /protected/);
  assert.throws(() => target({ ...base, mode: "publish" }, pkg("0.1.0")), /dry-run run ID/);
  assert.throws(() => target({ ...base, mode: "publish", rehearsal: "9", digest: "f".repeat(64) }, pkg("0.1.0")), /earlier run/);
  target({ ...base, mode: "publish", rehearsal: "8", digest: "f".repeat(64) }, pkg("0.1.0"));
});

test("verifyRehearsalRun accepts only a successful first-attempt dry-run on the revision", () => {
  const run = { event: "workflow_dispatch", head_branch: "main", head_sha: SHA, path: workflowPath, run_attempt: 1, status: "completed", conclusion: "success", display_title: `Release dry-run 0.1.0 at ${SHA}` };
  verifyRehearsalRun(run, SHA);
  assert.throws(() => verifyRehearsalRun({ ...run, display_title: `Release publish 0.1.0 at ${SHA}` }, SHA));
  assert.throws(() => verifyRehearsalRun({ ...run, run_attempt: 2 }, SHA));
  assert.throws(() => verifyRehearsalRun(run, "b".repeat(40)));
});

test("verifyEvidence binds identity, digest, integrity and inventory", () => {
  const bytes = Buffer.from("archive");
  const files = ["package/LICENSE", "package/package.json"];
  const record = { schema: 1, name, mode: "dry-run", sha: SHA, version: "0.1.0", run: "8", attempt: "1", ci: "7", digest: sha256(bytes), integrity: sha512Integrity(bytes), size: bytes.length, files, checks: [{ id: "install", status: "passed" }] };
  const expected = { mode: "dry-run", sha: SHA, version: "0.1.0", run: "8", attempt: "1", ci: "7", digest: sha256(bytes) };
  verifyEvidence(record, expected, bytes, files);
  assert.throws(() => verifyEvidence(record, { ...expected, run: "9" }, bytes, files), /run/);
  assert.throws(() => verifyEvidence(record, expected, Buffer.from("other"), files), /digest/);
  assert.throws(() => verifyEvidence({ ...record, checks: [{ id: "x", status: "failed" }] }, expected, bytes, files), /did not pass/);
});

test("available ignores only the registration placeholders and requires an increase", () => {
  const packument = versions => ({ name, "dist-tags": { latest: Object.keys(versions).at(-1) }, versions });
  available(packument({ "0.0.0-bootstrap.0": {} }), "0.1.0");
  available(packument({ "0.1.0": {} }), "0.1.1");
  assert.throws(() => available(packument({ "0.1.0": {} }), "0.1.0"), /already exists/);
  assert.throws(() => available(packument({ "0.2.0": {} }), "0.1.5"), /exceed/);
  available(packument({ "0.0.0-stage": {} }), "0.1.0");
  available(null, "0.1.0", { firstRelease: true });
  assert.throws(() => available(null, "0.1.0"), /not its first release/);
  assert.throws(() => available(null, "0.2.0", { firstRelease: false }), /not its first release/);
  for (const nearMiss of ["0.0.0-next.1", "0.0.0-stage.1", "0.0.0-staged", "0.1.0-stage"]) {
    assert.throws(() => available(packument({ [nearMiss]: {} }), "0.1.0"), undefined, nearMiss);
  }
  available(packument({ "0.0.0-bootstrap": {} }), "0.1.0");
});

test("isFirstRelease is true only for the single released CHANGELOG version", () => {
  const one = "## Unreleased\n\n## 0.1.0 (2026-12-19)\n\n### Added\n\n- All.\n";
  assert.equal(isFirstRelease(one, "0.1.0"), true);
  assert.equal(isFirstRelease(one, "0.1.1"), false);
  assert.equal(isFirstRelease("## Unreleased\n\n## 0.2.0 (x)\n\n- b\n\n## 0.1.0 (x)\n\n- a\n", "0.2.0"), false);
  assert.equal(isFirstRelease("## Unreleased\n\n### Added\n\n- a\n", "0.1.0"), false);
});

test("classify and published read the registry without proposing a resubmission", () => {
  const bytes = Buffer.from("archive");
  const url = "https://registry.npmjs.org/-/npm/v1/attestations/x";
  const version = { name, version: "0.1.0", dist: { integrity: sha512Integrity(bytes), attestations: { url, provenance: { predicateType: "https://slsa.dev/provenance/v1" } } } };
  const doc = { name, "dist-tags": { latest: "0.1.0" }, versions: { "0.1.0": version } };
  assert.equal(classify(null, "0.1.0", bytes).state, "absent");
  assert.equal(classify(doc, "0.1.0", bytes).state, "published");
  assert.equal(classify(doc, "0.1.0", Buffer.from("x")).state, "foreign");
  assert.equal(classify({ ...doc, "dist-tags": { latest: "0.0.0-bootstrap.0" } }, "0.1.0", bytes).state, "present-not-latest");
  assert.equal(published(doc, "0.1.0", bytes), url);
});

test("provenance checks subject, workflow, ref and commit", () => {
  const bytes = Buffer.from("archive");
  const statement = {
    predicateType: "https://slsa.dev/provenance/v1",
    subject: [{ digest: { sha512: createHash("sha512").update(bytes).digest("hex") } }],
    predicate: { buildDefinition: {
      externalParameters: { workflow: { repository: "https://github.com/Takazudo/zudo-artifacts-store", ref: "refs/heads/main", path: workflowPath } },
      resolvedDependencies: [{ digest: { gitCommit: SHA } }],
    } },
  };
  const proof = s => ({ attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(s)).toString("base64") } } }] });
  provenance(proof(statement), bytes, SHA);
  assert.throws(() => provenance(proof(statement), bytes, "b".repeat(40)));
  assert.throws(() => provenance(proof(statement), Buffer.from("x"), SHA));
});
