#!/usr/bin/env node
// Usage:
//   node scripts/release/consumer-smoke.mjs --tarball <package.tgz> --out <report.json>
//   node scripts/release/consumer-smoke.mjs --registry <version> --tarball <package.tgz> --out <report.json>
//   add --node <path> to run the consumer imports and fixtures on another Node (engines floor).
// Installs the package into fresh consumer projects outside the workspace and checks it the way
// a real consumer would. With --registry the package comes from npm and must match the tarball.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { conditionTargets, exportsExpected, name, registry } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const BUILTINS = new Set(builtinModules.flatMap(id => [id, id.split("/")[0]]));
// Conditions a Worker bundler (wrangler/esbuild) resolves for the default entry, in priority order.
const WORKER_CONDITIONS = ["workerd", "worker", "browser", "import", "default"];

function run(command, args, cwd, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  for (const key of Object.keys(env)) {
    if (/^(npm_config_|node_options$|node_path$)/i.test(key) || ["NPM_TOKEN", "NODE_AUTH_TOKEN"].includes(key)) delete env[key];
  }
  return execFileSync(command, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function consumer(label) {
  const dir = mkdtempSync(join(tmpdir(), `zas-consumer-${label}-`));
  assert.ok(relative(repoRoot, dir).startsWith(".."), "consumer must live outside the workspace");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: `consumer-${label}`, private: true, type: "module" }) + "\n");
  writeFileSync(join(dir, ".npmrc"), "");
  return dir;
}

function install(dir, specs) {
  run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", `--registry=${registry}`, `--userconfig=${join(dir, ".npmrc")}`, ...specs], dir);
  return join(dir, "node_modules", ...name.split("/"));
}

function walk(dir, base = dir) {
  return readdirSync(dir).flatMap(entry => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? walk(path, base) : [relative(base, path).split("\\").join("/")];
  });
}

function unpack(tarball) {
  const dir = mkdtempSync(join(tmpdir(), "zas-unpacked-"));
  run("tar", ["-xzf", tarball, "-C", dir], dir);
  return join(dir, "package");
}

const SPECIFIERS = /(?:\bimport\s*(?:[\w*{}\s,$]+\s*from\s*)?|\bexport\s*[\w*{}\s,$]*\s*from\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)["']([^"']+)["']/g;

export function scanGraph(entry) {
  const seen = new Set();
  const builtins = new Set();
  const bare = new Set();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const [, specifier] of source.matchAll(SPECIFIERS)) {
      if (specifier.startsWith(".")) {
        const next = resolve(dirname(file), specifier);
        assert.ok(existsSync(next), `unresolved relative import ${specifier} in ${file}`);
        queue.push(next);
      } else if (specifier.startsWith("node:") || BUILTINS.has(specifier) || BUILTINS.has(specifier.split("/")[0])) {
        builtins.add(specifier);
      } else {
        bare.add(specifier);
      }
    }
  }
  return { files: seen.size, builtins: [...builtins].sort(), bare: [...bare].sort() };
}

function typescriptCompiler() {
  const require = createRequire(join(repoRoot, "package.json"));
  // TypeScript 7 no longer exports ./bin/tsc; resolve the package root and use the bin file.
  return join(dirname(require.resolve("typescript/package.json")), "bin", "tsc");
}

export async function smoke({ tarball, registryVersion, node = process.execPath }) {
  const checks = [];
  const check = async (id, fn) => {
    try {
      checks.push({ id, status: "passed", ...((await fn()) ?? {}) });
    } catch (error) {
      checks.push({ id, status: "failed", error: String(error?.stderr || error?.message || error).slice(0, 2000) });
    }
  };
  const source = registryVersion ? `${name}@${registryVersion}` : resolve(tarball);
  const unpacked = unpack(tarball);
  const manifest = JSON.parse(readFileSync(join(unpacked, "package.json"), "utf8"));

  const app = consumer("node");
  let installed;
  await check("install", () => {
    installed = install(app, [source]);
    const got = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
    assert.equal(got.name, name);
    assert.equal(got.version, manifest.version);
    return { source: registryVersion ? "registry" : "tarball", version: got.version };
  });

  await check("installed-bytes", () => {
    const expected = walk(unpacked).sort();
    const actual = walk(installed).filter(file => !file.startsWith("node_modules/")).sort();
    assert.deepEqual(actual, expected, "installed file list differs from the archive");
    for (const file of expected) {
      if (file === "package.json") continue; // npm may normalize the installed manifest
      assert.ok(readFileSync(join(installed, file)).equals(readFileSync(join(unpacked, file))), `installed bytes differ: ${file}`);
    }
    return { files: expected.length };
  });

  for (const key of exportsExpected) {
    const specifier = key === "." ? name : `${name}/${key.slice(2)}`;
    await check(`node-import:${key}`, () => {
      const out = run(node, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(specifier)}); console.log(JSON.stringify(Object.keys(m).sort()))`], app);
      const names = JSON.parse(out.trim());
      return { exports: names };
    });
  }

  await check("worker-entry-has-no-node-builtins", () => {
    const targets = conditionTargets(manifest.exports["."]);
    const condition = WORKER_CONDITIONS.find(c => targets[c]);
    assert.ok(condition, "no Worker-resolvable condition on the default export");
    const graph = scanGraph(join(installed, targets[condition]));
    assert.deepEqual(graph.builtins, [], `default entry imports Node built-ins: ${graph.builtins.join(", ")}`);
    for (const dependency of graph.bare) {
      const base = dependency.startsWith("@") ? dependency.split("/").slice(0, 2).join("/") : dependency.split("/")[0];
      assert.ok(base === name || manifest.dependencies?.[base] || manifest.peerDependencies?.[base] || base.startsWith("cloudflare:"), `undeclared import ${dependency}`);
    }
    return { condition, files: graph.files, external: graph.bare };
  });

  const typesNode = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).devDependencies?.["@types/node"];
  for (const [label, module, resolution] of [["nodenext", "nodenext", "nodenext"], ["bundler", "esnext", "bundler"]]) {
    await check(`types:${label}`, () => {
      const dir = consumer(`types-${label}`);
      install(dir, [source, ...(typesNode ? [`@types/node@${typesNode}`] : [])]);
      const lines = exportsExpected.map((key, i) => `import * as m${i} from ${JSON.stringify(key === "." ? name : `${name}/${key.slice(2)}`)};\nexport const k${i}: string[] = Object.keys(m${i});`);
      writeFileSync(join(dir, "consumer.ts"), lines.join("\n") + "\n");
      writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
        compilerOptions: { module, moduleResolution: resolution, target: "es2022", lib: ["es2023"], strict: true, noEmit: true, skipLibCheck: false, types: typesNode ? ["node"] : [] },
        files: ["consumer.ts"],
      }));
      run(process.execPath, [typescriptCompiler(), "-p", dir], dir);
    });
  }

  const fixtures = join(here, "fixtures");
  for (const fixture of readdirSync(fixtures).filter(file => file.endsWith(".mjs")).sort()) {
    await check(`fixture:${fixture}`, () => {
      cpSync(join(fixtures, fixture), join(app, fixture));
      const output = run(node, [fixture], app).trim();
      return { output: output.slice(0, 500) };
    });
  }
  return { name, version: manifest.version, source: registryVersion ? "registry" : "tarball", node: run(node, ["--version"], app).trim(), checks };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const option = flag => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const tarball = option("--tarball");
  const out = option("--out");
  assert.ok(tarball && out, "--tarball and --out are required");
  const report = await smoke({ tarball, registryVersion: option("--registry"), node: option("--node") });
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  for (const c of report.checks) console.log(`${c.status === "passed" ? "PASS" : "FAIL"} ${c.id}${c.error ? `\n  ${c.error.split("\n").join("\n  ")}` : ""}`);
  if (report.checks.some(c => c.status !== "passed")) process.exit(1);
}
