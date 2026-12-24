import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";

const snippets = route => [...readFileSync("src/content/docs/" + route + ".mdx", "utf8")
  .matchAll(/```ts\n([^]*?)```/g)].map(match => match[1]);
const [quick] = snippets("getting-started/quick-start");
const [status, recovery] = snippets("guides/delivery");
const saved = quick.match(/const outcome = await push\(\);\n.*\n/)[0];
const retry = quick.replace(saved, recovery);
assert.notEqual(quick, retry);
const dir = mkdtempSync(".examples-");
try {
  const paths = [quick, retry, status, ...snippets("reference/runtime")].map((code, i) => {
    const path = dir + "/" + i + ".mts";
    writeFileSync(path, code);
    return path;
  });
  execFileSync("tsc", ["--ignoreConfig", "--noEmit", "--strict", "--target", "es2023", "--lib", "es2023,dom,esnext.disposable", "--module", "nodenext", ...paths], { stdio: "inherit" });
  for (const path of paths) execFileSync(process.execPath, [path], { stdio: "inherit" });
} finally {
  rmSync(dir, { recursive: true });
}
