/**
 * The far field: a low-detail ring of land, water and building masses around the playable map,
 * so every horizon shows the real city (Queen Anne, Lake Union, Capitol Hill, SoDo, the Sound)
 * until the fog swallows it.
 *
 * Ground: a graded grid (fine next to the playable map, coarser outward) over a ~20 m 3DEP DEM.
 * Its inner edge is stitched vertex-for-vertex onto the playable terrain's outermost row and
 * column, so the two surfaces share one edge: no seam, no overlap. Water is the DEM at sea level
 * (Puget Sound, Elliott Bay) plus OSM water polygons near lake level (Lake Union, Lake Washington,
 * the Ship Canal, the Duwamish), dropped to the seabed so the global water plane shows there.
 *
 * Buildings: OSM footprints outside the playable map as plain extruded masses (oriented boxes,
 * or the outline itself for L- and U-shapes), sized from tags or by type.
 *
 * Both layers are emitted with their triangles sorted into FAR_TILE squares; the tile table lets
 * the game frustum- and distance-cull each square on its own.
 */
import { readFile } from 'node:fs/promises';
import { fromArrayBuffer } from 'geotiff';
import * as THREE from 'three';
import { CACHE_DIR, REGION } from '../area.ts';
import { CELL, COLS, hash01, M_PER_DEG_LAT, M_PER_DEG_LON, project, ROWS, SEABED, smoothstep, unproject, WATER_DEM, X0, Z0 } from './mapdata.ts';
import { joinLines } from './rings.ts';

/** How far the low-detail ring reaches past the highway region on every side. */
const FAR_MARGIN = 7000;
export const FAR_DEM_RES = 20; // meters per far-field DEM pixel
/** Cache files written by `MAP_FETCH=far pnpm map:fetch`; the far field is built only when all exist. */
export const FAR_CACHE_FILES = ['far-dem.json', 'far-osm.json', 'far-buildings.json'];
/**
 * The ring around the highway region, not just the playable map: the camera can be anywhere in
 * REGION now (the I-5 and I-90 corridors), so the whole region's surroundings are in view.
 */
export const FAR_AREA = {
  south: REGION.south - FAR_MARGIN / M_PER_DEG_LAT,
  west: REGION.west - FAR_MARGIN / M_PER_DEG_LON,
  north: REGION.north + FAR_MARGIN / M_PER_DEG_LAT,
  east: REGION.east + FAR_MARGIN / M_PER_DEG_LON,
};

/** Ground grid spacing: NEAR_STEP next to the playable map, easing to FAR_STEP by FAR_MARGIN. */
const NEAR_STEP_CELLS = 15; // 30 m, in playable terrain cells so stitch points land on its grid
const NEAR_RING = 600;
const FAR_STEP = 110;
/** OSM water polygons whose DEM surface sits below this are Lake Union/Washington-level water. */
const LAKE_LEVEL_MAX = 12;
/** Slopes steeper than this (rise/run) are greenbelt, as in the playable map. */
const GREENBELT_SLOPE = 0.42;
const MASK_RES = 20;
const DENSITY_RES = 80;
/** Triangles are grouped into squares of this size for culling. */
const FAR_TILE = 1500;
/** Draw distances: ground and big buildings until the fog has swallowed them; houses closer in. */
const GROUND_RANGE = 2700;
const BIG_RANGE = 2700;
/** Across open water the shore must stay visible past the fog's old reach; only lake tiles pay. */
const LAKE_RANGE = 4600;
const SMALL_RANGE = 500;
/**
 * Far buildings farther than this past the highway region's edge are never drawn (the camera stays
 * inside the region; tiles switch on within BIG_RANGE of their bounds), so they aren't fetched either.
 */
export const FAR_BUILDING_REACH = BIG_RANGE + FAR_TILE;
/** Footprints smaller than this are sheds and garages: not drawn. */
const MIN_FOOTPRINT = 55;
/** Below this footprint, and with no height or levels, a building is a house-tier mass. */
const BIG_FOOTPRINT = 600;
/** Outlines fill at least this share of their oriented box are drawn as that box. */
const BOX_FILL = 0.72;
const LEVEL_H = 3.2;

const GROUND_URBAN = new THREE.Color('#8f8b82'); // playable urban ground
const GROUND_LEAFY = new THREE.Color('#7b8a68'); // houses under street trees
const GROUND_GREEN = new THREE.Color('#6a9a58'); // parks, greenbelts
const GROUND_SEABED = new THREE.Color('#5f6f62');
const GROUND_POND = new THREE.Color('#3f6f78'); // water above lake level: reservoirs, ponds
const PLAYABLE_GROUND = [GROUND_URBAN, GROUND_GREEN, GROUND_SEABED]; // by build-map's Ground class

const WALLS = {
  house: ['#cfc6b4', '#bdb3a0', '#d8d2c4', '#a9a091', '#c4b8a6', '#b3b8b4'],
  block: ['#bdb8ae', '#aeb0ab', '#c9c1b2', '#a39d92', '#b8ad9c', '#9fa7ab'],
  industrial: ['#b9b6ac', '#a7a59d', '#c2bfb5', '#9a9d9b'],
  tower: ['#8d9ca6', '#7d8f9b', '#a3abaf', '#6f8492'],
};
const HOUSE_ROOFS = ['#5b5753', '#6a5d55', '#4e5254', '#6f6a62'];

export interface FarLayer {
  pos: Float32Array;
  col: Uint8Array;
  idx: Uint32Array;
  /** Per tile: index start, index count, bounds min xyz, bounds max xyz, draw distance. */
  tiles: Float32Array;
}

/** Plain triangle accumulator: the far field needs no facade attributes. */
class Soup {
  readonly pos: number[] = [];
  readonly col: number[] = [];
  readonly idx: number[] = [];

  vert(x: number, y: number, z: number, c: THREE.Color): number {
    this.pos.push(x, y, z);
    this.col.push(Math.round(c.r * 255), Math.round(c.g * 255), Math.round(c.b * 255));
    return this.pos.length / 3 - 1;
  }

  /** A triangle wound to face up (+y), whatever order its corners come in. */
  triUp(a: number, b: number, c: number) {
    const p = this.pos;
    const cross = (p[b * 3 + 2] - p[a * 3 + 2]) * (p[c * 3] - p[a * 3]) - (p[b * 3] - p[a * 3]) * (p[c * 3 + 2] - p[a * 3 + 2]);
    if (cross >= 0) this.idx.push(a, b, c);
    else this.idx.push(a, c, b);
  }
}

// ---------- inputs ----------
type LatLon = { lat: number; lon: number };
type OverpassElement =
  | { type: 'way'; id: number; tags?: Record<string, string>; geometry?: LatLon[] }
  | { type: 'relation'; id: number; tags?: Record<string, string>; members?: { type: string; role: string; geometry?: LatLon[] }[] };

async function readOverpass(file: string): Promise<OverpassElement[]> {
  // Our own Overpass download (fetch-data.ts); its shape is fixed by the query.
  const json = JSON.parse(await readFile(new URL(file, CACHE_DIR), 'utf8')) as { elements: OverpassElement[] };
  return json.elements;
}

const toLine = (g: LatLon[]): [number, number][] => g.map((p) => project(p.lon, p.lat));

/**
 * Closed rings whose even-odd fill is the feature's area. Relation members are open way
 * fragments, so they are joined end to end; a fragment that will not close is dropped rather
 * than filled as if it were a ring.
 */
function featureLines(e: OverpassElement, role?: string): [number, number][][] {
  if (e.type === 'way') {
    const g = e.geometry;
    return g && g.length >= 4 && g[0].lat === g[g.length - 1].lat && g[0].lon === g[g.length - 1].lon ? [toLine(g).slice(0, -1)] : [];
  }
  const lines = (e.members ?? [])
    .filter((m) => m.type === 'way' && m.geometry && (!role || m.role === role || m.role === ''))
    .map((m) => toLine(m.geometry!));
  return joinLines(lines);
}

async function loadFarDem() {
  const { file } = JSON.parse(await readFile(new URL('far-dem.json', CACHE_DIR), 'utf8')) as { file: string };
  const buf = await readFile(new URL(file, CACHE_DIR));
  const img = await (await fromArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer)).getImage();
  const [data] = (await img.readRasters()) as unknown as Float32Array[];
  const [west, south, east, north] = img.getBoundingBox();
  const w = img.getWidth();
  const h = img.getHeight();
  // Pixel-is-area: sample centers sit half a pixel in from the edges.
  return (x: number, z: number): number => {
    const [lon, lat] = unproject(x, z);
    const fx = THREE.MathUtils.clamp(((lon - west) / (east - west)) * w - 0.5, 0, w - 1.001);
    const fy = THREE.MathUtils.clamp(((north - lat) / (north - south)) * h - 0.5, 0, h - 1.001);
    const c = Math.floor(fx);
    const r = Math.floor(fy);
    const tx = fx - c;
    const ty = fy - r;
    const i = r * w + c;
    return (data[i] * (1 - tx) + data[i + 1] * tx) * (1 - ty) + (data[i + w] * (1 - tx) + data[i + w + 1] * tx) * ty;
  };
}

/** A 0/1 (or 0..255) raster over the far area in projected meters. */
class Raster {
  readonly w: number;
  readonly h: number;
  readonly data: Uint8Array;

  constructor(readonly x0: number, readonly z0: number, x1: number, z1: number, readonly res: number) {
    this.w = Math.ceil((x1 - x0) / res);
    this.h = Math.ceil((z1 - z0) / res);
    this.data = new Uint8Array(this.w * this.h);
  }

  /** Even-odd scanline fill of one feature's lines (holes cancel out). */
  fill(lines: [number, number][][], test?: (x: number, z: number) => boolean) {
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const l of lines) for (const [, z] of l) {
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    }
    const r0 = Math.max(0, Math.floor((minZ - this.z0) / this.res));
    const r1 = Math.min(this.h - 1, Math.ceil((maxZ - this.z0) / this.res));
    const xs: number[] = [];
    for (let r = r0; r <= r1; r++) {
      const z = this.z0 + (r + 0.5) * this.res;
      xs.length = 0;
      for (const l of lines) {
        for (let i = 0; i < l.length; i++) {
          const [xa, za] = l[i];
          const [xb, zb] = l[(i + 1) % l.length];
          if (za > z !== zb > z) xs.push(xa + ((z - za) / (zb - za)) * (xb - xa));
        }
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const c0 = Math.max(0, Math.ceil((xs[k] - this.x0) / this.res - 0.5));
        const c1 = Math.min(this.w - 1, Math.floor((xs[k + 1] - this.x0) / this.res - 0.5));
        for (let c = c0; c <= c1; c++) {
          if (!test || test(this.x0 + (c + 0.5) * this.res, z)) this.data[r * this.w + c] = 1;
        }
      }
    }
  }

  /** Mean value over a square of the given radius around (x, z). */
  mean(x: number, z: number, radius: number): number {
    const c0 = Math.max(0, Math.floor((x - radius - this.x0) / this.res));
    const c1 = Math.min(this.w - 1, Math.floor((x + radius - this.x0) / this.res));
    const r0 = Math.max(0, Math.floor((z - radius - this.z0) / this.res));
    const r1 = Math.min(this.h - 1, Math.floor((z + radius - this.z0) / this.res));
    let sum = 0;
    let n = 0;
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++, n++) sum += this.data[r * this.w + c];
    return n ? sum / n : 0;
  }

  at(x: number, z: number): number {
    const c = Math.floor((x - this.x0) / this.res);
    const r = Math.floor((z - this.z0) / this.res);
    return c < 0 || r < 0 || c >= this.w || r >= this.h ? 0 : this.data[r * this.w + c];
  }
}

// ---------- ground ----------
/** Playable map bounds (its terrain grid's outer row and column). */
const RX0 = X0;
const RX1 = X0 + (COLS - 1) * CELL;
const RZ0 = Z0;
const RZ1 = Z0 + (ROWS - 1) * CELL;
const inPlayable = (x: number, z: number, pad = 0) => x > RX0 - pad && x < RX1 + pad && z > RZ0 - pad && z < RZ1 + pad;

/**
 * Grid lines along one axis: the playable map's edges are lines, every NEAR_STEP_CELLS cells
 * between them, and outward the spacing eases from NEAR_STEP to FAR_STEP.
 */
function axis(r0: number, r1: number, f0: number, f1: number): { v: number[]; i0: number; i1: number } {
  const near = NEAR_STEP_CELLS * CELL;
  const step = (d: number) => near + (FAR_STEP - near) * smoothstep(NEAR_RING, FAR_MARGIN, d);
  const before: number[] = [];
  for (let d = step(0); r0 - d > f0 - step(d); d += step(d)) before.push(r0 - d);
  const inner: number[] = [];
  for (let x = r0; x < r1 - near * 0.4; x += near) inner.push(x);
  const after: number[] = [];
  for (let d = step(0); r1 + d < f1 + step(d); d += step(d)) after.push(r1 + d);
  const v = [...before.reverse(), ...inner, r1, ...after];
  return { v, i0: before.length, i1: before.length + inner.length };
}


/**
 * The far field's ground around the highway region: a ring from REGION's outer rectangle to
 * FAR_AREA. Its inner edge underlaps the region's own ground by a few meters and takes the
 * region's height (and tint where available), so the two surfaces share one continuous edge
 * instead of the far field running underneath the whole region.
 */
function buildRegionOuterGround(
  region: FarRegion,
  height: (x: number, z: number) => number,
  color: (x: number, z: number, h: number) => THREE.Color,
  bounds: { x0: number; z0: number; x1: number; z1: number },
): Soup {
  const [rx0, rz0] = project(REGION.west, REGION.north);
  const [rx1, rz1] = project(REGION.east, REGION.south);
  const pad = 6;
  const ax = axis(rx0 - pad, rx1 + pad, bounds.x0, bounds.x1);
  const az = axis(rz0 - pad, rz1 + pad, bounds.z0, bounds.z1);
  const nx = ax.v.length;
  const soup = new Soup();
  const grid = new Int32Array(nx * az.v.length).fill(-1);
  const at = (i: number, j: number) => {
    const g = j * nx + i;
    if (grid[g] >= 0) return grid[g];
    const x = ax.v[i];
    const z = az.v[j];
    const inside = x >= rx0 - pad && x <= rx1 + pad && z >= rz0 - pad && z <= rz1 + pad;
    const h = inside ? region.groundAt(x, z) : height(x, z);
    const tint = inside && region.colorAt ? region.colorAt(x, z, h) : color(x, z, h);
    grid[g] = soup.vert(x, h, z, tint);
    return grid[g];
  };
  for (let j = 0; j + 1 < az.v.length; j++) {
    for (let i = 0; i + 1 < nx; i++) {
      // No far ground inside the region: it has its own, finer surface. Only the underlap band
      // beside the boundary is kept so the two meshes share one edge.
      const cx = (ax.v[i] + ax.v[i + 1]) / 2;
      const cz = (az.v[j] + az.v[j + 1]) / 2;
      if (cx > rx0 && cx < rx1 && cz > rz0 && cz < rz1) continue;
      const a = at(i, j);
      const b = at(i + 1, j);
      const c = at(i + 1, j + 1);
      const d = at(i, j + 1);
      soup.triUp(a, b, c);
      soup.triUp(a, c, d);
    }
  }
  return soup;
}

function buildGround(
  terrain: Float32Array,
  ground: Uint8Array,
  height: (x: number, z: number) => number,
  color: (x: number, z: number, h: number) => THREE.Color,
  bounds: { x0: number; z0: number; x1: number; z1: number },
): Soup {
  const ax = axis(RX0, RX1, bounds.x0, bounds.x1);
  const az = axis(RZ0, RZ1, bounds.z0, bounds.z1);
  const nx = ax.v.length;
  const soup = new Soup();
  // Playable grid vertex (c, r): the exact height and ground class of its terrain.
  const playable = new Map<number, number>();
  const playableVert = (c: number, r: number) => {
    const k = r * COLS + c;
    let v = playable.get(k);
    if (v === undefined) {
      v = soup.vert(X0 + c * CELL, terrain[k], Z0 + r * CELL, PLAYABLE_GROUND[ground[k]] ?? GROUND_URBAN);
      playable.set(k, v);
    }
    return v;
  };
  const grid = new Int32Array(nx * az.v.length).fill(-1);
  const at = (i: number, j: number) => {
    const g = j * nx + i;
    if (grid[g] >= 0) return grid[g];
    const x = ax.v[i];
    const z = az.v[j];
    const onEdge = i >= ax.i0 && i <= ax.i1 && j >= az.i0 && j <= az.i1;
    if (onEdge) grid[g] = playableVert(Math.round((x - X0) / CELL), Math.round((z - Z0) / CELL));
    else {
      const h = height(x, z);
      grid[g] = soup.vert(x, h, z, color(x, z, h));
    }
    return grid[g];
  };

  /**
   * The cell next to the playable map along one of its edge segments: a fan from every playable
   * edge vertex between the segment's ends (a, b) to the cell's outer corners (oa, ob).
   */
  const stitch = (a: [number, number], b: [number, number], oa: number, ob: number) => {
    const n = Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]));
    const dc = Math.sign(b[0] - a[0]);
    const dr = Math.sign(b[1] - a[1]);
    const edge: number[] = [];
    for (let k = 0; k <= n; k++) edge.push(playableVert(a[0] + dc * k, a[1] + dr * k));
    const mid = n >> 1;
    for (let k = 0; k < n; k++) soup.triUp(edge[k], edge[k + 1], k < mid ? oa : ob);
    soup.triUp(edge[mid], ob, oa);
  };
  const cellOf = (x: number) => Math.round((x - X0) / CELL);
  const rowOf = (z: number) => Math.round((z - Z0) / CELL);

  for (let j = 0; j + 1 < az.v.length; j++) {
    for (let i = 0; i + 1 < nx; i++) {
      const insideX = i >= ax.i0 && i < ax.i1;
      const insideZ = j >= az.i0 && j < az.i1;
      if (insideX && insideZ) continue;
      const [x0, x1, z0, z1] = [ax.v[i], ax.v[i + 1], az.v[j], az.v[j + 1]];
      if (insideX && j === az.i0 - 1) stitch([cellOf(x0), 0], [cellOf(x1), 0], at(i, j), at(i + 1, j));
      else if (insideX && j === az.i1) stitch([cellOf(x0), ROWS - 1], [cellOf(x1), ROWS - 1], at(i, j + 1), at(i + 1, j + 1));
      else if (insideZ && i === ax.i0 - 1) stitch([0, rowOf(z0)], [0, rowOf(z1)], at(i, j), at(i, j + 1));
      else if (insideZ && i === ax.i1) stitch([COLS - 1, rowOf(z0)], [COLS - 1, rowOf(z1)], at(i + 1, j), at(i + 1, j + 1));
      else {
        const a = at(i, j);
        const b = at(i + 1, j);
        const c = at(i + 1, j + 1);
        const d = at(i, j + 1);
        soup.triUp(a, b, c);
        soup.triUp(a, c, d);
      }
    }
  }
  return soup;
}

// ---------- buildings ----------
/** The minimum-area rectangle over the outline's edge directions: [corners, its area]. */
function orientedBox(ring: [number, number][]): { corners: [number, number][]; area: number } {
  let best = { corners: [] as [number, number][], area: Infinity };
  for (let i = 0; i < ring.length; i++) {
    const [ax, az] = ring[i];
    const [bx, bz] = ring[(i + 1) % ring.length];
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 0.5) continue;
    const ux = (bx - ax) / len;
    const uz = (bz - az) / len;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const [x, z] of ring) {
      const u = x * ux + z * uz;
      const v = -x * uz + z * ux;
      u0 = Math.min(u0, u); u1 = Math.max(u1, u);
      v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    }
    const area = (u1 - u0) * (v1 - v0);
    if (area >= best.area) continue;
    const pt = (u: number, v: number): [number, number] => [u * ux - v * uz, u * uz + v * ux];
    best = { corners: [pt(u0, v0), pt(u1, v0), pt(u1, v1), pt(u0, v1)], area };
  }
  return best;
}

const ringArea = (ring: [number, number][]) => {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, z1] = ring[i];
    const [x2, z2] = ring[(i + 1) % ring.length];
    a += x1 * z2 - x2 * z1;
  }
  return a / 2;
};

const pick = (list: string[], seed: number) => new THREE.Color(list[Math.floor(seed * list.length) % list.length]);

/** Height in meters from tags, else a typical height for the building type and size. */
function buildingHeight(tags: Record<string, string>, area: number, seed: number): { h: number; tagged: boolean } {
  const height = parseFloat(tags.height ?? '');
  if (height > 2) return { h: height, tagged: true };
  const levels = parseFloat(tags['building:levels'] ?? '');
  if (levels > 0) return { h: levels * LEVEL_H + 1, tagged: true };
  const type = tags.building ?? 'yes';
  const jitter = 0.85 + seed * 0.3;
  if (type === 'stadium') return { h: 35, tagged: false };
  if (type === 'garage' || type === 'garages' || type === 'shed' || type === 'carport') return { h: 3, tagged: false };
  if (type === 'house' || type === 'detached' || type === 'semidetached_house' || type === 'residential' || type === 'terrace' || type === 'bungalow') return { h: 7.5 * jitter, tagged: false };
  if (type === 'apartments' || type === 'dormitory') return { h: (area > 1500 ? 18 : 12) * jitter, tagged: false };
  if (type === 'office' || type === 'hospital' || type === 'hotel') return { h: 20 * jitter, tagged: false };
  if (type === 'university' || type === 'college' || type === 'school' || type === 'civic' || type === 'public') return { h: 13 * jitter, tagged: false };
  if (type === 'industrial' || type === 'warehouse' || type === 'manufacture' || type === 'hangar') return { h: 10 * jitter, tagged: false };
  if (type === 'church' || type === 'cathedral') return { h: 14 * jitter, tagged: false };
  return { h: (area < 250 ? 7 : area < 1500 ? 10 : 13) * jitter, tagged: false };
}

function buildingColors(tags: Record<string, string>, h: number, house: boolean, seed: number): { wall: THREE.Color; roof: THREE.Color } {
  const type = tags.building ?? 'yes';
  const industrial = type === 'industrial' || type === 'warehouse' || type === 'manufacture' || type === 'hangar';
  const wall = pick(house ? WALLS.house : industrial ? WALLS.industrial : h > 45 ? WALLS.tower : WALLS.block, seed);
  const roof = house ? pick(HOUSE_ROOFS, hash01(Math.floor(seed * 1e6) + 7)) : wall.clone().multiplyScalar(0.84);
  return { wall, roof };
}

function extrude(soup: Soup, ring: [number, number][], base: number, top: number, wall: THREE.Color, roof: THREE.Color) {
  if (ringArea(ring) < 0) ring = ring.slice().reverse();
  for (let i = 0; i < ring.length; i++) {
    const [ax, az] = ring[i];
    const [bx, bz] = ring[(i + 1) % ring.length];
    const a = soup.vert(ax, base, az, wall);
    const b = soup.vert(bx, base, bz, wall);
    const c = soup.vert(bx, top, bz, wall);
    const d = soup.vert(ax, top, az, wall);
    // Wound to face outward (see the ring orientation above).
    soup.idx.push(a, d, c, a, c, b);
  }
  const first = soup.pos.length / 3;
  for (const [x, z] of ring) soup.vert(x, top, z, roof);
  const tris = THREE.ShapeUtils.triangulateShape(ring.map(([x, z]) => new THREE.Vector2(x, z)), []);
  for (const [a, b, c] of tris) soup.triUp(first + a, first + b, first + c);
}

/** What the highway region tells the far field: its ground, its bounds and its roads. */
export interface FarRegion {
  inside(x: number, z: number): boolean;
  groundAt(x: number, z: number): number;
  nearRoad(x: number, z: number, radius: number): boolean;
  /** The region's ground tint, so the underlap band matches its own palette. */
  colorAt?(x: number, z: number, h: number): THREE.Color;
}

/** A simple box collider for a far building the taxi can reach from a region road. */
export interface FarBlock {
  x: number;
  z: number;
  y0: number;
  y1: number;
  hx: number;
  hz: number;
  yaw: number;
}

function buildBuildings(elements: OverpassElement[], groundAt: (x: number, z: number) => number, region?: FarRegion): { big: Soup; small: Soup; count: number; blocks: FarBlock[] } {
  const big = new Soup();
  const small = new Soup();
  const blocks: FarBlock[] = [];
  const seen = new Set<string>();
  let count = 0;
  for (const e of elements) {
    const key = `${e.type}${e.id}`;
    if (seen.has(key) || !e.tags?.building || e.tags.building === 'no' || e.tags.building === 'roof') continue;
    seen.add(key);
    const lines = featureLines(e, 'outer');
    if (!lines.length) continue;
    // Relations: the largest outer ring stands in for the whole building.
    let ring = lines.reduce((a, b) => (Math.abs(ringArea(b)) > Math.abs(ringArea(a)) ? b : a));
    if (ring.length < 3 || ring.some(([x, z]) => inPlayable(x, z))) continue;
    const area = Math.abs(ringArea(ring));
    if (area < MIN_FOOTPRINT) continue;
    const seed = hash01(e.id);
    const { h, tagged } = buildingHeight(e.tags, area, seed);
    const box = orientedBox(ring);
    if (box.area / area < 1 / BOX_FILL || ring.length > 48) ring = box.corners;
    let base = Infinity;
    let inRegion = false;
    for (const [x, z] of ring) {
      if (region?.inside(x, z)) inRegion = true;
      base = Math.min(base, region?.inside(x, z) ? region.groundAt(x, z) : groundAt(x, z));
    }
    base = Math.max(base, 0) - 1; // houseboats and piers stand on the water, not the seabed
    const house = !tagged && area < BIG_FOOTPRINT && h < 12;
    const { wall, roof } = buildingColors(e.tags, h, house, seed);
    extrude(house ? small : big, ring, base, base + 1 + h, wall, roof);
    // A building the car can reach from a highway gets a plain box collider. Far from a road it
    // is scenery only: the car cannot get there.
    if (region && inRegion && ring.some(([x, z]) => region.nearRoad(x, z, 80))) {
      const collider = orientedBox(ring).corners;
      const cx = collider.reduce((s, p) => s + p[0], 0) / 4;
      const cz = collider.reduce((s, p) => s + p[1], 0) / 4;
      const [ux, uz] = [collider[1][0] - collider[0][0], collider[1][1] - collider[0][1]];
      const [vx, vz] = [collider[3][0] - collider[0][0], collider[3][1] - collider[0][1]];
      blocks.push({
        x: cx, z: cz, y0: base, y1: base + 1 + h,
        hx: Math.hypot(ux, uz) / 2, hz: Math.hypot(vx, vz) / 2,
        yaw: Math.atan2(ux, uz),
      });
    }
    count++;
  }
  return { big, small, count, blocks };
}

// ---------- packing ----------
/** Sort triangles into FAR_TILE squares and emit one buffer set plus the tile table. */
function pack(layers: { soup: Soup; range: number | ((minX: number, minZ: number, maxX: number, maxZ: number) => number) }[]): FarLayer {
  const verts = layers.reduce((n, l) => n + l.soup.pos.length / 3, 0);
  const pos = new Float32Array(verts * 3);
  const col = new Uint8Array(verts * 3);
  const idx = new Uint32Array(layers.reduce((n, l) => n + l.soup.idx.length, 0));
  const tiles: number[] = [];
  let base = 0;
  let at = 0;
  for (const { soup, range } of layers) {
    const p = soup.pos;
    pos.set(p, base * 3);
    col.set(soup.col, base * 3);
    const byTile = new Map<string, number[]>();
    for (let t = 0; t < soup.idx.length; t += 3) {
      const [a, b, c] = [soup.idx[t] * 3, soup.idx[t + 1] * 3, soup.idx[t + 2] * 3];
      const key = `${Math.floor((p[a] + p[b] + p[c]) / 3 / FAR_TILE)},${Math.floor((p[a + 2] + p[b + 2] + p[c + 2]) / 3 / FAR_TILE)}`;
      const list = byTile.get(key);
      if (list) list.push(t);
      else byTile.set(key, [t]);
    }
    for (const tris of byTile.values()) {
      const start = at;
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      for (const t of tris) {
        for (let k = 0; k < 3; k++) {
          const v = soup.idx[t + k];
          idx[at++] = base + v;
          for (let d = 0; d < 3; d++) {
            min[d] = Math.min(min[d], p[v * 3 + d]);
            max[d] = Math.max(max[d], p[v * 3 + d]);
          }
        }
      }
      const rangeAt = typeof range === 'number' ? range : range(min[0], min[2], max[0], max[2]);
      tiles.push(start, at - start, min[0], min[1], min[2], max[0], max[1], max[2], rangeAt);
    }
    base += p.length / 3;
  }
  return { pos, col, idx, tiles: new Float32Array(tiles) };
}

/**
 * `terrain`/`ground`: the finished playable terrain grid and its ground classes; the far field's
 * inner edge copies them so the two meet exactly.
 */
export async function buildFarField(terrain: Float32Array, ground: Uint8Array, region?: FarRegion): Promise<{ ground: FarLayer; buildings: FarLayer; summary: string; blocks: FarBlock[] }> {
  const dem = await loadFarDem();
  const [fx0, fz0] = project(FAR_AREA.west, FAR_AREA.north);
  const [fx1, fz1] = project(FAR_AREA.east, FAR_AREA.south);
  const bounds = { x0: fx0, z0: fz0, x1: fx1, z1: fz1 };

  // Lake-level water from OSM (DEM surfaces there are hydro-flattened at ~5 m), sea from the DEM.
  const lake = new Raster(fx0, fz0, fx1, fz1, MASK_RES);
  const pond = new Raster(fx0, fz0, fx1, fz1, MASK_RES);
  const green = new Raster(fx0, fz0, fx1, fz1, MASK_RES);
  for (const e of await readOverpass('far-osm.json')) {
    const t = e.tags ?? {};
    const water = t.natural === 'water' || t.waterway === 'riverbank';
    const lines = featureLines(e, water ? undefined : 'outer');
    if (!lines.length) continue;
    if (water) {
      lake.fill(lines, (x, z) => dem(x, z) < LAKE_LEVEL_MAX);
      pond.fill(lines, (x, z) => dem(x, z) >= LAKE_LEVEL_MAX);
    } else green.fill(lines);
  }
  const isWater = (x: number, z: number) => dem(x, z) <= WATER_DEM || lake.at(x, z) > 0;
  const height = (x: number, z: number) => (isWater(x, z) ? SEABED : dem(x, z));

  const elements = await readOverpass('far-buildings.json');
  const density = new Raster(fx0, fz0, fx1, fz1, DENSITY_RES);
  const coverage = new Float32Array(density.w * density.h);
  for (const e of elements) {
    if (e.type !== 'way' || !e.geometry || !e.tags?.building) continue;
    const ring = toLine(e.geometry);
    const [cx, cz] = ring[0];
    const c = Math.floor((cx - fx0) / DENSITY_RES);
    const r = Math.floor((cz - fz0) / DENSITY_RES);
    if (c >= 0 && r >= 0 && c < density.w && r < density.h) coverage[r * density.w + c] += Math.abs(ringArea(ring)) / DENSITY_RES ** 2;
  }
  for (let k = 0; k < coverage.length; k++) density.data[k] = Math.round(Math.min(1, coverage[k]) * 255);

  const out = new THREE.Color();
  const color = (x: number, z: number, h: number) => {
    if (h <= SEABED) return out.copy(GROUND_SEABED);
    if (pond.at(x, z)) return out.copy(GROUND_POND);
    const slope = Math.hypot(dem(x + MASK_RES, z) - dem(x - MASK_RES, z), dem(x, z + MASK_RES) - dem(x, z - MASK_RES)) / (2 * MASK_RES);
    const g = Math.max(green.mean(x, z, MASK_RES * 1.5), smoothstep(GREENBELT_SLOPE * 0.8, GREENBELT_SLOPE * 1.2, slope));
    // Dense blocks read as pavement and roofs; houses under street trees as grey-green.
    const built = smoothstep(0.12, 0.35, density.mean(x, z, DENSITY_RES) / 255);
    return out.copy(GROUND_LEAFY).lerp(GROUND_URBAN, built).lerp(GROUND_GREEN, g);
  };
  const groundSoup = region
    ? buildRegionOuterGround(region, height, color, bounds)
    : buildGround(terrain, ground, height, color, bounds);

  const groundAt = (x: number, z: number) => (isWater(x, z) ? 0 : dem(x, z));
  const { big, small, count, blocks } = buildBuildings(elements, groundAt, region);
  const lakeRange = (_minX: number, _minZ: number, maxX: number) => (maxX > 5200 ? LAKE_RANGE : GROUND_RANGE);
  const groundLayer = pack([{ soup: groundSoup, range: lakeRange }]);
  const buildingLayer = pack([
    { soup: big, range: (_minX: number, _minZ: number, maxX: number) => (maxX > 5200 ? LAKE_RANGE : BIG_RANGE) },
    { soup: small, range: SMALL_RANGE },
  ]);
  const summary = `far field: ground ${(groundLayer.idx.length / 3 / 1000).toFixed(0)}k tris, ${count} buildings `
    + `${(buildingLayer.idx.length / 3 / 1000).toFixed(0)}k tris (${(small.idx.length / 3 / 1000).toFixed(0)}k house-tier), `
    + `${groundLayer.tiles.length / 9 + buildingLayer.tiles.length / 9} tiles`;
  return { ground: groundLayer, buildings: buildingLayer, summary, blocks };
}
