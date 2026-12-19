// Worker consumer fixture: imports only the built default and testing entries, as a Worker application would.
import {
  createBindingObjectReader, createSmartHttpTransport, ensureRepository, issueToken, runDeliverySlice, sha256Hex, snapshotManifestDigest,
} from "../../../dist/index.js";
import { createMemoryDeliveryStore, faultInjectingTransport } from "../../../dist/testing/index.js";

const encoder = new TextEncoder();
const signature = { name: "Checkpoint Writer", email: "writer@users.noreply.invalid", timestamp: 1766102400 };

async function capture(files) {
  const bytes = new Map();
  const entries = [];
  for (const [path, text] of Object.entries(files)) {
    const data = encoder.encode(text);
    bytes.set(path, data);
    entries.push({ path, mode: "100644", byteLength: data.length, sha256: await sha256Hex(data) });
  }
  const manifest = {
    schema: "zudo-artifacts-store/snapshot", version: 1, files: entries,
    assets: { schema: "zudo-artifacts-store/asset-manifest", version: 1, assets: [{ id: "asset-1", path: "assets/図.png", byteLength: 3, sha256: await sha256Hex(new Uint8Array([1, 2, 3])), mediaType: "image/png" }] },
  };
  return { manifest, bytes, digest: await snapshotManifestDigest(manifest) };
}

async function scenario(env, name) {
  const repo = await ensureRepository(env.ARTIFACTS, name);
  const repository = { namespace: "default", name, generation: 0, remote: repo.remote, branch: "main" };
  const store = createMemoryDeliveryStore();
  const captured = new Map();
  const snapshots = { load: async (intent) => {
    const snapshot = captured.get(intent.snapshotRef);
    return { manifest: snapshot.manifest, files: { read: async (file) => snapshot.bytes.get(file.path) } };
  } };
  const destinations = { resolve: async () => ({ repository, credential: await issueToken(env.ARTIFACTS, name, "write", 600) }) };
  const transport = faultInjectingTransport(createSmartHttpTransport());
  const remote = createBindingObjectReader(env.ARTIFACTS);
  let sequence = 0;
  const enqueue = async (files) => {
    sequence += 1;
    const snapshot = await capture(files);
    captured.set(`snap-${sequence}`, snapshot);
    store.enqueue({
      operationId: `op-${sequence}`, repositoryKey: name, destinationGeneration: 0, sequence, ownershipScope: "scope", aggregateId: name,
      sourceRevision: `rev-${sequence}`, snapshotRef: `snap-${sequence}`, snapshotDigest: snapshot.digest, author: signature,
      committer: { ...signature, name: "zudo-artifacts-store" }, message: `チェックポイント ${sequence}`, trailers: [{ key: "Checkpoint-Id", value: `cp-${sequence}` }],
    });
  };
  const slice = () => runDeliverySlice({ store, transport, snapshots, destinations, remote, now: Date.now, maxMs: 20000, maxRepositories: 5, leaseMs: 60000 });
  const actions = [];
  await enqueue({ "README.md": "# 日本語\n", "ノート/一.md": "一\n" });
  await enqueue({ "README.md": "# 日本語\n", "ノート/一.md": "一\n", "ノート/二.md": "二\n" });
  actions.push(...(await slice()).entries.map((e) => e.action));
  await enqueue({ "README.md": "# 日本語 (edited)\n", "ノート/一.md": "一\n", "ノート/二.md": "二\n" });
  transport.inject({ kind: "lose-response" });
  actions.push(...(await slice()).entries.map((e) => e.action));
  actions.push(...(await slice()).entries.map((e) => e.action));
  const handle = await env.ARTIFACTS.get(name);
  const refs = await handle.listRefs();
  const read = await issueToken(env.ARTIFACTS, name, "read", 300);
  const sent = transport.pushes.map((push) => [...push.objects].map((object) => object.type));
  return {
    actions,
    receipts: [1, 2, 3].map((n) => store.job(`op-${n}`)?.receipt),
    head: refs.head?.hash ?? null,
    storedHead: store.head(name),
    remote: repo.remote,
    readToken: read.token,
    sent,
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
