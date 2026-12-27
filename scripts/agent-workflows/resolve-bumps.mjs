import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const read = (path) => readFileSync(path, "utf8");
const skip = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "cache",
  "out",
  "vendor",
  "generated",
  "screenshots",
]);
export function inventory(root = ".") {
  const result = { roots: [], manifests: [], review: [] };
  function walk(dir) {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    if (dir !== root && entries.some((e) => e.name === ".git")) return;
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (
          /^(?:__)?(?:fixtures?|templates?|scaffolds?|examples?)(?:__)?$/i.test(
            e.name,
          ) ||
          ["vendor", "generated"].includes(e.name)
        )
          result.review.push({ path, kind: "manual tree" });
        else if (!skip.has(e.name) && !e.name.startsWith(".")) walk(path);
      } else if (e.isFile()) {
        if (e.name === "pnpm-lock.yaml" || e.name === "package-lock.json")
          result.roots.push({
            dir,
            manager: e.name.startsWith("pnpm") ? "pnpm" : "npm",
          });
        if (e.name === "pnpm-workspace.yaml" || e.name === "ZUDO_DEPS_PINS.md")
          result.review.push({
            path,
            kind: "workspace catalogs, overrides and pins",
          });
        if (e.name === "package.json") {
          const data = JSON.parse(read(path));
          result.manifests.push({ path, data });
          for (const key of [
            "overrides",
            "resolutions",
            "pnpm",
            "catalog",
            "catalogs",
          ])
            if (data[key])
              result.review.push({ path, kind: key, value: data[key] });
        }
      }
    }
  }
  walk(root);
  return result;
}

// Compare decimal identifiers without losing precision. Build metadata has no precedence.
const numeric = (x) => /^\d+$/.test(x);
function parse(v) {
  if (typeof v !== "string") return;
  const m =
    /^((?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2})(?:-([\w-]+(?:\.[\w-]+)*))?(?:\+[\w-]+(?:\.[\w-]+)*)?$/.exec(
      v,
    );
  if (!m || v.includes("_")) return;
  const pre = m[2]?.split(".") ?? [];
  if (pre.some((id) => /^0\d+$/.test(id))) return;
  return { v, core: m[1], pre };
}
function compare(a, b) {
  const x = a.core.split(".").concat(a.pre),
    y = b.core.split(".").concat(b.pre);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    if (numeric(x[i]) !== numeric(y[i])) return numeric(x[i]) ? -1 : 1;
    if (numeric(x[i]) && x[i].length !== y[i].length)
      return x[i].length - y[i].length;
    return x[i] < y[i] ? -1 : 1;
  }
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
  return x.length - y.length;
}
export function choose(spec, metadata) {
  const prefix = spec.match(/^[~^]?/)[0],
    current = parse(spec.slice(prefix.length));
  if (!current) return { reason: "preserve indirect or floating spec" };
  const versions = Object.keys(metadata.versions).map(parse);
  assert(versions.length && versions.every(Boolean), "invalid versions");
  const tags = metadata["dist-tags"];
  const latest = parse(tags.latest);
  const stable = versions
    .filter((v) => !v.pre.length)
    .sort(compare)
    .at(-1);
  const candidate = current.pre.length
    ? versions
        .filter((v) => v.core === current.core && v.pre[0] === current.pre[0])
        .sort(compare)
        .at(-1)
    : latest;
  if (current.pre.length && stable && compare(stable, current) > 0)
    return { reason: "graduation requires decision", hold: true };
  if (!current.pre.length)
    assert(
      latest &&
        !latest.pre.length &&
        Object.hasOwn(metadata.versions, latest.v),
      "invalid latest",
    );
  const stale = current.pre.length
    ? tags[current.pre[0]] !== candidate?.v
    : stable?.v !== latest.v;
  if (!candidate || compare(candidate, current) <= 0)
    return { reason: "no increase", stale };
  return {
    to: prefix + candidate.v,
    reason: current.pre.length ? "same prerelease line" : "stable latest",
    stale,
  };
}
async function registry(name) {
  const response = await fetch(
    "https://registry.npmjs.org/" + encodeURIComponent(name),
    { signal: AbortSignal.timeout(20000) },
  );
  assert(response.ok, name + " registry " + response.status);
  return response.json();
}
export async function resolve(inv, filters = [], lookup = registry) {
  const cache = new Map(),
    rows = [];
  for (const { path, data } of inv.manifests) {
    for (const kind of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      const deps = data[kind] ?? {};
      assert(typeof deps === "object" && !Array.isArray(deps));
      for (const [name, from] of Object.entries(deps)) {
        if (
          !name.startsWith("@takazudo/") ||
          (filters.length &&
            !filters.includes("all") &&
            !filters.includes(name))
        )
          continue;
        assert.equal(typeof from, "string");
        const row = { path, kind, name, from };
        if (kind === "peerDependencies") {
          rows.push({ ...row, reason: "check peer separately" });
          continue;
        }
        if (parse(from.replace(/^[~^]/, "")) && !cache.has(name))
          cache.set(name, await lookup(name));
        rows.push({ ...row, ...choose(from, cache.get(name)) });
      }
    }
  }
  return { roots: inv.roots, review: inv.review, rows };
}
export async function run(args, root = ".", lookup = registry) {
  const flags = [...args];
  const index = flags.indexOf("--apply");
  const dry = flags.includes("--dry-run");
  const file = index < 0 ? null : flags.splice(index, 2)[1];
  const filters = flags.filter((f) => !["--json", "--dry-run"].includes(f));
  assert(
    filters.every((f) => f === "all" || /^@takazudo\/[a-z0-9._-]+$/.test(f)),
    "expected exact package names or all",
  );
  const inv = inventory(root);
  const plan = await resolve(inv, filters, lookup);
  if (index >= 0 && !dry) {
    assert(file, "pass reviewed JSON file");
    assert.deepEqual(JSON.parse(read(file)), plan, "reviewed plan changed");
    assert(!plan.rows.some((row) => row.hold), "resolve graduation first");
    const changes = new Map();
    for (const { path, data } of inv.manifests) {
      const raw = read(path);
      assert.deepEqual(JSON.parse(raw), data);
      const updates = plan.rows.filter((row) => row.path === path && row.to);
      if (!updates.length) continue;
      for (const row of updates) data[row.kind][row.name] = row.to;
      changes.set(
        path,
        JSON.stringify(data, null, raw.match(/\n([ \t]+)"/)?.[1] ?? 2) + "\n",
      );
    }
    for (const [path, content] of changes) writeFileSync(path, content);
  }
  return plan;
}
if (import.meta.main)
  console.log(JSON.stringify(await run(process.argv.slice(2)), null, 2));
