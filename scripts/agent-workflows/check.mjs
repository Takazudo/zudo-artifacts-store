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
export function check(root = ".", write = false) {
  const stat = (p) => lstatSync(join(root, p), { throwIfNoEntry: false });
  function regular(p) {
    for (let d = p; d !== "."; d = dirname(d))
      assert(!stat(d)?.isSymbolicLink(), d);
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
    if (!stat(dir)) continue;
    regular(dir);
    for (const entry of readdirSync(join(root, dir), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (entry.name !== "SKILL.md" || !entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      const header = readFileSync(file, "utf8").match(
        /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\s*$/m,
      )?.[1];
      if (!header) continue;
      for (const match of header.matchAll(
        /^[ \t]*["']?name["']?[ \t]*:[ \t]*["']?([\w-]+)["']?[ \t]*(?:#.*)?\r?$/gm,
      )) {
        const declared = match[1];
        if (managed.has(declared)) {
          assert(
            client !== ".codex" &&
              file === join(root, dir, declared, "SKILL.md"),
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
