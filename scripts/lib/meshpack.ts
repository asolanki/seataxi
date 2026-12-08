/**
 * Pack a tiled triangle layer (the far field's and the region's) into draw units for
 * src/meshpack.ts: Int16 positions on one layer-wide grid, smooth normals computed here for the
 * ground, and every unit's vertex and index streams meshoptimizer-encoded. The page then decodes
 * unit by unit instead of computing normals and dequantising whole layers in one task, and the
 * encoded streams gzip to about a third of the plain arrays. A layer may also carry a simplified
 * index stream per unit over the same vertices (PackOptions.lod), for tiers that draw it far away.
 */
import { MeshoptEncoder } from 'meshoptimizer/encoder';
import { MeshoptSimplifier } from 'meshoptimizer/simplifier';
import { COLOR_STRIDE, NORMAL_STRIDE, POSITION_STRIDE, type PackedLayerMeta } from '../../src/meshpack.ts';
import type { BufferView } from '../../src/binview.ts';

/** A layer as the far-field and region builders emit it. */
export interface TiledMesh {
  pos: Float32Array;
  /** RGB bytes per vertex. */
  col: Uint8Array;
  idx: Uint32Array;
  /** Per tile: index start, index count, bounds min xyz, bounds max xyz, draw distance. */
  tiles: Float32Array;
  /** Per vertex, written to the pad lane of its packed position: the far buildings' stand-in tag (src/streamconfig.ts standInTag). */
  tag?: Int16Array;
}

export interface PackOptions {
  name: string;
  receiveShadow: boolean;
  /** Ship smooth normals (ground); without them the page flat-shades the layer. */
  normals: boolean;
  /** Tiles sharing a key become one draw unit; by default every tile is its own. */
  unitKey?: (x0: number, z0: number, x1: number, z1: number) => string;
  /**
   * Also ship a simplified index stream per unit, over the unit's own vertices: no vertex strays
   * more than `error` metres from the full surface, colour and normal changes count against it
   * (LOD_COLOR_WEIGHT, LOD_NORMAL_WEIGHT), and tile edges stay exactly as they are so units and
   * tiles still meet without cracks.
   */
  lod?: { error: number };
}

/** Appends one section to the output binary and returns where it landed (byte offset, element count). */
export type SectionSink = (name: string, data: Uint8Array | Uint32Array | Float32Array) => Pick<BufferView, 'offset' | 'length'>;

const TILE_STRIDE = 9;
/** Octahedral normal precision: 8 bits per component decode to Int8 xyz. */
const NORMAL_BITS = 8;
/** How much a colour change (0..1 per channel) or a normal change (unit vector) costs against the LOD error (m). */
const LOD_COLOR_WEIGHT = 2;
const LOD_NORMAL_WEIGHT = 0.25;

export const meshEncoderReady: Promise<unknown> = Promise.all([MeshoptEncoder.ready, MeshoptSimplifier.ready]);

/** Quantize positions to Int16 on one per-axis grid over the whole layer. */
function quantize(pos: Float32Array): { q: Int16Array; min: [number, number, number]; scale: [number, number, number] } {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      if (pos[i + k] < min[k]) min[k] = pos[i + k];
      if (pos[i + k] > max[k]) max[k] = pos[i + k];
    }
  }
  const scale: [number, number, number] = [0, 1, 2].map((k) => (max[k] > min[k] ? (max[k] - min[k]) / 65535 : 1)) as [number, number, number];
  const q = new Int16Array(pos.length);
  for (let i = 0; i < pos.length; i += 3) {
    for (let k = 0; k < 3; k++) q[i + k] = Math.max(-32768, Math.min(32767, Math.round((pos[i + k] - min[k]) / scale[k]) - 32768));
  }
  return { q, min, scale };
}

/**
 * Area-weighted vertex normals over the whole layer (what three's computeVertexNormals did in the
 * page), from the dequantised positions, so lighting stays smooth across tile and unit edges.
 */
function smoothNormals(q: Int16Array, min: number[], scale: number[], idx: Uint32Array): Float32Array {
  const p = new Float64Array(q.length);
  for (let i = 0; i < q.length; i++) p[i] = (q[i] + 32768) * scale[i % 3] + min[i % 3];
  const n = new Float64Array(q.length);
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
    const cbx = p[c] - p[b], cby = p[c + 1] - p[b + 1], cbz = p[c + 2] - p[b + 2];
    const abx = p[a] - p[b], aby = p[a + 1] - p[b + 1], abz = p[a + 2] - p[b + 2];
    const nx = cby * abz - cbz * aby, ny = cbz * abx - cbx * abz, nz = cbx * aby - cby * abx;
    for (const v of [a, b, c]) {
      n[v] += nx;
      n[v + 1] += ny;
      n[v + 2] += nz;
    }
  }
  const out = new Float32Array(q.length);
  for (let v = 0; v < n.length; v += 3) {
    const len = Math.hypot(n[v], n[v + 1], n[v + 2]);
    // A vertex only on degenerate triangles faces up rather than nowhere.
    if (len > 0) {
      out[v] = n[v] / len;
      out[v + 1] = n[v + 1] / len;
      out[v + 2] = n[v + 2] / len;
    } else out[v + 1] = 1;
  }
  return out;
}

/**
 * Split a layer into draw units and write their encoded streams through `add`. Within a unit each
 * tile keeps a contiguous run of indices and of vertices (vertices a tile shares with another are
 * duplicated); the run is reordered for the vertex cache and fetch locality, which is also what
 * makes the meshopt codecs effective.
 */
export function packMeshLayer(mesh: TiledMesh, options: PackOptions, add: SectionSink): PackedLayerMeta {
  const { q, min, scale } = quantize(mesh.pos);
  const normals = options.normals ? smoothNormals(q, min, scale, mesh.idx) : null;
  const tileCount = mesh.tiles.length / TILE_STRIDE;
  const groups = new Map<string, number[]>();
  for (let t = 0; t < tileCount; t++) {
    const [x0, , z0, x1, , z1] = mesh.tiles.subarray(t * TILE_STRIDE + 2, t * TILE_STRIDE + 8);
    const key = options.unitKey ? options.unitKey(x0, z0, x1, z1) : String(t);
    const group = groups.get(key);
    if (group) group.push(t);
    else groups.set(key, [t]);
  }
  const local = new Int32Array(q.length / 3).fill(-1);
  const units: number[] = [];
  const bounds: number[] = [];
  let u = 0;
  let fullTriangles = 0;
  let lodTriangles = 0;
  for (const tiles of groups.values()) {
    const vertexRuns: number[][] = [];
    const indexRuns: Uint32Array[] = [];
    let vertices = 0;
    let indices = 0;
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    let range = Infinity;
    for (const t of tiles) {
      const row = mesh.tiles.subarray(t * TILE_STRIDE, (t + 1) * TILE_STRIDE);
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], row[2 + k]);
        hi[k] = Math.max(hi[k], row[5 + k]);
      }
      // A unit may not outlive its shortest-ranged tile, or far ground would pop against its neighbours.
      range = Math.min(range, row[8]);
      const tris = mesh.idx.subarray(row[0], row[0] + row[1]);
      const used: number[] = [];
      const run = new Uint32Array(tris.length);
      for (let i = 0; i < tris.length; i++) {
        const v = tris[i];
        if (local[v] < 0) {
          local[v] = used.length;
          used.push(v);
        }
        run[i] = local[v];
      }
      for (const v of used) local[v] = -1;
      const [remap] = MeshoptEncoder.reorderMesh(run, true, true);
      const order = new Array<number>(used.length);
      for (let j = 0; j < used.length; j++) order[remap[j]] = used[j];
      for (let i = 0; i < run.length; i++) run[i] += vertices;
      vertexRuns.push(order);
      indexRuns.push(run);
      vertices += used.length;
      indices += run.length;
    }
    const pos = new Int16Array(vertices * 4);
    const col = new Uint8Array(vertices * 4);
    const nrm = normals ? new Float32Array(vertices * 4) : null;
    let at = 0;
    for (const order of vertexRuns) {
      for (const v of order) {
        for (let k = 0; k < 3; k++) {
          pos[at * 4 + k] = q[v * 3 + k];
          col[at * 4 + k] = mesh.col[v * 3 + k];
          if (nrm && normals) nrm[at * 4 + k] = normals[v * 3 + k];
        }
        if (mesh.tag) pos[at * 4 + 3] = mesh.tag[v];
        at++;
      }
    }
    const idx = new Uint32Array(indices);
    let ia = 0;
    for (const run of indexRuns) {
      idx.set(run, ia);
      ia += run.length;
    }
    const encode = (stream: string, data: Uint8Array) => add(`${options.name}.${u}.${stream}`, data);
    const posView = encode('pos', MeshoptEncoder.encodeVertexBuffer(new Uint8Array(pos.buffer), vertices, POSITION_STRIDE));
    const colView = encode('col', MeshoptEncoder.encodeVertexBuffer(col, vertices, COLOR_STRIDE));
    const nrmView = nrm
      ? encode('nrm', MeshoptEncoder.encodeVertexBuffer(MeshoptEncoder.encodeFilterOct(nrm, vertices, NORMAL_STRIDE, NORMAL_BITS), vertices, NORMAL_STRIDE))
      : null;
    const idxView = encode('idx', MeshoptEncoder.encodeIndexBuffer(new Uint8Array(idx.buffer), indices, 4));
    let lod: Uint32Array | null = null;
    if (options.lod) {
      const p = new Float32Array(vertices * 3);
      const attr = new Float32Array(vertices * 6);
      for (let v = 0; v < vertices; v++) {
        for (let k = 0; k < 3; k++) {
          p[v * 3 + k] = (pos[v * 4 + k] + 32768) * scale[k] + min[k];
          attr[v * 6 + k] = col[v * 4 + k] / 255;
          attr[v * 6 + 3 + k] = nrm ? nrm[v * 4 + k] : 0;
        }
      }
      const c = LOD_COLOR_WEIGHT, n = nrm ? LOD_NORMAL_WEIGHT : 0;
      [lod] = MeshoptSimplifier.simplifyWithAttributes(idx, p, 3, attr, 6, [c, c, c, n, n, n], null, 0, options.lod.error, ['LockBorder', 'ErrorAbsolute']);
      lodTriangles += lod.length / 3;
    }
    const lodView = lod ? encode('lod', MeshoptEncoder.encodeIndexBuffer(new Uint8Array(lod.buffer), lod.length, 4)) : null;
    fullTriangles += indices / 3;
    units.push(
      vertices, indices, posView.offset, posView.length, colView.offset, colView.length, nrmView?.offset ?? 0, nrmView?.length ?? 0, idxView.offset, idxView.length,
      lod?.length ?? 0, lodView?.offset ?? 0, lodView?.length ?? 0,
    );
    bounds.push(lo[0], lo[1], lo[2], hi[0], hi[1], hi[2], range);
    u++;
  }
  return {
    name: options.name,
    receiveShadow: options.receiveShadow,
    normals: options.normals,
    min,
    scale,
    units: add(`${options.name}.units`, new Uint32Array(units)),
    bounds: add(`${options.name}.bounds`, new Float32Array(bounds)),
    ...(options.lod && { lod: { error: options.lod.error, share: Math.round((1000 * lodTriangles) / fullTriangles) / 1000 } }),
  };
}
