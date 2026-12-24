import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/canonical.js";
import type { ArtifactsStoreError } from "../../src/errors.js";
import { encodeCommit } from "../../src/git/commit.js";
import { encodeBlob, encodeTree, gitBlobId, hashObject } from "../../src/git/objects.js";
import { readCommittedFile } from "../../src/history.js";
import { prepareCommits } from "../../src/prepare.js";
import { checkPrepared, pushPrepared } from "../../src/push.js";
import { createSmartHttpTransport } from "../../src/smart-http.js";
import type { GitObjectId } from "../../src/snapshot.js";
import { changes, commit, createHarness, full, signature } from "../support/repository.js";

const refused = (errorClass: string, message?: string) => (error: unknown) => {
  const { errorClass: actual, message: text } = error as ArtifactsStoreError;
  expect(actual).toBe(errorClass);
  if (message) expect(text).toContain(message);
  return true;
};
type Harness = ReturnType<typeof createHarness>;

/** A commit another writer put on the branch. */
function foreignCommit(h: Harness, parent: GitObjectId | null, merged?: GitObjectId): GitObjectId {
  const blob = encodeBlob(new TextEncoder().encode("theirs"));
  const tree = encodeTree([{ name: "theirs.md", mode: "100644", id: blob.id }]);
  let theirs = encodeCommit({ tree: tree.id, parent, author: signature, committer: signature, message: "elsewhere", trailers: [] });
  if (merged) {
    const text = new TextDecoder().decode(theirs.content).replace("author ", `parent ${merged}\nauthor `);
    const content = new TextEncoder().encode(text);
    theirs = { type: "commit", content, id: hashObject("commit", content) };
  }
  for (const object of [blob, tree, theirs]) h.remote.putObject("post", object);
  return theirs.id;
}

describe("prepareCommits and pushPrepared", () => {
  it("commits one save and proves it", async () => {
    const h = createHarness();
    const prepared = await h.prepared([commit("1", await full({ "article.md": "一\n" }))]);
    expect(h.remote.requests).toHaveLength(0);
    expect(await h.push(prepared)).toEqual({ kind: "committed", receipt: { head: prepared.head, commits: prepared.commits, recovered: false } });
    expect(h.head()).toBe(prepared.head);
    const text = new TextDecoder().decode(h.remote.object("post", prepared.head)!.content);
    expect(text).toContain("Save 1\n\nApp-Version: 1\nZas-Operation: 1\nZas-Snapshot: ");
  });

  it("pushes a chain as one push and links the commits", async () => {
    const h = createHarness();
    const first = await h.save(commit("1", await full({ "a.md": "1" })));
    const prepared = await h.prepared([
      commit("2", await full({ "a.md": "2", "日本語/ノート.md": "メモ" })), commit("3", await full({ "a.md": "3" })), commit("4", await full({ "a.md": "3" })),
    ]);
    expect(prepared.commits.map((c) => c.parent)).toEqual([first, prepared.commits[0]!.commit, prepared.commits[1]!.commit]);
    expect(prepared.commits[2]!.tree).toBe(prepared.commits[1]!.tree);
    expect((await h.push(prepared)).kind).toBe("committed");
    expect(h.remote.pushCount("post")).toBe(2);
    expect(h.head()).toBe(prepared.commits[2]!.commit);
  });

  it("gives the same ids when the same inputs are prepared again, also without a reader", async () => {
    const h = createHarness();
    await h.save(commit("1", await full({ "a.md": "1", "b/c.md": "c" })));
    const request = commit("2", await full({ "a.md": "2", "b/c.md": "c" }));
    const one = await h.prepared([request]);
    const two = await h.prepared([request]);
    expect(two.commits).toEqual(one.commits);
    const three = await prepareCommits({ repository: h.repository, base: h.head(), commits: [request] });
    expect(three.kind === "prepared" && three.prepared.commits).toEqual(one.commits);
    expect(three.kind === "prepared" && three.prepared.objects.length).toBeGreaterThan(one.objects.length);
  });

  it("sends only what the head does not have", async () => {
    const h = createHarness();
    const files = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`dir${i % 5}/page-${i}.md`, `page ${i}`]));
    await h.save(commit("1", await full(files)));
    const prepared = await h.prepared([commit("2", await full({ ...files, "dir3/page-3.md": "edited" }))]);
    // The blob, its directory, the root and the commit.
    expect(prepared.objects.map((o) => o.type).sort()).toEqual(["blob", "commit", "tree", "tree"]);
    expect((await h.push(prepared)).kind).toBe("committed");
  });

  it("splits a long chain over several pushes and continues after an interruption", async () => {
    const h = createHarness();
    const all = await Promise.all(Array.from({ length: 7 }, async (_, i) => commit(`${i + 1}`, await full({ [`f${i}.md`]: `${i}`.repeat(500), "same.md": "s" }))));
    const reference = createHarness();
    await reference.save(...all);
    const ids: string[] = [];
    let interrupted = false;
    while (ids.length < all.length) {
      const prepared = await h.prepared(all.slice(ids.length), { budget: { maxCommitsPerBatch: 3 } });
      if (ids.length === 3 && !interrupted) {
        interrupted = true;
        h.remote.inject({ kind: "drop-response" });
        expect(await h.push(prepared)).toEqual({ kind: "unknown" });
        expect(await checkPrepared(prepared, { remote: h.reader })).toBe("committed");
      } else expect((await h.push(prepared)).kind).toBe("committed");
      ids.push(...prepared.commits.map((c) => c.operationId));
    }
    expect(ids).toEqual(all.map((c) => c.operationId));
    expect(h.remote.pushCount("post")).toBe(3);
    expect(h.head()).toBe(reference.head());
  });

  it("ends a push at the object and byte budget, and refuses a commit that can never fit", async () => {
    const h = createHarness();
    const all = [commit("1", await full({ "a.md": "a".repeat(900) })), commit("2", await full({ "a.md": "b".repeat(900) }))];
    expect((await h.prepared(all, { budget: { maxObjectsPerPush: 7 } })).commits).toHaveLength(1);
    expect((await h.prepared(all, { budget: { maxPackBytes: 2500 } })).commits).toHaveLength(1);
    await expect(h.prepare(all, { budget: { maxPackBytes: 500 } })).rejects.toSatisfy(refused("invalid-input", "commit-over-push-budget"));
  });

  it("refuses bytes that differ from their record, reserved trailers and an empty request", async () => {
    const h = createHarness();
    const tampered = await full({ "a.md": "a" });
    tampered.files = { read: async () => new TextEncoder().encode("b") };
    await expect(h.prepare([commit("1", tampered)])).rejects.toSatisfy(refused("integrity", "file-hash-mismatch"));
    for (const key of ["Zas-Operation", "zas-snapshot", "Zas-Changes"]) {
      await expect(h.prepare([commit("1", await full({}), { trailers: [{ key, value: "x" }] })])).rejects.toSatisfy(refused("invalid-input"));
    }
    await expect(h.prepare([])).rejects.toSatisfy(refused("invalid-input", "no-commits"));
  });

  it("reports an unreadable remote as transient", async () => {
    const h = createHarness();
    await h.save(commit("1", await full({ "a.md": "1" })));
    const remote = { ...h.reader, readTree: async () => { throw new TypeError("network"); } };
    await expect(h.prepare([commit("2", await full({ "a.md": "2" }))], { remote })).rejects.toSatisfy(refused("transient"));
    await expect(h.prepare([commit("2", await full({}))], { base: "1".repeat(40) })).rejects.toSatisfy(refused("transient", "base-commit"));
  });
});

describe("an uncertain push", () => {
  it.each(["drop-response", "truncate-response"] as const)("finds a commit that landed after %s, by checking or by sending again", async (kind) => {
    const h = createHarness();
    const prepared = await h.prepared([commit("1", await full({ "a.md": "a" }))]);
    h.remote.inject({ kind });
    expect(await h.push(prepared)).toEqual({ kind: "unknown" });
    expect(await checkPrepared(prepared, { remote: h.reader })).toBe("committed");
    expect(await h.push(prepared)).toMatchObject({ kind: "committed", receipt: { recovered: true } });
    expect(h.remote.pushCount("post")).toBe(1);
  });

  it("checks from the stored ids alone", async () => {
    const h = createHarness();
    const { repository, base, head } = await h.prepared([commit("1", await full({ "a.md": "a" }))]);
    expect(await checkPrepared({ repository, base, head }, { remote: h.reader })).toBe("absent");
  });

  it("sends the identical commit again when nothing landed", async () => {
    const h = createHarness();
    const prepared = await h.prepared([commit("1", await full({ "a.md": "a" }))]);
    h.remote.inject({ kind: "server-error" });
    expect(await h.push(prepared)).toEqual({ kind: "unknown" });
    expect(await checkPrepared(prepared, { remote: h.reader })).toBe("absent");
    expect(await h.push(prepared)).toMatchObject({ kind: "committed", receipt: { head: prepared.head, recovered: false } });
  });

  it("does not take a later refusal as proof about the first attempt", async () => {
    const h = createHarness();
    const prepared = await h.prepared([commit("1", await full({ "a.md": "a" }))]);
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let landed: Promise<unknown> = Promise.resolve();
    const slow = createSmartHttpTransport({
      timeoutMs: 50, now: () => 0,
      // The caller gives up, but the request still reaches the server later.
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method !== "POST") return h.remote.fetch(input, init);
        const { signal: _signal, ...rest } = init;
        landed = held.then(() => h.remote.fetch(input, rest));
        return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)));
      }) as typeof fetch,
    });
    expect(await pushPrepared(prepared, { transport: slow, credential: h.remote.issueCredential(), remote: h.reader })).toEqual({ kind: "unknown" });
    h.transport.inject({ kind: "refuse", refusal: "account-capacity" });
    expect(await h.push(prepared)).toEqual({ kind: "refused", errorClass: "account-capacity" });
    expect(await checkPrepared(prepared, { remote: h.reader })).toBe("absent");
    release();
    await landed;
    expect(await checkPrepared(prepared, { remote: h.reader })).toBe("committed");
  });

  it("treats a transport that throws as unknown", async () => {
    const h = createHarness();
    const prepared = await h.prepared([commit("1", await full({ "a.md": "a" }))]);
    h.transport.inject({ kind: "throw-after-send" });
    expect(await h.push(prepared)).toEqual({ kind: "unknown" });
    expect(await checkPrepared(prepared, { remote: h.reader })).toBe("committed");
  });

  it("proves a landed commit through a newer head", async () => {
    const h = createHarness();
    const prepared = await h.prepared([commit("1", await full({ "a.md": "a" }))]);
    h.remote.inject({ kind: "drop-response" });
    await h.push(prepared);
    h.remote.setHead("post", foreignCommit(h, prepared.head));
    expect(await checkPrepared(prepared, { remote: h.reader })).toBe("committed");
    expect(await h.push(prepared)).toMatchObject({ kind: "committed", receipt: { recovered: true } });
  });

  it("finds a commit that somebody merged in as a second parent", async () => {
    const h = createHarness();
    const base = await h.save(commit("1", await full({ "a.md": "a" })));
    const prepared = await h.prepared([commit("2", await full({ "a.md": "b" }))]);
    h.remote.inject({ kind: "drop-response" });
    await h.push(prepared);
    const side = foreignCommit(h, base);
    h.remote.setHead("post", foreignCommit(h, side, prepared.head));
    expect(await checkPrepared(prepared, { remote: h.reader })).toBe("committed");
    expect(await h.push(prepared)).toMatchObject({ kind: "committed", receipt: { recovered: true } });
  });

  it("does not take a head older than the base for proof that the branch moved on", async () => {
    const h = createHarness();
    const older = await h.save(commit("1", await full({ "a.md": "1" })));
    await h.save(commit("2", await full({ "a.md": "2" })));
    const prepared = await h.prepared([commit("3", await full({ "a.md": "3" }))]);
    const stale = (head: GitObjectId | null) => ({ remote: { ...h.reader, readHead: async () => head } });
    for (const land of [false, true]) {
      if (land) expect((await h.push(prepared)).kind).toBe("committed");
      expect(await checkPrepared(prepared, stale(older))).toBe("unknown");
      expect(await checkPrepared(prepared, stale(null))).toBe("unknown");
    }
  });

  it("answers diverged when the push itself finds a branch without the base", async () => {
    const h = createHarness();
    await h.save(commit("1", await full({ "a.md": "1" })));
    const prepared = await h.prepared([commit("2", await full({ "a.md": "2" }))]);
    const rewritten = foreignCommit(h, null);
    h.remote.setHead("post", rewritten);
    expect(await checkPrepared(prepared, { remote: h.reader })).toBe("unknown");
    expect(await h.push(prepared)).toEqual({ kind: "diverged", observedHead: rewritten });
  });

  it("answers unknown, not diverged, when the remote cannot be read or followed", async () => {
    const h = createHarness();
    const prepared = await h.prepared([commit("1", await full({ "a.md": "a" }))]);
    h.remote.setHead("post", foreignCommit(h, null));
    const credential = h.remote.issueCredential();
    for (const remote of [
      { ...h.reader, readCommit: async () => { throw new Error("down"); } },
      { ...h.reader, readCommit: async () => null },
    ]) {
      expect(await checkPrepared(prepared, { remote })).toBe("unknown");
      expect(await pushPrepared(prepared, { transport: h.transport, credential, remote })).toEqual({ kind: "unknown" });
    }
    expect(await checkPrepared(prepared, { remote: { ...h.reader, readHead: async () => { throw new Error("down"); } } })).toBe("unknown");
  });
});

describe("another writer", () => {
  it("never overwrites a head nobody expected", async () => {
    const h = createHarness();
    const base = await h.save(commit("1", await full({ "a.md": "a" })));
    const prepared = await h.prepared([commit("2", await full({ "a.md": "b" }))]);
    const theirs = foreignCommit(h, base);
    h.remote.setHead("post", theirs);
    expect(await h.push(prepared)).toEqual({ kind: "diverged", observedHead: theirs });
    expect(await checkPrepared(prepared, { remote: h.reader })).toBe("diverged");
    expect(h.head()).toBe(theirs);
  });

  it("treats a head that moved during the push the same way", async () => {
    const h = createHarness();
    const prepared = await h.prepared([commit("1", await full({ "a.md": "a" }))]);
    const theirs = foreignCommit(h, null);
    h.remote.inject({ kind: "move-head", head: theirs });
    expect(await h.push(prepared)).toEqual({ kind: "diverged", observedHead: theirs });
    expect(h.head()).toBe(theirs);
  });
});

describe("a refused push", () => {
  it("names the reason and leaves the head alone", async () => {
    const h = createHarness();
    const prepared = await h.prepared([commit("1", await full({ "a.md": "a" }))]);
    h.remote.inject({ kind: "capacity-repository" }, { kind: "capacity-account" }, { kind: "refuse-text", text: "quota policy violation 42" });
    expect(await h.push(prepared)).toEqual({ kind: "refused", errorClass: "repository-capacity" });
    expect(await h.push(prepared)).toEqual({ kind: "refused", errorClass: "account-capacity" });
    expect(await h.push(prepared)).toEqual({ kind: "refused", errorClass: "transient" });
    const credential = { token: "x", expiresAt: "2000-01-01T00:00:00Z" };
    expect(await pushPrepared(prepared, { transport: h.transport, credential, remote: h.reader })).toEqual({ kind: "refused", errorClass: "credential-expired" });
    expect(h.head()).toBeNull();
  });
});

describe("change sets", () => {
  it("builds the same tree as the full file list", async () => {
    const h = createHarness();
    await h.save(commit("1", await full({ "a.md": "a", "docs/one.md": "1", "docs/two.md": "2", "old/only.md": "x", "keep/日本語.md": "同じ" })));
    const prepared = await h.prepared([commit("2", await changes({ "docs/one.md": "1b", "old/only.md": null, "new/deep/three.md": "3" }))]);
    const expected = await createHarness().prepared([commit("x", await full({ "a.md": "a", "docs/one.md": "1b", "docs/two.md": "2", "new/deep/three.md": "3", "keep/日本語.md": "同じ" }))]);
    expect(prepared.commits[0]!.tree).toBe(expected.commits[0]!.tree);
    expect((await h.push(prepared)).kind).toBe("committed");
    const text = new TextDecoder().decode(h.remote.object("post", prepared.head)!.content);
    expect(text).toMatch(/Zas-Operation: 2\nZas-Changes: [0-9a-f]{64}\n$/);
  });

  it("reads only the directories on the changed paths", async () => {
    const h = createHarness();
    const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`dir${i}/page.md`, `${i}`]));
    await h.save(commit("1", await full(files)));
    let trees = 0;
    const remote = { ...h.reader, readTree: (...args: Parameters<typeof h.reader.readTree>) => { trees++; return h.reader.readTree(...args); }, readBlob: async () => { throw new Error("no content is needed"); } };
    const prepared = await h.prepared([commit("2", await changes({ "dir7/page.md": "new" }))], { remote });
    expect(trees).toBe(2);
    expect(prepared.objects.map((o) => o.type)).toEqual(["blob", "tree", "tree", "commit"]);
  });

  it("refuses a directory that the remote returned incompletely", async () => {
    const h = createHarness();
    await h.save(commit("1", await full({ "a.md": "a", "b.md": "b", "c.md": "c" })));
    const short: typeof h.reader = { ...h.reader, readTree: async (repository, id) => (await h.reader.readTree(repository, id))?.filter((entry) => entry.name !== "c.md") ?? null };
    await expect(h.prepare([commit("2", await changes({ "a.md": "b" }))], { remote: short })).rejects.toSatisfy(refused("integrity", "remote-tree-mismatch"));
  });

  it("works beside a symlink and a submodule, and refuses to rewrite the directory that holds them", async () => {
    const h = createHarness();
    const blob = encodeBlob(new TextEncoder().encode("a"));
    const link = encodeBlob(new TextEncoder().encode("a.md"));
    const entry = (mode: string, name: string, id: GitObjectId) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")]);
    const content = new Uint8Array(Buffer.concat([
      entry("100644", "a.md", blob.id), entry("120000", "link", link.id), entry("160000", "vendor", "1".repeat(40)),
    ]));
    const tree = { type: "tree" as const, content, id: hashObject("tree", content) };
    expect(tree.id, "the id `git mktree` gives").toBe("c89c18082d16239895c9bc1a33a177ca59a68646");
    const theirs = encodeCommit({ tree: tree.id, parent: null, author: signature, committer: signature, message: "elsewhere", trailers: [] });
    for (const object of [blob, link, tree, theirs]) h.remote.putObject("post", object);
    h.remote.setHead("post", theirs.id);

    const file = await readCommittedFile({ remote: h.reader, repository: h.repository, commit: theirs.id, path: "a.md", sha256: await sha256Hex("a") });
    expect(new TextDecoder().decode(file)).toBe("a");
    await expect(h.prepare([commit("2", await changes({ "a.md": "b" }))])).rejects.toSatisfy(refused("integrity", "unsupported-tree-entry:link"));
    const prepared = await h.prepared([commit("3", await full({ "a.md": "b" }))]);
    expect((await h.push(prepared)).kind).toBe("committed");
  });

  it("commits on a newer head when the expected files are unchanged there", async () => {
    const h = createHarness();
    const id = (text: string) => gitBlobId(new TextEncoder().encode(text));
    await h.save(commit("1", await full({ "a.md": "a", "b.md": "b" })));
    await h.save(commit("2", await changes({ "b.md": "b2" }, [{ path: "b.md", id: id("b") }])));
    // The writer of a.md started from version 1.
    await h.save(commit("3", await changes({ "a.md": "a2" }, [{ path: "a.md", id: id("a") }])));
    const overlap = await h.prepare([commit("4", await changes({ "b.md": "mine", "c.md": "c", "z/n.md": "n" }, [
      { path: "c.md", id: null }, { path: "b.md", id: id("b") }, { path: "z", id: id("z") },
    ]))]);
    expect(overlap).toEqual({ kind: "changed", operationId: "4", paths: ["b.md", "z"] });
    const added = await h.prepare([commit("5", await changes({ "a.md": "x" }, [{ path: "a.md", id: null }]))]);
    expect(added).toMatchObject({ kind: "changed", paths: ["a.md"] });
  });

  it("chains with full contents in one push, in either order", async () => {
    const h = createHarness();
    const prepared = await h.prepared([
      commit("1", await changes({ "a/one.md": "1", "b.md": "b" })), commit("2", await changes({ "a/one.md": null, "a/two.md": "2" })),
      commit("3", await full({ "a/two.md": "2", "c.md": "c" })), commit("4", await changes({ "c.md": null })),
    ]);
    expect((await h.push(prepared)).kind).toBe("committed");
    expect((await h.reader.readTree(h.repository, prepared.commits[1]!.tree))!.map((e) => e.name)).toEqual(["a", "b.md"]);
    expect((await h.reader.readTree(h.repository, prepared.commits[3]!.tree))!.map((e) => e.name)).toEqual([".zudo-artifacts", "a"]);
  });

  it("removes an emptied directory, renames case and turns a file into a directory", async () => {
    const h = createHarness();
    await h.save(commit("1", await full({ "Docs/x.md": "x", "page": "p" })));
    const prepared = await h.prepared([commit("2", await changes({ "Docs/x.md": null, "docs/x.md": "x", "page": null, "page/index.md": "p", "missing.md": null }))]);
    expect((await h.push(prepared)).kind).toBe("committed");
    expect((await h.reader.readTree(h.repository, prepared.commits[0]!.tree))!.map((e) => e.name)).toEqual([".zudo-artifacts", "docs", "page"]);
  });

  it("refuses paths that clash with carried-over files", async () => {
    const h = createHarness();
    await h.save(commit("1", await full({ "Docs/x.md": "x", "page": "p" })));
    for (const files of [{ "docs/y.md": "y" }, { "page/index.md": "i" }, { "Docs": "d" }, { "PAGE": "p" }, { "Docs/X.md": "x" }, { "n.md": "1", "N.md": "2" }, { "Docs": null }]) {
      await expect(h.prepare([commit("2", await changes(files))]), JSON.stringify(files)).rejects.toSatisfy(refused("invalid-input"));
    }
    const twice = await changes({ "a.md": "a" });
    twice.changes.push({ path: "a.md", delete: true });
    await expect(h.prepare([commit("2", twice)])).rejects.toSatisfy(refused("invalid-input", "duplicate"));
    await expect(h.prepare([commit("2", await changes({ "../x": "x" }))])).rejects.toSatisfy(refused("invalid-input"));
  });

  it("replaces the asset manifest only when one is given", async () => {
    const h = createHarness();
    const manifest = (id: string) => ({
      schema: "zudo-artifacts-store/asset-manifest" as const, version: 1 as const,
      assets: [{ id, path: `${id}.png`, byteLength: 1, sha256: "0".repeat(64), mediaType: "image/png" }],
    });
    await h.save(commit("1", await full({ "a.md": "a" }, manifest("one"))));
    const same = await h.prepared([commit("2", await changes({ "a.md": "b" }))]);
    const reference = createHarness();
    expect(same.commits[0]!.tree).toBe((await reference.prepared([commit("x", await full({ "a.md": "b" }, manifest("one")))])).commits[0]!.tree);
    const replaced = await h.prepared([commit("3", await changes({ "a.md": "b" }, [], manifest("two")))]);
    expect(replaced.commits[0]!.tree).toBe((await reference.prepared([commit("x", await full({ "a.md": "b" }, manifest("two")))])).commits[0]!.tree);
  });

  it("needs a reader on an existing head", async () => {
    const h = createHarness();
    const base = await h.save(commit("1", await full({ "a.md": "a" })));
    await expect(prepareCommits({ repository: h.repository, base, commits: [commit("2", await changes({ "a.md": "b" }))] }))
      .rejects.toSatisfy(refused("invalid-input", "change-set-needs-remote"));
  });
});
