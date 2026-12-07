/**
 * Readers for the packed binaries the build writes (scripts/lib/binpack.ts): typed-array views
 * of named sections and the delta byte-plane decoding. DOM-free, so node scripts share them.
 */

/** One typed-array slice inside a packed binary (map.bin, a stream tile, a district, far.bin, region.bin). */
export interface BufferView {
  offset: number;
  length: number;
  type: 'Int8Array' | 'Int16Array' | 'Uint16Array' | 'Uint8Array' | 'Int32Array' | 'Uint32Array' | 'Float32Array' | 'Float64Array';
  /** The payload is byte planes of cumulative 16/32-bit deltas (or, `raw`, of the values themselves), not the typed array itself. */
  packed?: { width: 2 | 4; count: number; signed: boolean; raw?: boolean };
}

/**
 * Every map file the build writes (map.bin, tiles, districts, vector chunks, sign and glyph
 * atlases, far.bin, region.bin) ends in this many bytes: 'STMP' and the 12-character build id that
 * map.json carries as `build`. Sections are read by offset, so the trailer is never in the data.
 */
export const STAMP_BYTES = 16;
const STAMP_MAGIC = 'STMP';

/** The build id a map file was stamped with, or null when it carries none. */
export function stampOf(buffer: ArrayBuffer): string | null {
  if (buffer.byteLength < STAMP_BYTES) return null;
  const tail = new Uint8Array(buffer, buffer.byteLength - STAMP_BYTES, STAMP_BYTES);
  const text = String.fromCharCode(...tail);
  return text.startsWith(STAMP_MAGIC) ? text.slice(STAMP_MAGIC.length) : null;
}

/** The trailer for build id `build` (12 ASCII characters). */
export function stampBytes(build: string): Uint8Array {
  const text = STAMP_MAGIC + build;
  if (text.length !== STAMP_BYTES || !/^[\x20-\x7e]+$/.test(text)) throw new Error(`stamp: build id "${build}" must be ${STAMP_BYTES - STAMP_MAGIC.length} ASCII characters`);
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

/** Typed-array view of a section at `base` bytes into the buffer (sections are 4-byte aligned, 8 for Float64). */
export function viewOf<T extends Int8Array | Int16Array | Uint16Array | Uint8Array | Int32Array | Uint32Array | Float32Array | Float64Array>(bin: ArrayBuffer, b: BufferView, base = 0): T {
  const at = base + b.offset;
  switch (b.type) {
    case 'Int8Array': return new Int8Array(bin, at, b.length) as T;
    case 'Int16Array': return new Int16Array(bin, at, b.length) as T;
    case 'Uint16Array': return new Uint16Array(bin, at, b.length) as T;
    case 'Int32Array': return new Int32Array(bin, at, b.length) as T;
    case 'Uint32Array': return new Uint32Array(bin, at, b.length) as T;
    case 'Float32Array': return new Float32Array(bin, at, b.length) as T;
    case 'Float64Array': return new Float64Array(bin, at, b.length) as T;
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

/**
 * A packed 32-bit section as Int32 (the bits of the Uint32 or Int32 the build packed), the delta
 * planes undone in one monomorphic pass: the page decodes these before the JIT has warmed up.
 */
export function decodeInt32(bin: ArrayBuffer, b: BufferView, base = 0): Int32Array {
  const n = b.packed!.count;
  const bytes = new Uint8Array(bin, base + b.offset, n * 4);
  const out = new Int32Array(n);
  let previous = 0;
  for (let i = 0; i < n; i++) {
    previous = (previous + (bytes[i] | (bytes[n + i] << 8) | (bytes[2 * n + i] << 16) | (bytes[3 * n + i] << 24))) | 0;
    out[i] = previous;
  }
  return out;
}

/** A `raw` byte-planed section (values, not deltas) back as the 16- or 32-bit array the build planed. */
export function decodePlanes(bin: ArrayBuffer, b: BufferView, base = 0): Uint16Array | Int32Array | Uint32Array {
  const { width, count: n, signed } = b.packed!;
  const bytes = new Uint8Array(bin, base + b.offset, n * width);
  if (width === 2) {
    const out = new Uint16Array(n);
    for (let i = 0; i < n; i++) out[i] = bytes[i] | (bytes[n + i] << 8);
    return out;
  }
  const out = new Int32Array(n);
  for (let i = 0; i < n; i++) out[i] = bytes[i] | (bytes[n + i] << 8) | (bytes[2 * n + i] << 16) | (bytes[3 * n + i] << 24);
  return signed ? out : new Uint32Array(out.buffer);
}

/** A section of Float64 byte planes (scripts/lib/binpack.ts floatPlanes) back as the exact doubles. */
export function decodeFloatPlanes(bin: ArrayBuffer, b: BufferView, base = 0): Float64Array {
  const n = b.length / 8;
  const planes = new Uint8Array(bin, base + b.offset, b.length);
  const out = new Float64Array(n);
  const bytes = new Uint8Array(out.buffer);
  for (let i = 0; i < n; i++) for (let k = 0; k < 8; k++) bytes[i * 8 + k] = planes[k * n + i];
  return out;
}

/** Split a self-describing payload (u32 header length, JSON header, padding) into header and data base. */
export function openContainer<H>(buffer: ArrayBuffer): { header: H; base: number } {
  const length = new DataView(buffer).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, length))) as H;
  return { header, base: 4 + length + ((4 - ((4 + length) % 4)) % 4) };
}

/** Element types by the code a sectioned blob's directory stores (scripts/lib/binpack.ts `sectioned`). */
export const SECTION_TYPES = ['Int8Array', 'Uint8Array', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array'] as const;

/**
 * The sections of a blob described by a binary directory instead of a JSON header: a u32 section
 * count, then 16 bytes per section (u32 offset from the blob's start, u32 length, u8 type code,
 * u8 packed width or 0, u8 signed, u8 raw planes (1) or deltas (0), u32 packed count). Both sides
 * know the sections' order.
 */
export function readSections(buffer: ArrayBuffer): BufferView[] {
  const view = new DataView(buffer);
  const n = view.getUint32(0, true);
  const out: BufferView[] = [];
  for (let k = 0; k < n; k++) {
    const at = 4 + k * 16;
    const section: BufferView = { offset: view.getUint32(at, true), length: view.getUint32(at + 4, true), type: SECTION_TYPES[view.getUint8(at + 8)] };
    const width = view.getUint8(at + 9);
    if (width) {
      section.packed = { width: width as 2 | 4, count: view.getUint32(at + 12, true), signed: view.getUint8(at + 10) === 1 };
      if (view.getUint8(at + 11) === 1) section.packed.raw = true;
    }
    out.push(section);
  }
  return out;
}
