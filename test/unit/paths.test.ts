import { describe, expect, it } from "vitest";
import { checkPortablePath, pathCollisionKey } from "../../src/paths.js";

describe("checkPortablePath", () => {
  it.each([
    "README.md",
    "pages/日本語のページ.md",
    "a/b/c/d.json",
    "assets/写真 1.png",
    ".zudo-artifacts/assets.json",
  ])("accepts %s", (path) => {
    expect(checkPortablePath(path)).toEqual({ ok: true, path });
  });

  it.each([
    ["", "empty"],
    ["/abs", "absolute"],
    ["a//b", "empty-segment"],
    ["a/../b", "dot-segment"],
    ["./a", "dot-segment"],
    [".git/config", "reserved-git-name"],
    ["x/.GIT", "reserved-git-name"],
    ["GIT~1/x", "reserved-git-name"],
    [".gitmodules", "reserved-git-name"],
    [".g\u200cit/x", "reserved-git-name"],
    ["\ufeff.GIT", "reserved-git-name"],
    [".git:stream", "reserved-git-name"],
    ["a\u0000b", "control-character"],
    ["a\\b", "unportable-character"],
    ["what?.md", "unportable-character"],
    ["name.", "trailing-dot-or-space"],
    ["name ", "trailing-dot-or-space"],
    ["con", "windows-device-name"],
    ["dir/LPT1.txt", "windows-device-name"],
    ["e\u0301.md", "not-nfc"],
    ["\ud800.md", "ill-formed-unicode"],
    [`${"あ".repeat(86)}.md`, "too-long"],
  ])("rejects %j as %s", (path, problem) => {
    expect(checkPortablePath(path)).toEqual({ ok: false, problem });
  });

  it("rejects non-strings", () => {
    expect(checkPortablePath(42)).toEqual({ ok: false, problem: "not-a-string" });
  });
});

describe("pathCollisionKey", () => {
  it("folds case and German sharp s", () => {
    expect(pathCollisionKey("Readme.md")).toBe(pathCollisionKey("README.MD"));
    expect(pathCollisionKey("straße")).toBe(pathCollisionKey("STRASSE"));
  });

  it("keeps distinct Japanese names distinct", () => {
    expect(pathCollisionKey("ページ")).not.toBe(pathCollisionKey("ぺーじ"));
  });
});
