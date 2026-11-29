/**
 * Worker thread for scripts/lib/buildingfetch.ts: reads one work unit of USGS 3DEP lidar (Entwine
 * Point Tile nodes, LAZ) and measures every footprint assigned to it. See buildingfetch.ts for the
 * unit layout; the measurements are documented on LidarMeasure.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parentPort } from 'node:worker_threads';
import { createLazPerf } from 'laz-perf';
import { RoofKind } from './buildingdata.ts';

export interface LidarJob {
  id: number;
  /** Base URL of the EPT project (ending in `/`). */
  ept: string;
  /** Node keys to read; `cached` ones are kept on disk under `cacheDir` (they serve many units). */
  nodes: { key: string; cached: boolean }[];
  cacheDir: string;
  /** Web Mercator box the points are clipped to, and the latitude for meters per unit. */
  box: [number, number, number, number];
  lat: number;
  /** Footprint rings as flat Web Mercator [x0, y0, x1, y1, ...], no closing vertex. */
  rings: number[][];
  /** Fit roof shapes (dense data near the playable map) or only heights (the far ring). */
  shapes: boolean;
}

/** One footprint's lidar reading. Elevations are NAVD88 meters. */
export interface LidarMeasure {
  ground: number;
  top: number;
  level: number;
  roof: RoofKind;
  bearing: number;
  pitch: number;
  rise: number;
  trees: number;
}

export interface LidarResult {
  id: number;
  results: (LidarMeasure | null)[];
  bytes: number;
  points: number;
  error?: string;
}

// ---------- reading points ----------
const LAZ = await createLazPerf();

interface Cloud { x: Float32Array; y: Float32Array; z: Float32Array; cls: Uint8Array; nret: Uint8Array; n: number }

async function nodeBytes(job: LidarJob, key: string, cached: boolean): Promise<Uint8Array> {
  const path = `${job.cacheDir}/${key}.laz`;
  if (cached && existsSync(path)) return new Uint8Array(await readFile(path));
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(`${job.ept}ept-data/${key}.laz`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (cached) {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(`${path}.${process.pid}.tmp`, bytes);
        await rename(`${path}.${process.pid}.tmp`, path);
      }
      return bytes;
    } catch (e) {
      lastError = e;
      await sleep(1000 * 2 ** attempt);
    }
  }
  throw new Error(`lidar node ${key}: ${String(lastError)}`);
}

/** Points of one LAZ file inside the box, appended to the cloud in meters from the box center. */
function decode(bytes: Uint8Array, job: LidarJob, cloud: Cloud) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const [sx, sy, sz] = [view.getFloat64(131, true), view.getFloat64(139, true), view.getFloat64(147, true)];
  const [ox, oy, oz] = [view.getFloat64(155, true), view.getFloat64(163, true), view.getFloat64(171, true)];
  const [x0, y0, x1, y1] = job.box;
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const k = Math.cos((job.lat * Math.PI) / 180);
  const file = LAZ._malloc(bytes.length);
  LAZ.HEAPU8.set(bytes, file);
  const laz = new LAZ.LASZip();
  try {
    laz.open(file, bytes.length);
    const count = laz.getCount();
    const len = laz.getPointLength();
    const legacy = laz.getPointFormat() < 6;
    const pt = LAZ._malloc(len);
    grow(cloud, cloud.n + count);
    let heap = new DataView(LAZ.HEAPU8.buffer);
    for (let i = 0; i < count; i++) {
      laz.getPoint(pt);
      // The decoder may grow wasm memory, which detaches the old view.
      if (heap.buffer !== LAZ.HEAPU8.buffer) heap = new DataView(LAZ.HEAPU8.buffer);
      const X = heap.getInt32(pt, true) * sx + ox;
      const Y = heap.getInt32(pt + 4, true) * sy + oy;
      if (X < x0 || X > x1 || Y < y0 || Y > y1) continue;
      const r = heap.getUint8(pt + 14);
      const j = cloud.n++;
      cloud.x[j] = (X - cx) * k;
      cloud.y[j] = (Y - cy) * k;
      cloud.z[j] = heap.getInt32(pt + 8, true) * sz + oz;
      cloud.cls[j] = legacy ? heap.getUint8(pt + 15) & 31 : heap.getUint8(pt + 16);
      cloud.nret[j] = legacy ? (r >> 3) & 7 : r >> 4;
    }
    LAZ._free(pt);
  } finally {
    laz.delete();
    LAZ._free(file);
  }
}

function grow(c: Cloud, need: number) {
  if (c.x.length >= need) return;
  const size = Math.max(need, c.x.length * 2);
  const copy = <T extends Float32Array | Uint8Array>(a: T, make: (n: number) => T): T => {
    const b = make(size);
    b.set(a.subarray(0, c.n));
    return b;
  };
  c.x = copy(c.x, (n) => new Float32Array(n));
  c.y = copy(c.y, (n) => new Float32Array(n));
  c.z = copy(c.z, (n) => new Float32Array(n));
  c.cls = copy(c.cls, (n) => new Uint8Array(n));
  c.nret = copy(c.nret, (n) => new Uint8Array(n));
}

// ---------- spatial index ----------
const GRID = 2;

class PointGrid {
  readonly start: Int32Array;
  readonly order: Int32Array;
  readonly w: number;
  readonly h: number;
  constructor(readonly c: Cloud, readonly x0: number, readonly y0: number, x1: number, y1: number) {
    this.w = Math.max(1, Math.ceil((x1 - x0) / GRID));
    this.h = Math.max(1, Math.ceil((y1 - y0) / GRID));
    const cell = new Int32Array(c.n);
    const count = new Int32Array(this.w * this.h + 1);
    for (let i = 0; i < c.n; i++) {
      const gx = Math.min(this.w - 1, Math.max(0, Math.floor((c.x[i] - x0) / GRID)));
      const gy = Math.min(this.h - 1, Math.max(0, Math.floor((c.y[i] - y0) / GRID)));
      cell[i] = gy * this.w + gx;
      count[cell[i] + 1]++;
    }
    for (let k = 1; k < count.length; k++) count[k] += count[k - 1];
    this.start = count.slice();
    this.order = new Int32Array(c.n);
    const fill = count.slice();
    for (let i = 0; i < c.n; i++) this.order[fill[cell[i]]++] = i;
  }

  /** Calls fn with every point index whose cell meets the box. */
  each(minX: number, minY: number, maxX: number, maxY: number, fn: (i: number) => void) {
    const gx0 = Math.max(0, Math.floor((minX - this.x0) / GRID));
    const gx1 = Math.min(this.w - 1, Math.floor((maxX - this.x0) / GRID));
    const gy0 = Math.max(0, Math.floor((minY - this.y0) / GRID));
    const gy1 = Math.min(this.h - 1, Math.floor((maxY - this.y0) / GRID));
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const c = gy * this.w + gx;
        for (let k = this.start[c]; k < this.start[c + 1]; k++) fn(this.order[k]);
      }
    }
  }
}

// ---------- geometry ----------
type Pt = [number, number];

function inside(x: number, y: number, ring: Pt[]): boolean {
  let s = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) s = !s;
  }
  return s;
}

function edgeDistance(x: number, y: number, ring: Pt[]): number {
  let best = Infinity;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[j];
    const [bx, by] = ring[i];
    const vx = bx - ax;
    const vy = by - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * vx + (y - ay) * vy) / (vx * vx + vy * vy || 1)));
    best = Math.min(best, Math.hypot(x - ax - vx * t, y - ay - vy * t));
  }
  return best;
}

function percentile(sorted: Float64Array | number[], p: number): number {
  const at = (sorted.length - 1) * p;
  const lo = Math.floor(at);
  const hi = Math.min(sorted.length - 1, lo + 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (at - lo);
}

/** Minimum-area box around the ring, `u` along its long side (as boxFrame in city.ts). */
function boxFrame(ring: Pt[]) {
  let best: { ux: number; uy: number; A: number; B: number; cx: number; cy: number } | null = null;
  for (let i = 0; i < ring.length; i++) {
    const [ax, ay] = ring[i];
    const [bx, by] = ring[(i + 1) % ring.length];
    const len = Math.hypot(bx - ax, by - ay);
    if (len < 0.01) continue;
    const ux = (bx - ax) / len;
    const uy = (by - ay) / len;
    let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
    for (const [x, y] of ring) {
      const a = x * ux + y * uy;
      const b = -x * uy + y * ux;
      a0 = Math.min(a0, a); a1 = Math.max(a1, a);
      b0 = Math.min(b0, b); b1 = Math.max(b1, b);
    }
    const A = (a1 - a0) / 2;
    const B = (b1 - b0) / 2;
    if (best && A * B >= best.A * best.B) continue;
    const am = (a0 + a1) / 2;
    const bm = (b0 + b1) / 2;
    best = { ux, uy, A, B, cx: ux * am - uy * bm, cy: uy * am + ux * bm };
  }
  if (!best) return null;
  // Long side first.
  return best.A >= best.B ? best : { ux: -best.uy, uy: best.ux, A: best.B, B: best.A, cx: best.cx, cy: best.cy };
}

/** Compass bearing (0 north, 90 east) of a direction in (east, north) meters. */
const bearingOf = (ex: number, ny: number) => ((Math.atan2(ex, ny) * 180) / Math.PI + 360) % 360;

const FIT_CELL = 0.7;

/**
 * Roof shape from a slope/aspect grid in the footprint's box frame (a along the long side, b
 * across): mean roof height per 0.7 m cell, central-difference slopes on interior cells, then
 * which way the pitched cells face. Slopes facing ±b only: a gable with its ridge along the long
 * side; ±a only: a gable across; both, with the ±a slopes facing away from the middle at both
 * ends: a hip; mostly one way: a skillion. A hip needs its end slope at each end: the cells on the
 * ridge line within B of either end face outward there. A gable with one hipped end, or a front
 * gable with a hipped wing behind (Queen Anne's 2109 2nd Ave N), stays a gable. Checked against
 * 356 OSM-tagged roofs of 50-300 m² in the core: 140 of 188 tagged gables and 25 of 41 hips
 * right before the per-end test, 165 and 32 with it.
 */
function fitRoof(xs: number[], ys: number[], zs: number[], ring: Pt[]): Omit<LidarMeasure, 'ground' | 'top' | 'level' | 'trees'> | null {
  const f = boxFrame(ring);
  if (!f) return null;
  const { ux, uy, A, B, cx, cy } = f;
  const na = Math.floor((2 * A) / FIT_CELL) + 1;
  const nb = Math.floor((2 * B) / FIT_CELL) + 1;
  if (na < 3 || nb < 3) return null;
  const sum = new Float64Array(na * nb);
  const cnt = new Int32Array(na * nb);
  for (let i = 0; i < zs.length; i++) {
    const dx = xs[i] - cx;
    const dy = ys[i] - cy;
    const a = dx * ux + dy * uy;
    const b = -dx * uy + dy * ux;
    const ia = Math.min(na - 1, Math.max(0, Math.floor((a + A) / FIT_CELL)));
    const ib = Math.min(nb - 1, Math.max(0, Math.floor((b + B) / FIT_CELL)));
    sum[ia * nb + ib] += zs[i];
    cnt[ia * nb + ib]++;
  }
  const z = (ia: number, ib: number) => (cnt[ia * nb + ib] ? sum[ia * nb + ib] / cnt[ia * nb + ib] : NaN);
  const da: number[] = [];
  const db: number[] = [];
  const ac: number[] = [];
  const bc: number[] = [];
  const zc: number[] = [];
  for (let ia = 1; ia < na - 1; ia++) {
    for (let ib = 1; ib < nb - 1; ib++) {
      const ga = (z(ia + 1, ib) - z(ia - 1, ib)) / (2 * FIT_CELL);
      const gb = (z(ia, ib + 1) - z(ia, ib - 1)) / (2 * FIT_CELL);
      if (!Number.isFinite(ga) || !Number.isFinite(gb)) continue;
      da.push(ga);
      db.push(gb);
      ac.push((ia + 0.5) * FIT_CELL - A);
      bc.push((ib + 0.5) * FIT_CELL - B);
      const zz = z(ia, ib);
      if (Number.isFinite(zz)) zc.push(zz);
    }
  }
  if (da.length < 6 || zc.length < 6) return null;
  zc.sort((p, q) => p - q);
  const span = percentile(zc, 0.95) - percentile(zc, 0.05);
  const slopes: number[] = [];
  const q = { pb: 0, mb: 0, pa: 0, ma: 0 };
  let ends = 0;
  let outward = 0;
  // Per end (+a, -a): sloped cells on the ridge line within B of that end, and how many face out.
  const endCells = [0, 0];
  const endOut = [0, 0];
  for (let i = 0; i < da.length; i++) {
    const s = Math.hypot(da[i], db[i]);
    if (s <= 0.2 || s >= 1.8) continue;
    slopes.push(s);
    const pa = -da[i];
    const pb = -db[i];
    const end = Math.abs(ac[i]) > A - B && Math.abs(bc[i]) < 0.5 * B ? (ac[i] > 0 ? 0 : 1) : -1;
    if (end >= 0) endCells[end]++;
    if (Math.abs(pb) >= Math.abs(pa)) {
      if (pb > 0) q.pb++;
      else q.mb++;
    } else {
      if (pa > 0) q.pa++;
      else q.ma++;
      ends++;
      // A hip's end slopes face away from the middle; a cross gable's or dormer's sit side by side.
      if (Math.sign(pa) * ac[i] > 0) {
        outward++;
        if (end >= 0) endOut[end]++;
      }
    }
  }
  const share = slopes.length / da.length;
  if (share < 0.4 || span < 0.8) return { roof: RoofKind.Flat, bearing: 0, pitch: 0, rise: 0 };
  const n = slopes.length;
  const [pb, mb, pa, ma] = [q.pb / n, q.mb / n, q.pa / n, q.ma / n];
  const sb = pb + mb;
  const sa = pa + ma;
  const out = ends ? outward / ends : 0;
  // The weaker end's outward share: near 1 at both ends of a hip, near 0 at a gable end.
  const hipEnds = Math.min(...[0, 1].map((e) => (endCells[e] ? endOut[e] / endCells[e] : 0)));
  const along = bearingOf(ux, uy) % 180;
  const across = bearingOf(-uy, ux) % 180;
  slopes.sort((p, q2) => p - q2);
  const slope = percentile(slopes, 0.5);
  const pitch = Math.round((Math.atan(slope) * 180) / Math.PI);
  const rise = (half: number) => Math.min(slope * half, span + 0.5);
  const top = Math.max(pb, mb, pa, ma);
  if (top >= 0.7) {
    // Downslope toward +b is the box's (-uy, ux) direction, +a is (ux, uy).
    const dir = top === pb ? bearingOf(-uy, ux) : top === mb ? bearingOf(uy, -ux) : top === pa ? bearingOf(ux, uy) : bearingOf(-ux, -uy);
    return { roof: RoofKind.Skillion, bearing: Math.round(dir) % 360, pitch, rise: rise(top === pb || top === mb ? 2 * B : 2 * A) };
  }
  const hip = { roof: RoofKind.Hip, bearing: Math.round(along) % 180, pitch, rise: rise(B) };
  if (sa >= 0.72 && Math.min(pa, ma) >= 0.15) return { roof: RoofKind.Gable, bearing: Math.round(across) % 180, pitch, rise: rise(A) };
  // A long hip's ends are a small share of its roof (B / 2A), so a clear end slope at both ends
  // makes it a hip ahead of the share test below.
  if (hipEnds >= 0.4 && sa >= 0.1 && Math.min(pb, mb) >= 0.15 && out >= 0.8) return hip;
  if (sb >= 0.72 && Math.min(pb, mb) >= 0.15) return { roof: RoofKind.Gable, bearing: Math.round(along) % 180, pitch, rise: rise(B) };
  if (Math.min(sa, sb) >= 0.2 && Math.min(pa, ma) >= 0.07 && out >= 0.8 && hipEnds >= 0.25) return hip;
  return sb >= sa
    ? { roof: RoofKind.Gable, bearing: Math.round(along) % 180, pitch, rise: rise(B) }
    : { roof: RoofKind.Gable, bearing: Math.round(across) % 180, pitch, rise: rise(A) };
}

/** Lidar classes that are not a surface: ground, low noise, water, high noise. */
const NOT_ROOF = new Set([2, 7, 9, 18]);
/** Above this the roof is plant rooms, parapets and setbacks, not a pitch. */
const TOWER = 25;

function measure(cloud: Cloud, grid: PointGrid, flat: number[], cx: number, cy: number, k: number, shapes: boolean): LidarMeasure | null {
  const ring: Pt[] = [];
  for (let i = 0; i < flat.length; i += 2) ring.push([(flat[i] - cx) * k, (flat[i + 1] - cy) * k]);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let area = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    minX = Math.min(minX, ring[i][0]); maxX = Math.max(maxX, ring[i][0]);
    minY = Math.min(minY, ring[i][1]); maxY = Math.max(maxY, ring[i][1]);
    area += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  area = Math.abs(area / 2);
  // Ground: lidar ground returns 1-6 m around the walls (farther when the lot is paved over).
  let ground = NaN;
  for (const r of [6, 12, 25]) {
    const zs: number[] = [];
    grid.each(minX - r, minY - r, maxX + r, maxY + r, (i) => {
      if (cloud.cls[i] !== 2) return;
      const x = cloud.x[i];
      const y = cloud.y[i];
      if (inside(x, y, ring)) return;
      const d = edgeDistance(x, y, ring);
      if (d >= 1 && d <= r) zs.push(cloud.z[i]);
    });
    if (zs.length >= 8 || (r === 25 && zs.length >= 3)) {
      zs.sort((p, q) => p - q);
      ground = percentile(zs, 0.5);
      break;
    }
  }
  if (!Number.isFinite(ground)) return null;
  const xs: number[] = [];
  const ys: number[] = [];
  const zs: number[] = [];
  let canopy = 0;
  let bare = 0;
  const margin = area > 30 ? 0.5 : 0;
  grid.each(minX, minY, maxX, maxY, (i) => {
    const x = cloud.x[i];
    const y = cloud.y[i];
    if (!inside(x, y, ring) || (margin && edgeDistance(x, y, ring) < margin)) return;
    const c = cloud.cls[i];
    if (c === 2) bare++;
    else if (NOT_ROOF.has(c)) return;
    else if (cloud.nret[i] > 1) canopy++;
    else {
      xs.push(x);
      ys.push(y);
      zs.push(cloud.z[i]);
    }
  });
  // Mostly ground inside the walls: the building was not there when the lidar flew (2021).
  if (zs.length < 4 || bare > 0.5 * (bare + zs.length + canopy)) return null;
  const sorted = Float64Array.from(zs).sort();
  const top = percentile(sorted, 0.98);
  const level = percentile(sorted, 0.5);
  if (top - ground < 1.8) return null;
  const trees = canopy / (canopy + zs.length);
  const base = { ground, top, level, trees };
  if (!shapes || zs.length < 12) return { ...base, roof: RoofKind.Unknown, bearing: 0, pitch: 0, rise: 0 };
  if (top - ground > TOWER) return { ...base, roof: RoofKind.Flat, bearing: 0, pitch: 0, rise: 0 };
  const fit = fitRoof(xs, ys, zs, ring);
  return fit ? { ...base, ...fit } : { ...base, roof: RoofKind.Unknown, bearing: 0, pitch: 0, rise: 0 };
}

async function run(job: LidarJob): Promise<LidarResult> {
  const cloud: Cloud = { x: new Float32Array(1 << 16), y: new Float32Array(1 << 16), z: new Float32Array(1 << 16), cls: new Uint8Array(1 << 16), nret: new Uint8Array(1 << 16), n: 0 };
  let bytes = 0;
  // Fetch a few nodes at a time; decode as they arrive.
  const queue = job.nodes.slice();
  const fetching = new Map<string, Promise<Uint8Array>>();
  const ahead = () => {
    while (fetching.size < 6 && queue.length) {
      const n = queue.shift()!;
      fetching.set(n.key, nodeBytes(job, n.key, n.cached));
    }
  };
  ahead();
  while (fetching.size) {
    const [key, p] = fetching.entries().next().value!;
    const data = await p;
    fetching.delete(key);
    ahead();
    bytes += data.length;
    decode(data, job, cloud);
  }
  const [x0, y0, x1, y1] = job.box;
  const k = Math.cos((job.lat * Math.PI) / 180);
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const grid = new PointGrid(cloud, (x0 - cx) * k, (y0 - cy) * k, (x1 - cx) * k, (y1 - cy) * k);
  const results = job.rings.map((r) => measure(cloud, grid, r, cx, cy, k, job.shapes));
  return { id: job.id, results, bytes, points: cloud.n };
}

parentPort?.on('message', (job: LidarJob) => {
  run(job).then(
    (r) => parentPort!.postMessage(r),
    (e: unknown) => parentPort!.postMessage({ id: job.id, results: [], bytes: 0, points: 0, error: String(e) } satisfies LidarResult),
  );
});
