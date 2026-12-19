#!/usr/bin/env node
// Usage: node scripts/release/pack.mjs --out <empty-or-new-dir> [--release <version>]
// Packs the already-built package with the pinned npm, without lifecycle scripts, and inspects it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { archiveName, checkInventory, releasable, sha256, sha512Integrity } from "./lib.mjs";

export function archiveFiles(tarball) {
  return execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" }).trim().split("\n").filter(Boolean).sort();
}

export function archiveManifest(tarball) {
  return JSON.parse(execFileSync("tar", ["-xOzf", tarball, "package/package.json"], { encoding: "utf8" }));
}

export function pack(out, version, cwd = process.cwd()) {
  out = resolve(out);
  mkdirSync(out, { recursive: true });
  assert.deepEqual(readdirSync(out), [], `pack output directory is not empty: ${out}`);
  const staging = join(out, ".pack");
  mkdirSync(staging);
  const [result] = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", staging], { cwd, encoding: "utf8" }));
  const tarball = join(out, archiveName);
  renameSync(join(staging, result.filename), tarball);
  rmSync(staging, { recursive: true });
  const bytes = readFileSync(tarball);
  const files = archiveFiles(tarball);
  const manifest = archiveManifest(tarball);
  const errors = checkInventory(manifest, files);
  if (version) {
    try {
      releasable(manifest, version);
    } catch (error) {
      errors.push(error.message);
    }
  }
  const report = {
    name: manifest.name, version: manifest.version, digest: sha256(bytes), integrity: sha512Integrity(bytes),
    size: bytes.length, unpackedSize: result.unpackedSize, files, errors,
  };
  writeFileSync(join(out, "pack-report.json"), JSON.stringify(report, null, 2) + "\n");
  return { tarball, report };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const option = flag => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const out = option("--out");
  assert.ok(out, "--out <dir> is required");
  const { tarball, report } = pack(out, option("--release"));
  for (const file of report.files) console.log(`  ${file}`);
  console.log(`${report.name}@${report.version} ${report.size} bytes sha256 ${report.digest}`);
  console.log(`tarball ${tarball}`);
  if (report.errors.length) {
    console.error(`pack: inspection failed:\n- ${report.errors.join("\n- ")}`);
    process.exit(1);
  }
  console.log("pack: inspection passed");
}
