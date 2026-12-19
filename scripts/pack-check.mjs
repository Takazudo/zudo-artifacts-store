// Verifies the publishable archive contains exactly the allowed files.
import { execFileSync } from "node:child_process";

const [report] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8" }));
const files = report.files.map((file) => file.path).sort();
const allowed = [/^dist\/.+\.(?:js|d\.ts)$/, /^package\.json$/, /^README\.md$/, /^CHANGELOG\.md$/, /^LICENSE$/];
const unexpected = files.filter((path) => !allowed.some((pattern) => pattern.test(path)));
const required = ["package.json", "README.md", "CHANGELOG.md", "LICENSE", "dist/index.js", "dist/index.d.ts",
  "dist/node/index.js", "dist/node/index.d.ts", "dist/testing/index.js", "dist/testing/index.d.ts"];
const missing = required.filter((path) => !files.includes(path));
if (unexpected.length > 0 || missing.length > 0) {
  console.error(JSON.stringify({ unexpected, missing }, null, 2));
  process.exit(1);
}
console.log(`pack:check ok — ${files.length} files, ${report.size} bytes packed`);
