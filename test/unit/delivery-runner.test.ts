import { describe, expect, it } from "vitest";
import { deliveryStatus } from "../../src/delivery.js";
import { parseCommitHeader } from "../../src/git/commit.js";
import { encodeBlob, encodeTree } from "../../src/git/objects.js";
import { encodeCommit } from "../../src/git/commit.js";
import { createSmartHttpTransport } from "../../src/smart-http.js";
import { faultInjectingStore } from "../../src/testing/index.js";
import { createHarness, signature } from "../support/delivery.js";

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe("runDeliverySlice", () => {
  it("delivers a queued prefix as chained commits in one push with one receipt each", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "index.md": "一\n" });
    await h.capture("post-a", 2, { "index.md": "二\n", "日本語/ノート.md": "メモ" });
    await h.capture("post-a", 3, { "index.md": "三\n", "日本語/ノート.md": "メモ" });
    const report = await h.slice();
    expect(report.outcome).toBe("done");
    expect(report.entries).toEqual([{ repositoryKey: "post-a", action: "delivered", operationIds: ["post-a-op-1", "post-a-op-2", "post-a-op-3"] }]);
    expect(h.remote.pushCount("post-a")).toBe(1);
    const receipts = [1, 2, 3].map((n) => h.store.job(`post-a-op-${n}`)!.receipt!);
    expect(receipts.map((r) => r.parent)).toEqual([null, receipts[0]!.commit, receipts[1]!.commit]);
    expect(h.remote.head("post-a")).toBe(receipts[2]!.commit);
    expect(h.store.head("post-a")).toBe(receipts[2]!.commit);
    const message = decode(h.remote.object("post-a", receipts[1]!.commit)!.content);
    expect(message).toContain("Checkpoint 2\n\nCheckpoint-Id: cp-2\nZas-Operation: post-a-op-2\nZas-Snapshot: ");
    expect(deliveryStatus(h.store.job("post-a-op-3")!.state, true)).toBe("delivered");
  });

  it("keeps independent repositories independent", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    await h.capture("post-b", 1, { "b.md": "b" });
    h.remote.inject({ kind: "capacity-repository" });
    const report = await h.slice();
    expect(report.entries.map((e) => [e.repositoryKey, e.action])).toEqual([["post-a", "refused"], ["post-b", "delivered"]]);
  });

  it("does nothing and reports disabled without a destination", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    h.destinations.disabled.add("post-a");
    const report = await h.slice();
    expect(report.outcome).toBe("disabled");
    expect(h.store.job("post-a-op-1")!.state).toBe("queued");
    expect(h.remote.requests).toHaveLength(0);
  });

  it("reconciles a lost response as present without pushing again", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    h.remote.inject({ kind: "drop-response" });
    expect((await h.slice()).entries[0]!.action).toBe("unknown");
    expect(h.store.job("post-a-op-1")!.state).toBe("unknown");
    expect(deliveryStatus("unknown", true)).toBe("delivery-pending");
    const report = await h.slice();
    expect(report.entries[0]!.action).toBe("reconciled-present");
    expect(h.store.job("post-a-op-1")!.receipt!.recovered).toBe(true);
    expect(h.remote.pushCount("post-a")).toBe(1);
  });

  it("reconciles a truncated report the same way", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    h.remote.inject({ kind: "truncate-response" });
    expect((await h.slice()).entries[0]!.action).toBe("unknown");
    expect((await h.slice()).entries[0]!.action).toBe("reconciled-present");
  });

  it("resends the identical commit only after proving nothing landed", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    h.transport.inject({ kind: "lose-response" });
    h.remote.inject({ kind: "server-error" });
    expect((await h.slice()).entries[0]!.action).toBe("unknown");
    expect(h.remote.head("post-a")).toBeNull();
    const firstCommit = h.transport.pushes[0]!.intendedHead;
    const report = await h.slice();
    expect(report.entries.map((e) => e.action)).toEqual(["reconciled-absent", "delivered"]);
    expect(h.remote.head("post-a")).toBe(firstCommit);
  });

  it("recovers when the push landed but the receipt write failed", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    const report = await h.slice({ store: faultInjectingStore(h.store, { failFinish: 1 }) });
    expect(report.entries[0]!.action).toBe("receipt-unrecorded");
    expect(h.store.job("post-a-op-1")!.state).toBe("dispatched");
    // Nothing is resent while the lease holds.
    expect((await h.slice()).entries).toEqual([]);
    h.time.advance(61_000);
    expect((await h.slice()).entries[0]!.action).toBe("reconciled-present");
    expect(h.remote.pushCount("post-a")).toBe(1);
    expect(h.store.head("post-a")).toBe(h.remote.head("post-a"));
  });

  it("reports a destination conflict when another writer moved the head, and never forces", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    await h.slice();
    const theirs = encodeCommit({ tree: encodeTree([]).id, parent: h.remote.head("post-a"), author: signature, committer: signature, message: "elsewhere", trailers: [] });
    h.remote.putObject("post-a", encodeTree([]));
    h.remote.putObject("post-a", theirs);
    h.remote.setHead("post-a", theirs.id);
    await h.capture("post-a", 2, { "a.md": "b" });
    const report = await h.slice();
    expect(report.entries[0]).toMatchObject({ action: "conflict", errorClass: "destination-conflict" });
    expect(h.remote.head("post-a")).toBe(theirs.id);
    expect(deliveryStatus(h.store.job("post-a-op-2")!.state, true)).toBe("destination-conflict");
  });

  it("treats a head that moved during the push as a conflict, not a success", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    const blob = encodeBlob(new TextEncoder().encode("x"));
    const tree = encodeTree([{ name: "x", mode: "100644", id: blob.id }]);
    const theirs = encodeCommit({ tree: tree.id, parent: null, author: signature, committer: signature, message: "racer", trailers: [] });
    for (const object of [blob, tree, theirs]) h.remote.putObject("post-a", object);
    h.remote.inject({ kind: "move-head", head: theirs.id });
    const report = await h.slice();
    expect(report.entries[0]!.action).toBe("conflict");
    expect(h.remote.head("post-a")).toBe(theirs.id);
  });

  it("maps capacity refusals to their own states and waits for an operator", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    await h.capture("post-b", 1, { "b.md": "b" });
    h.remote.inject({ kind: "capacity-repository" }, { kind: "capacity-account" });
    await h.slice();
    expect(h.store.job("post-a-op-1")!.state).toBe("repository-capacity");
    expect(h.store.job("post-b-op-1")!.state).toBe("account-capacity");
    h.time.advance(24 * 3_600_000);
    expect((await h.slice()).entries).toEqual([]);
    expect(await h.store.operatorRetry("post-a")).toBe(1);
    expect((await h.slice()).entries[0]!.action).toBe("delivered");
  });

  it("backs off on an expired credential and escalates a refusal that keeps recurring", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    const expired = { token: "x", expiresAt: new Date(h.time.now() - 1).toISOString() };
    const destinations = { resolve: async () => ({ repository: h.repository("post-a"), credential: expired }) };
    const report = await h.slice({ destinations, maxAttempts: 3 });
    expect(report.entries[0]).toMatchObject({ action: "retry-wait", errorClass: "credential-expired" });
    expect(h.store.job("post-a-op-1")!.retryAt).toBe(h.time.now() + 30_000);
    h.time.advance(30_000);
    await h.slice({ destinations, maxAttempts: 3 });
    expect(h.store.job("post-a-op-1")!.retryAt).toBe(h.time.now() + 60_000);
    h.time.advance(60_000);
    const last = await h.slice({ destinations, maxAttempts: 3 });
    expect(last.entries[0]).toMatchObject({ action: "refused", errorClass: "retry-exhausted" });
    expect(deliveryStatus(h.store.job("post-a-op-1")!.state, true)).toBe("delivery-failed");
  });

  it("escalates an unrecognised refusal instead of retrying forever", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    for (let attempt = 1; attempt <= 2; attempt++) {
      h.remote.inject({ kind: "refuse-text", text: "quota policy violation 42" });
      const report = await h.slice({ maxAttempts: 2 });
      expect(report.entries[0]!.errorClass).toBe(attempt < 2 ? "transient" : "retry-exhausted");
      h.time.advance(3_600_000);
    }
    expect(h.store.job("post-a-op-1")!.state).toBe("failed");
  });

  it("serializes duplicate runners through the lease", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    h.store.enqueue((await h.capture("post-a", 2, { "a.md": "b" })));
    const [one, two] = await Promise.all([h.slice(), h.slice()]);
    const actions = [...one.entries, ...two.entries].map((e) => e.action);
    expect(actions).toEqual(["delivered"]);
    expect(h.remote.pushCount("post-a")).toBe(1);
  });

  it("splits a batch over the delivery budget into one push per lease", async () => {
    const h = createHarness();
    for (let n = 1; n <= 5; n++) await h.capture("post-a", n, { [`f${n}.md`]: `${n}`.repeat(1000), "shared.md": "s" });
    const report = await h.slice({ budget: { maxObjectsPerPush: 9 } });
    expect(report.entries.map((e) => e.operationIds.length)).toEqual([2]);
    while ((await h.slice({ budget: { maxObjectsPerPush: 9 } })).entries.length > 0);
    expect([1, 2, 3, 4, 5].every((n) => h.store.job(`post-a-op-${n}`)!.state === "delivered")).toBe(true);
    expect(h.remote.pushCount("post-a")).toBe(3);
  });

  it("refuses a single snapshot larger than the budget instead of splitting it", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a".repeat(5000) });
    const report = await h.slice({ budget: { maxPackBytes: 1000 } });
    expect(report.entries[0]).toMatchObject({ action: "invalid", errorClass: "invalid-input", reason: "snapshot-over-push-budget" });
    expect(h.remote.requests).toHaveLength(0);
  });

  it("isolates a snapshot that fails verification and delivers the intents before it", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    const bad = await h.capture("post-a", 2, { "a.md": "b" });
    await h.capture("post-a", 3, { "a.md": "c" });
    h.snapshots.captured.get(bad.snapshotRef)!.bytes.set("a.md", new TextEncoder().encode("tampered"));
    await h.slice();
    const second = await h.slice();
    expect(h.store.job("post-a-op-1")!.state).toBe("delivered");
    expect(second.entries[0]).toMatchObject({ action: "invalid", errorClass: "integrity", operationIds: ["post-a-op-2"] });
    expect(h.store.job("post-a-op-2")!.state).toBe("failed");
    expect(h.store.job("post-a-op-3")!.state).toBe("queued");
  });

  it("refuses a manifest that does not match the captured digest", async () => {
    const h = createHarness();
    const intent = await h.capture("post-a", 1, { "a.md": "a" });
    h.snapshots.captured.get(intent.snapshotRef)!.manifest.files.push({ path: "b.md", mode: "100644", byteLength: 0, sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" });
    h.snapshots.captured.get(intent.snapshotRef)!.bytes.set("b.md", new Uint8Array());
    expect((await h.slice()).entries[0]).toMatchObject({ action: "invalid", errorClass: "integrity" });
  });

  it("refuses an application trailer that uses a reserved key", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" }, { trailers: [{ key: "Zas-Operation", value: "spoof" }] });
    expect((await h.slice()).entries[0]).toMatchObject({ action: "invalid", errorClass: "invalid-input" });
  });

  it("sends only objects missing from the parent tree when a remote reader is given", async () => {
    const h = createHarness();
    const files: Record<string, string> = {};
    for (let i = 0; i < 50; i++) files[`dir${i % 5}/page-${i}.md`] = `page ${i}`;
    await h.capture("post-a", 1, files);
    await h.slice({ remote: h.remote.reader });
    await h.capture("post-a", 2, { ...files, "dir3/page-3.md": "edited" });
    await h.slice({ remote: h.remote.reader });
    const second = [...(h.transport.pushes[1]!.objects as Iterable<{ type: string }>)];
    // The edited blob, its directory tree, the root tree and the commit; the unchanged directories and the asset manifest are not resent.
    expect(second.map((o) => o.type).sort()).toEqual(["blob", "commit", "tree", "tree"]);
    expect(h.store.job("post-a-op-2")!.state).toBe("delivered");
  });

  it("proves a lost push present through a newer head when a remote reader is given", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    h.remote.inject({ kind: "drop-response" });
    await h.slice();
    const ours = h.remote.head("post-a")!;
    const later = encodeCommit({ tree: parseCommitHeader(h.remote.object("post-a", ours)!.content).tree, parent: ours, author: signature, committer: signature, message: "later", trailers: [] });
    h.remote.putObject("post-a", later);
    h.remote.setHead("post-a", later.id);
    const withReader = await h.slice({ remote: h.remote.reader });
    expect(withReader.entries[0]!.action).toBe("reconciled-present");
    expect(h.store.job("post-a-op-1")!.receipt!.commit).toBe(ours);
  });

  it("calls a lost push diverged when the head moved elsewhere", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    h.transport.inject({ kind: "lose-response" });
    h.remote.inject({ kind: "server-error" });
    await h.slice();
    const tree = encodeTree([]);
    const theirs = encodeCommit({ tree: tree.id, parent: null, author: signature, committer: signature, message: "other", trailers: [] });
    h.remote.putObject("post-a", tree);
    h.remote.putObject("post-a", theirs);
    h.remote.setHead("post-a", theirs.id);
    const report = await h.slice({ remote: h.remote.reader });
    expect(report.entries[0]).toMatchObject({ action: "reconciled-diverged", errorClass: "destination-conflict" });
    expect(h.store.job("post-a-op-1")!.state).toBe("conflict");
  });

  it("aborts a push that would outlive its lease and reports it unknown", async () => {
    // The POST is held longer than the 500 ms the lease leaves after its safety margin.
    const h = createHarness({
      transport: (remote, now) => createSmartHttpTransport({
        now,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.method === "POST") {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, 1_500);
              init.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal!.reason); });
            });
          }
          return remote.fetch(input, init);
        }) as typeof fetch,
      }),
    });
    await h.capture("post-a", 1, { "a.md": "a" });
    const report = await h.slice({ leaseMs: 1_500 });
    expect(report.entries[0]!.action).toBe("unknown");
    expect(h.remote.head("post-a")).toBeNull();
  });

  it("treats a gateway error after sending as unknown and reconciles before resending", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    h.remote.inject({ kind: "server-error" });
    expect((await h.slice()).entries[0]!.action).toBe("unknown");
    expect((await h.slice()).entries.map((e) => e.action)).toEqual(["reconciled-absent", "delivered"]);
  });

  it("stops at the deadline and at maxRepositories", async () => {
    const h = createHarness();
    for (const key of ["a", "b", "c"]) await h.capture(key, 1, { "x.md": key });
    expect((await h.slice({ maxRepositories: 2 })).entries).toHaveLength(2);
    const late = await h.slice({ maxMs: 0 });
    expect(late.outcome).toBe("deadline");
    expect(late.entries).toHaveLength(0);
  });

  it("stops at a destination generation boundary", async () => {
    const h = createHarness();
    await h.capture("post-a", 1, { "a.md": "a" });
    await h.capture("post-a", 2, { "a.md": "b" }, { destinationGeneration: 1 });
    const report = await h.slice();
    expect(report.entries[0]!.operationIds).toEqual(["post-a-op-1"]);
    expect(h.store.job("post-a-op-2")!.state).toBe("queued");
  });
});
