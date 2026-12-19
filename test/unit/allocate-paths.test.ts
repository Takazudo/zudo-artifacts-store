import { describe, expect, it } from "vitest";
import { isGitDirectoryAlias } from "../../src/git/objects.js";
import { allocatePortablePaths, checkPortablePath, pathCollisionKey, portableSegment } from "../../src/paths.js";

describe("portableSegment", () => {
  it.each([
    ["ページ.md", "ページ.md"],
    ["con", "con_"],
    ["con.md", "con_.md"],
    ["CON.tar.gz", "CON_.tar.gz"],
    ["what?.md", "what%3F.md"],
    ["100%.md", "100%25.md"],
    ["a:b", "a%3Ab"],
    ["name.", "name%2E"],
    ["name ", "name%20"],
    ["..", "%2E%2E"],
    [".git", ".git_"],
    [".gitmodules", ".gitmodules_"],
  ])("maps %j to %j", (name, segment) => {
    expect(portableSegment(name)).toBe(segment);
    expect(checkPortablePath(segment).ok).toBe(true);
  });

  it("is injective for names that differ only by an escape sequence", () => {
    expect(portableSegment("a?")).not.toBe(portableSegment("a%3F"));
  });

  it("shortens over-long names deterministically and keeps the extension", () => {
    const segment = portableSegment(`${"あ".repeat(120)}.md`);
    expect(new TextEncoder().encode(segment).byteLength).toBeLessThanOrEqual(255);
    expect(segment.endsWith(".md")).toBe(true);
    expect(portableSegment(`${"あ".repeat(120)}.md`)).toBe(segment);
  });

  it("rejects empty and non-NFC names", () => {
    expect(() => portableSegment("")).toThrow();
    expect(() => portableSegment("e\u0301")).toThrow();
  });

  it.each([".git", ".GIT", ".g\u200cit", "\ufeff.git", ".gi\u200dt", ".git ", ".git.", ".GIT..", "git~1", "GIT~1", "git~1.", ".git:x", ".git::$INDEX_ALLOCATION"])(
    "never returns a .git alias for %j",
    (name) => {
      const segment = portableSegment(name);
      expect(isGitDirectoryAlias(segment)).toBe(false);
      expect(checkPortablePath(segment).ok).toBe(true);
    },
  );
});

describe("allocatePortablePaths", () => {
  const group = (parentPath: string, entries: Array<[string, string]>) => ({
    parentPath, entries: entries.map(([key, logicalPath]) => ({ key, logicalPath })),
  });

  it("returns exactly one assignment per key, echoes logicalPath and ignores unknown previous keys", () => {
    const previous = new Map([["gone", { logicalPath: "docs/old.md", path: "docs/old.md" }]]);
    const result = allocatePortablePaths(group("docs", [["p1", "docs/a.md"], ["p2", "docs/b.md"]]), previous);
    expect([...result.keys()]).toEqual(["p1", "p2"]);
    expect(result.get("p1")).toEqual({ logicalPath: "docs/a.md", path: "docs/a.md" });
    expect(result.has("gone")).toBe(false);
  });

  it("escapes only the last segment under the committed parent and keeps the extension", () => {
    const result = allocatePortablePaths(group("docs%3F", [["p1", "docs?/con.md"]]), new Map());
    expect(result.get("p1")?.path).toBe("docs%3F/con_.md");
  });

  it("keeps a committed path when a colliding sibling appears later", () => {
    const first = allocatePortablePaths(group("", [["b-key", "straße.md"]]), new Map());
    const second = allocatePortablePaths(group("", [["a-key", "strasse.md"], ["b-key", "straße.md"]]), first);
    expect(second.get("b-key")?.path).toBe("straße.md");
    const other = second.get("a-key")!.path;
    expect(other).toMatch(/^strasse~[0-9a-f]{8}\.md$/u);
    expect(pathCollisionKey(other)).not.toBe(pathCollisionKey("straße.md"));
  });

  it("re-escapes an entry whose logical path changed and leaves its siblings alone", () => {
    const first = allocatePortablePaths(group("", [["p1", "a.md"], ["p2", "b.md"]]), new Map());
    const second = allocatePortablePaths(group("", [["p1", "renamed.md"], ["p2", "b.md"]]), first);
    expect(second.get("p1")?.path).toBe("renamed.md");
    expect(second.get("p2")?.path).toBe("b.md");
  });

  it("recomputes the segment when the committed parent moved", () => {
    const first = allocatePortablePaths(group("old", [["p1", "old/a.md"]]), new Map());
    const second = allocatePortablePaths(group("new", [["p1", "old/a.md"]]), first);
    expect(second.get("p1")?.path).toBe("new/a.md");
  });

  it("is independent of entry order", () => {
    const a = allocatePortablePaths(group("", [["x", "Readme.md"], ["y", "README.md"]]), new Map());
    const b = allocatePortablePaths(group("", [["y", "README.md"], ["x", "Readme.md"]]), new Map());
    expect(a.get("x")).toEqual(b.get("x"));
    expect(a.get("y")).toEqual(b.get("y"));
  });

  it("is independent of entry order even when previous paths collide", () => {
    const previous = new Map([
      ["k1", { logicalPath: "A.md", path: "A.md" }],
      ["k2", { logicalPath: "a.md", path: "a.md" }],
    ]);
    const forward = allocatePortablePaths(group("", [["k1", "A.md"], ["k2", "a.md"]]), previous);
    const backward = allocatePortablePaths(group("", [["k2", "a.md"], ["k1", "A.md"]]), previous);
    expect(forward.get("k1")).toEqual(backward.get("k1"));
    expect(forward.get("k2")).toEqual(backward.get("k2"));
    expect(forward.get("k1")?.path).toBe("A.md");
  });

  it("rejects duplicate keys and mixed logical parents", () => {
    expect(() => allocatePortablePaths(group("", [["k", "a.md"], ["k", "b.md"]]), new Map())).toThrow();
    expect(() => allocatePortablePaths(group("", [["k", "a/x.md"], ["j", "b/y.md"]]), new Map())).toThrow();
  });
});
