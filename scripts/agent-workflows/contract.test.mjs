import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  readdirSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { check, names } from "./check.mjs";
import { choose, run } from "./resolve-bumps.mjs";
import { composite, reports } from "./dependencies.mjs";
import { decision } from "./evidence.mjs";
const read = (p) => readFileSync(p, "utf8");
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "workflow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function put(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
}
function snapshot(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => [e.parentPath, e.name, read(join(e.parentPath, e.name))]);
}
test("standalone root and doc imports, canonical entries and alias without HOME", (t) => {
  check();
  const root = fixture(t);
  for (const p of [
    "AGENTS.md",
    "CLAUDE.md",
    "doc/AGENTS.md",
    "doc/CLAUDE.md",
    ...names.map((name) => ".agents/skills/" + name),
  ])
    cpSync(p, join(root, p), { recursive: true });
  assert.throws(() => check(root));
  check(root, true);
  const before = snapshot(root);
  check(root, true);
  assert.deepEqual(snapshot(root), before);
  for (const [p, bad] of [
    ["CLAUDE.md", "@CLAUDE.md"],
    ["doc/CLAUDE.md", read("doc/AGENTS.md")],
    [".grok/skills/l-release/SKILL.md", "stale"],
    [".codex/skills/l-release", "duplicate"],
  ]) {
    const file = join(root, p);
    put(file, bad);
    assert.throws(() => check(root));
    unlinkSync(file);
    if (p.endsWith("CLAUDE.md")) put(file, "@AGENTS.md\n");
    check(root, true);
  }
  unlinkSync(join(root, ".agents/skills/l-release/SKILL.md"));
  assert.throws(() => check(root));
});
test("site and package boundaries", () => {
  assert.deepEqual(JSON.parse(read("package.json")).files, [
    "dist",
    "CHANGELOG.md",
    "README.md",
    "LICENSE",
  ]);
  assert.doesNotMatch(
    read("doc/zfb.config.ts"),
    /docSources|AGENTS\.md|\.agents\//,
  );
});
function meta(latest, ...versions) {
  return {
    "dist-tags": { latest, next: "2.0.0-next.9" },
    versions: Object.fromEntries([latest, ...versions].map((v) => [v, {}])),
  };
}
test("stable, prerelease, stale tags, graduation, no downgrade", () => {
  for (const p of ["", "^", "~"])
    assert.equal(choose(p + "1.0.0", meta("1.2.0")).to, p + "1.2.0");
  const next = choose(
    "2.0.0-next.9",
    meta("1.2.0", "2.0.0-next.9", "2.0.0-next.10", "2.1.0-next.11"),
  );
  assert.equal(next.to, "2.0.0-next.10");
  assert(next.stale);
  assert(choose("2.0.0-next.9", meta("2.0.0")).hold);
  assert(!choose("1.5.0", meta("1.2.0")).to);
  for (const spec of [
    "workspace:*",
    "catalog:x",
    "npm:alias@1",
    "file:dir",
    "link:dir",
    "https://example.org",
    "git:x",
    "next",
    "*",
  ])
    assert(!choose(spec).to);
});
function repo(t) {
  const root = fixture(t);
  for (const dir of ["", "doc"]) {
    put(join(root, dir, "package.json"), {
      dependencies: {
        "@takazudo/a": "^1.0.0",
        "@takazudo/b": "1.0.0",
        "@takazudo/c": "catalog:",
      },
      peerDependencies: { "@takazudo/a": "^1.0.0" },
    });
    put(join(root, dir, "pnpm-lock.yaml"), "");
  }
  for (const dir of ["fixtures", "nested/.git", "node_modules", "dist"])
    put(join(root, dir, "package.json"), "bad");
  put(join(root, "nested/package.json"), "bad");
  put(join(root, "pnpm-workspace.yaml"), "catalog: {}");
  symlinkSync(root, join(root, "loop"));
  return root;
}
test("reviewed apply only, no partial output", async (t) => {
  const root = repo(t),
    before = snapshot(root),
    lookup = () => meta("1.2.0");
  const plan = await run(
    ["--apply", "missing", "--dry-run", "--json", "@takazudo/a"],
    root,
    lookup,
  );
  assert.equal(plan.rows.length, 4);
  assert.equal(plan.rows.filter((r) => r.to).length, 2);
  assert.equal(plan.roots.length, 2);
  assert.equal(plan.review.length, 2);
  await assert.rejects(
    run(["--apply", "missing"], root, (n) =>
      n.endsWith("/a") ? lookup() : Promise.reject(Error("offline")),
    ),
    /offline/,
  );
  assert.deepEqual(snapshot(root), before);
  const file = join(root, "review.json");
  put(file, plan);
  await run(["--apply", file, "@takazudo/a"], root, lookup);
  assert.equal(
    JSON.parse(read(join(root, "doc/package.json"))).dependencies[
      "@takazudo/a"
    ],
    "^1.2.0",
  );
  put(join(root, "doc/package.json"), "{");
  const broken = snapshot(root);
  await assert.rejects(run(["--apply", file], root, lookup));
  assert.deepEqual(snapshot(root), broken);
});
test("composite baseline, errors and advisory comparison", async (t) => {
  const root = repo(t),
    before = snapshot(root);
  let calls = 0;
  const report = (count) => ({
    status: count ? 1 : 0,
    stdout: JSON.stringify({
      metadata: { vulnerabilities: { total: count } },
      advisories: count ? { one: { severity: "high" } } : {},
    }),
  });
  const data = await composite(
    ["--dry-run"],
    root,
    () => report(1),
    () => {
      calls++;
      return meta("1.2.0");
    },
  );
  assert.equal(calls, 2);
  assert.equal(data.before.length, 2);
  assert(data.before.every((r) => r.report.advisories.one));
  assert(
    reports(data.plan.roots, () => report(0)).every(
      (r) => !r.report.advisories.one,
    ),
  );
  await assert.rejects(
    composite([], root, () => ({ status: 1, stdout: '{"error":"registry"}' })),
  );
  assert.deepEqual(snapshot(root), before);
});
test("operational age exclusions", () => {
  for (const dir of ["", "doc"]) {
    const yaml = read(join(dir, "pnpm-workspace.yaml"));
    assert.equal(yaml.match(/minimumReleaseAge/g).length, 2);
    assert.match(
      yaml,
      /minimumReleaseAge: 1440\nminimumReleaseAgeExclude:\n  - '@takazudo\/\*'\n$/,
    );
    const eligible = (name, hours) =>
      hours * 60 >= Number(yaml.match(/minimumReleaseAge: (\d+)/)[1]) ||
      name.startsWith(yaml.match(/'([^']+)\*'/)[1]);
    assert(eligible("@takazudo/new", 1));
    assert(!eligible("@other/new", 1));
    assert(!eligible("create-x", 1));
    assert(eligible("ordinary", 25));
  }
});
test("actual CI routes and protected dispatch", () => {
  const [ci, docs, publish] = [
    "ci",
    "docs",
    "publish-zudo-artifacts-store",
  ].map((p) => read(".github/workflows/" + p + ".yml"));
  for (const y of [ci, docs]) {
    assert.match(
      y,
      /pull_request:\n    branches: \[main, develop\]\n  push:\n    branches: \[main\]/,
    );
    assert.doesNotMatch(
      y,
      /labels|contains\(|paths:|paths-ignore:|head_commit/,
    );
  }
  for (const job of ["verify", "engines-floor"])
    assert(ci.includes("\n  " + job + ":\n    runs-on:"));
  assert.match(
    docs,
    /validate:\n    if: github.event_name != 'workflow_dispatch'/,
  );
  assert.match(
    docs,
    /github.ref == 'refs\/heads\/main' && vars.CF_WORKERS_DEPLOY == 'true'/,
  );
  assert.match(docs, /if: steps.current.outcome == 'success'/);
  assert.match(publish, /on:\n  workflow_dispatch:/);
  assert.doesNotMatch(publish, /^  (push|pull_request):/m);
  assert.equal(
    publish.match(/github.ref_protected && github.sha == inputs.revision/g)
      .length,
    2,
  );
});
test("fake writer coalesces claims and reconciles targets on fresh evidence", () => {
  const round = {
    kind: "release",
    target: "main",
    head: "H",
    base: "B",
    develop: "D",
  };
  const current = {
    ...round,
    included: "D",
    develop: "later",
    approved: true,
    checks: {
      verify: "success",
      validate: "success",
      "engines-floor": "success",
    },
  };
  const writes = [];
  const claims = new Set();
  function act(state) {
    const action = decision(round, state);
    if (["merge", "first", "second"].includes(action) && !claims.has(action)) {
      claims.add(action);
      writes.push(action);
    }
  }
  for (const kind of ["feature", "sync"])
    act({ ...current, target: "develop", kind });
  act({ ...current, checks: { ...current.checks, verify: "skipped" } });
  act({ ...current, base: "changed" });
  act({ ...current, head: "bot" });
  act({ ...current, included: "later" });
  assert.deepEqual(writes, []);
  act(current);
  act(current);
  round.head = "bot";
  current.head = "bot";
  Object.assign(current, {
    accepted: "M",
    main: "M",
    push: "success",
    targets: [
      { name: "first", state: "ready" },
      { name: "second", state: "ready" },
    ],
  });
  act(current);
  current.targets[0].state = "verified";
  current.targets[1].state = "unknown";
  assert.equal(decision(round, current), "hold");
  claims.clear();
  current.targets[1].state = "ready";
  act(current);
  assert.deepEqual(writes, ["merge", "first", "second"]);
});

test("prepare accepts only the captured develop merge even as develop advances", (t) => {
  const root = fixture(t);
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  for (const file of ["package.json", "CHANGELOG.md"])
    cpSync(file, join(root, file));
  git("add", ".");
  git("commit", "-m", "base");
  git("switch", "-c", "develop");
  put(
    join(root, "CHANGELOG.md"),
    read("CHANGELOG.md").replace("### Fixed", "### Fixed\n\n- Example fix."),
  );
  git("commit", "-am", "notes");
  const frozen = git("rev-parse", "HEAD");
  put(join(root, "later"), "later");
  git("add", ".");
  git("commit", "-m", "later");
  const later = git("rev-parse", "HEAD");
  git("switch", "-c", "round", "main");
  git("merge", "--no-ff", frozen, "-m", "freeze");
  git("remote", "add", "origin", root);
  const prepare = (sha) =>
    execFileSync(
      process.execPath,
      [
        join(process.cwd(), "scripts/release/release.mjs"),
        "prepare",
        "patch",
        "--develop",
        sha,
      ],
      { cwd: root, stdio: "pipe" },
    );
  assert.throws(() => prepare(later));
  prepare(frozen);
  assert.equal(git("ls-files", "later"), "");
  assert.match(git("branch", "--show-current"), /^release\/v/);
});
