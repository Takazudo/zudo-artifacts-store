import { describe, expect, it } from "vitest";
import * as old from "zudo-artifacts-store-0.1";
import * as oldTesting from "zudo-artifacts-store-0.1/testing";
import { sha256Hex } from "../../src/canonical.js";
import { splitCommitMessage } from "../../src/git/commit.js";
import { readCommittedFile, walkCommits } from "../../src/history.js";
import type { FullContent } from "../../src/prepare.js";
import { changes, commit, createHarness, full, noAssets, signature } from "../support/repository.js";

describe("readCommittedFile", () => {
  it.each(["本文の最後に改行なし", "ends with a newline\n", "\n\n", "", "\r\nmixed\n\r"])("returns the exact bytes of %j", async (text) => {
    const h = createHarness();
    const id = await h.save(commit("1", await full({ "記事/article.md": text })));
    await h.save(commit("2", await full({ "記事/article.md": "later" })));
    const bytes = await readCommittedFile({ remote: h.reader, repository: h.repository, commit: id, path: "記事/article.md", sha256: await sha256Hex(text) });
    expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)).toBe(text);
  });

  it("refuses a mismatch and a missing file, and tells an outage apart", async () => {
    const h = createHarness();
    const id = await h.save(commit("1", await full({ "a.md": "a", "dir/b.md": "b" })));
    const read = (path: string, overrides = {}) => readCommittedFile({ remote: h.reader, repository: h.repository, commit: id, path, sha256: "0".repeat(64), ...overrides });
    await expect(read("a.md")).rejects.toMatchObject({ errorClass: "integrity" });
    await expect(read("b.md")).rejects.toMatchObject({ errorClass: "integrity" });
    await expect(read("dir")).rejects.toMatchObject({ errorClass: "integrity" });
    await expect(read("a.md/x")).rejects.toMatchObject({ errorClass: "integrity" });
    await expect(read("a.md", { remote: { ...h.reader, readBlob: async () => null } })).rejects.toMatchObject({ errorClass: "transient" });
    const corrupt = { ...h.reader, readBlob: async () => new TextEncoder().encode("x") };
    await expect(read("a.md", { remote: corrupt, sha256: await sha256Hex("x") })).rejects.toMatchObject({ errorClass: "integrity" });
  });
});

describe("walkCommits", () => {
  it("lists newer commits with their parsed trailers", async () => {
    const h = createHarness();
    const first = await h.save(commit("1", await full({ "a.md": "1" })));
    await h.save(commit("2", await full({ "a.md": "2" }), { message: "題名\n\n本文\n\nNote: not a trailer block" }));
    const head = await h.save(commit("3", await changes({ "a.md": "3" })));
    const walk = await walkCommits({ remote: h.reader, repository: h.repository, from: head, until: first });
    expect(walk.complete).toBe(true);
    expect(walk.commits.map((c) => c.trailers.find((t) => t.key === "Zas-Operation")?.value)).toEqual(["3", "2"]);
    expect(walk.commits[0]!.id).toBe(head);
    expect(walk.commits[1]).toMatchObject({ message: "題名\n\n本文\n\nNote: not a trailer block", author: signature, parents: [first] });
    expect(walk.commits[1]!.trailers[0]).toEqual({ key: "App-Version", value: "2" });
  });

  it("says when it did not reach the wanted commit", async () => {
    const h = createHarness();
    await h.save(commit("1", await full({ "a.md": "1" })));
    const head = await h.save(commit("2", await full({ "a.md": "2" })));
    const walk = (overrides: object) => walkCommits({ remote: h.reader, repository: h.repository, from: head, until: null, ...overrides });
    expect(await walk({})).toMatchObject({ complete: true, commits: [{ id: head }, {}] });
    expect(await walk({ limit: 1 })).toMatchObject({ complete: false, commits: [{ id: head }] });
    expect((await walk({ until: "f".repeat(40) })).complete).toBe(false);
    expect(await walk({ until: head })).toEqual({ commits: [], complete: true });
  });
});

describe("walkCommits past a merge", () => {
  it("is not complete, because the other parents are not listed", async () => {
    const h = createHarness();
    const first = await h.save(commit("1", await full({ "a.md": "1" })));
    const head = await h.save(commit("2", await full({ "a.md": "2" })));
    const remote: typeof h.reader = {
      ...h.reader,
      readCommit: async (repository, id) => {
        const found = await h.reader.readCommit(repository, id);
        return found && id === head ? { ...found, parents: [...found.parents, "f".repeat(40)] } : found;
      },
    };
    const walked = await walkCommits({ remote, repository: h.repository, from: head, until: first });
    expect(walked).toMatchObject({ complete: false, commits: [{ id: head }] });
  });
});

describe("splitCommitMessage", () => {
  it("takes only a last paragraph of trailers", () => {
    expect(splitCommitMessage("Subject: one\n")).toEqual({ message: "Subject: one", trailers: [] });
    expect(splitCommitMessage("Subject\n\nA: 1\nB: two words\n")).toEqual({ message: "Subject", trailers: [{ key: "A", value: "1" }, { key: "B", value: "two words" }] });
    expect(splitCommitMessage("Subject\n\nA: 1\nplain")).toEqual({ message: "Subject\n\nA: 1\nplain", trailers: [] });
  });
});

describe("a repository written by 0.1.1", () => {
  it("is read, continued and keeps its layout", async () => {
    const h = createHarness();
    const store = oldTesting.createMemoryDeliveryStore();
    const contents = new Map<string, FullContent>([["1", await full({ "article.md": "一\n" })], ["2", await full({ "article.md": "二" })]]);
    for (const [id, content] of contents) {
      store.enqueue({
        operationId: id, repositoryKey: "post", destinationGeneration: 0, sequence: Number(id), ownershipScope: "s", aggregateId: "post", sourceRevision: id,
        snapshotRef: id, snapshotDigest: await old.snapshotManifestDigest(content.manifest), author: signature, committer: signature, message: `Old ${id}`, trailers: [],
      });
    }
    const report = await old.runDeliverySlice({
      store, transport: old.createSmartHttpTransport({ fetch: h.remote.fetch }), now: Date.now, maxMs: 10_000, maxRepositories: 1, leaseMs: 60_000,
      snapshots: { load: async (intent) => contents.get(intent.snapshotRef)! },
      destinations: { resolve: async () => ({ repository: h.repository, credential: { ...h.remote.issueCredential(), expiresAt: "2999-01-01T00:00:00Z" } }) },
    });
    expect(report.entries[0]!.action).toBe("delivered");
    const oldHead = h.head()!;
    expect(new TextDecoder().decode(await readCommittedFile({
      remote: h.reader, repository: h.repository, commit: store.job("1")!.receipt!.commit, path: "article.md", sha256: await sha256Hex("一\n"),
    }))).toBe("一\n");

    // The same content gives the same tree in both versions, so the continued history shows no spurious change.
    const same = await h.prepared([commit("3", contents.get("2")!)]);
    expect(same.objects.map((o) => o.type)).toEqual(["commit"]);
    const head = await h.save(commit("3", contents.get("2")!), commit("4", await changes({ "article.md": "三" }, [], noAssets)));
    const walk = await walkCommits({ remote: h.reader, repository: h.repository, from: head, until: null });
    expect(walk.commits.map((c) => c.message)).toEqual(["Save 4", "Save 3", "Old 2", "Old 1"]);
    expect(walk.commits[1]!.parents).toEqual([oldHead]);
    expect(walk.commits[2]!.trailers.map((t) => t.key)).toEqual(["Zas-Operation", "Zas-Snapshot"]);
  });
});
