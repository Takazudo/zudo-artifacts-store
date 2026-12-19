#!/usr/bin/env node
// Workflow gates for publish-zudo-artifacts-store.yml. Every subcommand is read-only and fails
// closed. Usage: node scripts/release/gate.mjs <target|rehearsal|approved|submission|registry-after>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  archiveName, available, ciWorkflowFile, classify, evidenceName, isFirstRelease, provenance, published, registryJSON, releasable,
  repo, sha256, target, verifyEvidence, verifyRehearsalRun,
} from "./lib.mjs";
import { archiveFiles, archiveManifest } from "./pack.mjs";

const env = process.env;
const ghJSON = path => JSON.parse(execFileSync("gh", ["api", "--hostname", "github.com", path], { encoding: "utf8" }));
const output = (key, value) => env.GITHUB_OUTPUT && writeFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`, { flag: "a" });
const mainHead = () => ghJSON(`repos/${repo}/commits/main`).sha;

function checkTarget() {
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(env.GITHUB_SHA, env.REVISION, "the dispatch ref moved away from the requested revision");
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), env.REVISION);
  target({
    repository: env.GITHUB_REPOSITORY, ref: env.GITHUB_REF, head: mainHead(), sha: env.REVISION,
    attempt: env.GITHUB_RUN_ATTEMPT, version: env.VERSION, mode: env.MODE, protectedRef: env.GITHUB_REF_PROTECTED,
    rehearsal: env.REHEARSAL, digest: env.APPROVED, runId: env.GITHUB_RUN_ID,
  }, JSON.parse(readFileSync("package.json", "utf8")));
}

function successfulCI(sha) {
  const runs = [];
  for (let page = 1; ; page++) {
    const batch = ghJSON(`repos/${repo}/actions/workflows/${ciWorkflowFile}/runs?event=push&branch=main&head_sha=${sha}&per_page=100&page=${page}`).workflow_runs;
    runs.push(...batch);
    if (batch.length < 100) break;
  }
  const run = runs.find(r => r.head_sha === sha && r.status === "completed" && r.conclusion === "success");
  assert.ok(run, `no successful CI push run on main for ${sha}`);
  return String(run.id);
}

async function registryBefore() {
  const packument = await registryJSON(undefined, { allowMissing: true });
  available(packument, env.VERSION, { firstRelease: isFirstRelease(readFileSync("CHANGELOG.md", "utf8"), env.VERSION) });
  return packument ? packument["dist-tags"]?.latest : "no public versions (first release)";
}

function readCandidate(dir) {
  const evidenceBytes = readFileSync(join(dir, evidenceName));
  const record = JSON.parse(evidenceBytes);
  const tarball = join(dir, archiveName);
  return { record, evidenceBytes, tarball, bytes: readFileSync(tarball), files: archiveFiles(tarball) };
}

const commands = {
  async target() {
    checkTarget();
    const ci = successfulCI(env.REVISION);
    const latest = await registryBefore();
    output("ci", ci);
    console.log(`target ok: ${env.MODE} ${env.VERSION} at ${env.REVISION}; CI run ${ci}; registry latest ${latest}`);
  },
  rehearsal() {
    verifyRehearsalRun(ghJSON(`repos/${repo}/actions/runs/${env.REHEARSAL}`), env.REVISION);
    console.log(`rehearsal run ${env.REHEARSAL} is a successful first-attempt dry-run on ${env.REVISION}`);
  },
  approved() {
    const { record, bytes, files } = readCandidate(env.APPROVED_DIR);
    verifyEvidence(record, {
      mode: "dry-run", sha: env.REVISION, version: env.VERSION, run: env.REHEARSAL, attempt: "1", ci: env.CI_RUN, digest: env.APPROVED,
    }, bytes, files);
    console.log(`approved rehearsal evidence matches ${env.APPROVED}`);
  },
  async submission() {
    assert.equal(env.MODE, "publish");
    checkTarget();
    assert.deepEqual(readdirSync(env.CANDIDATE_DIR).sort(), ["consumer-report.json", evidenceName, archiveName, "pack-report.json"].sort());
    const { record, evidenceBytes, bytes, files, tarball } = readCandidate(env.CANDIDATE_DIR);
    assert.equal(sha256(evidenceBytes), env.EVIDENCE_HASH, "evidence changed after preparation");
    verifyEvidence(record, {
      mode: "publish", sha: env.REVISION, version: env.VERSION, run: env.GITHUB_RUN_ID, attempt: "1", ci: env.CI_RUN, digest: env.APPROVED,
    }, bytes, files);
    releasable(archiveManifest(tarball), env.VERSION);
    assert.equal(execFileSync("tar", ["-xOzf", tarball, "package/LICENSE"], { encoding: "utf8" }), readFileSync("LICENSE", "utf8"));
    await registryBefore();
    console.log(`submission ok: publishing ${archiveName} sha256 ${env.APPROVED}`);
  },
  async "registry-after"() {
    const bytes = readFileSync(join(env.CANDIDATE_DIR, archiveName));
    assert.equal(sha256(bytes), env.APPROVED);
    // Only GETs are repeated. Bad bytes, foreign provenance or another latest stop immediately.
    for (let attempt = 1; ; attempt++) {
      let pending;
      try {
        const packument = await registryJSON(undefined, { allowMissing: true });
        const state = classify(packument, env.VERSION, bytes);
        assert.notEqual(state.state, "foreign", "the version exists with different bytes");
        if (state.state === "published") {
          const url = published(packument, env.VERSION, bytes);
          const proof = await registryJSON(url);
          provenance(proof, bytes, env.REVISION);
          output("verdict", "published");
          console.log(`registry: ${env.VERSION} is latest with matching sha512 integrity and SLSA provenance (${url})`);
          return;
        }
        pending = state.state + (state.latest ? ` (latest ${state.latest})` : "");
      } catch (error) {
        if (![404, 429, 500, 502, 503, 504].includes(error.status) && error.name !== "TimeoutError") throw error;
        pending = error.message;
      }
      if (attempt === Number(env.READBACK_ATTEMPTS || 21)) {
        output("verdict", "unconfirmed");
        throw new Error(`registry readback incomplete: ${pending}. Reconcile read-only; never republish.`);
      }
      console.log(`registry read ${attempt}: ${pending}; retrying GET in 15s`);
      await sleep(15000);
    }
  },
};

const command = commands[process.argv[2]];
assert.ok(command, `unknown gate ${process.argv[2]}`);
await command();
