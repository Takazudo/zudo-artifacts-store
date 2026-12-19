// Node consumer fixture: imports only the built default and ./node entries.
import { createSmartHttpTransport, runDeliverySlice, sha256Hex, snapshotManifestDigest } from "../../../dist/index.js";
import { createNativeGitTransport } from "../../../dist/node/index.js";
import { createMemoryDeliveryStore } from "../../../dist/testing/index.js";

const [nativeRemote, httpRemote] = process.argv.slice(2);
const credential = { token: process.env.FIXTURE_TOKEN, expiresAt: "2999-01-01T00:00:00Z" };
const encoder = new TextEncoder();
const signature = { name: "Checkpoint Writer", email: "writer@users.noreply.invalid", timestamp: 1766102400 };
const checkpoints = [
  { "index.md": "一\n", "フォルダ/a.md": "a" },
  { "index.md": "二\n", "フォルダ/a.md": "a", "renamed/b.md": "b" },
  { "index.md": "二\n", "renamed/b.md": "b" },
];

async function deliver(transport, remote, name) {
  const store = createMemoryDeliveryStore();
  const captured = new Map();
  for (const [index, files] of checkpoints.entries()) {
    const entries = [];
    const bytes = new Map();
    for (const [path, text] of Object.entries(files)) {
      const data = encoder.encode(text);
      bytes.set(path, data);
      entries.push({ path, mode: "100644", byteLength: data.length, sha256: await sha256Hex(data) });
    }
    const manifest = { schema: "zudo-artifacts-store/snapshot", version: 1, files: entries, assets: { schema: "zudo-artifacts-store/asset-manifest", version: 1, assets: [] } };
    captured.set(`snap-${index}`, { manifest, bytes });
    store.enqueue({
      operationId: `op-${index}`, repositoryKey: name, destinationGeneration: 0, sequence: index + 1, ownershipScope: "scope", aggregateId: name,
      sourceRevision: `rev-${index}`, snapshotRef: `snap-${index}`, snapshotDigest: await snapshotManifestDigest(manifest), author: signature,
      committer: signature, message: `Checkpoint ${index + 1}`, trailers: [],
    });
  }
  const repository = { namespace: "test", name, generation: 0, remote, branch: "main" };
  for (let round = 0; round < 3; round++) {
    await runDeliverySlice({
      store, transport, now: Date.now, maxMs: 60000, maxRepositories: 1, leaseMs: 60000, budget: { maxCommitsPerBatch: 2 },
      snapshots: { load: async (intent) => { const s = captured.get(intent.snapshotRef); return { manifest: s.manifest, files: { read: async (f) => s.bytes.get(f.path) } }; } },
      destinations: { resolve: async () => ({ repository, credential }) },
    });
  }
  return [0, 1, 2].map((n) => store.job(`op-${n}`).receipt?.commit ?? null);
}

const native = await deliver(createNativeGitTransport(), nativeRemote, "native");
const http = await deliver(createSmartHttpTransport(), httpRemote, "http");
process.stdout.write(JSON.stringify({ native, http }));
