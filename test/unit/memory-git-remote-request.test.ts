import { describe, expect, it } from "vitest";
import { canonicalDigest, snapshotManifestDigest } from "../../src/canonical.js";
import type { JsonValue } from "../../src/snapshot.js";
import { createSmartHttpTransport } from "../../src/smart-http.js";
import { createHarness } from "../support/delivery.js";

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
      const h = createHarness({
        transport: (remote, now) => createSmartHttpTransport({
          now, fetch: ((input: RequestInfo | URL, init?: RequestInit) => remote.fetch(wrap(new Request(input, init)))) as typeof fetch,
        }),
      });
      await h.capture("post-a", 1, { "index.md": "一\n" });
      await h.capture("post-a", 2, { "index.md": "二\n" });
      const report = await h.slice();
      expect(report.entries).toEqual([{ repositoryKey: "post-a", action: "delivered", operationIds: ["post-a-op-1", "post-a-op-2"] }]);
      expect(h.remote.head("post-a")).toBe(h.store.job("post-a-op-2")!.receipt!.commit);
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
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    const snapshot = h.snapshots.captured.get("post-a/snap-1")!;
    expect(await snapshotManifestDigest(snapshot.manifest)).toBe(await canonicalDigest(snapshot.manifest as unknown as JsonValue));
  });
});
