/**
 * The packed binary containers the runtime reads (map.bin, stream tiles, district blobs, far.bin,
 * region.bin): named typed-array sections, 4-byte aligned (8 for Float64), optionally byte-planed
 * (deltas, or for district blobs also the values themselves).
 * Mirrored by the decoders in src/binview.ts, src/map.ts, src/streamtiles.ts and src/tables.ts.
 */
import { randomBytes } from 'node:crypto';
import { SECTION_TYPES, STAMP_BYTES, stampBytes } from '../../src/binview.ts';

/**
 * This build's id (map.json `build`), stamped at the end of every map file it writes
 * (src/binview.ts stampOf): a page that booted on one build never mixes in another's files.
 * MAP_BUILD pins it; otherwise each build draws a fresh one.
 */
export const MAP_BUILD = process.env.MAP_BUILD ?? randomBytes(6).toString('hex');
const STAMP = stampBytes(MAP_BUILD);

/** A map file's bytes with this build's stamp after them. */
export function stamped(bytes: Uint8Array): Buffer {
  return Buffer.concat([bytes, STAMP]);
}

/** A map file another build wrote (a lattice square's piece), stamped as this build's instead. */
export function restamped(file: Uint8Array): Buffer {
  return stamped(file.subarray(0, file.length - STAMP_BYTES));
}

/** Byte planes of cumulative integer deltas: gzip sees smooth high bytes instead of noise. */
export interface PackedDelta {
  width: 2 | 4;
  count: number;
  signed: boolean;
  /** The planes hold the values themselves, not deltas (district blobs only: src/binview.ts decodePlanes). */
  raw?: true;
}

export interface Section {
  offset: number;
  length: number;
  type: string;
  packed?: PackedDelta;
}

export type SectionArray = Float64Array | Float32Array | Int32Array | Int16Array | Int8Array | Uint32Array | Uint16Array | Uint8Array;

/** Collects named typed-array sections into one binary, 4-byte aligned (8 for Float64 sections). */
export class BinWriter {
  readonly sections: Record<string, Section> = {};
  private readonly chunks: Buffer[] = [];
  private offset = 0;

  add(name: string, array: SectionArray, packed?: PackedDelta): Section {
    if (array.BYTES_PER_ELEMENT === 8 && this.offset % 8) {
      this.chunks.push(Buffer.alloc(4));
      this.offset += 4;
    }
    const bytes = Buffer.from(array.buffer, array.byteOffset, array.byteLength);
    const pad = (4 - (bytes.length % 4)) % 4;
    const section = { offset: this.offset, length: array.length, type: array.constructor.name, ...(packed ? { packed } : {}) };
    this.sections[name] = section;
    this.chunks.push(bytes, Buffer.alloc(pad));
    this.offset += bytes.length + pad;
    return section;
  }

  /** Delta byte-plane an integer array and add it (Int32 rides as its Uint32 bit pattern). */
  addDeltas(name: string, values: Int16Array | Uint16Array | Uint32Array | Int32Array): Section {
    const { data, packed } = packDeltas(values instanceof Int32Array ? new Uint32Array(values.buffer, values.byteOffset, values.length) : values);
    return this.add(name, data, packed);
  }

  /** Delta byte-plane 32-bit integers, keeping whether they are signed (the page reads them back as such). */
  addPacked(name: string, values: Int32Array | Uint32Array): Section {
    const { data, packed } = packDeltas(values);
    return this.add(name, data, packed);
  }

  /**
   * Byte-plane integers without deltas, for values that jump around (node ids, road indices):
   * the high planes are near constant, where deltas would scatter them.
   */
  addPlanes(name: string, values: Uint16Array | Int32Array | Uint32Array): Section {
    const width = values instanceof Uint16Array ? 2 : 4;
    const count = values.length;
    const data = new Uint8Array(count * width);
    for (let i = 0; i < count; i++) for (let b = 0; b < width; b++) data[b * count + i] = (values[i] >>> (8 * b)) & 0xff;
    return this.add(name, data, { width, count, signed: values instanceof Int32Array, raw: true });
  }

  buffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

/** One self-describing payload: a little-endian u32 header length, the JSON header, padding to 4, then the sections. */
export function container(header: unknown, writer: BinWriter): Buffer {
  const head = Buffer.from(JSON.stringify(header));
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(head.length, 0);
  const pad = Buffer.alloc((4 - ((4 + head.length) % 4)) % 4);
  return Buffer.concat([prefix, head, pad, writer.buffer()]);
}

const TYPE_CODES: readonly string[] = SECTION_TYPES;

/**
 * One payload whose sections are listed by a binary directory instead of a JSON header (read by
 * src/binview.ts readSections): the writer's sections, exactly `order` and in that order.
 */
export function sectioned(writer: BinWriter, order: readonly string[]): Buffer {
  const names = Object.keys(writer.sections);
  const odd = [...names.filter((n) => !order.includes(n)), ...order.filter((n) => !names.includes(n))];
  if (odd.length) throw new Error(`sectioned: sections ${odd.join(', ')} do not match the order`);
  // The directory keeps the data 8-byte aligned for Float64 sections.
  const headBytes = Math.ceil((4 + order.length * 16) / 8) * 8;
  const head = Buffer.alloc(headBytes);
  head.writeUInt32LE(order.length, 0);
  order.forEach((name, k) => {
    const s = writer.sections[name];
    const at = 4 + k * 16;
    const type = TYPE_CODES.indexOf(s.type);
    if (type < 0) throw new Error(`sectioned: ${name} is a ${s.type}`);
    head.writeUInt32LE(headBytes + s.offset, at);
    head.writeUInt32LE(s.length, at + 4);
    head.writeUInt8(type, at + 8);
    head.writeUInt8(s.packed?.width ?? 0, at + 9);
    head.writeUInt8(s.packed?.signed ? 1 : 0, at + 10);
    head.writeUInt8(s.packed?.raw ? 1 : 0, at + 11);
    head.writeUInt32LE(s.packed?.count ?? 0, at + 12);
  });
  return Buffer.concat([head, writer.buffer()]);
}

/** Pack 0/1 or 0..3 cell rasters at 1 or 2 bits per cell. */
export function packBits(values: Uint8Array, bits: 1 | 2): Uint8Array {
  if (bits === 1) {
    const out = new Uint8Array(Math.ceil(values.length / 8));
    for (let i = 0; i < values.length; i++) out[i >> 3] |= (values[i] & 1) << (i & 7);
    return out;
  }
  const out = new Uint8Array(Math.ceil(values.length / 4));
  for (let i = 0; i < values.length; i++) out[i >> 2] |= (values[i] & 3) << ((i & 3) * 2);
  return out;
}

/** 16-bit values as two byte planes (all low bytes, then all high bytes): gzip sees the high bytes' runs. */
/** Float64 values as their 8 byte planes (low byte first): the sign/exponent planes gzip away. */
export function floatPlanes(values: Float64Array): Uint8Array {
  const n = values.length;
  const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
  const out = new Uint8Array(n * 8);
  for (let i = 0; i < n; i++) for (let b = 0; b < 8; b++) out[b * n + i] = bytes[i * 8 + b];
  return out;
}

export function bytePlanes(values: Uint16Array | Int16Array): Uint8Array {
  const n = values.length;
  const out = new Uint8Array(n * 2);
  for (let i = 0; i < n; i++) {
    const v = values[i] & 0xffff;
    out[i] = v & 0xff;
    out[n + i] = v >> 8;
  }
  return out;
}

/**
 * Byte-plane the cumulative deltas of an integer array: each output plane holds one byte of
 * the difference from the previous element. Position and index arrays are locally continuous,
 * so their high bytes become almost constant and gzip shrinks the core roughly by a third.
 */
export function packDeltas(values: Int16Array | Uint16Array | Int32Array | Uint32Array): { data: Uint8Array; packed: PackedDelta } {
  const width = values instanceof Uint32Array || values instanceof Int32Array ? 4 : 2;
  const mask = width === 2 ? 0xffff : 0xffffffff;
  const count = values.length;
  const data = new Uint8Array(count * width);
  let previous = 0;
  for (let i = 0; i < count; i++) {
    const raw = (width === 2 ? values[i] & 0xffff : values[i] >>> 0) >>> 0;
    const delta = (raw - previous) & mask;
    previous = raw;
    for (let b = 0; b < width; b++) data[b * count + i] = (delta >>> (8 * b)) & 0xff;
  }
  return { data, packed: { width, count, signed: values instanceof Int16Array || values instanceof Int32Array } };
}
