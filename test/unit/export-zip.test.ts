import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createZipExport, type ExportSnapshot, type ZipExportOptions } from "../../src/export-zip.js";
import type { AssetByteSource } from "../../src/snapshot.js";
import type { AssetEntry, SnapshotManifestV1 } from "../../src/snapshot.js";

const encoder = new TextEncoder();
type ExportCall = ExportSnapshot & ZipExportOptions & { assets: AssetByteSource };
const exportZip = (call: ExportCall) => createZipExport({ manifest: call.manifest, files: call.files }, call.assets, call);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const work = mkdtempSync(join(tmpdir(), "zas-zip-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

/** Reads an archive with Python's zipfile (CRC-checked) and returns name → bytes (hex). */
function pythonRead(zip: Uint8Array): Record<string, string> {
  const path = join(work, `${Math.random().toString(16).slice(2)}.zip`);
  writeFileSync(path, zip);
  const script = "import sys,zipfile,json\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps({i.filename: z.read(i).hex() for i in z.infolist()}))";
  return JSON.parse(execFileSync("python3", ["-I", "-c", script, path]).toString());
}

function unzipTest(zip: Uint8Array): string {
  const path = join(work, `${Math.random().toString(16).slice(2)}.zip`);
  writeFileSync(path, zip);
  return execFileSync("unzip", ["-t", path]).toString();
}

const hex = (value: string | Uint8Array) => Buffer.from(typeof value === "string" ? encoder.encode(value) : value).toString("hex");

function fixture(assetBytes: Record<string, Uint8Array | null> = {}, corrupt: Record<string, Uint8Array> = {}) {
  const files = new Map<string, Uint8Array>([
    ["README.md", encoder.encode("# 見出し\n")],
    ["docs/ページ.md", encoder.encode("本文\n")],
    ["bin/run.sh", encoder.encode("#!/bin/sh\n")],
  ]);
  const assets: AssetEntry[] = Object.entries({ "img-1": encoder.encode("png-bytes"), "img-2": encoder.encode("old version"), ...assetBytes })
    .map(([id, bytes]) => {
      const captured = bytes ?? encoder.encode("captured");
      return { id, path: `assets/${id}.png`, byteLength: captured.byteLength, sha256: sha256(captured), mediaType: "image/png" };
    });
  const stored = new Map(Object.entries({ "img-1": encoder.encode("png-bytes"), "img-2": encoder.encode("old version"), ...assetBytes, ...corrupt }));
  const manifest: SnapshotManifestV1 = {
    schema: "zudo-artifacts-store/snapshot", version: 1,
    files: [...files].map(([path, bytes]) => ({ path, mode: path.endsWith(".sh") ? "100755" : "100644", byteLength: bytes.byteLength, sha256: sha256(bytes) })),
    assets: { schema: "zudo-artifacts-store/asset-manifest", version: 1, assets },
  };
  const reads: string[] = [];
  const options: ExportCall = {
    manifest,
    files: { read: async (file) => files.get(file.path)! },
    assets: {
      open: async (asset) => {
        reads.push(asset.id);
        const bytes = stored.get(asset.id);
        if (!bytes) return null;
        // Deliver in small chunks to exercise streaming verification.
        let index = 0;
        return new ReadableStream({ pull(c) { if (index >= bytes.length) c.close(); else { c.enqueue(bytes.slice(index, index + 3)); index += 3; } } });
      },
    },
    modifiedAt: "2026-12-19T00:00:00Z",
  };
  return { options, reads };
}

describe("createZipExport", () => {
  it("writes a valid archive with every file, the asset manifest, assets and a report", async () => {
    const { options } = fixture();
    const result = await exportZip(options);
    const zip = await collect(result.stream);
    const entries = pythonRead(zip);
    expect(Object.keys(entries).sort()).toEqual([
      ".zudo-artifacts/assets.json", ".zudo-artifacts/export-report.json", "README.md",
      "assets/img-1.png", "assets/img-2.png", "bin/run.sh", "docs/ページ.md",
    ]);
    expect(entries["docs/ページ.md"]).toBe(hex("本文\n"));
    expect(entries["assets/img-2.png"]).toBe(hex("old version"));
    expect(unzipTest(zip)).toContain("No errors detected");
    const report = await result.report;
    expect(report).toEqual({ schema: "zudo-artifacts-store/export-report", version: 1, complete: true, files: 4, assets: 2, problems: [] });
  });

  it("is byte-identical for identical inputs", async () => {
    const one = await collect((await exportZip(fixture().options)).stream);
    const two = await collect((await exportZip(fixture().options)).stream);
    expect(sha256(two)).toBe(sha256(one));
  });

  it("is independent of manifest file and asset order", async () => {
    const base = fixture().options;
    const reordered = structuredClone(base.manifest);
    reordered.files.reverse();
    reordered.assets.assets.reverse();
    const one = await collect((await exportZip(base)).stream);
    const two = await collect((await exportZip({ ...base, manifest: reordered })).stream);
    expect(sha256(two)).toBe(sha256(one));
  });

  it("cancels the asset body when the export aborts", async () => {
    const { options } = fixture();
    let cancelled: unknown;
    const bytes = encoder.encode("captured");
    const manifest = structuredClone(options.manifest);
    manifest.assets.assets = [{ id: "img-x", path: "assets/x.png", byteLength: bytes.byteLength, sha256: sha256(bytes), mediaType: "image/png" }];
    const assets = {
      open: async () => new ReadableStream<Uint8Array>({
        pull(controller) { controller.enqueue(encoder.encode("replaced and longer")); },
        cancel(reason) { cancelled = reason; },
      }),
    };
    const result = await exportZip({ ...options, manifest, assets });
    await expect(collect(result.stream)).rejects.toMatchObject({ errorClass: "integrity" });
    expect(cancelled).toBe("export-aborted");

    let consumerCancelled: unknown;
    const endless = {
      open: async () => new ReadableStream<Uint8Array>({
        pull(controller) { controller.enqueue(new Uint8Array(1)); },
        cancel(reason) { consumerCancelled = reason; },
      }),
    };
    manifest.assets.assets[0]!.byteLength = 1024;
    const second = await exportZip({ ...options, manifest, assets: endless });
    const reader = second.stream.getReader();
    for (let i = 0; i < 20; i++) await reader.read();
    await reader.cancel("user");
    expect(consumerCancelled).toBe("export-aborted");
    await expect(second.report).rejects.toBe("user");
  });

  it("keeps the executable bit", async () => {
    const zip = await collect((await exportZip(fixture().options)).stream);
    const path = join(work, "modes.zip");
    writeFileSync(path, zip);
    expect(execFileSync("zipinfo", [path, "bin/run.sh"]).toString()).toMatch(/^-rwxr-xr-x/u);
  });

  it("reports a missing asset instead of substituting anything", async () => {
    const { options } = fixture({ "img-3": null });
    const result = await exportZip(options);
    const entries = pythonRead(await collect(result.stream));
    expect(entries["assets/img-3.png"]).toBeUndefined();
    const report = await result.report;
    expect(report.complete).toBe(false);
    expect(report.problems).toEqual([{ kind: "asset-missing", assetId: "img-3", path: "assets/img-3.png" }]);
    expect(JSON.parse(Buffer.from(entries[".zudo-artifacts/export-report.json"]!, "hex").toString()).problems).toHaveLength(1);
  });

  it("fails the stream when stored bytes were replaced by a newer version", async () => {
    const { options } = fixture({}, { "img-2": encoder.encode("new version") });
    const result = await exportZip(options);
    await expect(collect(result.stream)).rejects.toMatchObject({ errorClass: "integrity" });
    await expect(result.report).rejects.toMatchObject({ errorClass: "integrity" });
  });

  it("fails the stream when stored bytes are longer or shorter than captured", async () => {
    for (const replacement of ["old version and more", "old"]) {
      const result = await exportZip(fixture({}, { "img-2": encoder.encode(replacement) }).options);
      await expect(collect(result.stream)).rejects.toMatchObject({ errorClass: "integrity" });
    }
  });

  it("checks authorization for every asset before producing any byte", async () => {
    const { options, reads } = fixture();
    await expect(exportZip({ ...options, authorize: async (asset) => asset.id !== "img-2" }))
      .rejects.toMatchObject({ errorClass: "invalid-input" });
    expect(reads).toEqual([]);
  });

  it("refuses colliding or unportable paths up front", async () => {
    const { options } = fixture();
    const collide = structuredClone(options.manifest);
    collide.assets.assets[0]!.path = "readme.MD";
    await expect(exportZip({ ...options, manifest: collide })).rejects.toMatchObject({ errorClass: "invalid-input" });
    const traversal = structuredClone(options.manifest);
    traversal.files[0]!.path = "../escape.md";
    await expect(exportZip({ ...options, manifest: traversal })).rejects.toMatchObject({ errorClass: "invalid-input" });
    const fileVsDir = structuredClone(options.manifest);
    fileVsDir.assets.assets[0]!.path = "docs";
    await expect(exportZip({ ...options, manifest: fileVsDir })).rejects.toMatchObject({ errorClass: "invalid-input" });
    const reportParent = structuredClone(options.manifest);
    reportParent.files[0]!.path = ".zudo-artifacts";
    await expect(exportZip({ ...options, manifest: reportParent })).rejects.toMatchObject({ errorClass: "invalid-input" });
  });

  it("enforces export limits", async () => {
    const { options } = fixture();
    await expect(exportZip({ ...options, limits: { maxEntries: 3 } })).rejects.toMatchObject({ errorClass: "invalid-input" });
    await expect(exportZip({ ...options, limits: { maxEntryBytes: 5 } })).rejects.toMatchObject({ errorClass: "invalid-input" });
    await expect(exportZip({ ...options, limits: { maxTotalBytes: 10 } })).rejects.toMatchObject({ errorClass: "invalid-input" });
  });

  it("writes readable ZIP64 records", async () => {
    const zip = await collect((await exportZip({ ...fixture().options, forceZip64: true })).stream);
    expect(Object.keys(pythonRead(zip))).toHaveLength(7);
    expect(unzipTest(zip)).toContain("No errors detected");
  });

  it("streams a large asset with bounded chunks", async () => {
    const size = 48 * 1024 * 1024;
    const chunk = new Uint8Array(1024 * 1024).fill(7);
    const hash = createHash("sha256");
    for (let i = 0; i < size / chunk.length; i++) hash.update(chunk);
    const { options } = fixture();
    const manifest = structuredClone(options.manifest);
    manifest.assets.assets = [{ id: "big", path: "assets/big.bin", byteLength: size, sha256: hash.digest("hex"), mediaType: "application/octet-stream" }];
    let produced = 0;
    const result = await exportZip({
      ...options, manifest,
      assets: { open: async () => new ReadableStream({ pull(c) { if (produced >= size) c.close(); else { c.enqueue(chunk); produced += chunk.length; } } }) },
    });
    let largest = 0;
    let total = 0;
    const reader = result.stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      largest = Math.max(largest, value.length);
      total += value.length;
    }
    expect(largest).toBeLessThanOrEqual(chunk.length);
    expect(total).toBeGreaterThan(size);
    expect((await result.report).assets).toBe(1);
  }, 60_000);
});
