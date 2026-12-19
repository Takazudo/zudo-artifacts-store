import { createHash, randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { createSha1, createSha256 } from "../../src/hash.js";
it("matches node:crypto for SHA-1 and SHA-256 across block boundaries and chunkings", () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 100000]) {
    const d = randomBytes(n);
    const s1 = createSha1(); const s2 = createSha256();
    for (let i = 0; i < n; i += 37) { s1.update(d.subarray(i, i + 37)); s2.update(d.subarray(i, i + 37)); }
    expect(s1.hex()).toBe(createHash("sha1").update(d).digest("hex"));
    expect(s2.hex()).toBe(createHash("sha256").update(d).digest("hex"));
  }
});
