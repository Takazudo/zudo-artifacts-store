// Node consumer fixture: imports only the built default and ./node entries.
import { createSmartHttpTransport, prepareCommits, pushPrepared, sha256Hex } from "../../../dist/index.js";
import { createNativeGitTransport } from "../../../dist/node/index.js";

const [nativeRemote, httpRemote] = process.argv.slice(2);
const credential = { token: process.env.FIXTURE_TOKEN, expiresAt: "2999-01-01T00:00:00Z" };
const encoder = new TextEncoder();
const signature = { name: "Checkpoint Writer", email: "writer@users.noreply.invalid", timestamp: 1766102400 };
const versions = [
  { "index.md": "一\n", "フォルダ/a.md": "a" },
  { "index.md": "二\n", "フォルダ/a.md": "a", "renamed/b.md": "b" },
  { "index.md": "二\n", "renamed/b.md": "b" },
];

// Every push here is accepted, so the reader is never asked.
const remoteReader = new Proxy({}, { get: () => async () => { throw new Error("unexpected read"); } });

async function push(transport, remote, name) {
  const repository = { namespace: "test", name, generation: 0, remote, branch: "main" };
  const commits = await Promise.all(versions.map(async (files, index) => ({
    operationId: `op-${index}`, author: signature, committer: signature, message: `Version ${index + 1}`, trailers: [],
    content: {
      kind: "full",
      manifest: {
        schema: "zudo-artifacts-store/snapshot", version: 1,
        files: await Promise.all(Object.entries(files).map(async ([path, text]) => ({ path, mode: "100644", byteLength: encoder.encode(text).length, sha256: await sha256Hex(text) }))),
        assets: { schema: "zudo-artifacts-store/asset-manifest", version: 1, assets: [] },
      },
      files: { read: async ({ path }) => encoder.encode(files[path]) },
    },
  })));
  const ids = [];
  let base = null;
  while (ids.length < commits.length) {
    const { prepared } = await prepareCommits({ repository, base, commits: commits.slice(ids.length), budget: { maxCommitsPerBatch: 2 } });
    const result = await pushPrepared(prepared, { transport, credential, remote: remoteReader });
    if (result.kind !== "committed") throw new Error(JSON.stringify(result));
    ids.push(...prepared.commits.map((commit) => commit.commit));
    base = prepared.head;
  }
  return ids;
}

const native = await push(createNativeGitTransport(), nativeRemote, "native");
const http = await push(createSmartHttpTransport(), httpRemote, "http");
process.stdout.write(JSON.stringify({ native, http }));
