import { describe, expect, it } from "vitest";
import { canonicalDigest, snapshotManifestDigest } from "../../src/canonical.js";
import type { JsonValue } from "../../src/snapshot.js";
import { createSmartHttpTransport } from "../../src/smart-http.js";
import { pushPrepared } from "../../src/push.js";
import { commit, createHarness, full } from "../support/repository.js";

/** A Request from another realm: same fields, but not an instance of this realm's Request. */
function foreignRequest(request: Request): Request {
  const copy = request.clone();
  return {
    url: copy.url, method: copy.method, headers: copy.headers, signal: copy.signal,
    arrayBuffer: () => copy.arrayBuffer(), clone: () => foreignRequest(copy),
  } as unknown as Request;
}

describe("memory Git remote fetch input", () => {
  for (const [name, wrap] of [
    ["a Request object", (request: Request) => request],
    ["a Request from another realm", foreignRequest],
  ] as const) {
    it(`accepts ${name}, as a Workers runtime simulator passes it`, async () => {
      const h = createHarness();
      const transport = createSmartHttpTransport({
        now: () => 0, fetch: ((input: RequestInfo | URL, init?: RequestInit) => h.remote.fetch(wrap(new Request(input, init)))) as typeof fetch,
      });
      const prepared = await h.prepared([commit("1", await full({ "index.md": "一\n" })), commit("2", await full({ "index.md": "二\n" }))]);
      const result = await pushPrepared(prepared, { transport, credential: h.remote.issueCredential(), remote: h.reader });
      expect(result.kind).toBe("committed");
      expect(h.head()).toBe(prepared.head);
      expect(h.remote.requests.map((r) => r.method)).toEqual(["GET", "POST"]);
    });
  }

  it("fails an aborted foreign Request before it reaches the server", async () => {
    const h = createHarness();
    const controller = new AbortController();
    controller.abort(new DOMException("stop", "AbortError"));
    const request = foreignRequest(new Request("https://example.invalid/", { signal: controller.signal }));
    await expect(h.remote.fetch(request)).rejects.toThrow("stop");
    expect(h.remote.requests).toEqual([]);
  });
});

describe("snapshotManifestDigest", () => {
  it("takes a manifest without a cast and equals its canonical digest", async () => {
    const { manifest } = await full({ "a.md": "a" });
    expect(await snapshotManifestDigest(manifest)).toBe(await canonicalDigest(manifest as unknown as JsonValue));
  });
});
