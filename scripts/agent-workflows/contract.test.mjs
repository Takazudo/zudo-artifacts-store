import { execFile, execFileSync } from "node:child_process";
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
  for (const client of [".agents", ".claude", ".codex", ".grok"]) {
    const file = join(root, client, "skills", "another-path", "SKILL.md");
    put(file, '---\nname: "l-release" # duplicate\n---\n');
    assert.throws(() => check(root, true), /duplicate registration/);
    put(file, "---\nname: unrelated\n---\n");
    const before = read(file);
    check(root, true);
    assert.equal(read(file), before);
  }
  unlinkSync(join(root, ".agents/skills/l-release/SKILL.md"));
  assert.throws(() => check(root));
});
test("registration scan stops on ambiguous YAML and links before regeneration", (t) => {
  const root = fixture(t),
    outside = fixture(t);
  for (const path of [
    "AGENTS.md",
    "CLAUDE.md",
    "doc/AGENTS.md",
    "doc/CLAUDE.md",
    ".agents/skills",
  ])
    cpSync(path, join(root, path), { recursive: true });
  check(root, true);
  const external = join(outside, "SKILL.md");
  put(external, "---\nname: external\n---\n");
  const original = read(external);
  for (const client of [".agents", ".claude", ".grok", ".codex"]) {
    const dir = join(root, client, "skills", "alternate");
    const file = join(dir, "SKILL.md");
    for (const yaml of [
      '"name": >-\n  l-release',
      '{"name":"l-release","description":"example"}',
      "name: unrelated\nname: l-release",
      'name: "l-\\u0072elease"',
    ]) {
      put(file, "---\n" + yaml + "\n---\n");
      assert.throws(() => check(root), /frontmatter|registration/);
      assert.throws(() => check(root, true), /frontmatter|registration/);
    }
    unlinkSync(file);
    for (const [target, link] of [
      [external, file],
      [outside, join(dir, "external")],
      [dir, join(dir, "loop")],
      [join(dir, "missing"), file],
    ]) {
      symlinkSync(target, link);
      assert.throws(() => check(root), /symlink/);
      assert.throws(() => check(root, true), /symlink/);
      unlinkSync(link);
    }
    assert.equal(read(external), original);
    check(root);
  }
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
test("checks and approval each bind the reviewed head and base", () => {
  const round = {
    kind: "release",
    target: "main",
    base: "B",
    head: "H",
    develop: "D",
    destinations: ["first", "second"],
  };
  const binding = { head: "H", base: "B" };
  const results = {
    verify: "success",
    validate: "success",
    "engines-floor": "success",
  };
  const current = {
    target: "main",
    ...binding,
    included: "D",
    develop: "later",
    checks: { ...binding, results },
    approval: {
      ...binding,
      approved: true,
      destinations: [...round.destinations],
    },
  };
  assert.equal(decision(round, current), "merge");
  for (const kind of ["feature", "sync"])
    assert.equal(
      decision({ ...round, kind }, { ...current, target: "develop" }),
      "development",
    );
  assert.equal(decision(round, { ...current, included: "later" }), "refresh");
  assert.equal(
    decision(round, {
      ...current,
      checks: { ...binding, results: { ...results, verify: "skipped" } },
    }),
    "hold",
  );
  for (const changed of [{ head: "bot" }, { base: "moved" }]) {
    const revised = { ...round, ...changed };
    const now = { ...current, ...changed };
    assert.equal(decision(revised, now), "refresh");
    now.checks = { ...current.checks, ...changed };
    assert.equal(decision(revised, now), "refresh");
    now.approval = { ...current.approval, ...changed };
    assert.equal(decision(revised, now), "merge");
    assert.equal(
      decision(revised, { ...now, checks: current.checks }),
      "refresh",
    );
  }
  Object.assign(current, { accepted: "M", main: "M", push: "success" });
  const first = { name: "first", state: "verified" },
    second = { name: "second", state: "verified" };
  for (const targets of [
    undefined,
    [],
    [first],
    [first, null],
    [first, first],
    [second, first],
    [first, {}],
    [first, { ...second, state: "unknown" }],
    [first, second, first],
  ]) {
    assert.equal(decision(round, { ...current, targets }), "hold");
  }
  for (const destinations of [undefined, [], ["first"], ["first", "first"]])
    assert.equal(
      decision(
        { ...round, destinations },
        { ...current, targets: [first, second] },
      ),
      "hold",
    );
  const writes = [];
  for (const targets of [
    [
      { ...first, state: "ready" },
      { ...second, state: "ready" },
    ],
    [first, { ...second, state: "ready" }],
    [first, second],
  ]) {
    writes.push(decision(round, { ...current, targets }));
  }
  assert.deepEqual(writes, ["first", "second", "sync"]);
  assert.equal(
    decision(round, {
      ...current,
      targets: [first, { ...second, state: "skipped" }],
    }),
    "sync",
  );
});

test("independent writers contend on a shared create-only Git ref", async (t) => {
  const root = fixture(t);
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  );
  const sha = git("rev-parse", "HEAD");
  const mock = join(root, "mock.mjs");
  put(
    mock,
    `
 import cp from 'node:child_process'
 import {syncBuiltinESMExports} from 'node:module'
 import assert from 'node:assert/strict'
 const exec=cp.execFileSync
 cp.execFileSync=(cmd,args)=>{
 assert.equal(cmd,"gh")
 const ref='refs/heads/release/round'
 const sha=process.argv.at(-1)
 assert.deepEqual(args,['api','--hostname','github.com','-X','POST','repos/Takazudo/zudo-artifacts-store/git/refs','-f','ref='+ref,'-f','sha='+sha])
 exec("git",["update-ref",ref,sha,"0".repeat(40)],{stdio:"pipe"})
 return JSON.stringify({ref,object:{sha}})
 }
 syncBuiltinESMExports()
 `,
  );
  const start = () =>
    new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [
          "--import",
          mock,
          join(process.cwd(), "scripts/agent-workflows/claim.mjs"),
          "--claim",
          sha,
        ],
        { cwd: root },
        (err, out) => {
          if (err && out.trim() !== "hold") reject(err);
          else resolve(out.trim());
        },
      );
    });
  assert.deepEqual((await Promise.all([start(), start()])).sort(), [
    "claimed",
    "hold",
  ]);
  assert.equal(git("rev-parse", "refs/heads/release/round"), sha);
  assert.equal(await start(), "hold");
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

test("real resume and verify CLI hold on incomplete publish evidence", (t) => {
  const root = fixture(t);
  const mock = join(root, "mock.mjs");
  put(
    mock,
    `
 import cp from "node:child_process";
 import {syncBuiltinESMExports} from "node:module";
 import assert from "node:assert/strict";
 globalThis.fetch=async()=>Response.json({name:"@takazudo/zudo-artifacts-store","dist-tags":{latest:"0.1.0"},versions:{"0.1.0":{}}})
 const exec=cp.execFileSync
 cp.execFileSync=(cmd,args,opts)=>{
 if(cmd==="git")return exec(cmd,args,opts)
 assert.equal(cmd,"gh")
 assert.equal(args.length,4)
 const path=args[3]
 const run={status:"completed",run_attempt:1,head_sha:"M",conclusion:"success"}
 let data
 if(path.endsWith("/commits/main"))data={sha:"M"}
 else if(path.includes("/contents/package.json"))data={content:Buffer.from('{"version":"0.2.0"}').toString("base64")}
 else if(path.includes("/pulls?"))data=[]
 else if(path.includes("/ci.yml/"))data={workflow_runs:[{...run,id:10}]}
 else if(path.includes("/publish-zudo-artifacts-store.yml/"))data={workflow_runs:[
 {...run,id:11,display_title:"Release dry-run 0.2.0 at M"},
 {...run,id:12,conclusion:"failure",display_title:"Release publish 0.2.0 at M"}]}
 else if(path.includes("/runs/12/jobs"))data={jobs:JSON.parse(process.env.MOCK_JOBS)}
 else throw Error(path)
 return JSON.stringify(data)
 }
 syncBuiltinESMExports()
 `,
  );
  const cli = (command, jobs) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--import",
          mock,
          "scripts/release/release.mjs",
          command,
          "--version",
          "0.2.0",
        ],
        {
          env: { ...process.env, MOCK_JOBS: JSON.stringify(jobs) },
          encoding: "utf8",
        },
      ),
    );
  const skipped = {
    name: "publish",
    status: "completed",
    conclusion: "skipped",
  };
  for (const jobs of [
    [],
    [
      {
        name: "publish",
        status: "completed",
        conclusion: "failure",
        steps: [],
      },
    ],
    [
      {
        name: "publish",
        status: "completed",
        conclusion: "failure",
        steps: [
          {
            name: "Publish the exact archive once through npm OIDC",
            status: "queued",
          },
        ],
      },
    ],
  ]) {
    assert.equal(cli("resume", jobs).next.step, "hold");
    assert.equal(cli("verify", jobs).verdict, "hold");
  }
  assert.equal(cli("resume", [skipped]).next.step, "publish");
  const attempt = (conclusion) => [
    {
      name: "publish",
      status: "completed",
      conclusion: "failure",
      steps: [
        {
          name: "Publish the exact archive once through npm OIDC",
          status: "completed",
          conclusion,
        },
      ],
    },
  ];
  assert.equal(cli("resume", attempt("skipped")).next.step, "publish");
  assert.equal(cli("resume", attempt("failure")).next.step, "reconcile");
});
