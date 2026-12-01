/**
 * One chunk of the static vector map (public/map/vector/<id>.bin, a 2 km district each, written
 * by scripts/lib/mapvector.ts, which documents the format): triangulated water, parks and
 * building blocks in 500 m tiles, and the streets as polylines in draw order, all relative to the
 * chunk's corner. Decoded once into the typed arrays the GPU takes as they are (src/mapgl.ts
 * uploads them and lets them go).
 */

/** Polygon layers in file order. */
export const WATER = 0;
export const PARK = 1;
export const BUILDING = 2;
const LAYERS = 3;

export interface VectorLayer {
  /** Vertex x, z pairs: whole metres from the map origin. */
  positions: Int16Array;
  /** Triangles, tile by tile in row-major order. */
  index: Uint32Array;
  /** Tile t's triangles are index[tileStart[t] .. tileStart[t + 1]). */
  tileStart: Uint32Array;
}

export interface VectorMap {
  /** Origin (m) of every stored coordinate, the tile size and the tile grid. */
  x0: number;
  z0: number;
  tile: number;
  cols: number;
  rows: number;
  /** Street segments in draw order: ax, az, bx, bz (metres from the origin)... */
  segments: Int16Array;
  /** ... and each one's class (0 motorway, 1 arterial, 2 street, 3 minor) and width (quarter metres). */
  segmentStyle: Uint8Array;
  /** Water, parks, buildings. */
  layers: VectorLayer[];
}

class Reader {
  at = 0;
  constructor(private readonly b: Uint8Array) {}
  u() {
    let v = 0;
    let scale = 1;
    for (;;) {
      const byte = this.b[this.at++];
      v += (byte & 0x7f) * scale;
      if (byte < 0x80) return v;
      scale *= 0x80;
    }
  }
  s() {
    const v = this.u();
    return v % 2 ? -(v + 1) / 2 : v / 2;
  }
}

/** Decode one vector chunk: one pass to size the arrays, one to fill them. */
export function decodeVectorMap(buffer: ArrayBuffer): VectorMap {
  const bytes = new Uint8Array(buffer);
  if (String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== 'SMV2') throw new Error('SeaTaxi: vector chunk has an unknown format');
  const read = (fill: VectorMap | null) => {
    const r = new Reader(bytes);
    r.at = 4;
    const x0 = r.s();
    const z0 = r.s();
    const tile = r.u();
    const cols = r.u();
    const rows = r.u();
    const roads = r.u();
    let segments = 0;
    for (let i = 0; i < roads; i++) {
      const cls = r.u();
      const width = r.u();
      const n = r.u();
      let x = 0;
      let z = 0;
      for (let k = 0; k < n; k++) {
        const px = x;
        const pz = z;
        x += r.s();
        z += r.s();
        if (k === 0) continue;
        if (fill) {
          const s = fill.segments;
          s[segments * 4] = px;
          s[segments * 4 + 1] = pz;
          s[segments * 4 + 2] = x;
          s[segments * 4 + 3] = z;
          fill.segmentStyle[segments * 2] = cls;
          fill.segmentStyle[segments * 2 + 1] = width;
        }
        segments++;
      }
    }
    const verts = [0, 0, 0];
    const indices = [0, 0, 0];
    for (let t = 0; t < cols * rows; t++) {
      const cx = (t % cols) * tile;
      const cz = Math.floor(t / cols) * tile;
      for (let l = 0; l < LAYERS; l++) {
        const layer = fill?.layers[l];
        if (layer) layer.tileStart[t] = indices[l];
        const n = r.u();
        const base = verts[l];
        let x = cx;
        let z = cz;
        for (let k = 0; k < n; k++) {
          x += r.s();
          z += r.s();
          if (layer) {
            layer.positions[(base + k) * 2] = x;
            layer.positions[(base + k) * 2 + 1] = z;
          }
        }
        verts[l] += n;
        const count = r.u() * 3;
        let id = 0;
        for (let k = 0; k < count; k++) {
          id += r.s();
          if (layer) layer.index[indices[l] + k] = base + id;
        }
        indices[l] += count;
      }
    }
    if (fill) for (let l = 0; l < LAYERS; l++) fill.layers[l].tileStart[cols * rows] = indices[l];
    return { x0, z0, tile, cols, rows, segments, verts, indices };
  };
  const size = read(null);
  const map: VectorMap = {
    x0: size.x0,
    z0: size.z0,
    tile: size.tile,
    cols: size.cols,
    rows: size.rows,
    segments: new Int16Array(size.segments * 4),
    segmentStyle: new Uint8Array(size.segments * 2),
    layers: size.verts.map((n, l) => ({
      positions: new Int16Array(n * 2),
      index: new Uint32Array(size.indices[l]),
      tileStart: new Uint32Array(size.cols * size.rows + 1),
    })),
  };
  read(map);
  return map;
}
