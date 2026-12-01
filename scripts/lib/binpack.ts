/** Byte planes of cumulative integer deltas: gzip sees smooth high bytes instead of noise. */
export interface PackedDelta {
  width: 2 | 4;
  count: number;
  signed: boolean;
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

  buffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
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
