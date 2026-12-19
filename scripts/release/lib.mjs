// Shared release gates. Pure functions here are unit-tested in scripts/release/test/.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export const repo = "Takazudo/zudo-artifacts-store";
export const name = "@takazudo/zudo-artifacts-store";
export const registry = "https://registry.npmjs.org";
export const workflowFile = "publish-zudo-artifacts-store.yml";
export const workflowPath = `.github/workflows/${workflowFile}`;
export const ciWorkflowFile = "ci.yml";
export const repositoryUrl = `git+https://github.com/${repo}.git`;
export const archiveName = "package.tgz";
export const evidenceName = "evidence.json";
export const exportsExpected = [".", "./node", "./testing"];
// Registration placeholders: our README-only bootstrap and npm's own staged-publishing
// reservation. Neither is a release, and neither counts as a prior stable version.
export const bootstrapPattern = /^0\.0\.0-(bootstrap(\.\d+)?|stage)$/;

const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;

export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
export const sha512Integrity = bytes => "sha512-" + createHash("sha512").update(bytes).digest("base64");

export function stable(version) {
  assert.equal(typeof version, "string", "version must be a string");
  assert.match(version, STABLE, `not a stable X.Y.Z version: ${version}`);
  const parts = version.split(".").map(Number);
  assert.ok(parts.every(Number.isSafeInteger), "version component too large");
  return parts;
}

export function compare(a, b) {
  const x = stable(a);
  const y = stable(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

export function isMajor(base, version) {
  const [a] = stable(base);
  const [b] = stable(version);
  return b > a;
}

export function nextVersion(base, choice) {
  stable(base);
  const index = ["major", "minor", "patch"].indexOf(choice);
  const version = index < 0 ? choice : stable(base).map((n, i) => (i < index ? n : i === index ? n + 1 : 0)).join(".");
  stable(version);
  assert.equal(compare(version, base), 1, `version must increase from ${base}`);
  return version;
}

const SUBSECTIONS = ["Breaking", "Added", "Changed", "Deprecated", "Removed", "Fixed", "Security"];
const SKELETON = ["Added", "Changed", "Deprecated", "Removed", "Fixed", "Security", "Breaking"];
const BULLET = /^\s*[-*] \S/;

export function parseChangelog(text) {
  const sections = text.split(/^## /m);
  const head = sections[1]?.split("\n")[0].trim();
  assert.equal(head, "Unreleased", "CHANGELOG.md must start its sections with '## Unreleased'");
  const body = sections[1].slice("Unreleased".length);
  const kinds = new Map();
  for (const part of body.split(/^### /m).slice(1)) {
    const kind = part.split("\n")[0].trim();
    assert.ok(SUBSECTIONS.includes(kind), `unknown Unreleased subsection: ${kind}`);
    const items = part.split("\n").slice(1).filter(line => BULLET.test(line));
    if (items.length) kinds.set(kind, items.length);
  }
  const versions = sections.slice(2).map(section => section.split(/\s/)[0]);
  return { kinds, versions, empty: kinds.size === 0 };
}

// With no explicit choice: Breaking needs an explicit decision; Added/Changed/Deprecated/Removed
// is minor; Fixed/Security only is patch. Before 1.0.0 a breaking change is still a minor bump,
// but it must be chosen explicitly so nobody ships a break by accident.
export function judge(changelog, base) {
  assert.ok(!changelog.empty, "write reviewed '## Unreleased' notes before releasing");
  if (changelog.kinds.has("Breaking")) {
    const major = stable(base)[0] >= 1 ? "major" : "minor";
    return { choice: null, reason: `Breaking notes present: an explicit ${major} decision is required` };
  }
  for (const kind of ["Added", "Changed", "Deprecated", "Removed"]) {
    if (changelog.kinds.has(kind)) return { choice: "minor", reason: `${kind} notes present` };
  }
  return { choice: "patch", reason: "only Fixed/Security notes" };
}

export function promoteChangelog(text, base, version, date) {
  const parsed = parseChangelog(text);
  assert.ok(!parsed.empty, "write reviewed '## Unreleased' notes before releasing");
  assert.ok(!parsed.versions.includes(version), `CHANGELOG.md already has ${version}`);
  if (parsed.versions.length) assert.equal(parsed.versions[0], base, "latest CHANGELOG version is not the package version");
  const sections = text.split(/^## /m);
  // Subsections without bullets (the same test parseChangelog uses) stay out of the released
  // notes; Unreleased gets a fresh empty skeleton for the next contributor.
  const body = sections[1].slice("Unreleased".length).trim().split(/^(?=### )/m)
    .filter(part => !part.startsWith("### ") || part.split("\n").slice(1).some(line => BULLET.test(line)))
    .map(part => part.trim()).join("\n\n");
  const skeleton = SKELETON.map(kind => `### ${kind}\n\n`).join("");
  sections[1] = `Unreleased\n\n${skeleton}## ${version} (${date})\n\n${body}\n\n`;
  return sections.join("## ").trimEnd() + "\n";
}

export function releasable(pkg, version) {
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, version);
  stable(version);
  assert.notEqual(version, "0.0.0", "unversioned package");
  assert.equal(pkg.private, false, "an explicit \"private\": false is required");
  assert.equal(pkg.license, "MIT");
  assert.equal(pkg.repository?.url, repositoryUrl);
  assert.equal(pkg.publishConfig?.access, "public");
  assert.equal(pkg.publishConfig?.registry?.replace(/\/$/, ""), registry);
  assert.equal(pkg.type, "module");
  assert.ok(Array.isArray(pkg.files) && pkg.files.length, "a \"files\" allowlist is required");
  for (const hook of ["preinstall", "install", "postinstall", "prepare", "prepack", "postpack", "prepublish", "prepublishOnly", "publish", "postpublish"]) {
    assert.ok(!pkg.scripts?.[hook], `lifecycle script "${hook}" is not allowed`);
  }
  assert.deepEqual(Object.keys(pkg.exports ?? {}).filter(key => key !== "./package.json").sort(), [...exportsExpected].sort(), "unexpected export map");
  for (const key of exportsExpected) assert.ok(conditionTargets(pkg.exports[key]).types, `export ${key} lacks a types condition`);
}

// Flattens one export entry into { condition: target } for the first matching leaf of each condition.
export function conditionTargets(entry, out = {}) {
  if (typeof entry === "string") {
    out.default ??= entry;
  } else if (entry && typeof entry === "object") {
    for (const [condition, value] of Object.entries(entry)) {
      if (typeof value === "string") out[condition] ??= value;
      else conditionTargets(value, out);
    }
  }
  return out;
}

const FORBIDDEN = [/(^|\/)\.env/, /(^|\/)\.npmrc$/, /(^|\/)node_modules\//, /(^|\/)\.git\//, /\.tgz$/, /(^|\/)__tests__\//, /\.test\.[cm]?[jt]sx?$/, /(^|\/)\.dev\.vars/];

export function checkInventory(pkg, files) {
  const errors = [];
  if (new Set(files).size !== files.length) errors.push("duplicate archive entries");
  for (const file of files) {
    if (!file.startsWith("package/")) errors.push(`entry outside package/: ${file}`);
    if (file.includes("..") || file.includes("\\")) errors.push(`unsafe entry: ${file}`);
    if (FORBIDDEN.some(pattern => pattern.test(file))) errors.push(`forbidden entry: ${file}`);
  }
  for (const required of ["package/package.json", "package/LICENSE", "package/README.md"]) {
    if (!files.includes(required)) errors.push(`missing ${required}`);
  }
  for (const key of exportsExpected) {
    for (const [condition, target] of Object.entries(conditionTargets(pkg.exports?.[key]))) {
      const path = "package/" + target.replace(/^\.\//, "");
      if (!files.includes(path)) errors.push(`export ${key} (${condition}) target missing: ${target}`);
    }
  }
  return errors;
}

export function target({ repository, ref, head, sha, attempt, version, mode, protectedRef, rehearsal, digest, runId }, source) {
  assert.equal(repository, repo, "wrong repository");
  assert.equal(ref, "refs/heads/main", "dispatch on main only");
  assert.equal(protectedRef, "true", "main must be a protected branch");
  assert.match(sha, SHA, "revision must be a full SHA");
  assert.equal(head, sha, "revision is not the current main");
  assert.equal(attempt, "1", "start a fresh dispatch instead of re-running a job");
  assert.ok(["dry-run", "publish"].includes(mode), "mode is dry-run or publish");
  releasable(source, version);
  if (mode === "publish") {
    assert.match(rehearsal ?? "", /^[1-9]\d*$/, "publish requires the successful dry-run run ID");
    assert.notEqual(rehearsal, runId, "the rehearsal must be an earlier run");
    assert.match(digest ?? "", SHA256, "publish requires the rehearsed archive SHA-256");
  }
}

export function verifyRehearsalRun(run, sha) {
  assert.equal(run.event, "workflow_dispatch");
  assert.equal(run.head_branch, "main");
  assert.equal(run.head_sha, sha, "rehearsal ran on another revision");
  assert.equal(run.path, workflowPath);
  assert.equal(run.run_attempt, 1, "rehearsal must be a first attempt");
  assert.equal(run.status, "completed");
  assert.equal(run.conclusion, "success", "rehearsal did not succeed");
  assert.ok(/^Release dry-run /.test(run.display_title), "rehearsal is not a dry-run");
}

export function verifyEvidence(record, expected, bytes, inventory) {
  assert.equal(record.name, name);
  assert.equal(record.schema, 1);
  for (const key of ["mode", "sha", "version", "run", "attempt", "ci"]) {
    assert.ok(expected[key] && record[key] === expected[key], `missing or stale ${key}`);
  }
  assert.match(expected.digest, SHA256);
  assert.equal(record.digest, expected.digest, "archive digest differs from the approved digest");
  assert.equal(sha256(bytes), expected.digest, "archive bytes differ from the approved digest");
  assert.equal(record.integrity, sha512Integrity(bytes));
  assert.equal(record.size, bytes.length);
  assert.ok(inventory.length && new Set(inventory).size === inventory.length, "duplicate or empty inventory");
  assert.deepEqual(record.files, inventory);
  assert.ok(Array.isArray(record.checks) && record.checks.length, "no consumer checks recorded");
  for (const check of record.checks) assert.equal(check.status, "passed", `consumer check ${check.id} did not pass`);
}

// Prior public versions, ignoring only the registration placeholders.
export function priorVersions(packument) {
  if (!packument) return [];
  assert.equal(packument.name, name);
  return Object.keys(packument.versions ?? {}).filter(version => !bootstrapPattern.test(version));
}

// True when CHANGELOG.md records exactly one released version and it is this one.
export function isFirstRelease(changelogText, version) {
  const { versions } = parseChangelog(changelogText);
  return versions.length === 1 && versions[0] === version;
}

export function available(packument, version, { firstRelease = false } = {}) {
  stable(version);
  // A package whose placeholder is staged but unpublished has no public document (404). That is
  // acceptable only for the first release; later, a 404 could hide versions above this one.
  if (!packument) {
    assert.ok(firstRelease, "the registry has no document for this package, but this is not its first release");
    return;
  }
  assert.equal(packument.name, name);
  assert.ok(!Object.hasOwn(packument.versions ?? {}, version), `${version} already exists on npm`);
  for (const prior of priorVersions(packument)) {
    assert.ok(STABLE.test(prior) && compare(version, prior) === 1, `${version} must exceed every public version (found ${prior})`);
  }
}

export function verifyPackage(pkg, version, bytes) {
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, version);
  assert.equal(pkg.dist?.integrity, sha512Integrity(bytes), "registry integrity differs from the rehearsed archive");
}

export function published(packument, version, bytes) {
  assert.equal(packument.name, name);
  assert.equal(packument["dist-tags"]?.latest, version, "latest does not point at the release");
  const pkg = packument.versions[version];
  verifyPackage(pkg, version, bytes);
  const attestations = pkg.dist.attestations;
  assert.equal(attestations?.provenance?.predicateType, "https://slsa.dev/provenance/v1", "no SLSA provenance");
  assert.ok(attestations.url.startsWith(registry + "/-/npm/v1/attestations/"));
  return attestations.url;
}

export function provenance(data, bytes, revision) {
  const [entry, ...extra] = data.attestations.filter(item => item.predicateType === "https://slsa.dev/provenance/v1");
  assert.ok(entry && !extra.length, "expected exactly one SLSA provenance attestation");
  const statement = JSON.parse(Buffer.from(entry.bundle.dsseEnvelope.payload, "base64"));
  assert.equal(statement.predicateType, entry.predicateType);
  assert.equal(statement.subject.length, 1);
  assert.equal(statement.subject[0].digest.sha512, createHash("sha512").update(bytes).digest("hex"));
  const build = statement.predicate.buildDefinition;
  assert.deepEqual(build.externalParameters.workflow, {
    repository: "https://github.com/" + repo,
    ref: "refs/heads/main",
    path: workflowPath,
  });
  assert.equal(build.resolvedDependencies[0].digest.gitCommit, revision);
}

// Classifies the registry against one intended release without ever proposing a resubmission.
export function classify(packument, version, bytes) {
  if (!packument || !Object.hasOwn(packument.versions ?? {}, version)) return { state: "absent" };
  try {
    verifyPackage(packument.versions[version], version, bytes);
  } catch {
    return { state: "foreign", detail: "the version exists with different bytes" };
  }
  if (packument["dist-tags"]?.latest !== version) return { state: "present-not-latest", latest: packument["dist-tags"]?.latest };
  if (!packument.versions[version].dist.attestations?.provenance) return { state: "present-no-provenance" };
  return { state: "published" };
}

export async function registryJSON(url = `${registry}/${name.replace("/", "%2f")}`, { allowMissing = false } = {}) {
  assert.equal(new URL(url).origin, registry);
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15000), headers: { "cache-control": "no-cache", accept: "application/json" } });
  if (response.status === 404 && allowMissing) return null;
  if (response.status !== 200) throw Object.assign(new Error("registry HTTP " + response.status), { status: response.status });
  return response.json();
}
