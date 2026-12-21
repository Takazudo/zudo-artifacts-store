// Deterministic build: remove stale output, then emit ESM and declarations with tsc.
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

rmSync(new URL("../dist", import.meta.url), { recursive: true, force: true });
const require = createRequire(import.meta.url);
// TypeScript 7 no longer exports ./bin/tsc; resolve the package root and use the bin file.
const tsc = join(dirname(require.resolve("typescript/package.json")), "bin", "tsc");
execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], { stdio: "inherit" });
