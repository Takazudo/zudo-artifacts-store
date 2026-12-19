import { describe, expect, it } from "vitest";
import { canonicalDigest, canonicalJson } from "../../src/canonical.js";
import { generationRepositoryName } from "../../src/repository.js";

describe("canonicalJson", () => {
  it("sorts keys at every depth and is independent of insertion order", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, "x"], c: null } })).toBe('{"a":{"c":null,"d":[1,"x"]},"b":1}');
  });

  it("rejects values whose text form is not stable", () => {
    expect(() => canonicalJson(1.5)).toThrow();
    expect(() => canonicalJson("\ud800")).toThrow();
  });

  it("produces a stable SHA-256 digest", async () => {
    const one = await canonicalDigest({ path: "ページ.md", size: 3 });
    const two = await canonicalDigest({ size: 3, path: "ページ.md" });
    expect(one).toBe(two);
    expect(one).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("generationRepositoryName", () => {
  it("adds a generation suffix only after rotation", () => {
    const key = "a".repeat(48);
    expect(generationRepositoryName("app", key, 0)).toBe(`app-${key}`);
    expect(generationRepositoryName("app", key, 3)).toBe(`app-${key}-g3`);
    expect(generationRepositoryName("app", key, 3).length).toBeLessThanOrEqual(63);
  });

  it("refuses identifiers that are not digests", () => {
    expect(() => generationRepositoryName("app", "user@example", 0)).toThrow();
  });
});
