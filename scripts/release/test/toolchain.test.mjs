import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = path => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const pin = tool => read("mise.toml").match(new RegExp(`^${tool} = "([^"]+)"$`, "m"))?.[1];

test("mise.toml matches the pins used by CI and the release workflow", () => {
  assert.equal(pin("node"), read(".node-version").trim());
  for (const manifest of ["package.json", "doc/package.json"]) {
    assert.equal(JSON.parse(read(manifest)).packageManager.split("+")[0], `pnpm@${pin("pnpm")}`, manifest);
  }
});
