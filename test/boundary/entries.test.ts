import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const dist = join(root, "dist");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
// Static `from` imports/exports, side-effect imports, dynamic imports and require calls.
const IMPORT = /(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)|\brequire\(\s*["']([^"']+)["']\s*\)/g;
// Node-only globals that a Worker does not provide.
const NODE_GLOBAL = /\b(?:Buffer|process|__dirname|__filename|global|setImmediate)\b\s*[.([]|\brequire\s*\(/;

/** Every module reachable from an entry, following relative imports in the built output. */
function graph(entry: string): Map<string, string[]> {
  const seen = new Map<string, string[]>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    const specifiers = [...readFileSync(file, "utf8").matchAll(IMPORT)].map((m) => (m[1] ?? m[2] ?? m[3] ?? m[4])!);
    seen.set(file, specifiers);
    for (const s of specifiers) if (s.startsWith(".")) visit(resolve(dirname(file), s));
  };
  visit(entry);
  return seen;
}

function bareImports(entry: string): string[] {
  return [...graph(entry).values()].flat().filter((s) => !s.startsWith("."));
}

describe("package exports", () => {
  it("declares a types condition on every entry", () => {
    for (const [key, value] of Object.entries(pkg.exports)) {
      if (key === "./package.json") continue;
      expect(value).toHaveProperty("types");
    }
  });

  it("resolves every entry to built files", () => {
    for (const value of Object.values(pkg.exports)) {
      if (typeof value === "string") continue;
      for (const target of Object.values(value as Record<string, string>)) {
        expect(statSync(join(root, target)).isFile()).toBe(true);
      }
    }
  });

  it("keeps the default and testing entries free of Node built-ins and dependencies", () => {
    for (const entry of ["index.js", "testing/index.js"]) {
      expect(bareImports(join(dist, entry)), entry).toEqual([]);
    }
  });

  it("uses no Node globals in the default and testing entries", () => {
    for (const entry of ["index.js", "testing/index.js"]) {
      for (const file of graph(join(dist, entry)).keys()) {
        const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
        expect(NODE_GLOBAL.test(code), relative(dist, file)).toBe(false);
      }
    }
  });

  it("detects the import and global forms it guards against", () => {
    const sample = 'import "node:fs";\nexport const x = Buffer.from("a");\nconst y = await import("node:os");';
    expect([...sample.matchAll(IMPORT)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4])).toEqual(["node:fs", "node:os"]);
    expect(NODE_GLOBAL.test(sample)).toBe(true);
  });

  it("never reaches the node entry from the default entry", () => {
    const files = [...graph(join(dist, "index.js")).keys()].map((file) => relative(dist, file));
    expect(files.some((file) => file.startsWith("node/"))).toBe(false);
  });

  it("allows only node: built-ins in the node entry", () => {
    for (const specifier of bareImports(join(dist, "node/index.js"))) expect(specifier).toMatch(/^node:/);
  });

  it("has no runtime dependencies", () => {
    expect(pkg.dependencies ?? {}).toEqual({});
  });

  it("imports cleanly at runtime", async () => {
    const main = await import(join(dist, "index.js"));
    expect(typeof main.checkPortablePath).toBe("function");
    // Shared helpers stay internal.
    for (const name of ["clampBudget", "checkFileRecord", "remoteTreeEntry", "TreeEditor", "readRemote"]) expect(main).not.toHaveProperty(name);
    const testing = await import(join(dist, "testing/index.js"));
    expect(typeof testing.createMemoryGitRemote).toBe("function");
    await import(join(dist, "node/index.js"));
  });

  it("ships no test sources", () => {
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
      .flatMap((d) => d.isDirectory() ? walk(join(dir, d.name)) : [join(dir, d.name)]);
    expect(walk(dist).filter((f) => /__tests__|\.test\./.test(f))).toEqual([]);
  });
});
