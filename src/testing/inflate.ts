/**
 * A small zlib inflater that reports how many input bytes it consumed, which
 * `DecompressionStream` cannot do. Packs concatenate zlib streams without
 * lengths, so the in-memory remote needs this to find where each object ends.
 * Test-only: correctness over speed.
 */
const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface Huffman { counts: Uint16Array; symbols: Uint16Array }

function huffman(lengths: ArrayLike<number>): Huffman {
  const counts = new Uint16Array(16);
  for (let i = 0; i < lengths.length; i++) counts[lengths[i]!]!++;
  counts[0] = 0;
  const offsets = new Uint16Array(16);
  for (let i = 1; i < 16; i++) offsets[i] = offsets[i - 1]! + counts[i - 1]!;
  const symbols = new Uint16Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i]) symbols[offsets[lengths[i]!]!++] = i;
  return { counts, symbols };
}

class BitReader {
  bit = 0;
  constructor(readonly data: Uint8Array, public pos: number) {}
  bits(n: number): number {
    let value = 0;
    for (let i = 0; i < n; i++) {
      if (this.pos >= this.data.length) throw new TypeError("inflate-truncated");
      value |= ((this.data[this.pos]! >>> this.bit) & 1) << i;
      if (++this.bit === 8) { this.bit = 0; this.pos++; }
    }
    return value;
  }
  align(): void { if (this.bit !== 0) { this.bit = 0; this.pos++; } }
  decode(table: Huffman): number {
    let code = 0, first = 0, index = 0;
    for (let length = 1; length < 16; length++) {
      code |= this.bits(1);
      const count = table.counts[length]!;
      if (code - count < first) return table.symbols[index + (code - first)]!;
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new TypeError("inflate-bad-code");
  }
}

const FIXED_LITERAL = huffman(Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8)));
const FIXED_DISTANCE = huffman(new Array(30).fill(5));

/** Inflates the zlib stream starting at `offset`; returns the bytes and the offset just past its checksum. */
export function inflateZlib(data: Uint8Array, offset: number): { output: Uint8Array; next: number } {
  const cmf = data[offset];
  const flg = data[offset + 1];
  if (cmf === undefined || flg === undefined || (cmf & 0x0f) !== 8 || ((cmf << 8) | flg) % 31 !== 0 || (flg & 0x20)) throw new TypeError("inflate-bad-header");
  const reader = new BitReader(data, offset + 2);
  let out = new Uint8Array(1024);
  let length = 0;
  const ensure = (extra: number) => {
    if (length + extra <= out.length) return;
    const grown = new Uint8Array(Math.max(out.length * 2, length + extra));
    grown.set(out.subarray(0, length));
    out = grown;
  };
  let final = 0;
  while (!final) {
    final = reader.bits(1);
    const type = reader.bits(2);
    if (type === 0) {
      reader.align();
      const len = data[reader.pos]! | (data[reader.pos + 1]! << 8);
      const nlen = data[reader.pos + 2]! | (data[reader.pos + 3]! << 8);
      if ((len ^ 0xffff) !== nlen || reader.pos + 4 + len > data.length) throw new TypeError("inflate-bad-stored");
      ensure(len);
      out.set(data.subarray(reader.pos + 4, reader.pos + 4 + len), length);
      length += len;
      reader.pos += 4 + len;
      continue;
    }
    let literal = FIXED_LITERAL;
    let distance = FIXED_DISTANCE;
    if (type === 2) {
      const hlit = reader.bits(5) + 257;
      const hdist = reader.bits(5) + 1;
      const hclen = reader.bits(4) + 4;
      const codeLengths = new Uint8Array(19);
      for (let i = 0; i < hclen; i++) codeLengths[CODE_LENGTH_ORDER[i]!] = reader.bits(3);
      const codeTable = huffman(codeLengths);
      const lengths = new Uint8Array(hlit + hdist);
      for (let i = 0; i < hlit + hdist;) {
        const symbol = reader.decode(codeTable);
        if (symbol < 16) lengths[i++] = symbol;
        else {
          let repeat = 0, value = 0;
          if (symbol === 16) { if (i === 0) throw new TypeError("inflate-bad-repeat"); value = lengths[i - 1]!; repeat = 3 + reader.bits(2); }
          else if (symbol === 17) repeat = 3 + reader.bits(3);
          else repeat = 11 + reader.bits(7);
          if (i + repeat > lengths.length) throw new TypeError("inflate-bad-repeat");
          lengths.fill(value, i, i + repeat);
          i += repeat;
        }
      }
      literal = huffman(lengths.subarray(0, hlit));
      distance = huffman(lengths.subarray(hlit));
    } else if (type !== 1) throw new TypeError("inflate-bad-block");
    for (;;) {
      const symbol = reader.decode(literal);
      if (symbol < 256) { ensure(1); out[length++] = symbol; continue; }
      if (symbol === 256) break;
      const index = symbol - 257;
      if (index >= 29) throw new TypeError("inflate-bad-length");
      const copy = LENGTH_BASE[index]! + reader.bits(LENGTH_EXTRA[index]!);
      const distanceSymbol = reader.decode(distance);
      if (distanceSymbol >= 30) throw new TypeError("inflate-bad-distance");
      const back = DIST_BASE[distanceSymbol]! + reader.bits(DIST_EXTRA[distanceSymbol]!);
      if (back > length) throw new TypeError("inflate-bad-distance");
      ensure(copy);
      for (let i = 0; i < copy; i++) { out[length] = out[length - back]!; length++; }
    }
  }
  reader.align();
  const next = reader.pos + 4;
  if (next > data.length) throw new TypeError("inflate-truncated");
  const output = out.slice(0, length);
  let a = 1, b = 0;
  for (const byte of output) { a = (a + byte) % 65521; b = (b + a) % 65521; }
  const expected = ((data[reader.pos]! << 24) | (data[reader.pos + 1]! << 16) | (data[reader.pos + 2]! << 8) | data[reader.pos + 3]!) >>> 0;
  if ((((b << 16) | a) >>> 0) !== expected) throw new TypeError("inflate-bad-checksum");
  return { output, next };
}
