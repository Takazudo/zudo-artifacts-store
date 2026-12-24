// Worker consumer fixture: imports only the built default and testing entries, as a Worker application would.
import {
  checkPrepared, createBindingObjectReader, createSmartHttpTransport, ensureRepository, gitBlobId, issueToken, prepareCommits, pushPrepared,
  readCommittedFile, readHead, sha256Hex, walkCommits,
} from "../../../dist/index.js";
import { faultInjectingTransport } from "../../../dist/testing/index.js";

const encoder = new TextEncoder();
const signature = { name: "Checkpoint Writer", email: "writer@users.noreply.invalid", timestamp: 1766102400 };

async function record(text) {
  const data = encoder.encode(text);
  return { mode: "100644", byteLength: data.length, sha256: await sha256Hex(data) };
}

async function full(files) {
  return {
    kind: "full",
    manifest: {
      schema: "zudo-artifacts-store/snapshot", version: 1,
      files: await Promise.all(Object.entries(files).map(async ([path, text]) => ({ path, ...await record(text) }))),
      assets: { schema: "zudo-artifacts-store/asset-manifest", version: 1, assets: [{ id: "asset-1", path: "assets/図.png", byteLength: 3, sha256: await sha256Hex(new Uint8Array([1, 2, 3])), mediaType: "image/png" }] },
    },
    files: { read: async ({ path }) => encoder.encode(files[path]) },
  };
}

const commit = (n, content) => ({
  operationId: `op-${n}`, content, author: signature, committer: { ...signature, name: "zudo-artifacts-store" },
  message: `保存 ${n}`, trailers: [{ key: "App-Version", value: String(n) }],
});

async function scenario(env, name) {
  const { remote: url } = await ensureRepository(env.ARTIFACTS, name);
  const repository = { namespace: "default", name, generation: 0, remote: url, branch: "main" };
  const transport = faultInjectingTransport(createSmartHttpTransport());
  const remote = createBindingObjectReader(env.ARTIFACTS);
  const unborn = await readHead(remote, repository);
  const prepare = async (...commits) => {
    const result = await prepareCommits({ repository, base: await readHead(remote, repository), commits, remote });
    if (result.kind !== "prepared") throw new Error(`changed: ${result.paths}`);
    return result.prepared;
  };
  const push = async (prepared) => pushPrepared(prepared, { transport, remote, credential: await issueToken(env.ARTIFACTS, name, "write", 600) });

  const long = "長い段落。\n\n".repeat(20000);
  const chain = await prepare(
    commit(1, await full({ "README.md": "# 日本語\n", "ノート/一.md": "一\n" })),
    commit(2, await full({ "README.md": "# 日本語\n", "ノート/一.md": "一\n", "ノート/二.md": "二" })),
  );
  const results = [(await push(chain)).kind];
  const single = await prepare(commit(3, await full({ "README.md": long, "ノート/一.md": "一\n", "ノート/二.md": "二" })));
  const absent = await checkPrepared(single, { remote });
  transport.inject({ kind: "lose-response" });
  results.push((await push(single)).kind, await checkPrepared(single, { remote }));
  const again = await push(single);
  results.push(again.kind, again.receipt.recovered);
  const edit = await prepare(commit(4, {
    kind: "changes", expect: [{ path: "ノート/一.md", id: gitBlobId(encoder.encode("一\n")) }],
    changes: [{ path: "ノート/一.md", file: await record("一 (編集)") }, { path: "README.md", delete: true }],
    files: { read: async () => encoder.encode("一 (編集)") },
  }));
  results.push((await push(edit)).kind);

  const read = (id, path, text) => sha256Hex(text).then((sha256) => readCommittedFile({ remote, repository, commit: id, path, sha256 }))
    .then((bytes) => new TextDecoder().decode(bytes) === text);
  const walk = await walkCommits({ remote, repository, from: edit.head, until: chain.commits[0].commit });
  return {
    unborn, absent, results,
    commits: [...chain.commits, ...single.commits, ...edit.commits].map((c) => c.commit),
    head: await readHead(remote, repository),
    readBack: [await read(chain.head, "ノート/二.md", "二"), await read(single.head, "README.md", long)],
    walk, remote: url,
    readToken: (await issueToken(env.ARTIFACTS, name, "read", 300)).token,
    sent: transport.pushes.map((request) => [...request.objects].map((object) => object.type)),
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/scenario") return Response.json(await scenario(env, url.searchParams.get("name")));
      return new Response("not found", { status: 404 });
    } catch (error) {
      return new Response(String(error?.stack ?? error), { status: 500 });
    }
  },
};
