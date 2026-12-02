/**
 * Readers for the packed binaries the build writes (scripts/lib/binpack.ts): typed-array views
 * of named sections and the delta byte-plane decoding. DOM-free, so node scripts share them.
 */

/** One typed-array slice inside a packed binary (map.bin, a stream tile, a district, far.bin, region.bin). */
export interface BufferView {
  offset: number;
  length: number;
  type: 'Int16Array' | 'Uint16Array' | 'Uint8Array' | 'Int32Array' | 'Uint32Array' | 'Float32Array';
  /** The payload is byte planes of cumulative 16/32-bit deltas, not the typed array itself. */
  packed?: { width: 2 | 4; count: number; signed: boolean };
}

/** Typed-array view of a section at `base` bytes into the buffer (sections are 4-byte aligned). */
export function viewOf<T extends Int16Array | Uint16Array | Uint8Array | Int32Array | Uint32Array | Float32Array>(bin: ArrayBuffer, b: BufferView, base = 0): T {
  const at = base + b.offset;
  switch (b.type) {
    case 'Int16Array': return new Int16Array(bin, at, b.length) as T;
    case 'Uint16Array': return new Uint16Array(bin, at, b.length) as T;
    case 'Int32Array': return new Int32Array(bin, at, b.length) as T;
    case 'Uint32Array': return new Uint32Array(bin, at, b.length) as T;
    case 'Float32Array': return new Float32Array(bin, at, b.length) as T;
    default: return new Uint8Array(bin, at, b.length) as T;
  }
}

/**
 * Undo the build's delta byte planes: each plane holds one byte of the difference from the
 * previous element, so accumulations rebuild the exact Int16 positions or Uint16/Uint32 values.
 */
export function decodeDeltas(bin: ArrayBuffer, b: BufferView, base = 0): Int16Array | Uint16Array | Uint32Array {
  const { width, count, signed } = b.packed!;
  const bytes = new Uint8Array(bin, base + b.offset, b.length);
  const mask = width === 2 ? 0xffff : 0xffffffff;
  const accumulate = (out: Uint16Array | Uint32Array | Int16Array) => {
    let previous = 0;
    for (let i = 0; i < count; i++) {
      let delta = 0;
      for (let k = 0; k < width; k++) delta |= bytes[k * count + i] << (8 * k);
      previous = (previous + delta) & mask;
      out[i] = previous;
    }
    return out;
  };
  if (signed) return accumulate(new Int16Array(count)) as Int16Array;
  return width === 2 ? accumulate(new Uint16Array(count)) as Uint16Array : accumulate(new Uint32Array(count)) as Uint32Array;
}

/** A packed Int32 section (shipped as its Uint32 bit pattern). */
export function decodeInt32(bin: ArrayBuffer, b: BufferView, base = 0): Int32Array {
  const u = decodeDeltas(bin, b, base) as Uint32Array;
  return new Int32Array(u.buffer, u.byteOffset, u.length);
}

/** Split a self-describing payload (u32 header length, JSON header, padding) into header and data base. */
export function openContainer<H>(buffer: ArrayBuffer): { header: H; base: number } {
  const length = new DataView(buffer).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, length))) as H;
  return { header, base: 4 + length + ((4 - ((4 + length) % 4)) % 4) };
}
