import { createSha1 } from "../hash.js";
import type { EncodedGitObject } from "../transport.js";

const TYPE_CODE = { commit: 1, tree: 2, blob: 3 } as const;

/**
 * `deflate` compresses each object with `CompressionStream`; `store` writes
 * zlib stored blocks, which is synchronous and byte-for-byte predictable.
 */
export type PackCompression = "deflate" | "store";

export interface EncodedPack {
  chunks: Uint8Array[];
  byteLength: number;
  objectCount: number;
}

function entryHeader(type: EncodedGitObject["type"], size: number): Uint8Array {
  const bytes: number[] = [];
  let byte = (TYPE_CODE[type] << 4) | (size & 0x0f);
  let rest = Math.floor(size / 16);
  while (rest > 0) {
    bytes.push(byte | 0x80);
    byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
  }
  bytes.push(byte);
  return Uint8Array.from(bytes);
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let offset = 0; offset < data.length;) {
    const end = Math.min(offset + 5552, data.length);
    for (; offset < end; offset++) { a += data[offset]!; b += a; }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** A zlib stream made of stored (uncompressed) deflate blocks. */
export function zlibStore(data: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(data.length / 65535));
  const out = new Uint8Array(2 + blocks * 5 + data.length + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let offset = 2;
  for (let i = 0; i < blocks; i++) {
    const start = i * 65535;
    const length = Math.min(65535, data.length - start);
    out[offset] = i === blocks - 1 ? 1 : 0;
    out[offset + 1] = length & 0xff;
    out[offset + 2] = length >>> 8;
    out[offset + 3] = ~length & 0xff;
    out[offset + 4] = (~length >>> 8) & 0xff;
    out.set(data.subarray(start, start + length), offset + 5);
    offset += 5 + length;
  }
  new DataView(out.buffer).setUint32(offset, adler32(data));
  return out;
}

async function zlibDeflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Writes a version 2 pack without deltas. Every object is stored whole, so
 * the receiver needs nothing but the pack to index it.
 */
export async function encodePack(objects: readonly EncodedGitObject[], compression: PackCompression = "deflate"): Promise<EncodedPack> {
  const hash = createSha1();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  const push = (chunk: Uint8Array) => { hash.update(chunk); chunks.push(chunk); byteLength += chunk.length; };
  const header = new Uint8Array(12);
  header.set([0x50, 0x41, 0x43, 0x4b]);
  const view = new DataView(header.buffer);
  view.setUint32(4, 2);
  view.setUint32(8, objects.length);
  push(header);
  for (const object of objects) {
    push(entryHeader(object.type, object.content.length));
    push(compression === "store" ? zlibStore(object.content) : await zlibDeflate(object.content));
  }
  const trailer = hash.digest();
  chunks.push(trailer);
  byteLength += trailer.length;
  return { chunks, byteLength, objectCount: objects.length };
}

/**
 * An upper bound of the pack size for either compression: the larger of
 * zlib's stored-block size and its documented deflate worst case
 * (`deflateBound`: n + n/4096 + n/16384 + n/2^25 + 13, header included),
 * plus the entry header (at most 10 bytes) per object and the pack framing.
 */
export function estimatePackBytes(objects: Iterable<EncodedGitObject>): number {
  let total = 12 + 20;
  for (const object of objects) {
    const n = object.content.length;
    const stored = 2 + Math.max(1, Math.ceil(n / 65535)) * 5 + n + 4;
    const deflated = n + (n >>> 12) + (n >>> 14) + (n >>> 25) + 13;
    total += 10 + Math.max(stored, deflated);
  }
  return total;
}
