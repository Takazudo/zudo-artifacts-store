import type { CommitRequest, PrepareCommitsOptions, PreparedCommits } from "../../src/prepare.js";
import { prepareCommits } from "../../src/prepare.js";
import { pushPrepared, type PushResult } from "../../src/push.js";
import { sha256Hex } from "../../src/canonical.js";
import type { ChangeSetContent, ExpectedFile, FullContent } from "../../src/prepare.js";
import { createSmartHttpTransport } from "../../src/smart-http.js";
import type { AssetManifestV1, FileMode } from "../../src/snapshot.js";
import { createMemoryGitRemote, faultInjectingTransport, type FaultInjectingTransport, type MemoryGitRemote } from "../../src/testing/index.js";
import type { GitObjectId } from "../../src/snapshot.js";

const encoder = new TextEncoder();
export const signature = { name: "Article Writer", email: "writer@users.noreply.invalid", timestamp: 1_766_102_400 };
export const noAssets: AssetManifestV1 = { schema: "zudo-artifacts-store/asset-manifest", version: 1, assets: [] };
export type Files = Record<string, string | Uint8Array>;

const toBytes = (content: string | Uint8Array) => (typeof content === "string" ? encoder.encode(content) : content);

async function records(files: Files, modes: Record<string, FileMode> = {}) {
  return Promise.all(Object.entries(files).map(async ([path, content]) => {
    const bytes = toBytes(content);
    return { path, mode: modes[path] ?? "100644" as const, byteLength: bytes.length, sha256: await sha256Hex(bytes) };
  }));
}

export async function full(files: Files, assets = noAssets): Promise<FullContent> {
  return {
    kind: "full",
    manifest: { schema: "zudo-artifacts-store/snapshot", version: 1, files: await records(files), assets },
    files: { read: async ({ path }) => toBytes(files[path]!) },
  };
}

/** `null` deletes a path. */
export async function changes(files: Record<string, string | Uint8Array | null>, expect: ExpectedFile[] = [], assets?: AssetManifestV1): Promise<ChangeSetContent> {
  const written = Object.fromEntries(Object.entries(files).filter((entry): entry is [string, string | Uint8Array] => entry[1] !== null));
  return {
    kind: "changes",
    changes: [
      ...Object.keys(files).filter((path) => files[path] === null).map((path) => ({ path, delete: true as const })),
      ...(await records(written)).map(({ path, ...file }) => ({ path, file })),
    ],
    expect,
    files: { read: async ({ path }) => toBytes(written[path]!) },
    ...(assets ? { assets } : {}),
  };
}

export function commit(operationId: string, content: CommitRequest["content"], overrides: Partial<CommitRequest> = {}): CommitRequest {
  return {
    operationId, content, author: signature, committer: { ...signature, name: "zudo-artifacts-store" },
    message: `Save ${operationId}`, trailers: [{ key: "App-Version", value: operationId }], ...overrides,
  };
}

export function createHarness() {
  let time = 1_766_102_400_000;
  const now = () => time;
  const remote: MemoryGitRemote = createMemoryGitRemote({ now });
  const transport: FaultInjectingTransport = faultInjectingTransport(createSmartHttpTransport({ fetch: remote.fetch, now }));
  const repository = remote.createRepository("test", "post");
  const h = {
    remote, transport, repository, reader: remote.reader,
    head: () => remote.head("post"),
    advance: (ms: number) => { time += ms; },
    prepare: (commits: CommitRequest[], options: Partial<PrepareCommitsOptions> = {}) =>
      prepareCommits({ repository, base: remote.head("post"), commits, remote: remote.reader, ...options }),
    async prepared(commits: CommitRequest[], options: Partial<PrepareCommitsOptions> = {}): Promise<PreparedCommits> {
      const result = await h.prepare(commits, options);
      if (result.kind !== "prepared") throw new Error(`changed: ${result.paths.join()}`);
      return result.prepared;
    },
    push: (prepared: PreparedCommits): Promise<PushResult> =>
      pushPrepared(prepared, { transport, credential: remote.issueCredential(), remote: remote.reader }),
    /** Prepares and pushes in one step; throws unless it was committed. */
    async save(...commits: CommitRequest[]): Promise<GitObjectId> {
      const result = await h.push(await h.prepared(commits));
      if (result.kind !== "committed") throw new Error(result.kind);
      return result.receipt.head;
    },
  };
  return h;
}
