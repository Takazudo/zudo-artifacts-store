import { canonicalDigest, sha256Hex } from "../../src/canonical.js";
import type { DeliveryIntent, DeliverySliceOptions, DestinationResolver, SnapshotLoader } from "../../src/delivery.js";
import { runDeliverySlice } from "../../src/delivery-runner.js";
import type { RepositoryIdentity } from "../../src/repository.js";
import { createSmartHttpTransport } from "../../src/smart-http.js";
import type { JsonValue, SnapshotByteSource, SnapshotManifestV1 } from "../../src/snapshot.js";
import type { GitTransport, TransportCredential } from "../../src/transport.js";
import {
  createMemoryDeliveryStore, createMemoryGitRemote, faultInjectingTransport,
  type FaultInjectingTransport, type MemoryDeliveryStore, type MemoryGitRemote,
} from "../../src/testing/index.js";

const encoder = new TextEncoder();
export const signature = { name: "Checkpoint Writer", email: "writer@users.noreply.invalid", timestamp: 1_766_102_400 };

export interface CapturedSnapshot {
  manifest: SnapshotManifestV1;
  bytes: Map<string, Uint8Array>;
  digest: string;
}

export async function captureSnapshot(files: Record<string, string | Uint8Array>): Promise<CapturedSnapshot> {
  const bytes = new Map<string, Uint8Array>();
  const entries = [];
  for (const [path, content] of Object.entries(files)) {
    const data = typeof content === "string" ? encoder.encode(content) : content;
    bytes.set(path, data);
    entries.push({ path, mode: "100644" as const, byteLength: data.length, sha256: await sha256Hex(data) });
  }
  const manifest: SnapshotManifestV1 = {
    schema: "zudo-artifacts-store/snapshot",
    version: 1,
    files: entries,
    assets: { schema: "zudo-artifacts-store/asset-manifest", version: 1, assets: [] },
  };
  return { manifest, bytes, digest: await canonicalDigest(manifest as unknown as JsonValue) };
}

/** A test clock in milliseconds. */
export function clock(start = 1_766_102_400_000) {
  let value = start;
  return { now: () => value, advance: (ms: number) => { value += ms; } };
}

export interface Harness {
  remote: MemoryGitRemote;
  store: MemoryDeliveryStore;
  transport: FaultInjectingTransport;
  snapshots: SnapshotLoader & { captured: Map<string, CapturedSnapshot> };
  destinations: DestinationResolver & { disabled: Set<string> };
  time: ReturnType<typeof clock>;
  repository(key: string): RepositoryIdentity;
  capture(key: string, sequence: number, files: Record<string, string | Uint8Array>, overrides?: Partial<DeliveryIntent>): Promise<DeliveryIntent>;
  slice(options?: Partial<DeliverySliceOptions>): ReturnType<typeof runDeliverySlice>;
}

export function createHarness(options: { transport?: (remote: MemoryGitRemote, now: () => number) => GitTransport } = {}): Harness {
  const time = clock();
  const remote = createMemoryGitRemote({ now: time.now });
  const store = createMemoryDeliveryStore();
  const inner = options.transport?.(remote, time.now) ?? createSmartHttpTransport({ fetch: remote.fetch, now: time.now });
  const transport = faultInjectingTransport(inner);
  const repositories = new Map<string, RepositoryIdentity>();
  const captured = new Map<string, CapturedSnapshot>();
  const disabled = new Set<string>();
  const repository = (key: string) => {
    let identity = repositories.get(key);
    if (!identity) repositories.set(key, identity = remote.createRepository("test", key));
    return identity;
  };
  const snapshots = {
    captured,
    async load(intent: DeliveryIntent) {
      const snapshot = captured.get(intent.snapshotRef);
      if (!snapshot) throw new Error("snapshot-missing");
      const files: SnapshotByteSource = { read: async (file) => snapshot.bytes.get(file.path)! };
      return { manifest: snapshot.manifest, files };
    },
  };
  const destinations = {
    disabled,
    async resolve(key: string): Promise<{ repository: RepositoryIdentity; credential: TransportCredential } | null> {
      if (disabled.has(key)) return null;
      return { repository: repository(key), credential: remote.issueCredential(10 * 60_000) };
    },
  };
  return {
    remote, store, transport, snapshots, destinations, time, repository,
    async capture(key, sequence, files, overrides = {}) {
      repository(key);
      const snapshot = await captureSnapshot(files);
      const snapshotRef = `${key}/snap-${sequence}`;
      captured.set(snapshotRef, snapshot);
      const intent: DeliveryIntent = {
        operationId: `${key}-op-${sequence}`, repositoryKey: key, destinationGeneration: 0, sequence,
        ownershipScope: "scope-1", aggregateId: key, sourceRevision: `rev-${sequence}`, snapshotRef, snapshotDigest: snapshot.digest,
        author: signature, committer: { ...signature, name: "zudo-artifacts-store" }, message: `Checkpoint ${sequence}`,
        trailers: [{ key: "Checkpoint-Id", value: `cp-${sequence}` }],
        ...overrides,
      };
      store.enqueue(intent);
      return intent;
    },
    slice: (overrides = {}) => runDeliverySlice({
      store, transport, snapshots, destinations, now: time.now, maxMs: 30_000, maxRepositories: 10, leaseMs: 60_000, ...overrides,
    }),
  };
}
