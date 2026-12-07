/**
 * `MAP_FETCH=buildings pnpm map:fetch`: measures every building the map draws and writes
 * data/cache/buildings.bin (format and sources in buildingdata.ts). Run it after the OSM fetches:
 * the footprints are the core map's outlines (osm.json) and the far field's (far-buildings.json),
 * so a larger AREA or REGION re-fetches only what is new. Every stage caches its work in
 * data/cache/buildings/ (lidar per unit, NAIP per block, assessor tables) and resumes there.
 *
 *  1. Lidar (USGS 3DEP Entwine Point Tiles on AWS). The project for each footprint is the newest
 *     one whose boundary covers it (King County 2021 for all of today's map). Footprints are
 *     grouped into work units on the project's octree (depth-7 cells, ~580 m, near the playable
 *     map; depth-6, ~1.2 km, in the far ring) and each unit reads the nodes over its footprints.
 *     Near the map every point is read (~15 points/m², about 75 MB of LAZ per km²) and the roof
 *     shape is fitted; the far ring reads the octree to depth 8 (~0.7 points/m²), heights only.
 *  2. Roof colour from NAIP 2023 (Planetary Computer COGs, anonymous token) for the footprints
 *     near the map, read in ~300 m blocks. Roofs lean away from the photo's center, so each block
 *     first finds the shift (up to ±3 m) that makes its roofs most uniform.
 *  3. King County Assessor residential and commercial building records and condominium complexes,
 *     joined by address.
 */
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { fromUrl, type GeoTIFFImage } from 'geotiff';
import { AREA, AREAS_CACHE, BUILD_CELL, CACHE_DIR, REGION_RECTS } from '../area.ts';
import { BUILDINGS_FILE, BuildingUse, encodeBuildings, ringCentroid, RoofKind, type BuildingRecord } from './buildingdata.ts';
import { collectFootprints } from './city.ts';
import { farFootprints, readOverpass } from './farfield.ts';
import type { LidarJob, LidarMeasure, LidarResult } from './lidarworker.ts';
import { loadOsm, unproject } from './mapdata.ts';

const DIR = new URL('buildings/', CACHE_DIR);

/** A footprint to measure: its ring in lon/lat, tags, and whether it is near enough for shapes and colour. */
export interface Target { key: string; lon: number; lat: number; ring: [number, number][]; tags: Record<string, string>; area: number; near: boolean }

const keyOf = (lon: number, lat: number) => `${lon.toFixed(7)},${lat.toFixed(7)}`;
const R = 6378137;
const merc = (lon: number, lat: number): [number, number] => [(R * lon * Math.PI) / 180, R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))];
const inRect = (r: { west: number; south: number; east: number; north: number }, lon: number, lat: number) => lon >= r.west && lon <= r.east && lat >= r.south && lat <= r.north;

/** [west, south, east, north] around the targets' centroids. */
function bounds(list: Target[]): [number, number, number, number] {
  const b: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const t of list) {
    b[0] = Math.min(b[0], t.lon); b[1] = Math.min(b[1], t.lat);
    b[2] = Math.max(b[2], t.lon); b[3] = Math.max(b[3], t.lat);
  }
  return b;
}

async function readJson<T>(url: URL): Promise<T | null> {
  return existsSync(url) ? (JSON.parse(await readFile(url, 'utf8')) as T) : null;
}

async function writeJson(url: URL, value: unknown) {
  await mkdir(new URL('.', url), { recursive: true });
  await writeFile(`${url.pathname}.tmp`, JSON.stringify(value));
  await rename(`${url.pathname}.tmp`, url);
}

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, init);
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
      return (await res.json()) as T;
    } catch (e) {
      if (attempt >= 4) throw e;
      await sleep(2000 * 2 ** attempt);
    }
  }
}

// ---------- footprints ----------
async function targets(): Promise<Target[]> {
  const out = new Map<string, Target>();
  const add = (ring: [number, number][], tags: Record<string, string>, area: number, near: boolean) => {
    const [x, z] = ringCentroid(ring);
    const [lon, lat] = unproject(x, z);
    const key = keyOf(lon, lat);
    if (!out.has(key)) out.set(key, { key, lon, lat, ring: ring.map(([px, pz]) => unproject(px, pz)), tags, area, near });
  };
  const osm = await loadOsm();
  const { outlines } = collectFootprints(osm.ways, osm.relations, osm.nodes, new Map(osm.ways.map((w) => [w.id, w])));
  for (const f of outlines) {
    let a = 0;
    for (let i = 0, j = f.outer.length - 1; i < f.outer.length; j = i++) a += f.outer[j][0] * f.outer[i][1] - f.outer[i][0] * f.outer[j][1];
    add(f.outer, f.tags, Math.abs(a / 2), true);
  }
  const core = out.size;
  // A lattice square measures its own buildings only; the core's also measures the far ring's.
  if (!BUILD_CELL && existsSync(new URL('far-buildings.json', CACHE_DIR))) {
    for (const f of farFootprints(await readOverpass('far-buildings.json'))) {
      const [lon, lat] = unproject(...ringCentroid(f.ring));
      add(f.ring, f.tags, f.area, REGION_RECTS.some((r) => inRect(r, lon, lat)) || inRect(AREA, lon, lat));
    }
  }
  const all = [...out.values()];
  console.log(`buildings: ${all.length} footprints (${core} core, ${all.filter((t) => t.near).length - core} highway region, ${all.filter((t) => !t.near).length} far ring)`);
  const only = process.env.BUILDINGS_ONLY?.split(',').map(Number);
  if (only?.length !== 4) return all;
  const list = all.filter((t) => t.lon >= only[0] && t.lat >= only[1] && t.lon <= only[2] && t.lat <= only[3]);
  console.log(`buildings: BUILDINGS_ONLY keeps ${list.length}`);
  return list;
}

// ---------- lidar ----------
interface Ept { name: string; url: string; bounds: number[] }
type Polygon = [number, number][][];

const RESOURCES = 'https://usgs.entwine.io/boundaries/resources.geojson';

function inPolygons(lon: number, lat: number, polys: Polygon[]): boolean {
  for (const rings of polys) {
    let s = false;
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i];
        const [xj, yj] = ring[j];
        if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) s = !s;
      }
    }
    if (s) return true;
  }
  return false;
}

/** The newest 3DEP lidar project covering each target (null outside every project). */
async function projects(list: Target[]): Promise<(Ept | null)[]> {
  const file = new URL('ept-resources.geojson', DIR);
  if (!existsSync(file)) {
    const res = await fetch(RESOURCES);
    if (!res.ok) throw new Error(`3DEP resources: HTTP ${res.status}`);
    await mkdir(DIR, { recursive: true });
    await writeFile(file, Buffer.from(await res.arrayBuffer()));
  }
  type Feature = { properties: { name: string; url: string; count: number }; geometry: { type: string; coordinates: unknown } };
  const fc = JSON.parse(await readFile(file, 'utf8')) as { features: Feature[] };
  const [w, s, e, n] = bounds(list);
  const year = (name: string) => Number(/_(\d{4})(?:_|$)/.exec(name)?.[1] ?? 0);
  const candidates = fc.features
    .map((f) => ({ f, polys: (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates) as Polygon[] }))
    .filter(({ polys }) => polys.some((p) => {
      const xs = p[0].map((c) => c[0]);
      const ys = p[0].map((c) => c[1]);
      return Math.min(...xs) <= e && Math.max(...xs) >= w && Math.min(...ys) <= n && Math.max(...ys) >= s;
    }))
    .sort((a, b) => year(b.f.properties.name) - year(a.f.properties.name) || b.f.properties.count - a.f.properties.count);
  const meta = new Map<string, Ept>();
  const out: (Ept | null)[] = [];
  for (const t of list) {
    const hit = candidates.find(({ polys }) => inPolygons(t.lon, t.lat, polys));
    if (!hit) { out.push(null); continue; }
    const { name, url } = hit.f.properties;
    if (!meta.has(name)) {
      const json = await getJson<{ bounds: number[] }>(url);
      meta.set(name, { name, url: url.replace(/ept\.json$/, ''), bounds: json.bounds });
    }
    out.push(meta.get(name)!);
  }
  return out;
}

/** The project's octree hierarchy, fetched by subtree and kept on disk. */
class Hierarchy {
  /** Loads in flight or done, so concurrent units share one fetch per subtree. */
  private readonly tables = new Map<string, Promise<Record<string, number>>>();
  constructor(private readonly ept: Ept) {}

  private table(key: string): Promise<Record<string, number>> {
    let t = this.tables.get(key);
    if (!t) {
      t = this.load(key);
      this.tables.set(key, t);
    }
    return t;
  }

  private async load(key: string): Promise<Record<string, number>> {
    const file = new URL(`ept/${this.ept.name}/hierarchy/${key}.json`, DIR);
    const cached = await readJson<Record<string, number>>(file);
    if (cached) return cached;
    const t = await getJson<Record<string, number>>(`${this.ept.url}ept-hierarchy/${key}.json`);
    await writeJson(file, t);
    return t;
  }

  /** Non-empty nodes down to maxDepth whose box meets the Web Mercator box. */
  async nodes(box: [number, number, number, number], maxDepth: number): Promise<{ key: string; depth: number }[]> {
    const b = this.ept.bounds;
    const out: { key: string; depth: number }[] = [];
    const walk = async (d: number, x: number, y: number, z: number, table: Record<string, number>) => {
      const key = `${d}-${x}-${y}-${z}`;
      let n = table[key];
      if (n === undefined) return;
      if (n === -1) {
        table = await this.table(key);
        n = table[key];
      }
      const size = (b[3] - b[0]) / 2 ** d;
      const nx0 = b[0] + x * size;
      const ny0 = b[1] + y * size;
      if (nx0 + size < box[0] || nx0 > box[2] || ny0 + size < box[1] || ny0 > box[3]) return;
      if (n > 0) out.push({ key, depth: d });
      if (d >= maxDepth) return;
      for (let dx = 0; dx < 2; dx++) for (let dy = 0; dy < 2; dy++) for (let dz = 0; dz < 2; dz++) await walk(d + 1, 2 * x + dx, 2 * y + dy, 2 * z + dz, table);
    };
    await walk(0, 0, 0, 0, await this.table('0-0-0-0'));
    return out;
  }
}

/** Near the map: depth-7 units, every point. The far ring: depth-6 units, depth ≤ 8 (heights only). */
const TIERS = { near: { unit: 7, depth: 30 }, far: { unit: 6, depth: 8 } } as const;
/** Lidar read around each footprint: the ground ring reaches 25 m past the walls. */
const UNIT_MARGIN = 27;

export async function lidar(list: Target[]): Promise<Map<string, LidarMeasure | null>> {
  const eptOf = await projects(list);
  const results = new Map<string, LidarMeasure | null>();
  // Units: (project, tier, cell) → targets.
  const units = new Map<string, { ept: Ept; tier: 'near' | 'far'; cell: string; items: Target[] }>();
  list.forEach((t, i) => {
    const ept = eptOf[i];
    if (!ept) return;
    const tier = t.near ? 'near' : 'far';
    const size = (ept.bounds[3] - ept.bounds[0]) / 2 ** TIERS[tier].unit;
    const [x, y] = merc(t.lon, t.lat);
    const cell = `${TIERS[tier].unit}-${Math.floor((x - ept.bounds[0]) / size)}-${Math.floor((y - ept.bounds[1]) / size)}`;
    const id = `${ept.name}-${tier}-${cell}`;
    const u = units.get(id);
    if (u) u.items.push(t);
    else units.set(id, { ept, tier, cell, items: [t] });
  });
  const hierarchies = new Map<string, Hierarchy>();
  const todo = [...units.entries()];
  let done = 0;
  let skipped = 0;
  let bytes = 0;
  let points = 0;
  const t0 = performance.now();
  const runUnit = async ([id, u]: (typeof todo)[number], worker: Worker) => {
    const file = new URL(`lidar/${id}.json`, DIR);
    const cached = await readJson<Record<string, LidarMeasure | null>>(file);
    if (cached && u.items.every((t) => t.key in cached)) {
      for (const t of u.items) results.set(t.key, cached[t.key]);
      skipped++;
      return;
    }
    let h = hierarchies.get(u.ept.name);
    if (!h) hierarchies.set(u.ept.name, (h = new Hierarchy(u.ept)));
    const lat = u.items[0].lat;
    const m = UNIT_MARGIN / Math.cos((lat * Math.PI) / 180);
    const box: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
    const rings = u.items.map((t) => {
      const flat: number[] = [];
      for (const [lon, la] of t.ring) {
        const [x, y] = merc(lon, la);
        flat.push(x, y);
        box[0] = Math.min(box[0], x - m); box[1] = Math.min(box[1], y - m);
        box[2] = Math.max(box[2], x + m); box[3] = Math.max(box[3], y + m);
      }
      return flat;
    });
    const tier = TIERS[u.tier];
    const nodes = (await h.nodes(box, tier.depth)).map((n) => ({ key: n.key, cached: n.depth < tier.unit }));
    worker.postMessage({
      id: 0, ept: u.ept.url, nodes, cacheDir: new URL(`ept/${u.ept.name}/laz`, DIR).pathname, box, lat, rings, shapes: u.tier === 'near',
    } satisfies LidarJob);
    // `once` rejects on the worker's 'error' event.
    const [r] = (await once(worker, 'message')) as [LidarResult];
    if (r.error) throw new Error(`lidar unit ${id}: ${r.error}`);
    const out: Record<string, LidarMeasure | null> = {};
    u.items.forEach((t, k) => { out[t.key] = r.results[k]; results.set(t.key, r.results[k]); });
    await writeJson(file, out);
    bytes += r.bytes;
    points += r.points;
    done++;
    if (done % 20 === 0 || done + skipped === todo.length) {
      const s = (performance.now() - t0) / 1000;
      const left = todo.length - done - skipped;
      console.log(`  lidar: ${done + skipped}/${todo.length} units (${skipped} cached), ${(bytes / 1e9).toFixed(2)} GB, ${(points / 1e6).toFixed(0)} M points, ${s.toFixed(0)} s` +
        (left ? `, ~${((s / done) * left / 60).toFixed(0)} min left` : ''));
    }
  };
  // One loop per worker thread; each fetches its unit's hierarchy, then hands the unit over.
  const queue = todo.slice();
  const workers = Array.from({ length: Math.max(2, Math.min(8, availableParallelism() - 2)) }, () =>
    new Worker(new URL('./lidarworker.ts', import.meta.url), { execArgv: ['--import', 'tsx'] }));
  try {
    await Promise.all(workers.map(async (w) => {
      while (queue.length) await runUnit(queue.shift()!, w);
    }));
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
  return results;
}

// ---------- NAIP roof colour ----------
const STAC = 'https://planetarycomputer.microsoft.com/api/stac/v1/search';
const NAIP_YEAR = '2023';
const BLOCK = 300;
/** Roof lean search: ±5 pixels (±3 m at 0.6 m). */
const SHIFT = 5;
/** Pixels this close to the footprint's edge are left out (walls, gutters, misregistration). */
const EDGE = 0.6;
/** Normalized difference vegetation index above which a pixel is a leaf, not a roof. */
const LEAF_NDVI = 0.08;

/** Transverse Mercator forward on GRS80 (Krüger series): UTM easting/northing for a zone. */
function utm(lon: number, lat: number, zone: number): [number, number] {
  const a = 6378137;
  const f = 1 / 298.257222101;
  const n = f / (2 - f);
  const A = (a / (1 + n)) * (1 + (n * n) / 4 + (n ** 4) / 64);
  const al = [(n / 2) - (2 / 3) * n * n + (5 / 16) * n ** 3, (13 / 48) * n * n - (3 / 5) * n ** 3, (61 / 240) * n ** 3];
  const phi = (lat * Math.PI) / 180;
  const lam = ((lon - (zone * 6 - 183)) * Math.PI) / 180;
  const e = (2 * Math.sqrt(n)) / (1 + n);
  const t = Math.sinh(Math.atanh(Math.sin(phi)) - e * Math.atanh(e * Math.sin(phi)));
  const xi = Math.atan2(t, Math.cos(lam));
  const eta = Math.atanh(Math.sin(lam) / Math.sqrt(1 + t * t));
  let E = eta;
  let N = xi;
  for (let j = 1; j <= 3; j++) {
    E += al[j - 1] * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
    N += al[j - 1] * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
  }
  return [500000 + 0.9996 * A * E, 0.9996 * A * N];
}

interface StacItem { id: string; geometry: { type: string; coordinates: Polygon | Polygon[] }; assets: { image: { href: string } } }

async function naipItems(list: Target[]): Promise<StacItem[]> {
  const file = new URL('naip/items.json', DIR);
  const bbox = bounds(list);
  const cached = await readJson<{ bbox: number[]; items: StacItem[] }>(file);
  if (cached && cached.bbox.every((v, i) => v === bbox[i])) return cached.items;
  const items: StacItem[] = [];
  let body: unknown = { collections: ['naip'], bbox, query: { 'naip:year': { eq: NAIP_YEAR } }, limit: 100 };
  while (body) {
    const page = await getJson<{ features: StacItem[]; links?: { rel: string; body?: unknown }[] }>(STAC, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    items.push(...page.features);
    body = page.links?.find((l) => l.rel === 'next')?.body ?? null;
  }
  await writeJson(file, { bbox, items });
  return items;
}

/** How far inside the item's footprint polygon a point lies, in degrees (negative: outside). */
function insetIn(item: StacItem, lon: number, lat: number): number {
  const polys = (item.geometry.type === 'Polygon' ? [item.geometry.coordinates] : item.geometry.coordinates) as Polygon[];
  if (!inPolygons(lon, lat, polys)) return -1;
  let best = Infinity;
  for (const rings of polys) {
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [ax, ay] = ring[j];
        const [bx, by] = ring[i];
        const vx = bx - ax;
        const vy = by - ay;
        const t = Math.max(0, Math.min(1, ((lon - ax) * vx + (lat - ay) * vy) / (vx * vx + vy * vy || 1)));
        best = Math.min(best, Math.hypot(lon - ax - vx * t, lat - ay - vy * t));
      }
    }
  }
  return best;
}

/** Pixel offsets (row * width + col in the window) of a footprint's interior, EDGE meters in from its walls. */
function interiorPixels(ring: [number, number][], ox: number, oy: number, res: number, w: number, h: number): number[] {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of ring) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const out: number[] = [];
  const c0 = Math.max(0, Math.floor((minX - ox) / res));
  const c1 = Math.min(w - 1, Math.floor((maxX - ox) / res));
  const r0 = Math.max(0, Math.floor((oy - maxY) / res));
  const r1 = Math.min(h - 1, Math.floor((oy - minY) / res));
  for (let r = r0; r <= r1; r++) {
    const y = oy - (r + 0.5) * res;
    for (let c = c0; c <= c1; c++) {
      const x = ox + (c + 0.5) * res;
      let s = false;
      let d = Infinity;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i];
        const [xj, yj] = ring[j];
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) s = !s;
        const vx = xi - xj;
        const vy = yi - yj;
        const t = Math.max(0, Math.min(1, ((x - xj) * vx + (y - yj) * vy) / (vx * vx + vy * vy || 1)));
        d = Math.min(d, Math.hypot(x - xj - vx * t, y - yj - vy * t));
      }
      if (s && d >= EDGE) out.push(r * w + c);
    }
  }
  return out;
}

/** Roof colour from the clear pixels: leaves out, then the mean of the 30th-75th luminance percentile (the lit slope's colour, not its glare or shadow). */
function roofColour(px: number[], bands: ArrayLike<number>[], shift: number): [number, number, number] | null {
  const [R, G, B, N] = bands;
  const clear: [number, number, number, number][] = [];
  for (const p of px) {
    const i = p + shift;
    const r = R[i], n = N[i];
    if (r + G[i] + B[i] === 0) continue;
    if ((n - r) / Math.max(1, n + r) >= LEAF_NDVI) continue;
    clear.push([r, G[i], B[i], 0.2126 * r + 0.7152 * G[i] + 0.0722 * B[i]]);
  }
  if (clear.length < Math.max(6, 0.3 * px.length)) return null;
  const lums = clear.map((c) => c[3]).sort((a, b) => a - b);
  const lo = lums[Math.floor(0.3 * (lums.length - 1))];
  const hi = lums[Math.ceil(0.75 * (lums.length - 1))];
  let r = 0, g = 0, b = 0, k = 0;
  for (const c of clear) {
    if (c[3] < lo || c[3] > hi) continue;
    r += c[0]; g += c[1]; b += c[2]; k++;
  }
  return k ? [Math.round(r / k), Math.round(g / k), Math.round(b / k)] : null;
}

/** Sum of each footprint's luminance variance at a pixel shift: low where the window sits on the roofs. */
function shiftScore(blocks: number[][], bands: ArrayLike<number>[], shift: number): number {
  const [R, G, B] = bands;
  let score = 0;
  for (const px of blocks) {
    let s = 0, s2 = 0;
    for (const p of px) {
      const i = p + shift;
      const l = 0.2126 * R[i] + 0.7152 * G[i] + 0.0722 * B[i];
      s += l;
      s2 += l * l;
    }
    score += s2 / px.length - (s / px.length) ** 2;
  }
  return score;
}

/** R, G, B, NIR over a pixel window of the photo, retried (the blob store drops a range request now and then). */
async function readBands(img: GeoTIFFImage, window: [number, number, number, number]): Promise<ArrayLike<number>[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      return (await img.readRasters({ window, samples: [0, 1, 2, 3], interleave: false })) as unknown as ArrayLike<number>[];
    } catch (e) {
      if (attempt >= 4) throw e;
      await sleep(2000 * 2 ** attempt);
    }
  }
}

async function naip(list: Target[], heights: Map<string, LidarMeasure | null>): Promise<Map<string, [number, number, number] | null>> {
  const near = list.filter((t) => t.near);
  const items = await naipItems(near);
  const token = (await getJson<{ token: string }>('https://planetarycomputer.microsoft.com/api/sas/v1/token/naip')).token;
  // Each footprint reads from the photo it sits deepest inside.
  const byItem = new Map<StacItem, Target[]>();
  for (const t of near) {
    let best: StacItem | null = null;
    let inset = 0;
    for (const it of items) {
      const d = insetIn(it, t.lon, t.lat);
      if (d > inset) { inset = d; best = it; }
    }
    if (!best) continue;
    const l = byItem.get(best);
    if (l) l.push(t);
    else byItem.set(best, [t]);
  }
  const colours = new Map<string, [number, number, number] | null>();
  const shifts: number[] = [];
  let blocksDone = 0;
  let blocksTotal = 0;
  for (const [item, ts] of byItem) {
    const tiff = await fromUrl(`${item.assets.image.href}?${token}`, { allowFullFile: false });
    const img = await tiff.getImage();
    const [ox, oy] = img.getOrigin();
    const [res] = img.getResolution();
    const epsg = Number(img.getGeoKeys()?.ProjectedCSTypeGeoKey);
    const zone = epsg - 26900;
    if (zone < 1 || zone > 60) throw new Error(`NAIP ${item.id}: unexpected CRS EPSG:${epsg}`);
    const blocks = new Map<string, { t: Target; ring: [number, number][] }[]>();
    for (const t of ts) {
      const ring = t.ring.map(([lon, lat]) => utm(lon, lat, zone));
      const [cx, cy] = ringCentroid(ring);
      const key = `${Math.floor(cx / BLOCK)}-${Math.floor(cy / BLOCK)}`;
      const b = blocks.get(key);
      if (b) b.push({ t, ring });
      else blocks.set(key, [{ t, ring }]);
    }
    blocksTotal += blocks.size;
    const work = [...blocks.entries()];
    const one = async ([bk, fs]: (typeof work)[number]) => {
      const file = new URL(`naip/${item.id}-${bk}.json`, DIR);
      const cached = await readJson<{ shift: [number, number]; colours: Record<string, [number, number, number] | null> }>(file);
      if (cached && fs.every(({ t }) => t.key in cached.colours)) {
        for (const { t } of fs) colours.set(t.key, cached.colours[t.key]);
        blocksDone++;
        return;
      }
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const { ring } of fs) for (const [x, y] of ring) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
      const pad = (SHIFT + 2) * res;
      const c0 = Math.max(0, Math.floor((minX - pad - ox) / res));
      const r0 = Math.max(0, Math.floor((oy - maxY - pad) / res));
      const c1 = Math.min(img.getWidth(), Math.ceil((maxX + pad - ox) / res));
      const r1 = Math.min(img.getHeight(), Math.ceil((oy - minY + pad) / res));
      if (c1 - c0 < 2 * SHIFT + 3 || r1 - r0 < 2 * SHIFT + 3) return;
      const bands = await readBands(img, [c0, r0, c1, r1]);
      const w = c1 - c0;
      const h = r1 - r0;
      const wox = ox + c0 * res;
      const woy = oy - r0 * res;
      // Footprints well inside the window (any shift stays in it).
      const inner = fs.map(({ ring }) => interiorPixels(ring, wox, woy, res, w, h).filter((p) => {
        const r = Math.floor(p / w);
        const c = p % w;
        return r >= SHIFT && r < h - SHIFT && c >= SHIFT && c < w - SHIFT;
      }));
      // Lean search on house-sized roofs the lidar saw, with a small pull toward no shift.
      const probes = fs.map((f, k) => ({ f, px: inner[k] })).filter(({ f, px }) => {
        const m = heights.get(f.t.key);
        return px.length >= 30 && f.t.area < 600 && (!m || m.trees < 0.3);
      }).map(({ px }) => px);
      let best: [number, number] = [0, 0];
      if (probes.length >= 5) {
        let bestScore = Infinity;
        for (let dy = -SHIFT; dy <= SHIFT; dy++) {
          for (let dx = -SHIFT; dx <= SHIFT; dx++) {
            const s = shiftScore(probes, bands, dy * w + dx) * (1 + 0.02 * Math.hypot(dx, dy));
            if (s < bestScore) { bestScore = s; best = [dx, dy]; }
          }
        }
      }
      shifts.push(Math.hypot(...best) * res);
      const out: Record<string, [number, number, number] | null> = {};
      fs.forEach(({ t }, k) => {
        const c = inner[k].length ? roofColour(inner[k], bands, best[1] * w + best[0]) : null;
        out[t.key] = c;
        colours.set(t.key, c);
      });
      await writeJson(file, { shift: best, colours: out });
      blocksDone++;
      if (blocksDone % 50 === 0) console.log(`  naip: ${blocksDone}/${blocksTotal}+ blocks`);
    };
    const queue = work.slice();
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (queue.length) await one(queue.shift()!);
    }));
  }
  if (shifts.length) {
    shifts.sort((a, b) => a - b);
    console.log(`  naip: roof lean per block median ${shifts[Math.floor(shifts.length / 2)].toFixed(1)} m, p90 ${shifts[Math.floor(shifts.length * 0.9)].toFixed(1)} m (${shifts.length} blocks searched)`);
  }
  return colours;
}

// ---------- King County Assessor ----------
const ASSESSOR = 'https://aqua.kingcounty.gov/extranet/assessor/';
const WORDS: Record<string, string> = {
  AVENUE: 'AVE', STREET: 'ST', DRIVE: 'DR', PLACE: 'PL', BOULEVARD: 'BLVD', COURT: 'CT', LANE: 'LN', TERRACE: 'TER', ROAD: 'RD',
  PARKWAY: 'PKWY', NORTH: 'N', SOUTH: 'S', EAST: 'E', WEST: 'W', NORTHEAST: 'NE', NORTHWEST: 'NW', SOUTHEAST: 'SE', SOUTHWEST: 'SW',
  JUNIOR: 'JR', CIRCLE: 'CIR', HIGHWAY: 'HWY', LOOP: 'LOOP', KEY: 'KEY',
};
const address = (num: string, street: string) =>
  `${num} ${street}`.toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).map((t) => WORDS[t] ?? t).join(' ');

interface Assessed { zip: string; year: number; storeys: number; brick: number; use: BuildingUse; cls: number }

async function assessorTable(zip: string, csv: string): Promise<string> {
  const dir = new URL('kca/', DIR);
  const file = new URL(csv, dir);
  if (!existsSync(file)) {
    await mkdir(dir, { recursive: true });
    const res = await fetch(`${ASSESSOR}${encodeURIComponent(zip)}`);
    if (!res.ok) throw new Error(`assessor ${zip}: HTTP ${res.status}`);
    const z = new URL(zip.replace(/ /g, '_'), dir);
    await writeFile(z, Buffer.from(await res.arrayBuffer()));
    execFileSync('unzip', ['-o', '-q', z.pathname, csv, '-d', dir.pathname]);
  }
  return readFile(file, 'latin1');
}

function* csvRows(text: string): Generator<Record<string, string>> {
  const lines = text.split(/\r?\n/);
  const split = (line: string) => [...line.matchAll(/"([^"]*)"|([^,]+)|(?<=,|^)(?=,|$)/g)].map((m) => (m[1] ?? m[2] ?? '').trim());
  const head = split(lines[0]);
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const f = split(lines[i]);
    const row: Record<string, string> = {};
    head.forEach((h, k) => { row[h] = f[k] ?? ''; });
    yield row;
  }
}

async function assessor(list: Target[]): Promise<Map<string, Assessed>> {
  const book = new Map<string, Assessed[]>();
  const put = (row: Record<string, string>, a: Assessed) => {
    const key = address(row.BuildingNumber, [row.DirectionPrefix, row.StreetName, row.StreetType, row.DirectionSuffix].join(' '));
    const l = book.get(key);
    if (l) l.push(a);
    else book.set(key, [a]);
  };
  for (const row of csvRows(await assessorTable('Residential Building.zip', 'EXTR_ResBldg.csv'))) {
    if (row.BldgNbr !== '1') continue;
    put(row, { zip: row.ZipCode.slice(0, 5), year: Number(row.YrBuilt) || 0, storeys: Number(row.Stories) || 0, brick: Number(row.BrickStone) || 0, use: BuildingUse.Residential, cls: 0 });
  }
  for (const row of csvRows(await assessorTable('Commercial Building.zip', 'EXTR_CommBldg.csv'))) {
    if (row.BldgNbr !== '1') continue;
    put(row, { zip: row.ZipCode.slice(0, 5), year: Number(row.YrBuilt) || 0, storeys: Number(row.NbrStories) || 0, brick: 0, use: BuildingUse.Commercial, cls: Number(row.ConstrClass) || 0 });
  }
  // Condominiums are in neither table: Capitol Hill's and Eastlake's flats and converted
  // apartment blocks are assessed as one complex each, with its year, storeys and class.
  for (const row of csvRows(await assessorTable('Condo Complex and Units.zip', 'EXTR_CondoComplex.csv'))) {
    put(row, { zip: row.ZipCode.slice(0, 5), year: Number(row.YrBuilt) || 0, storeys: Number(row.NbrStories) || 0, brick: 0, use: BuildingUse.Commercial, cls: Number(row.ConstrClass) || 0 });
  }
  // One record per address: the largest footprint carrying it takes it (a garage shares the house's address).
  const owner = new Map<string, Target>();
  for (const t of list) {
    const num = t.tags['addr:housenumber'];
    const street = t.tags['addr:street'];
    if (!num || !street) continue;
    const key = address(num, street);
    const prev = owner.get(key);
    if (!prev || t.area > prev.area) owner.set(key, t);
  }
  const out = new Map<string, Assessed>();
  for (const [key, t] of owner) {
    const hits = book.get(key);
    if (!hits) continue;
    const zips = new Set(hits.map((h) => h.zip));
    const post = t.tags['addr:postcode']?.slice(0, 5);
    // The same address in two towns (Bellevue and Kirkland share street grids) needs the postcode.
    const pick = zips.size === 1 ? hits : hits.filter((h) => h.zip === post);
    if (!pick.length) continue;
    out.set(t.key, pick.find((h) => h.use === BuildingUse.Residential) ?? pick[0]);
  }
  return out;
}

// ---------- all together ----------
export async function fetchBuildings(): Promise<void> {
  const t0 = performance.now();
  const list = await targets();
  const heights = await lidar(list);
  const colours = await naip(list, heights);
  const assessed = await assessor(list);
  const records: BuildingRecord[] = [];
  const count = { lidar: 0, shapes: 0, colour: 0, assessor: 0 };
  for (const t of list) {
    const m = heights.get(t.key) ?? null;
    const c = colours.get(t.key) ?? null;
    const a = assessed.get(t.key);
    if (!m && !c && !a) continue;
    if (m) count.lidar++;
    if (m && m.roof !== RoofKind.Unknown) count.shapes++;
    if (c) count.colour++;
    if (a) count.assessor++;
    records.push({
      lon: t.lon, lat: t.lat,
      ground: m?.ground ?? NaN, top: m?.top ?? NaN, level: m?.level ?? NaN,
      roof: m?.roof ?? RoofKind.Unknown, bearing: m?.bearing ?? 0, pitch: m?.pitch ?? 0, rise: Math.min(25, m?.rise ?? 0), trees: m?.trees ?? 0,
      colour: c, year: a?.year ?? 0, storeys: a?.storeys ?? 0, brick: a?.brick ?? 0, use: a?.use ?? BuildingUse.None, cls: a?.cls ?? 0,
    });
  }
  const sources = [
    'USGS 3DEP lidar (public domain)',
    `USDA NAIP ${NAIP_YEAR} via Microsoft Planetary Computer (public domain)`,
    'King County Assessor building records (King County: free to copy and redistribute, not to sell)',
  ];
  const buf = encodeBuildings(records, sources);
  // A lattice square's go to data/cache/areas/buildings/<id>.bin, pinned with the snapshot.
  const file = BUILD_CELL ? new URL(`buildings/${BUILD_CELL.id}.bin`, AREAS_CACHE) : new URL(BUILDINGS_FILE, CACHE_DIR);
  await mkdir(new URL('.', file), { recursive: true });
  await writeFile(`${file.pathname}.tmp`, buf);
  await rename(`${file.pathname}.tmp`, file);
  const pct = (n: number, of: number) => `${((n / Math.max(1, of)) * 100).toFixed(1)}%`;
  const near = list.filter((t) => t.near).length;
  console.log(
    `${BUILD_CELL ? `${BUILD_CELL.id} ` : ''}${BUILDINGS_FILE}: ${(buf.length / 1e6).toFixed(2)} MB, ${records.length} records in ${((performance.now() - t0) / 60000).toFixed(1)} min; ` +
      `lidar height ${count.lidar} (${pct(count.lidar, list.length)}), roof shape ${count.shapes} (${pct(count.shapes, near)} of near), ` +
      `roof colour ${count.colour} (${pct(count.colour, near)} of near), assessor ${count.assessor} (${pct(count.assessor, list.length)})`,
  );
}
