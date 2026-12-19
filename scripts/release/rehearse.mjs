#!/usr/bin/env node
// Usage: node scripts/release/rehearse.mjs --out <new-dir>
// Packs the built checkout, tests the archive in fresh consumers and writes evidence.json next to
// package.tgz. Runs without credentials. In Actions it also reports the digest as a step output.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { smoke } from "./consumer-smoke.mjs";
import { archiveName, evidenceName, name, sha256, verifyEvidence } from "./lib.mjs";
import { archiveFiles, pack } from "./pack.mjs";

const env = process.env;
for (const key of ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "NPM_TOKEN", "NODE_AUTH_TOKEN"]) {
  assert.ok(!env[key], `credential ${key} must not be present while rehearsing`);
}
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const clean = () => assert.equal(git("status", "--porcelain=v1", "--untracked-files=all"), "", "dirty checkout");
const sha = git("rev-parse", "HEAD");
if (env.GITHUB_ACTIONS) assert.equal(sha, env.GITHUB_SHA);
clean();

const args = process.argv.slice(2);
const out = args[args.indexOf("--out") + 1];
assert.ok(args.includes("--out") && out, "--out <dir> is required");
const version = JSON.parse(readFileSync("package.json", "utf8")).version;
// Ordinary CI packs the unreleased 0.0.0 tree; only the release workflow (MODE set) applies the publish gates.
const { tarball, report } = pack(out, env.MODE ? version : undefined);
assert.deepEqual(report.errors, [], "pack inspection failed");
const consumers = await smoke({ tarball });
const failed = consumers.checks.filter(check => check.status !== "passed");
for (const check of failed) console.error(`FAIL ${check.id}\n  ${check.error}`);
assert.deepEqual(failed, [], "consumer checks failed");

const record = {
  schema: 1,
  name,
  mode: env.MODE || "local",
  sha,
  version,
  run: env.GITHUB_RUN_ID || "local",
  attempt: env.GITHUB_RUN_ATTEMPT || "1",
  ci: env.CI_RUN || "local",
  digest: report.digest,
  integrity: report.integrity,
  size: report.size,
  files: report.files,
  checks: consumers.checks.map(({ id, status }) => ({ id, status })),
  toolchain: {
    node: process.version,
    npm: execFileSync("npm", ["--version"], { encoding: "utf8" }).trim(),
    pnpm: execFileSync("pnpm", ["--version"], { encoding: "utf8" }).trim(),
  },
};
const bytes = readFileSync(join(out, archiveName));
verifyEvidence(record, record, bytes, archiveFiles(join(out, archiveName)));
clean();
const evidence = JSON.stringify(record, null, 2) + "\n";
writeFileSync(join(out, evidenceName), evidence);
writeFileSync(join(out, "consumer-report.json"), JSON.stringify(consumers, null, 2) + "\n");
console.log(evidence);
if (env.GITHUB_OUTPUT) writeFileSync(env.GITHUB_OUTPUT, `digest=${record.digest}\nevidence=${sha256(evidence)}\n`, { flag: "a" });
