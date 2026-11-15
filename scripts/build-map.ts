/**
 * Turns data/cache/{osm.json,dem.tif} into the game's map: public/map/map.json + map.bin.
 *
 * Coordinates: meters, origin at the AREA center, +x east, +z south, +y up (NAVD88 elevation).
 *  - terrain: 2 m height grid from 3DEP, lightly blurred, with streets carved smooth.
 *  - roads:   ribbons for drivable OSM ways; bridges become decks interpolated between ground ends.
 *  - buildings: OSM footprints/parts extruded to tagged or estimated heights.
 *  - signs:   a Seattle street-sign post at each corner where two named streets meet.
 * Run: pnpm map:build (after pnpm map:fetch)
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fromArrayBuffer } from 'geotiff';
import * as THREE from 'three';
import { AREA, CACHE_DIR, OUT_DIR } from './area.ts';

const CELL = 2;
const WATER_DEM = 0.2; // DEM at or below this is Elliott Bay
const SEABED = -3;
const ROAD_LIFT = 0.08; // ribbon height above the carved terrain
const SHOULDER = 4; // meters over which carved roads blend back into natural ground
const PROFILE_STEP = 2;
const PROFILE_SMOOTH = 6; // samples on each side averaged along a road's length
const LEVEL_HEIGHT = 3.4;

// ---------- projection ----------
const LAT0 = (AREA.north + AREA.south) / 2;
const LON0 = (AREA.east + AREA.west) / 2;
const M_PER_DEG_LAT = 111_200;
const M_PER_DEG_LON = M_PER_DEG_LAT * Math.cos((LAT0 * Math.PI) / 180);
const project = (lon: number, lat: number): [number, number] => [(lon - LON0) * M_PER_DEG_LON, (LAT0 - lat) * M_PER_DEG_LAT];
const WIDTH = (AREA.east - AREA.west) * M_PER_DEG_LON;
const DEPTH = (AREA.north - AREA.south) * M_PER_DEG_LAT;
const COLS = Math.floor(WIDTH / CELL) + 1;
const ROWS = Math.floor(DEPTH / CELL) + 1;
const X0 = -((COLS - 1) * CELL) / 2;
const Z0 = -((ROWS - 1) * CELL) / 2;

// ---------- DEM ----------
async function loadDem() {
  const buf = await readFile(new URL('dem.tif', CACHE_DIR));
  const tif = await fromArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
  const img = await tif.getImage();
  const [data] = (await img.readRasters()) as unknown as Float32Array[];
  const w = img.getWidth();
  const h = img.getHeight();
  const [west, south, east, north] = img.getBoundingBox();
  // Pixel-is-area: sample centers sit half a pixel in from the edges.
  return (lon: number, lat: number): number => {
    const fx = THREE.MathUtils.clamp(((lon - west) / (east - west)) * w - 0.5, 0, w - 1.001);
    const fy = THREE.MathUtils.clamp(((north - lat) / (north - south)) * h - 0.5, 0, h - 1.001);
    const x = Math.floor(fx);
    const y = Math.floor(fy);
    const tx = fx - x;
    const ty = fy - y;
    const i = y * w + x;
    return (data[i] * (1 - tx) + data[i + 1] * tx) * (1 - ty) + (data[i + w] * (1 - tx) + data[i + w + 1] * tx) * ty;
  };
}

function buildTerrain(dem: (lon: number, lat: number) => number): Float32Array {
  const raw = new Float32Array(ROWS * COLS);
  for (let r = 0; r < ROWS; r++) {
    const lat = LAT0 - (Z0 + r * CELL) / M_PER_DEG_LAT;
    for (let c = 0; c < COLS; c++) {
      const lon = LON0 + (X0 + c * CELL) / M_PER_DEG_LON;
      raw[r * COLS + c] = dem(lon, lat);
    }
  }
  // 3x3 binomial blur knocks lidar noise (curbs, hedges) off the drivable surface.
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
      const v = sum / wsum;
      out[r * COLS + c] = raw[r * COLS + c] <= WATER_DEM ? SEABED : v;
    }
  }
  return out;
}

function sampleGrid(grid: Float32Array, x: number, z: number): number {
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
type Tags = Record<string, string>;
interface OsmWay { id: number; nodes: number[]; tags: Tags }
interface OsmRelation { id: number; members: { type: string; ref: number; role: string }[]; tags: Tags }
type Ring = [number, number][];

type OsmElement =
  | { type: 'node'; id: number; lat: number; lon: number }
  | { type: 'way'; id: number; nodes: number[]; tags?: Tags }
  | { type: 'relation'; id: number; members: OsmRelation['members']; tags?: Tags };

async function loadOsm() {
  // Our own Overpass download (fetch-data.ts); its shape is fixed by the query, so no runtime schema.
  const osm = JSON.parse(await readFile(new URL('osm.json', CACHE_DIR), 'utf8')) as { elements: OsmElement[] };
  const nodes = new Map<number, [number, number]>();
  const ways = new Map<number, OsmWay>();
  const relations: OsmRelation[] = [];
  for (const e of osm.elements) {
    if (e.type === 'node') nodes.set(e.id, project(e.lon, e.lat));
    else if (e.type === 'way') {
      const prev = ways.get(e.id);
      // Ways appear twice (tagged body, then bare skeleton); keep the tagged copy.
      if (!prev || (e.tags && Object.keys(prev.tags).length === 0)) ways.set(e.id, { id: e.id, nodes: e.nodes, tags: e.tags ?? {} });
    } else if (e.type === 'relation' && e.tags) relations.push({ id: e.id, members: e.members, tags: e.tags });
  }
  return { nodes, ways: [...ways.values()], relations };
}

function wayRing(way: OsmWay, nodes: Map<number, [number, number]>): Ring | null {
  const pts = way.nodes.map((id) => nodes.get(id)).filter((p): p is [number, number] => !!p);
  if (pts.length < 4 || way.nodes[0] !== way.nodes[way.nodes.length - 1]) return null;
  return pts.slice(0, -1);
}

/** Stitch a multipolygon relation's outer member ways into closed rings. */
function relationRings(rel: OsmRelation, ways: Map<number, OsmWay>, nodes: Map<number, [number, number]>, role: string): Ring[] {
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

const signedArea = (ring: Ring) => {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, z1] = ring[i];
    const [x2, z2] = ring[(i + 1) % ring.length];
    a += x1 * z2 - x2 * z1;
  }
  return a / 2;
};

function pointInRing(x: number, z: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i];
    const [xj, zj] = ring[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

function ringBounds(ring: Ring) {
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (const [x, z] of ring) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
  }
  return { minX, minZ, maxX, maxZ };
}

// ---------- geometry accumulation ----------
class MeshData {
  readonly pos: number[] = [];
  readonly col: number[] = [];
  readonly idx: number[] = [];
  vert(x: number, y: number, z: number, c: THREE.Color): number {
    this.pos.push(x, y, z);
    this.col.push(Math.round(c.r * 255), Math.round(c.g * 255), Math.round(c.b * 255));
    return this.pos.length / 3 - 1;
  }
  tri(a: number, b: number, c: number) {
    this.idx.push(a, b, c);
  }
}

// ---------- roads ----------
/** Curb-to-curb defaults (m) when OSM has no lanes/width; downtown Seattle streets run ~14–16 m. */
const ROAD_WIDTH: Record<string, number> = {
  motorway: 11, trunk: 11, primary: 16, secondary: 14, tertiary: 12, unclassified: 10, residential: 10,
  living_street: 8, pedestrian: 8, service: 5,
  motorway_link: 6, trunk_link: 6, primary_link: 6, secondary_link: 6, tertiary_link: 6,
};
const ROAD_RANK: Record<string, number> = { motorway: 6, trunk: 5, primary: 4, secondary: 3, tertiary: 2, residential: 1, unclassified: 1 };
const SKIP_SERVICE: Record<string, true> = { driveway: true, parking_aisle: true, 'drive-through': true };

interface Road {
  way: OsmWay;
  width: number;
  bridge: boolean;
  /** Resampled centerline, PROFILE_STEP apart. */
  pts: [number, number][];
  heights: number[];
}

/** City streets usually carry a parking lane on each side that OSM `lanes` doesn't count. */
const CURBSIDE: Record<string, number> = { primary: 4.8, secondary: 4.8, tertiary: 4.8, unclassified: 4.8, residential: 4.8, living_street: 2.4 };

function roadWidth(tags: Tags): number {
  const tagged = parseFloat(tags.width ?? '');
  if (Number.isFinite(tagged)) return THREE.MathUtils.clamp(tagged, 3.5, 24);
  const lanes = parseInt(tags.lanes ?? '', 10);
  if (Number.isFinite(lanes)) return THREE.MathUtils.clamp(lanes * 3.3 + (CURBSIDE[tags.highway] ?? 1), 4, 24);
  return ROAD_WIDTH[tags.highway];
}

function isDrivable(tags: Tags): boolean {
  if (!(tags.highway in ROAD_WIDTH)) return false;
  if (tags.tunnel && tags.tunnel !== 'no') return false;
  if (tags.area === 'yes') return false;
  if (tags.highway === 'service' && SKIP_SERVICE[tags.service]) return false;
  return true;
}

function resample(pts: [number, number][]): [number, number][] {
  const out: [number, number][] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const [ax, az] = pts[i - 1];
    const [bx, bz] = pts[i];
    const len = Math.hypot(bx - ax, bz - az);
    const n = Math.max(1, Math.ceil(len / PROFILE_STEP));
    for (let k = 1; k <= n; k++) out.push([ax + ((bx - ax) * k) / n, az + ((bz - az) * k) / n]);
  }
  return out;
}

function buildRoads(ways: OsmWay[], nodes: Map<number, [number, number]>, terrain: Float32Array): Road[] {
  const roads: Road[] = [];
  const bridgeWays: Road[] = [];
  const groundNodeHeight = new Map<number, number>();

  for (const way of ways) {
    if (!isDrivable(way.tags)) continue;
    const raw = way.nodes.map((id) => nodes.get(id)).filter((p): p is [number, number] => !!p);
    if (raw.length < 2) continue;
    const bridge = !!way.tags.bridge && way.tags.bridge !== 'no';
    const pts = resample(raw);
    const road: Road = { way, width: roadWidth(way.tags), bridge, pts, heights: [] };
    if (bridge) {
      bridgeWays.push(road);
    } else {
      const natural = pts.map(([x, z]) => sampleGrid(terrain, x, z));
      road.heights = natural.map((_, i) => {
        let sum = 0;
        let n = 0;
        for (let k = Math.max(0, i - PROFILE_SMOOTH); k <= Math.min(natural.length - 1, i + PROFILE_SMOOTH); k++) {
          sum += natural[k];
          n++;
        }
        return sum / n;
      });
      groundNodeHeight.set(way.nodes[0], road.heights[0]);
      groundNodeHeight.set(way.nodes[way.nodes.length - 1], road.heights[road.heights.length - 1]);
    }
    roads.push(road);
  }

  // Bridge ends that touch ground roads are fixed; ends that only touch other bridges are
  // relaxed toward the average of their bridge neighbours (a discrete Laplace solve).
  const endHeight = new Map<number, number>();
  const neighbours = new Map<number, number[]>();
  for (const b of bridgeWays) {
    const a = b.way.nodes[0];
    const z = b.way.nodes[b.way.nodes.length - 1];
    for (const [n, other] of [[a, z], [z, a]]) {
      if (!neighbours.has(n)) neighbours.set(n, []);
      neighbours.get(n)!.push(other);
      if (!endHeight.has(n)) {
        const p = nodes.get(n)!;
        endHeight.set(n, groundNodeHeight.get(n) ?? sampleGrid(terrain, p[0], p[1]));
      }
    }
  }
  for (let iter = 0; iter < 200; iter++) {
    for (const [n, nbrs] of neighbours) {
      if (groundNodeHeight.has(n)) continue;
      endHeight.set(n, nbrs.reduce((s, m) => s + endHeight.get(m)!, 0) / nbrs.length);
    }
  }
  for (const b of bridgeWays) {
    const h0 = endHeight.get(b.way.nodes[0])!;
    const h1 = endHeight.get(b.way.nodes[b.way.nodes.length - 1])!;
    b.heights = b.pts.map((_, i) => THREE.MathUtils.lerp(h0, h1, i / (b.pts.length - 1)));
  }
  return roads;
}

/** Flatten terrain under each ground road to its smoothed profile, blending out over SHOULDER. */
function carveRoads(terrain: Float32Array, roads: Road[]) {
  const bestInside = new Float32Array(terrain.length).fill(Infinity); // dist - halfWidth of the claiming road
  const target = new Float32Array(terrain.length);
  const blend = new Float32Array(terrain.length);
  for (const road of roads) {
    if (road.bridge) continue;
    const half = road.width / 2;
    const reach = half + SHOULDER;
    for (let i = 1; i < road.pts.length; i++) {
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      const dx = bx - ax;
      const dz = bz - az;
      const len2 = dx * dx + dz * dz || 1;
      const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - reach - X0) / CELL));
      const c1 = Math.min(COLS - 1, Math.ceil((Math.max(ax, bx) + reach - X0) / CELL));
      const r0 = Math.max(0, Math.floor((Math.min(az, bz) - reach - Z0) / CELL));
      const r1 = Math.min(ROWS - 1, Math.ceil((Math.max(az, bz) + reach - Z0) / CELL));
      for (let r = r0; r <= r1; r++) {
        const z = Z0 + r * CELL;
        for (let c = c0; c <= c1; c++) {
          const x = X0 + c * CELL;
          const t = THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / len2, 0, 1);
          const dist = Math.hypot(x - (ax + dx * t), z - (az + dz * t));
          if (dist > reach) continue;
          const k = r * COLS + c;
          const inside = dist - half;
          if (inside >= bestInside[k]) continue;
          bestInside[k] = inside;
          target[k] = THREE.MathUtils.lerp(road.heights[i - 1], road.heights[i], t);
          blend[k] = inside <= 0 ? 1 : 1 - THREE.MathUtils.smoothstep(inside, 0, SHOULDER);
        }
      }
    }
  }
  for (let k = 0; k < terrain.length; k++) {
    if (bestInside[k] !== Infinity && terrain[k] > SEABED) terrain[k] = THREE.MathUtils.lerp(terrain[k], target[k], blend[k]);
  }
}

const ASPHALT = new THREE.Color('#4a4f57');
const DECK_SIDE = new THREE.Color('#9a958c');

function roadMeshes(roads: Road[], terrain: Float32Array) {
  const surface = new MeshData();
  const decks = new MeshData();
  for (const road of roads) {
    const half = road.width / 2;
    const mesh = road.bridge ? decks : surface;
    const n = road.pts.length;
    const left: number[] = [];
    const right: number[] = [];
    const under: number[][] = [];
    for (let i = 0; i < n; i++) {
      const [px, pz] = road.pts[i];
      const [ax, az] = road.pts[Math.max(0, i - 1)];
      const [bx, bz] = road.pts[Math.min(n - 1, i + 1)];
      const len = Math.hypot(bx - ax, bz - az) || 1;
      const nx = -(bz - az) / len;
      const nz = (bx - ax) / len;
      const lx = px + nx * half, lz = pz + nz * half;
      const rx = px - nx * half, rz = pz - nz * half;
      const y = road.bridge ? road.heights[i] : road.heights[i];
      // On ground, follow the carved terrain at each edge so ribbons hug cross-slope.
      const ly = road.bridge ? y : sampleGrid(terrain, lx, lz) + ROAD_LIFT;
      const ry = road.bridge ? y : sampleGrid(terrain, rx, rz) + ROAD_LIFT;
      left.push(mesh.vert(lx, ly, lz, ASPHALT));
      right.push(mesh.vert(rx, ry, rz, ASPHALT));
      if (road.bridge) under.push([mesh.vert(lx, y, lz, DECK_SIDE), mesh.vert(rx, y, rz, DECK_SIDE), mesh.vert(lx, y - 1.2, lz, DECK_SIDE), mesh.vert(rx, y - 1.2, rz, DECK_SIDE)]);
    }
    // `left` is +n = direction rotated toward +z; this winding makes the top face +y and fascias face outward.
    for (let i = 1; i < n; i++) {
      mesh.tri(left[i - 1], right[i], right[i - 1]);
      mesh.tri(left[i - 1], left[i], right[i]);
      if (road.bridge) {
        const [a0, b0, c0, d0] = under[i - 1];
        const [a1, b1, c1, d1] = under[i];
        mesh.tri(a0, c1, a1); mesh.tri(a0, c0, c1); // left fascia
        mesh.tri(b0, b1, d1); mesh.tri(b0, d1, d0); // right fascia
        mesh.tri(c0, d1, c1); mesh.tri(c0, d0, d1); // underside
      }
    }
  }
  return { surface, decks };
}

// ---------- buildings ----------
interface Footprint { outer: Ring; holes: Ring[]; tags: Tags; id: number }

function parseMeters(v: string | undefined): number | null {
  if (!v) return null;
  const feet = v.match(/^([\d.]+)\s*(ft|')/);
  if (feet) return parseFloat(feet[1]) * 0.3048;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

function buildingHeight(f: Footprint, area: number): { height: number; minHeight: number; estimated: boolean } {
  const t = f.tags;
  const minHeight = parseMeters(t.min_height) ?? (t['building:min_level'] ? parseFloat(t['building:min_level']) * LEVEL_HEIGHT : 0);
  const tagged = parseMeters(t.height) ?? (t['building:levels'] ? parseFloat(t['building:levels']) * LEVEL_HEIGHT + 1 : null);
  if (tagged !== null) return { height: tagged, minHeight, estimated: false };
  const type = t.building ?? t['building:part'];
  const levels =
    type === 'house' || type === 'detached' || type === 'shed' || type === 'garage' ? 2
    : type === 'apartments' || type === 'residential' ? 5
    : type === 'office' || type === 'commercial' ? (area > 2000 ? 10 : 4)
    : area > 3000 ? 8 : area > 800 ? 4 : 2;
  return { height: levels * LEVEL_HEIGHT + 1, minHeight, estimated: true };
}

const BUILDING_COLORS = ['#e9dcc4', '#d8c3a5', '#c47a5a', '#a85d48', '#b9c2c9', '#8fa3b3', '#d6d1c4', '#9c8b7a', '#e2b98f', '#7f8c99'].map((c) => new THREE.Color(c));
const GLASS = new THREE.Color('#6d8fa8');
const ROOF_DARKEN = 0.82;

function buildingColor(f: Footprint, height: number): THREE.Color {
  // Tags hold CSS names or hex, sometimes several values ("blue; black"): take the first usable one.
  const tagged = (f.tags['building:colour'] ?? f.tags.colour ?? '').split(';')[0].trim().toLowerCase();
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(tagged) || tagged in THREE.Color.NAMES) return new THREE.Color(tagged);
  if (height > 60) return GLASS.clone().offsetHSL(0, 0, ((f.id % 7) - 3) * 0.02);
  return BUILDING_COLORS[f.id % BUILDING_COLORS.length];
}

function extrude(mesh: MeshData, f: Footprint, terrain: Float32Array, stats: { estimated: number; total: number }) {
  let outer = f.outer;
  const area = Math.abs(signedArea(outer));
  if (area < 4) return;
  const { height, minHeight, estimated } = buildingHeight(f, area);
  stats.total++;
  if (estimated) stats.estimated++;
  const grounds = outer.map(([x, z]) => sampleGrid(terrain, x, z));
  const groundMin = Math.min(...grounds);
  const groundAvg = grounds.reduce((a, b) => a + b, 0) / grounds.length;
  const bottom = minHeight > 0 ? groundAvg + minHeight : groundMin - 1;
  const top = groundAvg + height;
  if (top <= bottom + 0.5) return;

  const color = buildingColor(f, height);
  const roof = color.clone().multiplyScalar(ROOF_DARKEN);
  // Wall normals face outward only for negative signed area in (x, z); see header for axes.
  const orient = (ring: Ring, wantNegative: boolean) => ((signedArea(ring) < 0) === wantNegative ? ring : ring.slice().reverse());
  outer = orient(outer, true);
  const holes = f.holes.map((h) => orient(h, false));

  for (const ring of [outer, ...holes]) {
    for (let i = 0; i < ring.length; i++) {
      const [ax, az] = ring[i];
      const [bx, bz] = ring[(i + 1) % ring.length];
      const a0 = mesh.vert(ax, bottom, az, color);
      const b0 = mesh.vert(bx, bottom, bz, color);
      const b1 = mesh.vert(bx, top, bz, color);
      const a1 = mesh.vert(ax, top, az, color);
      mesh.tri(a0, b0, b1);
      mesh.tri(a0, b1, a1);
    }
  }
  const contour = outer.map(([x, z]) => new THREE.Vector2(x, z));
  const holePts = holes.map((h) => h.map(([x, z]) => new THREE.Vector2(x, z)));
  const all = [contour, ...holePts].flat();
  const base = all.map((p) => mesh.vert(p.x, top, p.y, roof));
  for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(contour, holePts)) {
    const [pa, pb, pc] = [all[a], all[b], all[c]];
    const up = (pb.y - pa.y) * (pc.x - pa.x) - (pb.x - pa.x) * (pc.y - pa.y);
    if (up >= 0) mesh.tri(base[a], base[b], base[c]);
    else mesh.tri(base[a], base[c], base[b]);
  }
}

function buildBuildings(ways: OsmWay[], relations: OsmRelation[], nodes: Map<number, [number, number]>, terrain: Float32Array) {
  const wayById = new Map(ways.map((w) => [w.id, w]));
  const outlines: Footprint[] = [];
  const parts: Footprint[] = [];
  for (const w of ways) {
    const ring = wayRing(w, nodes);
    if (!ring) continue;
    if (w.tags['building:part']) parts.push({ outer: ring, holes: [], tags: w.tags, id: w.id });
    else if (w.tags.building) outlines.push({ outer: ring, holes: [], tags: w.tags, id: w.id });
  }
  for (const rel of relations) {
    if (!rel.tags.building && !rel.tags['building:part']) continue;
    const holes = relationRings(rel, wayById, nodes, 'inner');
    for (const outer of relationRings(rel, wayById, nodes, 'outer')) {
      const f = { outer, holes: holes.filter((h) => pointInRing(h[0][0], h[0][1], outer)), tags: rel.tags, id: rel.id };
      (rel.tags['building:part'] ? parts : outlines).push(f);
    }
  }
  // Simple 3D Buildings: an outline that contains parts is drawn by its parts instead.
  const covered = new Set<Footprint>();
  for (const p of parts) {
    const cx = p.outer.reduce((s, q) => s + q[0], 0) / p.outer.length;
    const cz = p.outer.reduce((s, q) => s + q[1], 0) / p.outer.length;
    for (const o of outlines) {
      const b = ringBounds(o.outer);
      if (cx < b.minX || cx > b.maxX || cz < b.minZ || cz > b.maxZ) continue;
      if (pointInRing(cx, cz, o.outer)) covered.add(o);
    }
  }
  const mesh = new MeshData();
  const stats = { estimated: 0, total: 0 };
  for (const f of [...outlines.filter((o) => !covered.has(o)), ...parts]) extrude(mesh, f, terrain, stats);
  console.log(`buildings: ${outlines.length} outlines (${covered.size} drawn as parts), ${parts.length} parts, ${stats.estimated}/${stats.total} heights estimated`);
  return mesh;
}

// ---------- parks / ground classes ----------
const enum Ground { Urban = 0, Park = 1, Water = 2 }

function classifyGround(ways: OsmWay[], relations: OsmRelation[], nodes: Map<number, [number, number]>, terrain: Float32Array): Uint8Array {
  const cls = new Uint8Array(ROWS * COLS);
  for (let k = 0; k < cls.length; k++) if (terrain[k] <= SEABED) cls[k] = Ground.Water;
  const isPark = (t: Tags) => /^(park|garden|playground|pitch)$/.test(t.leisure ?? '') || /^(grass|recreation_ground)$/.test(t.landuse ?? '');
  const wayById = new Map(ways.map((w) => [w.id, w]));
  const rings: Ring[] = [];
  for (const w of ways) if (isPark(w.tags)) { const r = wayRing(w, nodes); if (r) rings.push(r); }
  for (const rel of relations) if (isPark(rel.tags)) rings.push(...relationRings(rel, wayById, nodes, 'outer'));
  for (const ring of rings) {
    const b = ringBounds(ring);
    for (let r = Math.max(0, Math.floor((b.minZ - Z0) / CELL)); r <= Math.min(ROWS - 1, Math.ceil((b.maxZ - Z0) / CELL)); r++) {
      for (let c = Math.max(0, Math.floor((b.minX - X0) / CELL)); c <= Math.min(COLS - 1, Math.ceil((b.maxX - X0) / CELL)); c++) {
        if (cls[r * COLS + c] === Ground.Urban && pointInRing(X0 + c * CELL, Z0 + r * CELL, ring)) cls[r * COLS + c] = Ground.Park;
      }
    }
  }
  console.log(`parks: ${rings.length} polygons`);
  return cls;
}

// ---------- street signs ----------
const ABBREV: [RegExp, string][] = [
  [/\bNorth\b/g, 'N'], [/\bSouth\b/g, 'S'], [/\bEast\b/g, 'E'], [/\bWest\b/g, 'W'],
  [/\bStreet\b/g, 'St'], [/\bAvenue\b/g, 'Ave'], [/\bPlace\b/g, 'Pl'], [/\bBoulevard\b/g, 'Blvd'],
  [/\bDrive\b/g, 'Dr'], [/\bCourt\b/g, 'Ct'], [/\bLane\b/g, 'Ln'], [/\bTerrace\b/g, 'Ter'],
];
const signText = (name: string) => ABBREV.reduce((s, [re, sub]) => s.replace(re, sub), name);

interface Sign { x: number; y: number; z: number; blades: { text: string; yaw: number }[] }

function placeSigns(roads: Road[], nodes: Map<number, [number, number]>, terrain: Float32Array): Sign[] {
  const byNode = new Map<number, { road: Road; at: number }[]>();
  for (const road of roads) {
    if (!road.way.tags.name || road.bridge || road.way.tags.highway.startsWith('motorway')) continue;
    road.way.nodes.forEach((id, at) => {
      if (!byNode.has(id)) byNode.set(id, []);
      byNode.get(id)!.push({ road, at });
    });
  }
  const signs: Sign[] = [];
  const placed: { x: number; z: number; key: string }[] = [];
  for (const [id, uses] of byNode) {
    const byName = new Map<string, { road: Road; at: number }>();
    for (const u of uses) {
      const prev = byName.get(u.road.way.tags.name);
      if (!prev || (ROAD_RANK[u.road.way.tags.highway] ?? 0) > (ROAD_RANK[prev.road.way.tags.highway] ?? 0)) byName.set(u.road.way.tags.name, u);
    }
    if (byName.size < 2) continue;
    const streets = [...byName.values()].sort((a, b) => (ROAD_RANK[b.road.way.tags.highway] ?? 0) - (ROAD_RANK[a.road.way.tags.highway] ?? 0)).slice(0, 2);
    const key = streets.map((s) => s.road.way.tags.name).sort().join('|');
    const [nx, nz] = nodes.get(id)!;
    // Divided streets meet at several nodes; one sign per corner cluster is enough.
    if (placed.some((p) => p.key === key && Math.hypot(p.x - nx, p.z - nz) < 40)) continue;

    const dirs = streets.map(({ road, at }) => {
      const ids = road.way.nodes;
      const a = nodes.get(ids[Math.max(0, at - 1)])!;
      const b = nodes.get(ids[Math.min(ids.length - 1, at + 1)])!;
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      return [(b[0] - a[0]) / len, (b[1] - a[1]) / len] as const;
    });
    // Corner post: step off each street's centerline by the other street's half width plus a sidewalk.
    const x = nx + dirs[0][0] * (streets[1].road.width / 2 + 2) + dirs[1][0] * (streets[0].road.width / 2 + 2);
    const z = nz + dirs[0][1] * (streets[1].road.width / 2 + 2) + dirs[1][1] * (streets[0].road.width / 2 + 2);
    signs.push({
      x, y: sampleGrid(terrain, x, z), z,
      blades: streets.map((s, i) => ({ text: signText(s.road.way.tags.name), yaw: Math.atan2(dirs[i][0], dirs[i][1]) })),
    });
    placed.push({ x: nx, z: nz, key });
  }
  return signs;
}

// ---------- spawn ----------
function findSpawn(roads: Road[]) {
  // On Pike St just east of 1st Ave (the Market entrance), pointed up the hill toward Capitol Hill.
  const first = new Set(roads.filter((r) => r.way.tags.name === '1st Avenue').flatMap((r) => r.way.nodes));
  const road = roads.find(
    (r) => r.way.tags.name === 'Pike Street' && !r.bridge && first.has(r.way.nodes[0]) && r.pts[r.pts.length - 1][0] > r.pts[0][0],
  );
  if (!road) throw new Error('spawn: eastbound Pike St way starting at 1st Ave not found');
  const pts = road.pts;
  let i = 1;
  for (let walked = 0; i < pts.length - 1 && walked < 8; i++) walked += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  const dx = pts[i][0] - pts[i - 1][0];
  const dz = pts[i][1] - pts[i - 1][1];
  return { x: pts[i - 1][0], z: pts[i - 1][1], yaw: Math.atan2(dx, dz) };
}

// ---------- output ----------
async function main() {
  const [dem, osm] = await Promise.all([loadDem(), loadOsm()]);
  console.log(`terrain grid: ${COLS}x${ROWS} @ ${CELL} m (${WIDTH.toFixed(0)} x ${DEPTH.toFixed(0)} m)`);
  const terrain = buildTerrain(dem);
  const roads = buildRoads(osm.ways, osm.nodes, terrain);
  carveRoads(terrain, roads);
  const { surface, decks } = roadMeshes(roads, terrain);
  console.log(`roads: ${roads.length} ways (${roads.filter((r) => r.bridge).length} bridge)`);
  const buildings = buildBuildings(osm.ways, osm.relations, osm.nodes, terrain);
  const ground = classifyGround(osm.ways, osm.relations, osm.nodes, terrain);
  const signs = placeSigns(roads, osm.nodes, terrain);
  console.log(`signs: ${signs.length}`);

  const chunks: Buffer[] = [];
  const buffers: Record<string, { offset: number; length: number; type: string }> = {};
  let offset = 0;
  const add = (name: string, arr: Float32Array | Uint32Array | Uint8Array) => {
    const bytes = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    const pad = (4 - (bytes.length % 4)) % 4;
    buffers[name] = { offset, length: arr.length, type: arr.constructor.name };
    chunks.push(bytes, Buffer.alloc(pad));
    offset += bytes.length + pad;
  };
  add('terrain', terrain);
  add('ground', ground);
  for (const [name, m] of [['buildings', buildings], ['roads', surface], ['decks', decks]] as const) {
    add(`${name}.pos`, new Float32Array(m.pos));
    add(`${name}.col`, new Uint8Array(m.col));
    add(`${name}.idx`, new Uint32Array(m.idx));
  }

  const meta = {
    origin: { lat: LAT0, lon: LON0 },
    terrain: { cols: COLS, rows: ROWS, cell: CELL, x0: X0, z0: Z0 },
    buffers,
    spawn: findSpawn(roads),
    signs,
    attribution: '© OpenStreetMap contributors (ODbL) · Elevation: USGS 3DEP',
  };
  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(new URL('map.bin', OUT_DIR), Buffer.concat(chunks));
  await writeFile(new URL('map.json', OUT_DIR), JSON.stringify(meta));
  console.log(`wrote map.bin ${(offset / 1e6).toFixed(1)} MB, spawn ${JSON.stringify(meta.spawn)}`);
}

await main();
