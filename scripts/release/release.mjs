#!/usr/bin/env node
// Release entry point for people and agents. RELEASE.md is the procedure; this script does the
// deterministic parts. It never publishes from this machine: publication only happens in the
// publish workflow, through npm OIDC.
//
//   status   [--version V]                 read-only state and the next safe step
//   plan     [patch|minor|major|X.Y.Z] [--major-approved V]
//   prepare  [patch|minor|major|X.Y.Z] [--major-approved V]   bump on a new release/vV branch
//   simulate                               disposable-clone rehearsal of the next bump (CI)
//   dry-run  --version V [--evidence DIR]  dispatch, wait, download and verify a rehearsal
//   publish  --version V --rehearsal ID --digest HEX [--confirm] [--yes]
//   verify   --version V                   read-only registry and run reconciliation
//   resume   --version V                   status, then the exact next command
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  archiveName, available, ciWorkflowFile, classify, evidenceName, isFirstRelease, isMajor, judge, name, nextVersion, parseChangelog,
  priorVersions, promoteChangelog, provenance, published, registryJSON, releasable, repo, sha256, stable, verifyEvidence,
  verifyRehearsalRun, workflowFile,
} from "./lib.mjs";
import { archiveFiles, pack } from "./pack.mjs";

const PUBLISH_STEP = "Publish the exact archive once through npm OIDC";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const gh = (...args) => execFileSync("gh", ["api", "--hostname", "github.com", ...args], { encoding: "utf8", maxBuffer: 256 << 20, stdio: ["ignore", "pipe", "pipe"] });
const ghJSON = (...args) => JSON.parse(gh(...args));
const readJSON = path => JSON.parse(readFileSync(path, "utf8"));

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith("--")) {
      const key = rest[i].slice(2);
      if (["confirm", "yes"].includes(key)) options[key] = true;
      else options[key] = rest[++i];
    } else positional.push(rest[i]);
  }
  return { command, options, positional };
}

// ---- version planning -------------------------------------------------------------------------

export function plan(base, changelogText, choice, majorApproved) {
  const changelog = parseChangelog(changelogText);
  let reason = "explicit";
  if (!choice) {
    const judged = judge(changelog, base);
    assert.ok(judged.choice, `${judged.reason}. Re-run with an explicit choice.`);
    ({ choice, reason } = judged);
  }
  const version = nextVersion(base, choice);
  if (isMajor(base, version) || (changelog.kinds.has("Breaking") && stable(base)[0] === 0)) {
    assert.equal(majorApproved, version, `${version} is a breaking release: record the owner's explicit decision with --major-approved ${version}`);
  }
  assert.ok(!changelog.empty, "write reviewed '## Unreleased' notes before releasing");
  return { base, version, choice, reason };
}

function apply(root, base, version, date) {
  const manifestPath = join(root, "package.json");
  const text = readFileSync(manifestPath, "utf8");
  const marker = `"version": "${base}"`;
  assert.equal(text.split(marker).length, 2, "expected exactly one version field in package.json");
  const next = text.replace(marker, `"version": "${version}"`);
  releasable(JSON.parse(next), version);
  const logPath = join(root, "CHANGELOG.md");
  const log = promoteChangelog(readFileSync(logPath, "utf8"), base, version, date);
  writeFileSync(manifestPath, next);
  writeFileSync(logPath, log);
}

// ---- remote state -----------------------------------------------------------------------------

const today = () => new Date().toISOString().slice(0, 10);
const mainSha = () => ghJSON(`repos/${repo}/commits/main`).sha;
const missing = error => /HTTP 404/.test(String(error.stderr ?? error.message));
function orEmpty(read, fallback) {
  try {
    return read();
  } catch (error) {
    if (missing(error)) return fallback;
    throw error;
  }
}
const mainFile = (path, sha) => Buffer.from(ghJSON(`repos/${repo}/contents/${path}?ref=${sha}`).content, "base64").toString("utf8");
const firstReleaseAt = (sha, version) => ({ firstRelease: isFirstRelease(mainFile("CHANGELOG.md", sha), version) });
const mainManifest = sha => orEmpty(() => JSON.parse(Buffer.from(ghJSON(`repos/${repo}/contents/package.json?ref=${sha}`).content, "base64")), { version: null });

function pages(path, key) {
  const all = [];
  for (let page = 1; ; page++) {
    const body = ghJSON(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    const items = key ? body[key] : body;
    all.push(...items);
    if (items.length < 100) return all;
  }
}

function releaseRuns() {
  return pages(`repos/${repo}/actions/workflows/${workflowFile}/runs?event=workflow_dispatch&branch=main`, "workflow_runs");
}

function runsFor(version, mode) {
  return releaseRuns().filter(run => run.display_title.startsWith(`Release ${mode} ${version} at `));
}

// Same selection as gate.mjs: the first successful push run, else the latest run for reporting.
function ciRun(sha) {
  const runs = orEmpty(() => pages(`repos/${repo}/actions/workflows/${ciWorkflowFile}/runs?event=push&branch=main&head_sha=${sha}`, "workflow_runs"), [])
    .filter(run => run.head_sha === sha);
  return runs.find(run => run.status === "completed" && run.conclusion === "success") ?? runs[0] ?? null;
}

function publishStepState(run) {
  // The jobs endpoint defaults to the latest attempt. Never infer an earlier
  // attempt's outcome from a rerun, missing history or an unfinished job.
  if (run.run_attempt !== 1 || run.status !== "completed") return "unknown";
  const runId = run.id;
  const jobs = pages(`repos/${repo}/actions/runs/${runId}/jobs`, "jobs");
  const matches = jobs.filter(job => job.name === "publish");
  if (matches.length !== 1 || matches[0].status !== "completed") return "unknown";
  const [job] = matches;
  const steps = (job.steps ?? []).filter(step => step.name === PUBLISH_STEP);
  if (!steps.length && job.conclusion === "skipped") return "not-started";
  if (steps.length !== 1 || steps[0].status !== "completed") return "unknown";
  const [step] = steps;
  if (step.conclusion === "skipped") return "not-started";
  return step.conclusion === "success" ? "succeeded" : "failed-after-start";
}

function openReleasePRs() {
  return pages(`repos/${repo}/pulls?state=open&base=main`)
    .filter(pr => pr.head.ref.startsWith("release/"))
    .map(pr => ({ number: pr.number, branch: pr.head.ref, sha: pr.head.sha, url: pr.html_url, draft: pr.draft }));
}

async function downloadEvidence(runId, dir) {
  const artifact = pages(`repos/${repo}/actions/runs/${runId}/artifacts`, "artifacts").find(a => a.name === `release-${runId}-1`);
  assert.ok(artifact && !artifact.expired, `run ${runId} has no unexpired release-${runId}-1 artifact`);
  mkdirSync(dir, { recursive: true });
  assert.deepEqual(readdirSync(dir), [], `evidence directory is not empty: ${dir}`);
  const zip = join(dir, "artifact.zip");
  writeFileSync(zip, execFileSync("gh", ["api", "--hostname", "github.com", `repos/${repo}/actions/artifacts/${artifact.id}/zip`], { maxBuffer: 256 << 20 }));
  const entries = execFileSync("unzip", ["-Z1", zip], { encoding: "utf8" }).trim().split("\n");
  assert.deepEqual([...entries].sort(), ["consumer-report.json", evidenceName, archiveName, "pack-report.json"].sort(), "unexpected artifact entries");
  execFileSync("unzip", ["-q", zip, "-d", join(dir, "candidate")]);
  return join(dir, "candidate");
}

function checkCandidate(dir, expected) {
  const record = readJSON(join(dir, evidenceName));
  const tarball = join(dir, archiveName);
  verifyEvidence(record, { ...expected, digest: expected.digest ?? record.digest }, readFileSync(tarball), archiveFiles(tarball));
  return record;
}

async function dispatch(inputs) {
  const request = randomUUID().slice(0, 8);
  const args = ["-X", "POST", `repos/${repo}/actions/workflows/${workflowFile}/dispatches`, "-f", "ref=main", "-F", "return_run_details=true"];
  for (const [key, value] of Object.entries({ ...inputs, request })) args.push("-f", `inputs[${key}]=${value}`);
  const response = gh(...args).trim();
  const direct = response ? JSON.parse(response).workflow_run_id : undefined;
  if (direct) return String(direct);
  for (let i = 0; i < 30; i++) {
    const run = releaseRuns().find(r => r.display_title.endsWith(`[${request}]`));
    if (run) return String(run.id);
    await sleep(5000);
  }
  throw new Error(`dispatched request ${request} but could not find its run; look it up before dispatching again`);
}

async function waitFor(runId, minutes = 60) {
  for (let i = 0; i < minutes * 3; i++) {
    const run = ghJSON(`repos/${repo}/actions/runs/${runId}`);
    if (run.status === "completed") return run;
    if (i % 3 === 0) console.log(`run ${runId}: ${run.status}`);
    await sleep(20000);
  }
  throw new Error(`run ${runId} did not finish in ${minutes} minutes; resume with 'status'`);
}

// ---- commands ---------------------------------------------------------------------------------

async function status({ version }) {
  const local = {
    branch: git("branch", "--show-current"), head: git("rev-parse", "HEAD"),
    clean: git("status", "--porcelain=v1", "--untracked-files=all") === "",
  };
  const head = mainSha();
  const manifest = mainManifest(head);
  const ci = ciRun(head);
  const packument = await registryJSON(undefined, { allowMissing: true });
  const registryState = {
    registered: Boolean(packument), latest: packument?.["dist-tags"]?.latest ?? null,
    versions: priorVersions(packument), placeholders: Object.keys(packument?.versions ?? {}).filter(v => !priorVersions(packument).includes(v)),
  };
  const target = version ?? (manifest.version && manifest.version !== "0.0.0" && !registryState.versions.includes(manifest.version) ? manifest.version : null);
  const report = {
    local, main: { sha: head, version: manifest.version, ci: ci && { id: ci.id, status: ci.status, conclusion: ci.conclusion } },
    registry: registryState, releasePRs: openReleasePRs(), target,
  };
  report.next = target ? nextStep(report, target, packument) : { step: "plan", command: "node scripts/release/release.mjs plan" };
  return report;
}

function nextStep(report, version, packument) {
  const publishRuns = runsFor(version, "publish");
  if (packument && Object.hasOwn(packument.versions ?? {}, version)) {
    return { step: "verify", detail: `${version} exists on npm`, command: `node scripts/release/release.mjs verify --version ${version}` };
  }
  const active = publishRuns.find(run => run.status !== "completed");
  if (active) return { step: "wait", detail: `publish run ${active.id} is ${active.status}`, url: active.html_url };
  for (const run of publishRuns) {
    const state = publishStepState(run);
    if (state === "unknown") return { step: "hold", detail: `publish run ${run.id} lacks conclusive job evidence. Stop and reconcile with the owner.`, url: run.html_url };
    if (state !== "not-started") {
      return {
        step: "reconcile", detail: `publish run ${run.id} reached npm publish (${state}) but ${version} is not visible yet`,
        command: `node scripts/release/release.mjs verify --version ${version}`, url: run.html_url,
      };
    }
  }
  if (report.main.version !== version) {
    const pr = report.releasePRs.find(p => p.branch === `release/v${version}`);
    return pr
      ? { step: "merge", detail: `release PR #${pr.number} is open`, url: pr.url }
      : { step: "prepare", command: `node scripts/release/release.mjs prepare ${version}` };
  }
  if (report.main.ci?.conclusion !== "success") return { step: "wait-ci", detail: `main CI is ${report.main.ci?.status ?? "missing"}/${report.main.ci?.conclusion ?? "-"}` };
  const rehearsal = runsFor(version, "dry-run").find(run => run.head_sha === report.main.sha && run.run_attempt === 1 && run.conclusion === "success");
  if (!rehearsal) return { step: "dry-run", command: `node scripts/release/release.mjs dry-run --version ${version}` };
  return {
    step: "publish", detail: `dry-run ${rehearsal.id} succeeded on ${report.main.sha}`,
    command: `node scripts/release/release.mjs publish --version ${version} --rehearsal ${rehearsal.id} --digest <sha256 from its evidence>`,
  };
}

async function verifyRelease({ version }) {
  assert.ok(version, "--version is required");
  const packument = await registryJSON(undefined, { allowMissing: true });
  const runs = runsFor(version, "publish");
  const result = { version, runs: runs.map(run => ({ id: run.id, status: run.status, conclusion: run.conclusion, publishStep: publishStepState(run), url: run.html_url })) };
  if (result.runs.some(run => run.publishStep === "unknown")) {
    return { ...result, verdict: "hold", advice: "incomplete publish evidence: stop and reconcile with the owner" };
  }
  const source = result.runs.find(run => run.publishStep !== "not-started");
  if (!source) {
    result.verdict = packument && Object.hasOwn(packument.versions ?? {}, version) ? "foreign" : "absent";
    result.advice = result.verdict === "foreign" ? "the version exists without a publish run from this workflow: stop and report" : "no publish attempt reached npm";
    return result;
  }
  const dir = await downloadEvidence(source.id, mkdtempSync(join(tmpdir(), `zas-verify-${version}-`)));
  const record = readJSON(join(dir, evidenceName));
  const bytes = readFileSync(join(dir, archiveName));
  assert.equal(sha256(bytes), record.digest);
  const state = classify(packument, version, bytes);
  result.digest = record.digest;
  result.sha = record.sha;
  result.verdict = state.state;
  if (state.state === "published") {
    const url = published(packument, version, bytes);
    provenance(await registryJSON(url), bytes, record.sha);
    result.provenance = url;
    result.advice = "published: latest, sha512 integrity and SLSA provenance match the rehearsed archive";
  } else if (state.state === "absent") {
    result.advice = "not visible on npm. Re-run verify later; if it stays absent, report to the owner. Never redispatch publish for an attempt that reached npm without the owner's decision.";
  } else {
    result.advice = `registry state '${state.state}': stop and report. Never move latest or republish.`;
  }
  return result;
}

async function dryRun({ version, evidence }) {
  assert.ok(version, "--version is required");
  const sha = mainSha();
  const manifest = mainManifest(sha);
  assert.equal(manifest.version, version, `main is at ${manifest.version}, not ${version}`);
  releasable(manifest, version);
  const ci = ciRun(sha);
  assert.ok(ci?.conclusion === "success", `main CI for ${sha} has not succeeded`);
  available(await registryJSON(undefined, { allowMissing: true }), version, firstReleaseAt(sha, version));
  const runId = await dispatch({ mode: "dry-run", revision: sha, version, rehearsal: "", digest: "" });
  console.log(`dry-run run ${runId}: https://github.com/${repo}/actions/runs/${runId}`);
  const run = await waitFor(runId);
  verifyRehearsalRun(run, sha);
  const dir = await downloadEvidence(runId, resolve(evidence ?? join("..", "release-evidence", version, `dry-run-${runId}`)));
  const record = checkCandidate(dir, { mode: "dry-run", sha, version, run: String(runId), attempt: "1", ci: String(ci.id) });
  return { version, sha, rehearsal: String(runId), digest: record.digest, integrity: record.integrity, size: record.size, files: record.files.length, evidence: dir };
}

async function publishRelease({ version, rehearsal, digest, confirm, yes }) {
  assert.ok(version && rehearsal && digest, "--version, --rehearsal and --digest are required");
  const sha = mainSha();
  verifyRehearsalRun(ghJSON(`repos/${repo}/actions/runs/${rehearsal}`), sha);
  const dir = await downloadEvidence(rehearsal, mkdtempSync(join(tmpdir(), `zas-approved-${version}-`)));
  const record = checkCandidate(dir, { mode: "dry-run", sha, version, run: String(rehearsal), attempt: "1", ci: String(ciRun(sha)?.id), digest });
  available(await registryJSON(undefined, { allowMissing: true }), version, firstReleaseAt(sha, version));
  const previous = runsFor(version, "publish");
  assert.ok(!previous.some(run => run.status !== "completed" || publishStepState(run) !== "not-started"),
    "an earlier publish attempt for this version cannot be proven skipped: run verify and reconcile instead");
  const summary = { version, sha, rehearsal, digest, integrity: record.integrity, files: record.files.length };
  if (confirm && !yes) return { ...summary, state: "awaiting-confirmation", next: "re-run with --yes after the owner approves" };
  const runId = await dispatch({ mode: "publish", revision: sha, version, rehearsal: String(rehearsal), digest });
  console.log(`publish run ${runId}: https://github.com/${repo}/actions/runs/${runId}`);
  const run = await waitFor(runId);
  return { ...summary, run: runId, conclusion: run.conclusion, verification: await verifyRelease({ version }) };
}

function prepare({ positional, options }) {
  assert.equal(git("status", "--porcelain=v1", "--untracked-files=all"), "", "dirty checkout");
  git("fetch", "--quiet", "origin", "main");
  const main = git("rev-parse", "origin/main");
  if (Object.hasOwn(options, "develop")) {
    assert.match(options.develop, /^[0-9a-f]{40}$/);
    git("fetch", "--quiet", "origin", "develop");
    git("merge-base", "--is-ancestor", options.develop, "origin/develop");
    const commits = git("rev-list", "--first-parent", "--reverse", "--parents", main + "..HEAD").split("\n");
    assert.deepEqual(commits[0].split(" ").slice(1), [main, options.develop], "expected frozen merge from current main");
    assert.ok(commits.slice(1).every(line => line.split(" ").length === 2), "unexpected later merge");
    assert.equal(readJSON("package.json").version, JSON.parse(git("show", main + ":package.json")).version);
  } else {
    assert.equal(git("rev-parse", "HEAD"), main, "start from the current origin/main");
  }
  const base = readJSON("package.json").version;
  const result = plan(base, readFileSync("CHANGELOG.md", "utf8"), positional[0], options["major-approved"]);
  const branch = `release/v${result.version}`;
  assert.ok(!git("ls-remote", "--heads", "origin", branch), `${branch} already exists on origin`);
  git("switch", "-c", branch);
  apply(".", base, result.version, today());
  return { ...result, branch, next: `review the diff, commit "release: ${result.version}", push and open a PR to main` };
}

function simulate() {
  const base = readJSON("package.json").version;
  let text = readFileSync("CHANGELOG.md", "utf8");
  if (parseChangelog(text).empty) text = text.replace(/^## Unreleased[ \t]*\n/m, "## Unreleased\n\n### Fixed\n\n- Disposable CI simulation only.\n\n");
  const judged = judge(parseChangelog(text), base);
  const version = nextVersion(base, judged.choice ?? "minor");
  const dir = mkdtempSync(join(tmpdir(), "zas-simulate-"));
  try {
    const root = join(dir, "source");
    execFileSync("git", ["clone", "--quiet", "--local", "--no-hardlinks", ".", root]);
    symlinkSync(resolve("node_modules"), join(root, "node_modules"), "dir");
    writeFileSync(join(root, "CHANGELOG.md"), text);
    apply(root, base, version, today());
    execFileSync("pnpm", ["build"], { cwd: root, stdio: "inherit" });
    const { report } = pack(join(dir, "release"), version, root);
    assert.deepEqual(report.errors, [], "simulated release archive failed inspection");
    return { base, version, judged: judged.reason, digest: report.digest, files: report.files.length };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const commands = {
  status: ({ options }) => status(options),
  resume: async ({ options }) => {
    assert.ok(options.version, "--version is required");
    return status(options);
  },
  plan: ({ positional, options }) => plan(readJSON("package.json").version, readFileSync("CHANGELOG.md", "utf8"), positional[0], options["major-approved"]),
  prepare,
  simulate,
  "dry-run": ({ options }) => dryRun(options),
  publish: ({ options }) => publishRelease(options),
  verify: ({ options }) => verifyRelease(options),
};

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  const command = commands[args.command];
  if (!command) {
    console.error("usage: node scripts/release/release.mjs <status|plan|prepare|simulate|dry-run|publish|verify|resume> [...]");
    process.exit(2);
  }
  try {
    console.log(JSON.stringify(await command(args), null, 2));
  } catch (error) {
    console.error(`release ${args.command}: ${error.message}`);
    process.exit(1);
  }
}
