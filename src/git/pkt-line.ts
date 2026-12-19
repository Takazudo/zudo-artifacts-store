const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

export const FLUSH_PKT = encoder.encode("0000");

/** Encodes one pkt-line: four hex digits of length (header included), then the payload. */
export function pktLine(payload: string | Uint8Array): Uint8Array {
  const data = typeof payload === "string" ? encoder.encode(payload) : payload;
  const length = data.length + 4;
  if (length > 65520) throw new RangeError("pkt-line-too-long");
  const out = new Uint8Array(length);
  out.set(encoder.encode(length.toString(16).padStart(4, "0")), 0);
  out.set(data, 4);
  return out;
}

export type PktLine = { kind: "flush" } | { kind: "delim" } | { kind: "data"; data: Uint8Array };

/** Splits a complete buffer into pkt-lines. Throws `malformed-pkt-line` on truncation or a bad header. */
export function parsePktLines(buffer: Uint8Array): PktLine[] {
  const lines: PktLine[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    if (offset + 4 > buffer.length) throw new TypeError("malformed-pkt-line");
    const header = decoder.decode(buffer.subarray(offset, offset + 4));
    if (!/^[0-9a-f]{4}$/.test(header)) throw new TypeError("malformed-pkt-line");
    const length = Number.parseInt(header, 16);
    if (length === 0) { lines.push({ kind: "flush" }); offset += 4; continue; }
    if (length === 1) { lines.push({ kind: "delim" }); offset += 4; continue; }
    if (length < 4 || offset + length > buffer.length) throw new TypeError("malformed-pkt-line");
    lines.push({ kind: "data", data: buffer.subarray(offset + 4, offset + length) });
    offset += length;
  }
  return lines;
}

export function pktText(line: PktLine): string | null {
  if (line.kind !== "data") return null;
  const text = decoder.decode(line.data);
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

/**
 * Demultiplexes side-band-64k: band 1 is the payload (itself pkt-lines),
 * band 2 progress and band 3 a fatal error message.
 */
export function demuxSideBand(lines: PktLine[]): { payload: Uint8Array; progress: string; error: string; flushed: boolean } {
  const chunks: Uint8Array[] = [];
  let progress = "";
  let error = "";
  let flushed = false;
  for (const line of lines) {
    if (line.kind === "flush") { flushed = true; break; }
    if (line.kind !== "data" || line.data.length === 0) throw new TypeError("malformed-side-band");
    const band = line.data[0];
    const body = line.data.subarray(1);
    if (band === 1) chunks.push(body);
    else if (band === 2) progress += decoder.decode(body);
    else if (band === 3) error += decoder.decode(body);
    else throw new TypeError("malformed-side-band");
  }
  return { payload: concatBytes(chunks), progress, error, flushed };
}

export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let size = 0;
  for (const chunk of chunks) size += chunk.length;
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}
