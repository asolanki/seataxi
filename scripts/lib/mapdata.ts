/**
 * Shared data plumbing for the map pipeline: projection, terrain, OSM parsing
 * and the vertex accumulator every layer feeds.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fromArrayBuffer } from 'geotiff';
import * as THREE from 'three';
import { AREA, BUILD_CELL, CACHE_DIR, REGION_I90 } from '../area.ts';
import { metroDem } from './metrodem.ts';
import { CELL_OSM_FILTER, loadOsmPbf } from './osmpbf.ts';

export const CELL = 2;
export const WATER_DEM = 0.2; // DEM at or below this is Elliott Bay
export const SEABED = -3;
/** Lake Union's surface, meters above NAVD88. The DEM is hydro-flattened at ~5 m there. */
export const LAKE_LEVEL = 6.1;
/** Water polygons whose DEM surface is below this are lake-level, not hilltop ponds. */
export const LAKE_LEVEL_MAX = 12;
/** Upland lakes smaller than this are ponds and fountains: no water sheet of their own. */
const LAKE_MIN_AREA = 100_000;
/**
 * Lake-level and tidal water at least this big (m²) is a lake plane over a dropped bed: the core's,
 * each lattice square's and the highway region's (highways.ts regionLakes) alike, so a plane one of
 * them draws never stands over another's undropped DEM (the Fremont and Montlake Cuts, 84,000 and
 * 37,000 m², read as 1.1 m shallows bank to bank). Smaller is marina basins and ponds.
 */
export const LOWLAND_WATER_MIN_AREA = 30_000;

// ---------- projection: meters, origin pinned, +x east, +z south, +y up ----------
/**
 * The centre of the original city rectangle, frozen. Game positions are hard-coded in these
 * meters throughout the code (district centres, the waterfront, encampments, landmarks, street
 * tests), so growing AREA must never move the projection origin.
 */
export const LAT0 = (47.6248 + 47.6008) / 2;
export const LON0 = (-122.3105 + -122.357) / 2;
export const M_PER_DEG_LAT = 111_200;
export const M_PER_DEG_LON = M_PER_DEG_LAT * Math.cos((LAT0 * Math.PI) / 180);
export const project = (lon: number, lat: number): [number, number] => [(lon - LON0) * M_PER_DEG_LON, (LAT0 - lat) * M_PER_DEG_LAT];
export const unproject = (x: number, z: number): [number, number] => [LON0 + x / M_PER_DEG_LON, LAT0 - z / M_PER_DEG_LAT];
export const WIDTH = (AREA.east - AREA.west) * M_PER_DEG_LON;
export const DEPTH = (AREA.north - AREA.south) * M_PER_DEG_LAT;
// The terrain grid is snapped out to AREA's projected corners on the 2 m lattice, not centred
// on the origin: every old cell centre (even coordinates, old X0 -1742 / Z0 -1334) stays exactly
// where it was, and the grown area is covered without moving the projection.
const [westX, northZ] = project(AREA.west, AREA.north);
const [eastX, southZ] = project(AREA.east, AREA.south);
/**
 * A lattice square's build gives its grid exactly, in game metres (scripts/area.ts CellPlan.grid,
 * with `area` the same rectangle in degrees): rounding the degrees back to metres could land a
 * square's grid one 2 m step off its neighbour's. scripts/lib/lattice.ts cellGrid puts it on the
 * core's 8 m coarse lattice, so a square's tiles crop exactly where the core's do.
 */
const GRID = BUILD_CELL ? [BUILD_CELL.grid.x0, BUILD_CELL.grid.z0, BUILD_CELL.grid.x1, BUILD_CELL.grid.z1] : null;
if (GRID && (GRID.some((n) => !Number.isInteger(n) || n % CELL) || Math.abs(GRID[0] - westX) > CELL || Math.abs(GRID[1] - northZ) > CELL || Math.abs(GRID[2] - eastX) > CELL || Math.abs(GRID[3] - southZ) > CELL)) {
  throw new Error(`${BUILD_CELL!.id}: grid ${GRID.join(',')} is not whole ${CELL} m steps on its area's rectangle`);
}
export const X0 = GRID ? GRID[0] : Math.floor(westX / CELL) * CELL;
export const X1 = GRID ? GRID[2] : Math.ceil(eastX / CELL) * CELL;
export const Z0 = GRID ? GRID[1] : Math.floor(northZ / CELL) * CELL;
export const Z1 = GRID ? GRID[3] : Math.ceil(southZ / CELL) * CELL;
export const COLS = Math.round((X1 - X0) / CELL) + 1;
export const ROWS = Math.round((Z1 - Z0) / CELL) + 1;
/** REGION_I90 in game metres: the region's freeway box inside AREA (area.ts). */
const [i90West, i90North] = project(REGION_I90.west, REGION_I90.north);
const [i90East, i90South] = project(REGION_I90.east, REGION_I90.south);
export const I90_BOX = { x0: i90West, z0: i90North, x1: i90East, z1: i90South };
const MOTORWAY = /^(motorway|motorway_link)$/;
/** Is this way, at this point, the region's I-90 rather than the core's? */
export const regionOwnsI90 = (tags: Tags, x: number, z: number) =>
  MOTORWAY.test(tags.highway ?? '') && x > I90_BOX.x0 && x < I90_BOX.x1 && z > I90_BOX.z0 && z < I90_BOX.z1;

export const smoothstep = (a: number, b: number, x: number) => THREE.MathUtils.smoothstep(x, a, b);

/**
 * An OSM length tag (`width`, `height`) in metres: plain numbers and `m` are metres, and US
 * surveys write feet and inches (`24'0"`, `10 ft`, `6"`), which parseFloat would read as metres.
 * NaN when unreadable.
 */
export function osmLength(value: string | undefined): number {
  if (!value) return NaN;
  const imperial = /^\s*(?:(\d+(?:\.\d+)?)\s*(?:'|ft|feet))?\s*(?:(\d+(?:\.\d+)?)\s*(?:"|in|inches))?\s*$/.exec(value);
  if (imperial && (imperial[1] || imperial[2])) return (Number(imperial[1] ?? 0) + Number(imperial[2] ?? 0) / 12) * 0.3048;
  return parseFloat(value);
}

export function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Stable 0..1 hash of an OSM id, so a building looks the same on every rebuild. */
export const hash01 = (n: number) => {
  let h = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

// ---------- terrain ----------
interface DemTile { west: number; south: number; east: number; north: number; w: number; h: number; data: Float32Array }

/**
 * Read the 2x2 tile grid fetch-data.ts wrote and stitch it into one lon/lat raster. A lattice
 * square's build reads the 2 m metro tiles under data/cache/areas instead, the ones that meet its grid.
 */
async function loadDem(): Promise<(lon: number, lat: number) => number> {
  if (BUILD_CELL) {
    const [west, north] = unproject(X0 - CELL, Z0 - CELL);
    const [east, south] = unproject(X1 + CELL, Z1 + CELL);
    return metroDem(west, south, east, north);
  }
  const { tiles } = JSON.parse(await readFile(new URL('dem.json', CACHE_DIR), 'utf8')) as {
    tiles: { file: string; bbox: [number, number, number, number] }[];
  };
  const decoded: DemTile[] = [];
  for (const t of tiles) {
    const buf = await readFile(new URL(t.file, CACHE_DIR));
    const img = await (await fromArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer)).getImage();
    const [data] = (await img.readRasters()) as unknown as Float32Array[];
    const [west, south, east, north] = img.getBoundingBox();
    decoded.push({ west, south, east, north, w: img.getWidth(), h: img.getHeight(), data });
  }
  const west = Math.min(...decoded.map((d) => d.west));
  const south = Math.min(...decoded.map((d) => d.south));
  const east = Math.max(...decoded.map((d) => d.east));
  const north = Math.max(...decoded.map((d) => d.north));
  const res = (decoded[0].east - decoded[0].west) / decoded[0].w;
  const w = Math.round((east - west) / res);
  const h = Math.round((north - south) / res);
  const grid = new Float32Array(w * h);
  for (const d of decoded) {
    const ox = Math.round((d.west - west) / res);
    const oy = Math.round((north - d.north) / res);
    for (let y = 0; y < d.h; y++) grid.set(d.data.subarray(y * d.w, (y + 1) * d.w), (oy + y) * w + ox);
  }
  // Pixel-is-area: sample centers sit half a pixel in from the edges.
  return (lon: number, lat: number): number => {
    const fx = THREE.MathUtils.clamp(((lon - west) / (east - west)) * w - 0.5, 0, w - 1.001);
    const fy = THREE.MathUtils.clamp(((north - lat) / (north - south)) * h - 0.5, 0, h - 1.001);
    const x = Math.floor(fx);
    const y = Math.floor(fy);
    const tx = fx - x;
    const ty = fy - y;
    const i = y * w + x;
    return (grid[i] * (1 - tx) + grid[i + 1] * tx) * (1 - ty) + (grid[i + w] * (1 - tx) + grid[i + w + 1] * tx) * ty;
  };
}

/** The unblurred 3DEP surface in game metres (+x east, +z south): ground truth for audits. */
export async function rawDem(): Promise<(x: number, z: number) => number> {
  const dem = await loadDem();
  return (x, z) => dem(LON0 + x / M_PER_DEG_LON, LAT0 - z / M_PER_DEG_LAT);
}

export async function buildTerrain(): Promise<Float32Array> {
  const dem = await loadDem();
  const raw = new Float32Array(ROWS * COLS);
  for (let r = 0; r < ROWS; r++) {
    const lat = LAT0 - (Z0 + r * CELL) / M_PER_DEG_LAT;
    for (let c = 0; c < COLS; c++) {
      const lon = LON0 + (X0 + c * CELL) / M_PER_DEG_LON;
      raw[r * COLS + c] = dem(lon, lat);
    }
  }
  // 3x3 binomial blur knocks lidar noise (curbs, hedges, parked cars) off the drivable surface.
  const out = new Float32Array(raw.length);
  const k = [1, 2, 1];
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      let sum = 0;
      let wsum = 0;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const rr = r + dr;
          const cc = c + dc;
          if (rr < 0 || rr >= ROWS || cc < 0 || cc >= COLS) continue;
          const wgt = k[dr + 1] * k[dc + 1];
          sum += raw[rr * COLS + cc] * wgt;
          wsum += wgt;
        }
      }
      out[r * COLS + c] = raw[r * COLS + c] <= WATER_DEM ? SEABED : sum / wsum;
    }
  }
  return out;
}

export function sampleGrid(grid: Float32Array, x: number, z: number): number {
  const fx = THREE.MathUtils.clamp((x - X0) / CELL, 0, COLS - 1.001);
  const fz = THREE.MathUtils.clamp((z - Z0) / CELL, 0, ROWS - 1.001);
  const c = Math.floor(fx);
  const r = Math.floor(fz);
  const tx = fx - c;
  const tz = fz - r;
  const i = r * COLS + c;
  return (grid[i] * (1 - tx) + grid[i + 1] * tx) * (1 - tz) + (grid[i + COLS] * (1 - tx) + grid[i + COLS + 1] * tx) * tz;
}

// ---------- OSM ----------
export type Tags = Record<string, string>;
export interface OsmWay { id: number; nodes: number[]; tags: Tags }
export interface OsmRelation { id: number; members: { type: string; ref: number; role: string }[]; tags: Tags }
export type Ring = [number, number][];

type OsmElement =
  | { type: 'node'; id: number; lat: number; lon: number; tags?: Tags }
  | { type: 'way'; id: number; nodes: number[]; tags?: Tags }
  | { type: 'relation'; id: number; members: OsmRelation['members']; tags?: Tags };

export interface OsmData {
  nodes: Map<number, [number, number]>;
  nodeTags: Map<number, Tags>;
  nodeLatLon: Map<number, [number, number]>;
  ways: OsmWay[];
  relations: OsmRelation[];
}

/** The park details fetch-data.ts writes to the repo (picnic tables, playground equipment, tree rows). */
const PARK_DETAILS = new URL('../data/osm-parks.json', import.meta.url);

export async function loadOsm(): Promise<OsmData> {
  // A lattice square's build reads its own `osmium extract` of the metro PBF (scripts/build-map.ts):
  // the same classes as the two Overpass queries below, park details included.
  if (BUILD_CELL) return loadOsmPbf(BUILD_CELL.osm, CELL_OSM_FILTER);
  // Our own Overpass download (fetch-data.ts); its shape is fixed by the query, so no runtime schema.
  const osm = JSON.parse(await readFile(new URL('osm.json', CACHE_DIR), 'utf8')) as { elements: OsmElement[] };
  // The park details come after the core download, so a way both files carry keeps its tagged copy.
  if (existsSync(PARK_DETAILS)) {
    // Our own fetch (fetch-data.ts parkDetailQuery); its shape is fixed by the query.
    const details = JSON.parse(await readFile(PARK_DETAILS, 'utf8')) as { elements: OsmElement[] };
    osm.elements.push(...details.elements);
  }
  const nodes = new Map<number, [number, number]>();
  const nodeTags = new Map<number, Tags>();
  const nodeLatLon = new Map<number, [number, number]>();
  const ways = new Map<number, OsmWay>();
  const relations: OsmRelation[] = [];
  for (const e of osm.elements) {
    if (e.type === 'node') {
      nodes.set(e.id, project(e.lon, e.lat));
      nodeLatLon.set(e.id, [e.lon, e.lat]);
      if (e.tags && Object.keys(e.tags).length) nodeTags.set(e.id, e.tags);
    } else if (e.type === 'way') {
      const prev = ways.get(e.id);
      // Ways appear twice (tagged body, then bare skeleton); keep the tagged copy.
      if (!prev || (e.tags && Object.keys(prev.tags).length === 0)) ways.set(e.id, { id: e.id, nodes: e.nodes, tags: e.tags ?? {} });
    } else if (e.type === 'relation' && e.tags) relations.push({ id: e.id, members: e.members, tags: e.tags });
  }
  return { nodes, nodeTags, nodeLatLon, ways: [...ways.values()], relations };
}

export function wayRing(way: OsmWay, nodes: Map<number, [number, number]>): Ring | null {
  if (way.nodes.length < 4 || way.nodes[0] !== way.nodes[way.nodes.length - 1]) return null;
  const pts = way.nodes.map((id) => nodes.get(id)).filter((p): p is [number, number] => !!p);
  return pts.length >= 4 ? pts.slice(0, -1) : null;
}

/** Stitch a multipolygon relation's member ways into closed rings. */
export function relationRings(rel: OsmRelation, ways: Map<number, OsmWay>, nodes: Map<number, [number, number]>, role: string): Ring[] {
  const segments = rel.members
    .filter((m) => m.type === 'way' && (m.role === role || (role === 'outer' && m.role === '')))
    .map((m) => ways.get(m.ref)?.nodes.slice())
    .filter((n): n is number[] => !!n && n.length > 1);
  const rings: Ring[] = [];
  while (segments.length) {
    let ring = segments.shift()!;
    let grew = true;
    while (ring[0] !== ring[ring.length - 1] && grew) {
      grew = false;
      for (let i = 0; i < segments.length; i++) {
        const s = segments[i];
        const end = ring[ring.length - 1];
        if (s[0] === end) ring = ring.concat(s.slice(1));
        else if (s[s.length - 1] === end) ring = ring.concat(s.slice(0, -1).reverse());
        else continue;
        segments.splice(i, 1);
        grew = true;
        break;
      }
    }
    if (ring[0] !== ring[ring.length - 1]) continue;
    const pts = ring.slice(0, -1).map((id) => nodes.get(id)).filter((p): p is [number, number] => !!p);
    if (pts.length >= 3) rings.push(pts);
  }
  return rings;
}

export function signedArea(ring: Ring): number {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, z1] = ring[i];
    const [x2, z2] = ring[(i + 1) % ring.length];
    a += x1 * z2 - x2 * z1;
  }
  return a / 2;
}

export function pointInRing(x: number, z: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i];
    const [xj, zj] = ring[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

export function ringBounds(ring: Ring) {
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (const [x, z] of ring) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
  }
  return { minX, minZ, maxX, maxZ };
}

/** Every closed OSM water polygon in the core download. */
export function waterRings(osm: OsmData): Ring[] {
  const byId = new Map(osm.ways.map((w) => [w.id, w]));
  const rings: Ring[] = [];
  for (const way of osm.ways) {
    if (way.tags.natural !== 'water') continue;
    const ring = wayRing(way, osm.nodes);
    if (ring) rings.push(ring);
  }
  for (const rel of osm.relations) {
    if (rel.tags.natural === 'water') rings.push(...relationRings(rel, byId, osm.nodes, 'outer'));
  }
  return rings;
}

/**
 * Water polygons whose DEM surface stands above Elliott Bay's 0 m, by the water they hold. The DEM
 * is hydro-flattened at ~5 m over Lake Union and the Ship Canal (`lakes`: the runtime raises a
 * lake surface at LAKE_LEVEL over them) and at ~1.6 m over the tidal Duwamish (`tidal`: the sea's
 * water, dropped to the bed so the bay's surface shows, not a lake standing 6 m over its own
 * mouth), while hilltop ponds are much higher. The mean terrain height around the shoreline
 * separates lowland water from the ponds; the river's banks stand at lake-level heights too, so
 * the water inside tells the lake from the tide: nearer the lake surface than the sea's.
 */
export function waterLevelRings(osm: OsmData, terrain: Float32Array): { lakes: Ring[]; tidal: Ring[] } {
  const lakes: Ring[] = [];
  const tidal: Ring[] = [];
  for (const ring of waterRings(osm)) {
    if (Math.abs(signedArea(ring)) < LOWLAND_WATER_MIN_AREA) continue;
    // Sample the ring outline rather than its interior: a lake's DEM surface is flat, so its
    // shoreline is as representative as its middle and line tests are enormously cheaper. Only
    // vertices inside the grid count; a lake that continues past the map edge (Lake Union does)
    // would otherwise sample clamped border land and look like a hilltop pond. Up to 64 of them,
    // spread over the grid's own stretch of shore: spread over the whole ring, a lattice square
    // holding a few hundred metres of Lake Washington's 80 km outline drew no sample at all and
    // left the lake out (the East Channel south of I-90 stood as dry ground under the water).
    const shore = ring.filter(([x, z]) => x >= X0 && x <= X1 && z >= Z0 && z <= Z1);
    const stride = Math.max(1, Math.floor(shore.length / 64));
    let sum = 0;
    let n = 0;
    for (let i = 0; i < shore.length; i += stride) {
      sum += sampleGrid(terrain, shore[i][0], shore[i][1]);
      n++;
    }
    const mean = sum / n;
    if (!(mean > WATER_DEM + 1 && mean < LAKE_LEVEL_MAX)) continue;
    const inside = ringMask([ring]);
    const surface: number[] = [];
    for (let k = 0; k < inside.length; k++) if (inside[k]) surface.push(terrain[k]);
    surface.sort((a, b) => a - b);
    if (!surface.length || surface[surface.length >> 1] > (WATER_DEM + LAKE_LEVEL) / 2) lakes.push(ring);
    else tidal.push(ring);
  }
  return { lakes, tidal };
}

/**
 * The inner rings of the core's water relations: islands, islets and the Arboretum's marsh inside
 * Lake Washington, marinas inside Portage Bay. `waterRings` keeps only outer rings for the water
 * surface, which is a flat plane the terrain pokes through; the terrain must not be dropped to the
 * lake bed inside these rings, or Foster Island and the marsh would drown outright.
 */
export function waterHoles(osm: OsmData): Ring[] {
  const byId = new Map(osm.ways.map((w) => [w.id, w]));
  const holes: Ring[] = [];
  for (const rel of osm.relations) {
    if (rel.tags.natural === 'water') holes.push(...relationRings(rel, byId, osm.nodes, 'inner'));
  }
  return holes;
}

/** Terrain under an upland lake sits this far (m) below its surface, so the water sheet never fights the flat DEM. */
export const UPLAND_LAKE_DEPTH = 2.5;
/** A hydro-flattened surface: the DEM inside the shoreline spans less than this (m), 5th to 95th percentile. */
const FLAT_SPREAD = 0.5;

export interface UplandLake {
  name: string;
  /** The OSM way of a lake mapped as one closed way (build-map.ts keeps it out of the pools); null for a relation. */
  way: number | null;
  ring: Ring;
  /** Islands: the relation's inner rings that lie inside this outer ring. */
  holes: Ring[];
  /** The water surface (m): the flattened DEM inside the shoreline. */
  level: number;
  /** Terrain cells (grid indices) under the water, islands excluded. */
  cells: Int32Array;
}

/**
 * Lakes above lake level (Green Lake): natural=water polygons of at least LAKE_MIN_AREA whose DEM
 * is hydro-flattened at a surface above LAKE_LEVEL_MAX. The runtime's lake plane is at LAKE_LEVEL,
 * so each gets its own water sheet at its own level (build-map.ts). The level is the median of the
 * flat DEM over this build's cells inside the shoreline, so every lattice square that sees part of a
 * lake reads the same surface.
 */
export function uplandLakes(osm: OsmData, terrain: Float32Array): UplandLake[] {
  const byId = new Map(osm.ways.map((w) => [w.id, w]));
  const candidates: { name: string; way: number | null; ring: Ring; holes: Ring[] }[] = [];
  for (const way of osm.ways) {
    if (way.tags.natural !== 'water') continue;
    const ring = wayRing(way, osm.nodes);
    if (ring) candidates.push({ name: way.tags.name ?? '', way: way.id, ring, holes: [] });
  }
  for (const rel of osm.relations) {
    if (rel.tags.natural !== 'water') continue;
    const inner = relationRings(rel, byId, osm.nodes, 'inner');
    for (const ring of relationRings(rel, byId, osm.nodes, 'outer')) {
      candidates.push({ name: rel.tags.name ?? '', way: null, ring, holes: inner.filter((h) => pointInRing(h[0][0], h[0][1], ring)) });
    }
  }
  const lakes: UplandLake[] = [];
  for (const lake of candidates) {
    if (Math.abs(signedArea(lake.ring)) < LAKE_MIN_AREA) continue;
    // The shoreline first, as waterLevelRings tests it: lake-level water and the sea stop here.
    let shore = 0;
    let n = 0;
    for (const [x, z] of lake.ring) {
      if (x < X0 || x > X1 || z < Z0 || z > Z1) continue;
      shore += sampleGrid(terrain, x, z);
      n++;
    }
    if (!n || shore / n < LAKE_LEVEL_MAX) continue;
    const water = ringMask([lake.ring]);
    const islands = lake.holes.length ? ringMask(lake.holes) : null;
    const cells: number[] = [];
    for (let k = 0; k < water.length; k++) if (water[k] && !islands?.[k]) cells.push(k);
    if (!cells.length) continue;
    const heights = Float32Array.from(cells, (k) => terrain[k]).sort();
    const at = (q: number) => heights[Math.min(heights.length - 1, Math.floor(q * heights.length))];
    if (at(0.95) - at(0.05) > FLAT_SPREAD) continue;
    lakes.push({ ...lake, level: at(0.5), cells: Int32Array.from(cells) });
  }
  return lakes;
}

/** 0/1 raster of the terrain cells whose centre lies inside any of the rings. */
export function ringMask(rings: Ring[]): Uint8Array {
  const mask = new Uint8Array(ROWS * COLS);
  const xs: number[] = [];
  for (const ring of rings) {
    const b = ringBounds(ring);
    const r0 = Math.max(0, Math.ceil((b.minZ - Z0) / CELL));
    const r1 = Math.min(ROWS - 1, Math.floor((b.maxZ - Z0) / CELL));
    // Even-odd scanline fill: one intersection sweep per row, not one ring test per cell.
    for (let r = r0; r <= r1; r++) {
      const z = Z0 + r * CELL;
      xs.length = 0;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, zi] = ring[i];
        const [xj, zj] = ring[j];
        if (zi > z !== zj > z) xs.push(xi + ((z - zi) / (zj - zi)) * (xj - xi));
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const c0 = Math.max(0, Math.ceil((xs[k] - X0) / CELL));
        const c1 = Math.min(COLS - 1, Math.floor((xs[k + 1] - X0) / CELL));
        for (let c = c0; c <= c1; c++) mask[r * COLS + c] = 1;
      }
    }
  }
  return mask;
}

// ---------- vertex accumulator ----------
/**
 * One indexed triangle soup. `attr` carries per-vertex facade data used by the
 * window shader: (u meters along the wall, v meters above base, seed, kind).
 */
export class MeshData {
  readonly pos: number[] = [];
  readonly col: number[] = [];
  readonly attr: number[] = [];
  readonly idx: number[] = [];
  /** [first index, index count] pairs: triangles drawn but left out of the collision mesh. */
  readonly visualRuns: number[] = [];

  constructor(private readonly kind: 'flat' | 'building' = 'flat') {}

  vert(x: number, y: number, z: number, c: THREE.Color, u = 0, v = 0, seed = 0, kind = 0): number {
    this.pos.push(x, y, z);
    this.col.push(Math.round(c.r * 255), Math.round(c.g * 255), Math.round(c.b * 255));
    this.attr.push(u, v, seed, kind);
    return this.pos.length / 3 - 1;
  }

  tri(a: number, b: number, c: number) {
    this.idx.push(a, b, c);
  }

  quad(a: number, b: number, c: number, d: number) {
    this.idx.push(a, b, c, a, c, d);
  }

  /** Draw detail the taxi never meets (awnings, rooftop kit, parapets, signs): no collider. */
  visualOnly(draw: () => void) {
    const start = this.idx.length;
    draw();
    if (this.idx.length > start) this.visualRuns.push(start, this.idx.length - start);
  }

  /** [first index, index count] runs of the triangles that collide: everything but visualRuns. */
  collisionRuns(): [number, number][] {
    const runs: [number, number][] = [];
    let at = 0;
    for (let i = 0; i < this.visualRuns.length; i += 2) {
      if (this.visualRuns[i] > at) runs.push([at, this.visualRuns[i] - at]);
      at = this.visualRuns[i] + this.visualRuns[i + 1];
    }
    if (this.idx.length > at) runs.push([at, this.idx.length - at]);
    return runs;
  }

  /** Append any three.js geometry, transformed, in one flat color. */
  append(geo: THREE.BufferGeometry, matrix: THREE.Matrix4, color: THREE.Color) {
    const p = geo.attributes.position as THREE.BufferAttribute;
    const base = this.pos.length / 3;
    const v = new THREE.Vector3();
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i).applyMatrix4(matrix);
      this.vert(v.x, v.y, v.z, color);
    }
    if (geo.index) {
      const ix = geo.index.array;
      for (let i = 0; i < ix.length; i++) this.idx.push(base + ix[i]);
    } else {
      for (let i = 0; i < p.count; i++) this.idx.push(base + i);
    }
  }

  /** A copy of vertex `v` (position, colour, facade data), for a triangle that must not share it. */
  copyVert(v: number): number {
    this.pos.push(this.pos[v * 3], this.pos[v * 3 + 1], this.pos[v * 3 + 2]);
    this.col.push(this.col[v * 3], this.col[v * 3 + 1], this.col[v * 3 + 2]);
    this.attr.push(this.attr[v * 4], this.attr[v * 4 + 1], this.attr[v * 4 + 2], this.attr[v * 4 + 3]);
    return this.pos.length / 3 - 1;
  }

  get empty() {
    return this.idx.length === 0;
  }

  get kindTag() {
    return this.kind;
  }
}
