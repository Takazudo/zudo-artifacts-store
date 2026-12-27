import assert from "node:assert/strict";
import {
  lstatSync,
  readdirSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, dirname } from "node:path";
export const names = [
  "l-release",
  "l-release-audit",
  "l-release-recover",
  "l-zudo-bump",
  "l-deps-bump",
];
const alias = "l-make-release";
// This dependency-free checker accepts a flat frontmatter mapping. Do not
// guess at YAML aliases, flow mappings, folded values or escaped keys.
function registration(file) {
  const invalid = "unsupported skill frontmatter: " + file;
  const lines = readFileSync(file, "utf8")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/);
  assert(lines.shift() === "---", invalid);
  const end = lines.indexOf("---");
  assert(end >= 0, invalid);
  let name;
  for (const line of lines.slice(0, end)) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const field = /^(?:"([\w-]+)"|'([\w-]+)'|([\w-]+))[ \t]*:[ \t]+(.+)$/.exec(
      line,
    );
    assert(field, invalid);
    const key = field[1] ?? field[2] ?? field[3];
    const value = field[4].trim();
    assert(value && !/^[&*!>|{\[]/.test(value), invalid);
    if (key !== "name") continue;
    const scalar = /^(?:"([\w.-]+)"|'([\w.-]+)'|([\w.-]+))(?:\s+#.*)?$/.exec(
      value,
    );
    assert(scalar && !name, invalid);
    name = scalar[1] ?? scalar[2] ?? scalar[3];
  }
  assert(name, invalid);
  return name;
}

function* skillFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    assert(!entry.isSymbolicLink(), "symlink in skills: " + file);
    if (entry.isDirectory()) yield* skillFiles(file);
    else if (entry.name === "SKILL.md") {
      assert(entry.isFile(), file);
      yield file;
    }
  }
}

export function check(root = ".", write = false) {
  const stat = (p) => lstatSync(join(root, p), { throwIfNoEntry: false });
  function regular(p) {
    if (p === ".") return;
    regular(dirname(p));
    assert(!stat(p)?.isSymbolicLink(), "symlink: " + p);
  }
  function read(p) {
    regular(p);
    assert(stat(p)?.isFile(), p);
    return readFileSync(join(root, p), "utf8");
  }
  for (const dir of ["", "doc"]) {
    const guide = read(join(dir, "AGENTS.md"));
    assert(!/CLAUDE\.md|@AGENTS\.md/i.test(guide));
    assert.equal(read(join(dir, "CLAUDE.md")), "@AGENTS.md\n");
    if (!dir)
      for (const name of names)
        assert(guide.includes(".agents/skills/" + name + "/SKILL.md"));
  }
  // Check frontmatter before generating anything. A second registration
  // can use an unrelated directory name or an alternate nested path.
  const managed = new Set([...names, alias]);
  for (const client of [".agents", ".claude", ".grok", ".codex"]) {
    const dir = join(client, "skills");
    regular(dir);
    if (!stat(dir)) continue;
    for (const file of skillFiles(join(root, dir))) {
      const declared = registration(file);
      if (managed.has(declared)) {
        assert(
          client !== ".codex" && file === join(root, dir, declared, "SKILL.md"),
          "duplicate registration: " + file,
        );
      } else {
        for (const name of managed)
          assert(
            file !== join(root, dir, name, "SKILL.md"),
            "unrelated registration: " + file,
          );
      }
    }
  }
  const bodies = new Set();
  for (const name of [...names, alias]) {
    const target = name === alias ? "l-release" : name;
    const path = ".agents/skills/" + target + "/SKILL.md";
    const source = read(path);
    assert(source.startsWith("---\nname: " + target + "\ndescription: "));
    const body = source.split("\n---\n")[1]?.trim();
    assert(
      body && !body.includes("SKILL.md") && !body.includes("../../../"),
      path,
    );
    if (name !== alias) {
      assert(!bodies.has(body));
      bodies.add(body);
    }
    assert(!stat(".codex/skills/" + name));
    for (const client of [
      ".claude",
      ".grok",
      ...(name === alias ? [".agents"] : []),
    ]) {
      const file = client + "/skills/" + name + "/SKILL.md";
      const expected = [
        "---",
        "name: " + name,
        source.split("\n")[2],
        "disable-model-invocation: true",
        "---",
        "",
        "Read [the canonical skill](../../../" + path + ")",
        "from repository root at " + path + ".",
        "Stop if missing. Forward all original arguments unchanged, including $ARGUMENTS.",
        "",
      ].join("\n");
      regular(file);
      if (write) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), expected);
      }
      assert.equal(read(file), expected, file);
    }
  }
}
if (import.meta.main) check(".", process.argv.includes("--write"));
