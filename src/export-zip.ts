import { canonicalJson } from "./canonical.js";
import { ArtifactsStoreError } from "./errors.js";
import type { AssetAuthorization, ExportLimits, ExportProblem } from "./export.js";
import { createSha256 } from "./hash.js";
import { checkPortablePath, pathCollisionKey } from "./paths.js";
import {
  DEFAULT_ASSET_MANIFEST_PATH, type AssetByteSource, type FileMode, type JsonValue, type SnapshotByteSource,
  type SnapshotManifestV1,
} from "./snapshot.js";
import { encodeAssetManifest, normalizeAssetManifest } from "./snapshot-tree.js";

export const DEFAULT_EXPORT_LIMITS: Readonly<ExportLimits> = Object.freeze({
  maxEntries: 200_000,
  maxTotalBytes: 64 * 1024 ** 3,
  maxEntryBytes: 8 * 1024 ** 3,
});

export const DEFAULT_EXPORT_REPORT_PATH = ".zudo-artifacts/export-report.json";

/** The captured snapshot to export: its manifest and a reader for its file bytes. */
export interface ExportSnapshot {
  manifest: SnapshotManifestV1;
  files: SnapshotByteSource;
}

export interface ZipExportOptions {
  /** Checked for every asset before any byte is produced; a denial refuses the whole export. */
  authorize?: AssetAuthorization;
  /** Fixed entry time, so identical inputs give identical archives. */
  modifiedAt: Date | string;
  limits?: Partial<ExportLimits>;
  /** Where the export report is written inside the archive. */
  reportPath?: string;
  /** Write ZIP64 records even for small archives (testing and maximal compatibility checks). */
  forceZip64?: boolean;
}

export interface ExportReport {
  schema: "zudo-artifacts-store/export-report";
  version: 1;
  complete: boolean;
  files: number;
  assets: number;
  problems: ExportProblem[];
}

export interface ZipExport {
  /** The archive. It errors (never truncates silently) on an integrity failure. */
  stream: ReadableStream<Uint8Array>;
  /** Resolves when the stream finishes; rejects with the stream's error. */
  report: Promise<ExportReport>;
}

const encoder = new TextEncoder();
const MAX32 = 0xffff_ffff;
const MAX16 = 0xffff;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(crc: number, data: Uint8Array): number {
  let c = ~crc >>> 0;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return ~c >>> 0;
}

function dosDateTime(value: Date): [number, number] {
  const year = Math.min(Math.max(value.getUTCFullYear(), 1980), 2107);
  const time = (value.getUTCHours() << 11) | (value.getUTCMinutes() << 5) | Math.floor(value.getUTCSeconds() / 2);
  const date = ((year - 1980) << 9) | ((value.getUTCMonth() + 1) << 5) | value.getUTCDate();
  return [time, date];
}

class Bytes {
  private readonly parts: number[] = [];
  u16(value: number): this { this.parts.push(value & 0xff, (value >>> 8) & 0xff); return this; }
  u32(value: number): this { return this.u16(value & 0xffff).u16(Math.floor(value / 0x1_0000) & 0xffff); }
  u64(value: number): this { return this.u32(value % 0x1_0000_0000).u32(Math.floor(value / 0x1_0000_0000)); }
  raw(data: Uint8Array): this { for (const byte of data) this.parts.push(byte); return this; }
  done(): Uint8Array { return Uint8Array.from(this.parts); }
}

interface CentralRecord {
  name: Uint8Array;
  mode: FileMode;
  crc: number;
  size: number;
  offset: number;
  zip64: boolean;
}

type Planned =
  | { kind: "file"; path: string; mode: FileMode; byteLength: number; sha256: string; read: () => Promise<Uint8Array> }
  | { kind: "asset"; path: string; byteLength: number; sha256: string; id: string; open: () => Promise<ReadableStream<Uint8Array> | null> };

/**
 * Streams a portable zip of one captured snapshot: every tree file, the asset
 * manifest, every asset at its manifest path, and a final export report.
 *
 * - Entries are stored (no compression), names are UTF-8, and ZIP64 records
 *   are written whenever a size, offset or count needs them.
 * - Every byte is checked against the manifest size and SHA-256 while it
 *   streams. A missing asset is skipped and reported, never replaced. A size
 *   or hash mismatch errors the stream as `integrity`.
 * - Memory is bounded by one snapshot file plus one asset chunk at a time and
 *   the central directory (one small record per entry).
 */
export async function createZipExport(tree: ExportSnapshot, assetSource: AssetByteSource, options: ZipExportOptions): Promise<ZipExport> {
  const limits: ExportLimits = { ...DEFAULT_EXPORT_LIMITS, ...options.limits };
  const modifiedAt = new Date(options.modifiedAt);
  if (!Number.isFinite(modifiedAt.getTime())) throw new ArtifactsStoreError("invalid-input", "export-modified-at");
  const { manifest } = tree;
  if (manifest?.schema !== "zudo-artifacts-store/snapshot" || manifest.version !== 1) {
    throw new ArtifactsStoreError("invalid-input", "snapshot-manifest-shape");
  }
  const assetManifest = normalizeAssetManifest(manifest.assets);
  const assetManifestBytes = encodeAssetManifest(assetManifest);
  const assetManifestPath = manifest.assetManifestPath ?? DEFAULT_ASSET_MANIFEST_PATH;
  const reportPath = options.reportPath ?? DEFAULT_EXPORT_REPORT_PATH;

  const planned: Planned[] = [];
  const byPath = <T extends { path: string }>(a: T, b: T) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  // Path order makes the archive independent of manifest order, like the Git tree.
  for (const file of [...manifest.files].sort(byPath)) {
    planned.push({ kind: "file", path: file.path, mode: file.mode, byteLength: file.byteLength, sha256: file.sha256, read: () => tree.files.read(file) });
  }
  const manifestSha = createSha256().update(assetManifestBytes).hex();
  planned.push({
    kind: "file", path: assetManifestPath, mode: "100644", byteLength: assetManifestBytes.byteLength, sha256: manifestSha,
    read: async () => assetManifestBytes,
  });
  for (const asset of [...assetManifest.assets].sort(byPath)) {
    planned.push({ kind: "asset", path: asset.path, byteLength: asset.byteLength, sha256: asset.sha256, id: asset.id, open: () => assetSource.open(asset) });
  }

  // Reject every ambiguity before the first byte: an archive that later fails
  // on a path would leave a partial download.
  const seen = new Set<string>();
  const directories = new Set<string>();
  const claimPrefixes = (key: string) => {
    const parts = key.split("/");
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join("/"));
  };
  let total = 0;
  for (const path of [reportPath, assetManifestPath]) {
    if (!checkPortablePath(path).ok) throw new ArtifactsStoreError("invalid-input", "export-path-rejected");
  }
  seen.add(pathCollisionKey(reportPath));
  claimPrefixes(pathCollisionKey(reportPath));
  for (const entry of planned) {
    const check = checkPortablePath(entry.path);
    if (!check.ok) throw new ArtifactsStoreError("invalid-input", `export-path-rejected:${check.problem}`);
    if (!Number.isSafeInteger(entry.byteLength) || entry.byteLength < 0 || !/^[a-f0-9]{64}$/u.test(entry.sha256)) {
      throw new ArtifactsStoreError("invalid-input", "export-entry-shape");
    }
    const key = pathCollisionKey(entry.path);
    if (seen.has(key) || directories.has(key)) throw new ArtifactsStoreError("invalid-input", `export-path-collision:${entry.path}`);
    seen.add(key);
    claimPrefixes(key);
    if (entry.byteLength > limits.maxEntryBytes) throw new ArtifactsStoreError("invalid-input", `export-entry-too-large:${entry.path}`);
    total += entry.byteLength;
  }
  for (const key of seen) if (directories.has(key)) throw new ArtifactsStoreError("invalid-input", "export-path-collision");
  if (planned.length + 1 > limits.maxEntries) throw new ArtifactsStoreError("invalid-input", "export-too-many-entries");
  if (total > limits.maxTotalBytes) throw new ArtifactsStoreError("invalid-input", "export-too-large");

  if (options.authorize) {
    for (const asset of assetManifest.assets) {
      if (!(await options.authorize(asset))) throw new ArtifactsStoreError("invalid-input", "export-asset-unauthorized");
    }
  }

  const [time, date] = dosDateTime(modifiedAt);
  const central: CentralRecord[] = [];
  const problems: ExportProblem[] = [];
  let offset = 0;
  let assets = 0;
  let files = 0;
  let resolveReport!: (report: ExportReport) => void;
  let rejectReport!: (error: unknown) => void;
  const report = new Promise<ExportReport>((resolve, reject) => { resolveReport = resolve; rejectReport = reject; });
  report.catch(() => undefined);

  function localHeader(name: Uint8Array, zip64: boolean): Uint8Array {
    const header = new Bytes()
      .u32(0x04034b50).u16(zip64 ? 45 : 20)
      .u16(0x0808) // bit 3: sizes and CRC follow in a data descriptor; bit 11: UTF-8 names
      .u16(0).u16(time).u16(date)
      .u32(0).u32(zip64 ? MAX32 : 0).u32(zip64 ? MAX32 : 0)
      .u16(name.length).u16(zip64 ? 20 : 0)
      .raw(name);
    if (zip64) header.u16(0x0001).u16(16).u64(0).u64(0);
    return header.done();
  }

  function dataDescriptor(crc: number, size: number, zip64: boolean): Uint8Array {
    const out = new Bytes().u32(0x08074b50).u32(crc);
    return (zip64 ? out.u64(size).u64(size) : out.u32(size).u32(size)).done();
  }

  async function* entry(path: string, mode: FileMode, byteLength: number, body: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): AsyncGenerator<Uint8Array> {
    const name = encoder.encode(path);
    const zip64 = options.forceZip64 === true || byteLength >= MAX32 || offset >= MAX32;
    const start = offset;
    const header = localHeader(name, zip64);
    yield header;
    offset += header.length;
    let crc = 0;
    let size = 0;
    for await (const chunk of body) {
      crc = crc32(crc, chunk);
      size += chunk.length;
      offset += chunk.length;
      yield chunk;
    }
    const descriptor = dataDescriptor(crc, size, zip64);
    yield descriptor;
    offset += descriptor.length;
    central.push({ name, mode, crc, size, offset: start, zip64: zip64 || start >= MAX32 });
  }

  async function* verified(planned: Extract<Planned, { kind: "asset" }>, stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
    const hash = createSha256();
    let size = 0;
    const reader = stream.getReader();
    let finished = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > planned.byteLength) {
          problems.push({ kind: "asset-size-mismatch", assetId: planned.id, path: planned.path, expected: planned.byteLength, actual: size });
          throw new ArtifactsStoreError("integrity", `asset-size-mismatch:${planned.path}`);
        }
        hash.update(value);
        yield value;
      }
      finished = true;
    } finally {
      // On an integrity error or a consumer cancel, release the provider body instead of leaving it unread.
      if (!finished) await reader.cancel("export-aborted").catch(() => undefined);
      reader.releaseLock();
    }
    if (size !== planned.byteLength) {
      problems.push({ kind: "asset-size-mismatch", assetId: planned.id, path: planned.path, expected: planned.byteLength, actual: size });
      throw new ArtifactsStoreError("integrity", `asset-size-mismatch:${planned.path}`);
    }
    if (hash.hex() !== planned.sha256) {
      problems.push({ kind: "asset-hash-mismatch", assetId: planned.id, path: planned.path });
      throw new ArtifactsStoreError("integrity", `asset-hash-mismatch:${planned.path}`);
    }
  }

  function centralDirectory(): Uint8Array[] {
    const parts: Uint8Array[] = [];
    const start = offset;
    for (const record of central) {
      const zip64 = record.zip64 || options.forceZip64 === true;
      const extra = zip64 ? new Bytes().u16(0x0001).u16(24).u64(record.size).u64(record.size).u64(record.offset).done() : new Uint8Array();
      parts.push(new Bytes()
        .u32(0x02014b50).u16((3 << 8) | (zip64 ? 45 : 20)).u16(zip64 ? 45 : 20)
        .u16(0x0808).u16(0).u16(time).u16(date)
        .u32(record.crc).u32(zip64 ? MAX32 : record.size).u32(zip64 ? MAX32 : record.size)
        .u16(record.name.length).u16(extra.length).u16(0).u16(0).u16(0)
        .u32(((record.mode === "100755" ? 0o100755 : 0o100644) * 0x1_0000) >>> 0)
        .u32(zip64 ? MAX32 : record.offset)
        .raw(record.name).raw(extra).done());
    }
    const size = parts.reduce((sum, part) => sum + part.length, 0);
    const count = central.length;
    const needs64 = options.forceZip64 === true || count >= MAX16 || size >= MAX32 || start >= MAX32;
    if (needs64) {
      const record64 = start + size;
      parts.push(new Bytes()
        .u32(0x06064b50).u64(44).u16((3 << 8) | 45).u16(45).u32(0).u32(0)
        .u64(count).u64(count).u64(size).u64(start).done());
      parts.push(new Bytes().u32(0x07064b50).u32(0).u64(record64).u32(1).done());
    }
    parts.push(new Bytes()
      .u32(0x06054b50).u16(0).u16(0)
      .u16(needs64 ? MAX16 : count).u16(needs64 ? MAX16 : count)
      .u32(needs64 ? MAX32 : size).u32(needs64 ? MAX32 : start).u16(0).done());
    return parts;
  }

  async function* archive(): AsyncGenerator<Uint8Array> {
    for (const item of planned) {
      if (item.kind === "file") {
        const bytes = await item.read();
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== item.byteLength) {
          throw new ArtifactsStoreError("integrity", `file-size-mismatch:${item.path}`);
        }
        if (createSha256().update(bytes).hex() !== item.sha256) throw new ArtifactsStoreError("integrity", `file-hash-mismatch:${item.path}`);
        yield* entry(item.path, item.mode, bytes.byteLength, [bytes]);
        files += 1;
      } else {
        const stream = await item.open();
        if (stream === null) {
          problems.push({ kind: "asset-missing", assetId: item.id, path: item.path });
          continue;
        }
        yield* entry(item.path, "100644", item.byteLength, verified(item, stream));
        assets += 1;
      }
    }
    const result: ExportReport = {
      schema: "zudo-artifacts-store/export-report", version: 1, complete: problems.length === 0, files, assets, problems,
    };
    const bytes = encoder.encode(`${canonicalJson(result as unknown as JsonValue)}\n`);
    yield* entry(reportPath, "100644", bytes.byteLength, [bytes]);
    yield* centralDirectory();
    resolveReport(result);
  }

  const iterator = archive();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        rejectReport(error);
        controller.error(error);
      }
    },
    async cancel(reason) {
      rejectReport(reason ?? new Error("export-cancelled"));
      await iterator.return(undefined);
    },
  }, { highWaterMark: 0 });
  return { stream, report };
}
