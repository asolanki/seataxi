/**
 * Seam audit for metro cell builds (scripts/metro-build.ts): do cells built alone meet each other
 * and agree with a build that saw everything?
 *
 *   reference: one build-map process over all the cells' rectangle (`metro-build.ts union`), or
 *              the core (`metro-build.ts core`) for the lines where cells meet it;
 *   cells:     each built alone from its own rectangle plus the halo, writing only what it owns.
 *
 * It decodes the stream tiles exactly as src/streamtiles.ts does and compares, per owned tile:
 *   - terrain heights, ground class, the street field and surface-kind rasters, sample by sample;
 *   - every mesh layer (buildings, marks, decks, landmarks) as a set of triangles: what the
 *     reference has and the cells do not is missing, the reverse extra (a duplicate is extra);
 *   - the props in each stream tile (signs, trees, signals, lamps, hydrants, bins, park props) by position.
 * and along every owner line two cells share, the two cells' own values at the same world samples
 * (both tiles' crops carry the shared edge column and one halo column): terrain, street field, and
 * the street surface where a mapped street crosses the line. Each difference is located by its
 * depth inside its cell (distance to the nearest owner edge): differences deeper than the halo
 * come from a stage that is not local, not from the halo being too thin.
 *
 * Run: pnpm -s exec tsx scripts/metro-seams.ts <reference> <cell...>
 *   names are directories under scratch/metro/ (or a path such as public/map)
 *   e.g. metro-seams.ts u-1-2_3-2 c-1-2 c-2-2 c-3-2;  metro-seams.ts core c-3-2 c-4-2 c-3-3
 * Writes scratch/metro/seams-<cells>.json next to the printed table.
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { decodeDeltas, decodeInt32, openContainer, viewOf, type BufferView } from '../src/binview.ts';
import { HALO_M } from './lib/metro.ts';
import type { Rect } from './lib/tiling.ts';
import { decodeBuildings, type BuildingRecord } from './lib/buildingdata.ts';
import { project } from './lib/mapdata.ts';
import type { StreetNetwork } from './lib/streets.ts';

const REPO = new URL('../', import.meta.url);
const OUT = new URL('scratch/metro/', REPO);
const LAYERS = ['buildings', 'marks', 'decks', 'landmarks'] as const;
const PROPS = ['signs', 'trees', 'signals', 'lamps', 'hydrants', 'bins'] as const;
/** The props a tile stores as post planes (src/streamtiles.ts PostPlanes). */
const POSTS = ['trees', 'signals', 'lamps', 'hydrants', 'bins'] as const;
/** Height differences at or below this are quantization (MAP_HEIGHT_RANGE steps are 7.6 mm). */
const HEIGHT_TOL = 0.01;
/** Triangle vertices this close are the same vertex after independent per-tile quantization. */
const VERTEX_TOL = 0.05;

interface Section { offset: number; length: number; type: string; packed?: { width: 2 | 4; count: number; signed: boolean } }
interface TileHeader {
  layers: Record<string, { pos: Section; idx: Section; min: number[]; scale: number[] }>;
  field?: Section & { cols: number; rows: number };
  kind?: Section & { cols: number; rows: number };
  heights?: Section & { cols: number; rows: number; x0: number; z0: number };
  ground?: Section & { cols: number; rows: number; x0: number; z0: number };
  /** src/streamtiles.ts TilePropsView: post planes in cm from the tile corner, park props as flat tuples. */
  props?: Partial<Record<(typeof POSTS)[number], { x: BufferView; z: BufferView; y: BufferView }>> & { parkProps?: BufferView; signs?: { x: number; y: number; z: number }[] };
}
interface Meta {
  terrain: { y0: number; yScale: number; x0: number; z0: number; cols: number; rows: number; cell: number };
  tiles: { list: { id: string; x: number; z: number }[] };
}
interface Tile {
  id: string;
  /** Heights in metres over the crop plus its one-cell halo; x0/z0 is the halo corner. */
  h: { v: Float32Array; cols: number; rows: number; x0: number; z0: number } | null;
  /** Ground class, field and kind over the crop (no halo); x0/z0 is the crop corner. */
  ground: { v: Uint8Array; cols: number; rows: number; x0: number; z0: number } | null;
  field: Uint8Array | null;
  kind: Uint8Array | null;
  layers: Partial<Record<(typeof LAYERS)[number], { pos: Float32Array; idx: Uint16Array | Uint32Array }>>;
  /** The props standing in the tile, in world metres. */
  props: { x: number; y: number; z: number; list: string }[];
}
/** `streets`: the build's mapped streets (join.bin, written under MAP_JOIN), for the line audit. */
interface Build { name: string; dir: URL; meta: Meta; owner: Rect | null; tiles: Map<string, Tile>; streets: StreetNetwork['roads'] }

/** src/streamtiles.ts decodeDeltas: byte planes of cumulative deltas. */
function section(bin: Buffer, s: Section): Int16Array | Uint16Array | Uint32Array | Uint8Array {
  const at = bin.byteOffset + s.offset;
  if (!s.packed) {
    const buf = bin.buffer as ArrayBuffer;
    if (s.type === 'Uint16Array') return new Uint16Array(buf.slice(at, at + s.length * 2));
    if (s.type === 'Uint32Array') return new Uint32Array(buf.slice(at, at + s.length * 4));
    if (s.type === 'Int16Array') return new Int16Array(buf.slice(at, at + s.length * 2));
    return new Uint8Array(buf.slice(at, at + s.length));
  }
  const { width, count, signed } = s.packed;
  const bytes = bin.subarray(s.offset);
  const mask = width === 2 ? 0xffff : 0xffffffff;
  const out = signed ? new Int16Array(count) : width === 2 ? new Uint16Array(count) : new Uint32Array(count);
  let previous = 0;
  for (let i = 0; i < count; i++) {
    let delta = 0;
    for (let k = 0; k < width; k++) delta |= bytes[k * count + i] << (8 * k);
    previous = (previous + delta) & mask;
    out[i] = previous;
  }
  return out;
}

async function readTile(dir: URL, entry: { id: string; x: number; z: number }, meta: Meta): Promise<Tile> {
  const { id } = entry;
  const gz = new URL(`tiles/${id}.bin.gz`, dir);
  const raw = existsSync(gz) ? gunzipSync(await readFile(gz)) : await readFile(new URL(`tiles/${id}.bin`, dir));
  const len = raw.readUInt32LE(0);
  const header = JSON.parse(raw.subarray(4, 4 + len).toString()) as TileHeader;
  const bin = raw.subarray((4 + len + 3) & ~3);
  const tile: Tile = { id, h: null, ground: null, field: null, kind: null, layers: {}, props: [] };
  if (header.heights) {
    const q = section(bin, header.heights);
    const v = new Float32Array(q.length);
    for (let i = 0; i < q.length; i++) v[i] = meta.terrain.y0 + q[i] * meta.terrain.yScale;
    tile.h = { v, cols: header.heights.cols, rows: header.heights.rows, x0: header.heights.x0, z0: header.heights.z0 };
  }
  if (header.ground) tile.ground = { v: section(bin, header.ground) as Uint8Array, cols: header.ground.cols, rows: header.ground.rows, x0: header.ground.x0, z0: header.ground.z0 };
  if (header.field) tile.field = section(bin, header.field) as Uint8Array;
  if (header.kind) tile.kind = section(bin, header.kind) as Uint8Array;
  for (const name of LAYERS) {
    const l = header.layers[name];
    if (!l) continue;
    const q = section(bin, l.pos) as Int16Array;
    const n = q.length / 3;
    const pos = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) pos[i * 3 + k] = (q[k * n + i] + 32768) * l.scale[k] + l.min[k];
    tile.layers[name] = { pos, idx: section(bin, l.idx) as Uint16Array | Uint32Array };
  }
  // Props, as src/streamtiles.ts decodeTileProps reads them.
  const props = header.props;
  if (props) {
    const buffer = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer;
    const base = (4 + len + 3) & ~3;
    const plane = (b: BufferView): ArrayLike<number> => {
      if (b.packed) return b.packed.width === 4 ? decodeInt32(buffer, b, base) : decodeDeltas(buffer, b, base);
      if ((b.type as string) === 'Int32Array') return new Int32Array(buffer, base + b.offset, b.length);
      return viewOf(buffer, b, base);
    };
    for (const list of POSTS) {
      const p = props[list];
      if (!p) continue;
      const [qx, qz, qy] = [plane(p.x), plane(p.z), plane(p.y)];
      for (let i = 0; i < qx.length; i++) tile.props.push({ x: (entry.x * 100 + qx[i]) / 100, y: qy[i] / 100, z: (entry.z * 100 + qz[i]) / 100, list });
    }
    if (props.parkProps) {
      const pp = viewOf<Float32Array>(buffer, props.parkProps, base);
      for (let i = 0; i < pp.length; i += 6) tile.props.push({ x: pp[i + 1], y: pp[i + 2], z: pp[i + 3], list: 'parkProps' });
    }
    for (const s of props.signs ?? []) tile.props.push({ x: s.x, y: s.y, z: s.z, list: 'signs' });
  }
  return tile;
}

async function loadBuild(name: string): Promise<Build> {
  const dir = existsSync(new URL(`${name}/map.json`, OUT)) ? new URL(`${name}/`, OUT) : new URL(`${name.replace(/\/?$/, '/')}`, REPO);
  const meta = JSON.parse(await readFile(new URL('map.json', dir), 'utf8')) as Meta;
  const manifest = existsSync(new URL('cell.json', dir)) ? (JSON.parse(await readFile(new URL('cell.json', dir), 'utf8')) as { owner: Rect }) : null;
  const join = new URL('join.bin', dir);
  if (!existsSync(join)) throw new Error(`${name}: no join.bin (build it through scripts/metro-build.ts, which sets MAP_JOIN)`);
  const file = await readFile(join);
  const { header } = openContainer<{ streets: StreetNetwork }>(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer);
  return { name, dir, meta, owner: manifest?.owner ?? null, tiles: new Map(), streets: header.streets.roads };
}

async function tileOf(b: Build, id: string): Promise<Tile | null> {
  const entry = b.meta.tiles.list.find((t) => t.id === id);
  if (!entry) return null;
  let t = b.tiles.get(id);
  if (!t) b.tiles.set(id, (t = await readTile(b.dir, entry, b.meta)));
  return t;
}

// ---------- statistics ----------
/** max/p95 over every sample; `over` counts samples past the tolerance, `deepest` their depth in the cell. */
interface DiffSummary { samples: number; over: number; max: number; p95: number; p95over: number; deepest: number; depth: Record<string, number>; hot: string[] }

/** Differences with their depth inside the cell that produced them, and where they cluster. */
class Diffs {
  readonly abs: number[] = [];
  samples = 0;
  deepest = 0;
  readonly depthBins = [0, 0, 0];
  /** 100 m blocks: count and largest |d| of the samples over tolerance. */
  readonly hot = new Map<string, { n: number; max: number }>();
  add(d: number, depth: number, tol: number, x = NaN, z = NaN) {
    this.samples++;
    this.abs.push(Math.abs(d));
    if (Math.abs(d) <= tol) return;
    this.deepest = Math.max(this.deepest, depth);
    this.depthBins[depth <= 50 ? 0 : depth <= 300 ? 1 : 2]++;
    if (Number.isNaN(x)) return;
    const k = `${Math.floor(x / 100) * 100},${Math.floor(z / 100) * 100}`;
    const h = this.hot.get(k) ?? { n: 0, max: 0 };
    h.n++;
    h.max = Math.max(h.max, Math.abs(d));
    this.hot.set(k, h);
  }
  summary(tol: number): DiffSummary {
    const sorted = Float64Array.from(this.abs).sort();
    const over = sorted.filter((v) => v > tol);
    const pct = (a: Float64Array, p: number) => (a.length ? a[Math.min(a.length - 1, Math.floor(a.length * p))] : 0);
    return {
      samples: this.samples, over: over.length, max: sorted.length ? sorted[sorted.length - 1] : 0,
      p95: pct(sorted, 0.95), p95over: pct(over, 0.95), deepest: this.deepest,
      depth: { '<=50m': this.depthBins[0], '50-300m': this.depthBins[1], '>300m': this.depthBins[2] },
      hot: [...this.hot].sort((a, b) => b[1].n - a[1].n).slice(0, 6).map(([k, h]) => `${k}:${h.n}x≤${h.max.toFixed(2)}`),
    };
  }
}

const depthIn = (r: Rect | null, x: number, z: number) => (r ? Math.min(x - r.x0, r.x1 - x, z - r.z0, r.z1 - z) : 0);

// ---------- cell vs reference: rasters and meshes ----------
interface TriAudit { cell: number; ref: number; exact: number; near: number; missing: number; extra: number; maxVertexDelta: number; clusters: { x: number; z: number; tris: number; kind: 'missing' | 'extra' }[] }

/** Triangles as three world vertices, canonically rotated (winding kept). */
function triangles(l: { pos: Float32Array; idx: Uint16Array | Uint32Array } | undefined): Float64Array[] {
  if (!l) return [];
  const out: Float64Array[] = [];
  for (let t = 0; t < l.idx.length; t += 3) {
    const v = [0, 1, 2].map((k) => [l.pos[l.idx[t + k] * 3], l.pos[l.idx[t + k] * 3 + 1], l.pos[l.idx[t + k] * 3 + 2]]);
    // Rotate so the lexicographically smallest vertex comes first.
    let s = 0;
    for (let k = 1; k < 3; k++) if (v[k][0] < v[s][0] || (v[k][0] === v[s][0] && v[k][2] < v[s][2])) s = k;
    out.push(Float64Array.from([...v[s], ...v[(s + 1) % 3], ...v[(s + 2) % 3]]));
  }
  return out;
}

function compareMeshes(cellTris: Float64Array[], refTris: Float64Array[]): TriAudit {
  const keyOf = (t: Float64Array, q: number) => Array.from(t, (v) => Math.round(v / q)).join(',');
  const refExact = new Map<string, number[]>();
  refTris.forEach((t, i) => {
    const k = keyOf(t, 0.01);
    const l = refExact.get(k);
    if (l) l.push(i);
    else refExact.set(k, [i]);
  });
  const usedRef = new Uint8Array(refTris.length);
  const unmatched: number[] = [];
  let exact = 0;
  cellTris.forEach((t, i) => {
    const l = refExact.get(keyOf(t, 0.01));
    const j = l?.find((r) => !usedRef[r]);
    if (j === undefined) unmatched.push(i);
    else { usedRef[j] = 1; exact++; }
  });
  // Tolerant pass: quantization differs when a tile's extent differs, so match within VERTEX_TOL.
  const bucket = (x: number, z: number) => `${Math.floor(x)},${Math.floor(z)}`;
  const refByCell = new Map<string, number[]>();
  refTris.forEach((t, i) => {
    if (usedRef[i]) return;
    const k = bucket((t[0] + t[3] + t[6]) / 3, (t[2] + t[5] + t[8]) / 3);
    const l = refByCell.get(k);
    if (l) l.push(i);
    else refByCell.set(k, [i]);
  });
  let near = 0;
  let maxVertexDelta = 0;
  const extra: number[] = [];
  for (const i of unmatched) {
    const t = cellTris[i];
    const cx = (t[0] + t[3] + t[6]) / 3;
    const cz = (t[2] + t[5] + t[8]) / 3;
    let hit = -1;
    let hitDelta = Infinity;
    for (let dx = -1; dx <= 1 && hit < 0; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (const j of refByCell.get(bucket(cx + dx, cz + dz)) ?? []) {
          if (usedRef[j]) continue;
          const r = refTris[j];
          let d = 0;
          for (let k = 0; k < 9; k++) d = Math.max(d, Math.abs(r[k] - t[k]));
          if (d < VERTEX_TOL && d < hitDelta) { hit = j; hitDelta = d; }
        }
      }
    }
    if (hit < 0) { extra.push(i); continue; }
    usedRef[hit] = 1;
    near++;
    maxVertexDelta = Math.max(maxVertexDelta, hitDelta);
  }
  const missing: number[] = [];
  usedRef.forEach((u, j) => { if (!u) missing.push(j); });
  // Group unmatched triangles into objects: 5 m buckets joined by adjacency.
  const clusters: TriAudit['clusters'] = [];
  for (const [list, tris, kind] of [[missing, refTris, 'missing'], [extra, cellTris, 'extra']] as const) {
    const cells = new Map<string, { x: number; z: number; n: number }>();
    for (const i of list) {
      const t = tris[i];
      const x = (t[0] + t[3] + t[6]) / 3;
      const z = (t[2] + t[5] + t[8]) / 3;
      const k = `${Math.floor(x / 5)},${Math.floor(z / 5)}`;
      const c = cells.get(k) ?? { x: 0, z: 0, n: 0 };
      c.x += x; c.z += z; c.n++;
      cells.set(k, c);
    }
    const seen = new Set<string>();
    for (const start of cells.keys()) {
      if (seen.has(start)) continue;
      const stack = [start];
      seen.add(start);
      let x = 0, z = 0, n = 0;
      while (stack.length) {
        const k = stack.pop()!;
        const c = cells.get(k)!;
        x += c.x; z += c.z; n += c.n;
        const [i, j] = k.split(',').map(Number);
        for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
          const nk = `${i + di},${j + dj}`;
          if (cells.has(nk) && !seen.has(nk)) { seen.add(nk); stack.push(nk); }
        }
      }
      clusters.push({ x: Math.round(x / n), z: Math.round(z / n), tris: n, kind });
    }
  }
  clusters.sort((a, b) => b.tris - a.tris);
  return { cell: cellTris.length, ref: refTris.length, exact, near, missing: missing.length, extra: extra.length, maxVertexDelta, clusters };
}

const within = (r: Rect, x: number, z: number) => x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1;

/** Raster samples of one tile against the reference's same tile, located by world position. */
function compareRasters(cell: Tile, ref: Tile, owner: Rect | null, region: Rect, out: Record<string, Diffs>) {
  if (cell.h && ref.h) {
    const a = cell.h;
    const b = ref.h;
    for (let r = 0; r < a.rows; r++) {
      for (let c = 0; c < a.cols; c++) {
        const x = a.x0 + c * 2;
        const z = a.z0 + r * 2;
        const rc = (x - b.x0) / 2;
        const rr = (z - b.z0) / 2;
        if (rc < 0 || rr < 0 || rc >= b.cols || rr >= b.rows || !within(region, x, z)) continue;
        out.heights.add(a.v[r * a.cols + c] - b.v[rr * b.cols + rc], depthIn(owner, x, z), HEIGHT_TOL, x, z);
      }
    }
  }
  if (cell.ground && ref.ground) {
    const a = cell.ground;
    const b = ref.ground;
    for (let r = 0; r < a.rows; r++) {
      for (let c = 0; c < a.cols; c++) {
        const x = a.x0 + c * 2;
        const z = a.z0 + r * 2;
        const rc = (x - b.x0) / 2;
        const rr = (z - b.z0) / 2;
        if (rc < 0 || rr < 0 || rc >= b.cols || rr >= b.rows || !within(region, x, z)) continue;
        const ai = r * a.cols + c;
        const bi = rr * b.cols + rc;
        const depth = depthIn(owner, x, z);
        out.ground.add(a.v[ai] === b.v[bi] ? 0 : 1, depth, 0, x, z);
        if (cell.field && ref.field) {
          let d = 0;
          for (let k = 0; k < 4; k++) d = Math.max(d, Math.abs(cell.field[ai * 4 + k] - ref.field[bi * 4 + k]));
          out.field.add(d, depth, 0, x, z);
        }
        if (cell.kind && ref.kind) {
          let same = true;
          for (let k = 0; k < 4; k++) same &&= cell.kind[ai * 4 + k] === ref.kind[bi * 4 + k];
          out.kind.add(same ? 0 : 1, depth, 0, x, z);
        }
      }
    }
  }
}

// ---------- props ----------
type Point = { x: number; y: number; z: number; list: string; from: number };

/** Every prop the build's own tiles carry (a cell writes only the tiles it owns). */
async function points(b: Build, from: number): Promise<Point[]> {
  const out: Point[] = [];
  for (const { id } of b.meta.tiles.list) for (const p of (await tileOf(b, id))!.props) out.push({ ...p, from });
  return out;
}

function compareProps(cellPts: Point[], refPts: Point[], owners: Rect[]) {
  const out: Record<string, { ref: number; cells: number; missing: number; extra: number; dupAcrossCells: number; maxDy: number; deepest: number; samples: string[] }> = {};
  const inside = (p: Point) => owners.some((r) => p.x >= r.x0 && p.x < r.x1 && p.z >= r.z0 && p.z < r.z1);
  const depth = (p: Point) => Math.max(...owners.map((r) => depthIn(r, p.x, p.z)));
  for (const list of [...PROPS, 'parkProps']) {
    const ref = refPts.filter((p) => p.list === list && inside(p));
    const cells = cellPts.filter((p) => p.list === list && inside(p));
    const grid = new Map<string, number[]>();
    ref.forEach((p, i) => {
      const k = `${Math.floor(p.x)},${Math.floor(p.z)}`;
      const l = grid.get(k);
      if (l) l.push(i); else grid.set(k, [i]);
    });
    const used = new Uint8Array(ref.length);
    let extra = 0;
    let maxDy = 0;
    let deepest = 0;
    const samples: string[] = [];
    for (const p of cells) {
      let hit = -1;
      for (let dx = -1; dx <= 1 && hit < 0; dx++) for (let dz = -1; dz <= 1 && hit < 0; dz++) {
        for (const i of grid.get(`${Math.floor(p.x) + dx},${Math.floor(p.z) + dz}`) ?? []) {
          if (!used[i] && Math.hypot(ref[i].x - p.x, ref[i].z - p.z) < 0.05) { hit = i; break; }
        }
      }
      if (hit < 0) {
        extra++;
        deepest = Math.max(deepest, depth(p));
        if (samples.length < 6) samples.push(`+${p.x.toFixed(1)},${p.z.toFixed(1)}`);
        continue;
      }
      used[hit] = 1;
      maxDy = Math.max(maxDy, Math.abs(ref[hit].y - p.y));
    }
    let missing = 0;
    ref.forEach((p, i) => {
      if (used[i]) return;
      missing++;
      deepest = Math.max(deepest, depth(p));
      if (samples.length < 12) samples.push(`-${p.x.toFixed(1)},${p.z.toFixed(1)}`);
    });
    // The same object emitted by two cells: two cell points from different cells within 0.5 m.
    let dupAcrossCells = 0;
    const byCell = new Map<string, Point[]>();
    for (const p of cells) {
      const k = `${Math.floor(p.x / 2)},${Math.floor(p.z / 2)}`;
      const l = byCell.get(k);
      if (l) l.push(p); else byCell.set(k, [p]);
    }
    for (const p of cells) {
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
        for (const q of byCell.get(`${Math.floor(p.x / 2) + dx},${Math.floor(p.z / 2) + dz}`) ?? []) {
          if (q.from > p.from && Math.hypot(q.x - p.x, q.z - p.z) < 0.5) dupAcrossCells++;
        }
      }
    }
    out[list] = { ref: ref.length, cells: cells.length, missing, extra, dupAcrossCells, maxDy, deepest, samples };
  }
  return out;
}

// ---------- shared owner lines between two cells ----------
interface Line { a: Build; b: Build; axis: 'x' | 'z'; at: number; from: number; to: number }

function sharedLines(cells: Build[]): Line[] {
  const lines: Line[] = [];
  for (const a of cells) for (const b of cells) {
    if (!a.owner || !b.owner || a === b) continue;
    if (a.owner.x1 === b.owner.x0) {
      const from = Math.max(a.owner.z0, b.owner.z0);
      const to = Math.min(a.owner.z1, b.owner.z1);
      if (to > from) lines.push({ a, b, axis: 'x', at: a.owner.x1, from, to });
    }
    if (a.owner.z1 === b.owner.z0) {
      const from = Math.max(a.owner.x0, b.owner.x0);
      const to = Math.min(a.owner.x1, b.owner.x1);
      if (to > from) lines.push({ a, b, axis: 'z', at: a.owner.z1, from, to });
    }
  }
  return lines;
}

/** Height of the 2 m node (x, z) in a tile's crop (halo included), or null outside it. */
function nodeHeight(t: Tile | null, x: number, z: number): number | null {
  if (!t?.h) return null;
  const c = (x - t.h.x0) / 2;
  const r = (z - t.h.z0) / 2;
  if (c < 0 || r < 0 || c >= t.h.cols || r >= t.h.rows || !Number.isInteger(c) || !Number.isInteger(r)) return null;
  return t.h.v[r * t.h.cols + c];
}
function nodeField(t: Tile | null, x: number, z: number): number[] | null {
  if (!t?.ground || !t.field) return null;
  const c = (x - t.ground.x0) / 2;
  const r = (z - t.ground.z0) / 2;
  if (c < 0 || r < 0 || c >= t.ground.cols || r >= t.ground.rows || !Number.isInteger(c) || !Number.isInteger(r)) return null;
  const i = (r * t.ground.cols + c) * 4;
  return [t.field[i], t.field[i + 1], t.field[i + 2], t.field[i + 3]];
}

/**
 * Offsets (m) from an owner line where the two sides' tile crops can overlap. A tile's crop sits on
 * the core grid's 8 m lattice, not on the 500 m tile line, so on a line off that lattice one side's
 * crop runs past the line and the other's starts short of it: the rows both carry are a few metres
 * off the line (z = -8500: 6..10 m), not on it.
 */
const LINE_OFFSETS = [0, -2, 2, -4, 4, -6, 6, -8, 8, -10, 10, -12, 12];

async function auditLine(line: Line, streets: Build['streets']) {
  const terrain = new Diffs();
  const field = new Diffs();
  const crossings = new Diffs();
  const crossingList: string[] = [];
  const tileAt = async (b: Build, x: number, z: number) => tileOf(b, `x${Math.floor(x / 500)}z${Math.floor(z / 500)}`);
  // Each side's tile adjacent to the line: a's on the low side, b's on the high side.
  const eps = 1;
  const sideTiles = async (s: number) => {
    const [ax, az, bx, bz] = line.axis === 'x' ? [line.at - eps, s, line.at + eps, s] : [s, line.at - eps, s, line.at + eps];
    return [await tileAt(line.a, ax, az), await tileAt(line.b, bx, bz)] as const;
  };
  const node = (s: number, off: number): [number, number] => (line.axis === 'x' ? [line.at + off, s] : [s, line.at + off]);
  for (let s = line.from; s <= line.to - 2; s += 2) {
    const [ta, tb] = await sideTiles(s + 1);
    // Every 2 m node near the line that both sides' crops carry (heights include each crop's halo).
    for (const off of LINE_OFFSETS) {
      const [x, z] = node(s, off);
      const ha = nodeHeight(ta, x, z);
      const hb = nodeHeight(tb, x, z);
      if (ha !== null && hb !== null) terrain.add(ha - hb, 0, HEIGHT_TOL, x, z);
      const fa = nodeField(ta, x, z);
      const fb = nodeField(tb, x, z);
      if (fa && fb) field.add(Math.max(...fa.map((v, k) => Math.abs(v - fb[k]))), 0, 0, x, z);
    }
  }
  // Mapped streets crossing the line: both sides' street surface at the crossing.
  for (const road of streets) {
    for (let i = 2; i < road.p.length; i += 2) {
      const [x0, z0, x1, z1] = [road.p[i - 2], road.p[i - 1], road.p[i], road.p[i + 1]];
      const [u0, u1, v0, v1] = line.axis === 'x' ? [x0, x1, z0, z1] : [z0, z1, x0, x1];
      if ((u0 - line.at) * (u1 - line.at) > 0 || u0 === u1) continue;
      const v = v0 + ((line.at - u0) / (u1 - u0)) * (v1 - v0);
      if (v < line.from || v >= line.to) continue;
      // Linear between the two 2 m nodes that bracket the crossing, on the row nearest the line
      // that both sides carry.
      const s0 = Math.floor(v / 2) * 2;
      const t = (v - s0) / 2;
      const [ta, tb] = await sideTiles(s0 + 1);
      const at = (tile: Tile | null, off: number) => {
        const [ax, az] = node(s0, off);
        const [bx, bz] = node(s0 + 2, off);
        const p = nodeHeight(tile, ax, az);
        const q = nodeHeight(tile, bx, bz);
        return p === null || q === null ? null : p * (1 - t) + q * t;
      };
      const off = LINE_OFFSETS.find((o) => at(ta, o) !== null && at(tb, o) !== null);
      if (off === undefined) continue;
      const ya = at(ta, off)!;
      const yb = at(tb, off)!;
      crossings.add(ya - yb, 0, HEIGHT_TOL);
      if (Math.abs(ya - yb) > HEIGHT_TOL || road.b) crossingList.push(`${line.axis}=${line.at}${off ? `${off > 0 ? '+' : ''}${off}` : ''} @${v.toFixed(1)}: ${ya.toFixed(3)} vs ${yb.toFixed(3)}${road.b ? ' (bridge: deck is mesh, not terrain)' : ''}`);
    }
  }
  return {
    line: `${line.a.name} | ${line.b.name} (${line.axis}=${line.at}, ${line.from}..${line.to})`,
    terrain: terrain.summary(HEIGHT_TOL), field: field.summary(0),
    streetCrossings: crossings.summary(HEIGHT_TOL), crossingNotes: crossingList.slice(0, 20),
  };
}

// ---------- main ----------
const [refName, ...cellNames] = process.argv.slice(2);
if (!refName || !cellNames.length) {
  console.error('usage: metro-seams.ts <reference> <cell...>');
  process.exit(2);
}
const ref = await loadBuild(refName);
const cells = await Promise.all(cellNames.map(loadBuild));
const report: Record<string, unknown> = { reference: refName, cells: cellNames };
/**
 * Where a comparison means something: the reference's own rectangle, or for today's map (no
 * owner) its grid less HALO_M at every edge, where today's map itself lacks context past its edge.
 */
const grid = ref.meta.terrain;
const refInterior: Rect = ref.owner ?? {
  x0: grid.x0 + HALO_M, z0: grid.z0 + HALO_M, x1: grid.x0 + (grid.cols - 1) * grid.cell - HALO_M, z1: grid.z0 + (grid.rows - 1) * grid.cell - HALO_M,
};
const regionOf = (c: Build): Rect => {
  const o = c.owner ?? refInterior;
  return { x0: Math.max(o.x0, refInterior.x0), z0: Math.max(o.z0, refInterior.z0), x1: Math.min(o.x1, refInterior.x1), z1: Math.min(o.z1, refInterior.z1) };
};
const centroidIn = (r: Rect) => (tri: Float64Array) => within(r, (tri[0] + tri[3] + tri[6]) / 3, (tri[2] + tri[5] + tri[8]) / 3);
const fmt = (s: DiffSummary, unit = '') =>
  `max ${s.max.toFixed(3)}${unit} p95 ${s.p95.toFixed(3)}${unit}, ${s.over}/${s.samples} over tol (p95 of those ${s.p95over.toFixed(3)}), deepest ${s.deepest.toFixed(0)} m [${Object.entries(s.depth).map(([k, v]) => `${k}:${v}`).join(' ')}]` +
  (s.hot.length ? `\n           at ${s.hot.join(' ')}` : '');

for (const cell of cells) {
  const region = regionOf(cell);
  const raster: Record<string, Diffs> = { heights: new Diffs(), ground: new Diffs(), field: new Diffs(), kind: new Diffs() };
  const meshes: Record<string, Float64Array[][]> = Object.fromEntries(LAYERS.map((l) => [l, [[], []]]));
  let compared = 0;
  for (const { id } of cell.meta.tiles.list) {
    const a = await tileOf(cell, id);
    const b = await tileOf(ref, id);
    if (!a || !b) continue;
    compared++;
    compareRasters(a, b, cell.owner, region, raster);
    for (const l of LAYERS) {
      meshes[l][0].push(...triangles(a.layers[l]).filter(centroidIn(region)));
      meshes[l][1].push(...triangles(b.layers[l]).filter(centroidIn(region)));
    }
  }
  const tris = Object.fromEntries(LAYERS.map((l) => [l, compareMeshes(meshes[l][0], meshes[l][1])]));
  report[cell.name] = { tiles: compared, raster: Object.fromEntries(Object.entries(raster).map(([k, d]) => [k, d.summary(k === 'heights' ? HEIGHT_TOL : 0)])), tris };
  console.log(`\n${cell.name} vs ${ref.name}: ${compared} tiles, compared over x ${region.x0}..${region.x1}, z ${region.z0}..${region.z1}`);
  for (const [k, d] of Object.entries(raster)) console.log(`  ${k.padEnd(8)} ${fmt(d.summary(k === 'heights' ? HEIGHT_TOL : 0), k === 'heights' ? ' m' : '')}`);
  for (const [l, t] of Object.entries(tris)) {
    console.log(`  ${l.padEnd(9)} tris cell ${t.cell} ref ${t.ref}: exact ${t.exact}, within ${VERTEX_TOL} m ${t.near} (max ${t.maxVertexDelta.toFixed(3)} m), missing ${t.missing}, extra ${t.extra}` +
      (t.clusters.length ? `; ${t.clusters.length} objects, largest ${t.clusters.slice(0, 5).map((c) => `${c.kind} ${c.tris} @${c.x},${c.z}`).join(' | ')}` : ''));
  }
}

// Props: the cells together against the reference over the compared area.
const regions = cells.map(regionOf);
const cellPts = (await Promise.all(cells.map((c, i) => points(c, i)))).flat();
const refPts = await points(ref, -1);
const props = compareProps(cellPts, refPts, regions);
report.props = props;
const propLine = (list: string, p: (typeof props)[string]) =>
  `  ${list.padEnd(9)} ref ${p.ref} cells ${p.cells}: missing ${p.missing}, extra ${p.extra}, same object in two cells ${p.dupAcrossCells}, max Δy ${p.maxDy.toFixed(3)} m, deepest mismatch ${p.deepest.toFixed(0)} m${p.samples.length ? ` (${p.samples.join(' ')})` : ''}`;
console.log('\nprops (cells together vs reference, over the compared area):');
for (const [list, p] of Object.entries(props)) console.log(propLine(list, p));
// Tree density per 500 m tile: the measure for a reference that plants trees from another random
// stream (today's map), where identity cannot match by design.
const density: string[] = [];
let worst = 0;
for (const r of regions) {
  for (let tz = Math.floor(r.z0 / 500) * 500; tz < r.z1; tz += 500) {
    for (let tx = Math.floor(r.x0 / 500) * 500; tx < r.x1; tx += 500) {
      const box = { x0: Math.max(tx, r.x0), z0: Math.max(tz, r.z0), x1: Math.min(tx + 500, r.x1), z1: Math.min(tz + 500, r.z1) };
      const n = (pts: Point[]) => pts.filter((p) => p.list === 'trees' && p.x >= box.x0 && p.x < box.x1 && p.z >= box.z0 && p.z < box.z1).length;
      const a = n(cellPts);
      const b = n(refPts);
      if (b) worst = Math.max(worst, Math.abs(a - b) / b);
      density.push(`x${tx / 500}z${tz / 500} ${a}/${b}`);
    }
  }
}
report.treeDensity = { worstRelative: worst, tiles: density };
console.log(`  tree density per tile (cells/ref), worst ${(worst * 100).toFixed(1)}%: ${density.join(' ')}`);

// Measured buildings (buildings.bin): each cell fetches lidar, NAIP and assessor data for its own
// read rect. A height is a function of the footprint and its points, but NAIP roof colour is fitted
// per ~300 m block of targets, so it can depend on which buildings the fetch saw.
const measuredOf = async (b: Build) => {
  const file = new URL(`data/cache/metro/build/${b.name}/buildings.bin`, REPO);
  if (!existsSync(file)) return null;
  return new Map(decodeBuildings(await readFile(file)).records.map((r) => [`${r.lon.toFixed(7)},${r.lat.toFixed(7)}`, r]));
};
const refMeasured = await measuredOf(ref);
if (refMeasured) {
  for (const [ci, cell] of cells.entries()) {
    const mine = await measuredOf(cell);
    if (!mine) continue;
    const region = regions[ci];
    let both = 0, onlyRef = 0, onlyCell = 0, colour = 0, maxTop = 0;
    const inside = (r: BuildingRecord) => within(region, ...project(r.lon, r.lat));
    for (const [k, r] of refMeasured) {
      if (!inside(r)) continue;
      const m = mine.get(k);
      if (!m) { onlyRef++; continue; }
      both++;
      if (Number.isFinite(r.top) && Number.isFinite(m.top)) maxTop = Math.max(maxTop, Math.abs(r.top - m.top));
      if (JSON.stringify(r.colour) !== JSON.stringify(m.colour)) colour++;
    }
    for (const [k, m] of mine) if (inside(m) && !refMeasured.has(k)) onlyCell++;
    const line = `${cell.name} buildings.bin vs ${ref.name}: ${both} footprints in both, ${onlyRef} only in the reference, ${onlyCell} only in the cell, lidar top max Δ ${maxTop.toFixed(2)} m, roof colour differs on ${colour}`;
    report[`${cell.name}.measured`] = { both, onlyRef, onlyCell, maxTop, colour };
    console.log(line);
  }
}

const lines = sharedLines(cells);
// Against the core (a reference with no owner, which owns whatever no cell does): each cell's edges
// that no other listed cell shares, where the core's own tiles meet the cell's.
const coreLines = new Set<Line>();
if (!ref.owner) {
  for (const c of cells) {
    const o = c.owner!;
    const edges: Line[] = [
      { a: c, b: ref, axis: 'x', at: o.x1, from: o.z0, to: o.z1 }, { a: ref, b: c, axis: 'x', at: o.x0, from: o.z0, to: o.z1 },
      { a: c, b: ref, axis: 'z', at: o.z1, from: o.x0, to: o.x1 }, { a: ref, b: c, axis: 'z', at: o.z0, from: o.x0, to: o.x1 },
    ];
    for (const e of edges) {
      const shared = lines.some((l) => l.axis === e.axis && l.at === e.at && l.from < e.to && l.to > e.from);
      if (!shared) coreLines.add(e);
    }
  }
  lines.push(...coreLines);
}
const seamReport = [];
for (const line of lines) {
  // Every prop within 20 m of the line on either side, by identity: both cells' copies against the
  // reference. Not against the core: its trees come from another random stream by design.
  const strip: Rect = line.axis === 'x'
    ? { x0: line.at - 20, x1: line.at + 20, z0: line.from, z1: line.to }
    : { x0: line.from, x1: line.to, z0: line.at - 20, z1: line.at + 20 };
  const two = [cells.indexOf(line.a), cells.indexOf(line.b)];
  const near = coreLines.has(line) ? null : compareProps(cellPts.filter((p) => two.includes(p.from)), refPts, [strip]);
  seamReport.push({ ...(await auditLine(line, ref.streets)), propsWithin20m: near });
}
report.lines = seamReport;
for (const s of seamReport) {
  console.log(`\nowner line ${s.line}`);
  console.log(`  terrain (both crops)    ${fmt(s.terrain, ' m')}`);
  console.log(`  street field            ${fmt(s.field)}`);
  console.log(`  street crossings        ${fmt(s.streetCrossings, ' m')}`);
  for (const n of s.crossingNotes) console.log(`    ${n}`);
  if (!s.propsWithin20m) continue;
  console.log('  props within 20 m of the line, both sides:');
  for (const [list, p] of Object.entries(s.propsWithin20m)) console.log(`  ${propLine(list, p)}`);
}
const file = new URL(`seams-${cellNames.join('+').replace(/\//g, '_')}.json`, OUT);
await writeFile(file, JSON.stringify(report, null, 1));
console.log(`\nwrote ${file.pathname}`);
