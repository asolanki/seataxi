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
 * or the outline itself for L- and U-shapes), sized from tags or by type. The core's own
 * footprints (standInFootprints) and the lattice squares' are massed the same way: they stand in
 * for a stream tile's buildings while that tile is not resident (src/farfield.ts).
 *
 * All three layers are emitted with their triangles sorted into tile squares; the tile table lets
 * the game frustum- and distance-cull each square on its own.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fromArrayBuffer } from 'geotiff';
import * as THREE from 'three';
import { CACHE_DIR, REGION, REGION_RECTS } from '../area.ts';
import { CELL, COLS, hash01, M_PER_DEG_LAT, M_PER_DEG_LON, project, ROWS, sampleGrid, SEABED, smoothstep, unproject, WATER_DEM, X0, Z0 } from './mapdata.ts';
import { BuildingUse, ringCentroid, RoofKind, type BuildingIndex } from './buildingdata.ts';
import { houseRidge, roofFromPhoto, wallFromRecord } from './buildinglook.ts';
import { joinLines } from './rings.ts';
import { onStadiumSite } from './stadiums.ts';
import { standInTag } from '../../src/streamconfig.ts';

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

/**
 * The horizon ring: real ground from the far field's edge out to this far past REGION, so
 * Bainbridge, the Kitsap shore, West Seattle and the Eastside foothills are terrain instead
 * of sky behind the fog. A 90 m DEM is plenty at 15-30 km; the mesh step is coarser still.
 */
const HORIZON_MARGIN = 30000;
export const HORIZON_DEM_RES = 90;
export const HORIZON_AREA = {
  south: REGION.south - HORIZON_MARGIN / M_PER_DEG_LAT,
  west: REGION.west - HORIZON_MARGIN / M_PER_DEG_LON,
  north: REGION.north + HORIZON_MARGIN / M_PER_DEG_LAT,
  east: REGION.east + HORIZON_MARGIN / M_PER_DEG_LON,
};
/**
 * Cache files written by `MAP_FETCH=horizon pnpm map:fetch`. Only the DEM: the Sound is sea
 * level in it, and hydro-flattened lakes are exactly flat, which is a safe water mask out here
 * (farmland at the same elevation is not flat to the centimetre over 100 m).
 */
export const HORIZON_CACHE_FILES = ['horizon-dem.json'];
/** Mesh spacing out here: 180 m from a 90 m DEM reads as a ridge, not a staircase, at 20 km. */
const HORIZON_STEP = 180;
/** Lake surfaces sit 3-12 m above the Sound and are flat to a few centimetres in 3DEP. */
const LAKE_MIN_DEM = 2.5;
const LAKE_FLAT = 0.12; // m of relief over the 5-sample window that still reads as a lake
/**
 * The far ground and the horizon layer are separate vertex buffers, so their shared edge is
 * quantised twice. Leave a hairline gap and hang a ground-coloured skirt from the horizon's
 * inner edge: the far ground's edge always ends against skirt, never sky.
 */
const HORIZON_SEAM = 4; // m between the far ground's outer boundary and the horizon's inner edge
const HORIZON_SEAM_DEPTH = 30; // m the skirt hangs below the inner edge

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
/** Draw distances: ground and far buildings out past Lake Washington's far shore. */
const GROUND_RANGE = 30000;
/** Big buildings and the towers that make a skyline read from across the lake. */
const BIG_RANGE = 8000;
const TALL_RANGE = 18000;
const TALL_BUILDING = 40; // m: taller masses are the skyline and are kept to the horizon
const SMALL_RANGE = 4500;
/** Keep one representative low-rise mass per block of this size in unloaded playable tiles. */
const STAND_IN_CELL = 45;
/** The horizon layer is a frame of coarse land; it is always in view and drawn in a few tiles. */
const HORIZON_RANGE = 60000;
const HORIZON_TILE = 20000;
/**
 * Far buildings farther than this past the highway region's edge are never drawn (the camera stays
 * inside the region; tall tiles switch on within TALL_RANGE of their bounds), so they aren't fetched.
 */
export const FAR_BUILDING_REACH = TALL_RANGE + FAR_TILE;
/** Footprints smaller than this are sheds and garages: not drawn. */
const MIN_FOOTPRINT = 55;
/** Below this footprint, and with no height or levels, a building is a house-tier mass. */
const BIG_FOOTPRINT = 600;
/** Outlines fill at least this share of their oriented box are drawn as that box. */
const BOX_FILL = 0.72;
const LEVEL_H = 3.2;
/** Tall buildings have taller floors than houses (Bellevue's 25-floor towers are ~100 m). */
const TALL_LEVEL_H = 3.9;
const TALL_LEVEL_MIN = 8; // levels: above this the floor height is an office/high-rise one
/** Gable rise per metre of the house's short span: ~35° roofs, as on Seattle's bungalows. */
const GABLE_PITCH = 0.36;

const GROUND_URBAN = new THREE.Color('#8f8b82'); // playable urban ground
const GROUND_LEAFY = new THREE.Color('#7b8a68'); // houses under street trees
const GROUND_GREEN = new THREE.Color('#6a9a58'); // parks, greenbelts
const GROUND_SEABED = new THREE.Color('#5f6f62');
const GROUND_POND = new THREE.Color('#3f6f78'); // water above lake level: reservoirs, ponds
// By build-map's Ground class, mirrored from src/materials.ts GROUND_COLORS (the walk shader
// owns the texture; the far field only needs the average colour at the stitch band).
const PLAYABLE_GROUND = [GROUND_URBAN, GROUND_GREEN, GROUND_SEABED, new THREE.Color('#7f9d56')]; // urban, park, water, lawn

const WALLS = {
  // Seattle siding: cream, grey, sage, navy, white, rust and weathered wood.
  house: ['#cfc6b4', '#bdb3a0', '#d8d2c4', '#a9a091', '#c4b8a6', '#b3b8b4', '#9aa896', '#5a6a78', '#f0ece0', '#a5644d', '#6d7a72', '#8f9ba4'],
  block: ['#bdb8ae', '#aeb0ab', '#c9c1b2', '#a39d92', '#b8ad9c', '#9fa7ab'],
  industrial: ['#b9b6ac', '#a7a59d', '#c2bfb5', '#9a9d9b'],
  tower: ['#8d9ca6', '#7d8f9b', '#a3abaf', '#6f8492'],
};
const HOUSE_ROOFS = ['#5b5753', '#6a5d55', '#4e5254', '#6f6a62', '#3f4a4e', '#7a7266'];

export interface FarLayer {
  pos: Float32Array;
  col: Uint8Array;
  idx: Uint32Array;
  /** Per vertex: the stream tile its building stands in for (src/streamconfig.ts standInTag), 0 for none. */
  tag: Int16Array;
  /** Per tile: index start, index count, bounds min xyz, bounds max xyz, draw distance. */
  tiles: Float32Array;
}

/** Plain triangle accumulator: the far field needs no facade attributes. */
class Soup {
  readonly pos: number[] = [];
  readonly col: number[] = [];
  readonly idx: number[] = [];
  readonly tag: number[] = [];
  /** The stand-in tag the next vertices carry (FarLayer.tag): set per building, 0 for land. */
  standsIn = 0;

  vert(x: number, y: number, z: number, c: THREE.Color): number {
    this.pos.push(x, y, z);
    this.tag.push(this.standsIn);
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

  /** A triangle wound to face the horizontal direction (nx, nz): gable ends and seam skirts. */
  triToward(a: number, b: number, c: number, nx: number, nz: number) {
    const p = this.pos;
    const ux = p[b * 3] - p[a * 3], uy = p[b * 3 + 1] - p[a * 3 + 1], uz = p[b * 3 + 2] - p[a * 3 + 2];
    const vx = p[c * 3] - p[a * 3], vy = p[c * 3 + 1] - p[a * 3 + 1], vz = p[c * 3 + 2] - p[a * 3 + 2];
    if ((uy * vz - uz * vy) * nx + (ux * vy - uy * vx) * nz >= 0) this.idx.push(a, b, c);
    else this.idx.push(a, c, b);
  }
}

// ---------- inputs ----------
type LatLon = { lat: number; lon: number };
export type OverpassElement =
  | { type: 'way'; id: number; tags?: Record<string, string>; geometry?: LatLon[] }
  | { type: 'relation'; id: number; tags?: Record<string, string>; members?: { type: string; role: string; geometry?: LatLon[] }[] };

export async function readOverpass(file: string): Promise<OverpassElement[]> {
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

/** Bilinear sampler over a GeoTIFF written by `export3dep`, indexed by its JSON sidecar. */
async function readDem(indexFile: string) {
  const { file } = JSON.parse(await readFile(new URL(indexFile, CACHE_DIR), 'utf8')) as { file: string };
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
 * The far field's ground around the highway region: a ring from the outside of the region's
 * rectangles (REGION_RECTS) to FAR_AREA. Its inner edge underlaps the region's own ground by a
 * few meters and takes the region's height (and tint where available), so the two surfaces
 * share one continuous edge instead of the far field running underneath the whole region. The
 * ring's grid spans the rectangles' bounding box; cells in a notch between them (outside the
 * union) are far ground like any other.
 */
function buildRegionOuterGround(
  region: FarRegion,
  height: (x: number, z: number) => number,
  color: (x: number, z: number, h: number) => THREE.Color,
  water: (x: number, z: number) => boolean,
  bounds: { x0: number; z0: number; x1: number; z1: number },
): { soup: Soup; bounds: { x0: number; z0: number; x1: number; z1: number } } {
  const rects = REGION_RECTS.map((r) => {
    const [x0, z0] = project(r.west, r.north);
    const [x1, z1] = project(r.east, r.south);
    return { x0, z0, x1, z1 };
  });
  const rx0 = Math.min(...rects.map((r) => r.x0));
  const rz0 = Math.min(...rects.map((r) => r.z0));
  const rx1 = Math.max(...rects.map((r) => r.x1));
  const rz1 = Math.max(...rects.map((r) => r.z1));
  const pad = 6;
  const inRegionPad = (x: number, z: number) => rects.some((r) => x >= r.x0 - pad && x <= r.x1 + pad && z >= r.z0 - pad && z <= r.z1 + pad);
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
    const inside = inRegionPad(x, z);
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
      if (rects.some((r) => cx > r.x0 && cx < r.x1 && cz > r.z0 && cz < r.z1)) continue;
      // Water cells sit on the seabed and the sea plane hides them; skip them rather than draw
      // geometry no pixel ever reaches. Cells touching the region keep their underlap band.
      const [x0, x1, z0, z1] = [ax.v[i], ax.v[i + 1], az.v[j], az.v[j + 1]];
      if (!inRegionPad(x0, z0) && !inRegionPad(x1, z0) && !inRegionPad(x0, z1) && !inRegionPad(x1, z1)
        && water(x0, z0) && water(x1, z0) && water(x0, z1) && water(x1, z1)) continue;
      const a = at(i, j);
      const b = at(i + 1, j);
      const c = at(i + 1, j + 1);
      const d = at(i, j + 1);
      soup.triUp(a, b, c);
      soup.triUp(a, c, d);
    }
  }
  return { soup, bounds: { x0: ax.v[0], z0: az.v[0], x1: ax.v[nx - 1], z1: az.v[az.v.length - 1] } };
}

function buildGround(
  terrain: Float32Array,
  ground: Uint8Array,
  height: (x: number, z: number) => number,
  color: (x: number, z: number, h: number) => THREE.Color,
  water: (x: number, z: number) => boolean,
  bounds: { x0: number; z0: number; x1: number; z1: number },
): { soup: Soup; bounds: { x0: number; z0: number; x1: number; z1: number } } {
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
        // The sea plane covers every water cell; emitting seabed there only feeds the depth buffer.
        if (water(x0, z0) && water(x1, z0) && water(x0, z1) && water(x1, z1)) continue;
        const a = at(i, j);
        const b = at(i + 1, j);
        const c = at(i + 1, j + 1);
        const d = at(i, j + 1);
        soup.triUp(a, b, c);
        soup.triUp(a, c, d);
      }
    }
  }
  return { soup, bounds: { x0: ax.v[0], z0: az.v[0], x1: ax.v[nx - 1], z1: az.v[az.v.length - 1] } };
}

/**
 * The horizon frame: coarse land from just outside the far ground's outer edge to HORIZON_AREA.
 * Water triangles are left to the sea plane, so this ring is a land silhouette (Bainbridge,
 * Kitsap, West Seattle, the Eastside hills) under its own haze. Its inner edge carries a short
 * vertical skirt into the seam with the far ground's separately quantised outer edge.
 */
function buildHorizonGround(
  farBounds: { x0: number; z0: number; x1: number; z1: number },
  outer: { x0: number; z0: number; x1: number; z1: number },
  height: (x: number, z: number) => number,
  color: (x: number, z: number, h: number) => THREE.Color,
  water: (x: number, z: number) => boolean,
): Soup {
  const inner = {
    x0: farBounds.x0 - HORIZON_SEAM,
    z0: farBounds.z0 - HORIZON_SEAM,
    x1: farBounds.x1 + HORIZON_SEAM,
    z1: farBounds.z1 + HORIZON_SEAM,
  };
  // Uniform coarse grid, plus the hole's exact edges so the seam skirt can follow them.
  const lines = (a0: number, a1: number, edge0: number, edge1: number) => {
    const n = Math.max(1, Math.round((a1 - a0) / HORIZON_STEP));
    const step = (a1 - a0) / n;
    const v: number[] = [];
    for (let k = 0; k <= n; k++) v.push(a0 + k * step);
    for (const e of [edge0, edge1]) {
      const k = v.findIndex((x) => x > e);
      if (k < 0) v.push(e);
      else v.splice(k, 0, e);
    }
    return v;
  };
  const xs = lines(outer.x0, outer.x1, inner.x0, inner.x1);
  const zs = lines(outer.z0, outer.z1, inner.z0, inner.z1);
  const nx = xs.length;
  const soup = new Soup();
  const grid = new Int32Array(nx * zs.length).fill(-1);
  const at = (i: number, j: number) => {
    const g = j * nx + i;
    if (grid[g] >= 0) return grid[g];
    const x = xs[i];
    const z = zs[j];
    const h = height(x, z);
    grid[g] = soup.vert(x, h, z, color(x, z, h));
    return grid[g];
  };
  for (let j = 0; j + 1 < zs.length; j++) {
    for (let i = 0; i + 1 < nx; i++) {
      const cx = (xs[i] + xs[i + 1]) / 2;
      const cz = (zs[j] + zs[j + 1]) / 2;
      if (cx > inner.x0 && cx < inner.x1 && cz > inner.z0 && cz < inner.z1) continue;
      const [x0, x1, z0, z1] = [xs[i], xs[i + 1], zs[j], zs[j + 1]];
      if (water(x0, z0) && water(x1, z0) && water(x0, z1) && water(x1, z1)) continue;
      const a = at(i, j);
      const b = at(i + 1, j);
      const c = at(i + 1, j + 1);
      const d = at(i, j + 1);
      soup.triUp(a, b, c);
      soup.triUp(a, c, d);
    }
  }

  const below = (top: number, y: number) => {
    soup.pos.push(soup.pos[top * 3], y, soup.pos[top * 3 + 2]);
    soup.col.push(soup.col[top * 3], soup.col[top * 3 + 1], soup.col[top * 3 + 2]);
    return soup.pos.length / 3 - 1;
  };
  // Skirt the four inner edges: the 4 m seam to the far layer must read as ground, never water.
  const curtain = (i0: number, i1: number, j: number, nx2: number, nz2: number) => {
    for (let i = i0; i < i1; i++) {
      const a = at(i, j);
      const b = at(i + 1, j);
      const ba = below(a, soup.pos[a * 3 + 1] - HORIZON_SEAM_DEPTH);
      const bb = below(b, soup.pos[b * 3 + 1] - HORIZON_SEAM_DEPTH);
      soup.triToward(a, b, bb, nx2, nz2);
      soup.triToward(a, bb, ba, nx2, nz2);
    }
  };
  const jx0 = xs.indexOf(inner.x0);
  const jx1 = xs.indexOf(inner.x1);
  const jz0 = zs.indexOf(inner.z0);
  const jz1 = zs.indexOf(inner.z1);
  curtain(jx0, jx1, jz0, 0, 1); // north inner edge, facing south into the far field
  curtain(jx0, jx1, jz1, 0, -1); // south
  const curtainZ = (j0: number, j1: number, i: number, nx2: number, nz2: number) => {
    for (let j = j0; j < j1; j++) {
      const a = at(i, j);
      const b = at(i, j + 1);
      const ba = below(a, soup.pos[a * 3 + 1] - HORIZON_SEAM_DEPTH);
      const bb = below(b, soup.pos[b * 3 + 1] - HORIZON_SEAM_DEPTH);
      soup.triToward(a, b, bb, nx2, nz2);
      soup.triToward(a, bb, ba, nx2, nz2);
    }
  };
  curtainZ(jz0, jz1, jx0, 1, 0); // west inner edge, facing east
  curtainZ(jz0, jz1, jx1, -1, 0); // east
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
  // A tower's floors are office-high; 3.2 m would turn Bellevue's 25-floor towers into 80 m
  // blocks when they are ~100-125 m. OSM usually has levels but not height out here.
  if (levels > 0) return { h: levels * (levels >= TALL_LEVEL_MIN ? TALL_LEVEL_H : LEVEL_H) + 1, tagged: true };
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

/** A far house's pitched roof: its kind, the measured ridge bearing (else the long walls) and rise (else GABLE_PITCH). */
interface FarRoof { kind: 'gable' | 'hip'; bearing: number | null; rise: number | null }

/**
 * A pitched roof over a rectangular house: two slopes up to a ridge and either two triangular
 * gable ends or, for a hip, two end slopes. The flat roof's two triangles become six, which is
 * what makes a far house read as a house instead of a tan box, even at 3 km.
 */
function pitchedRoof(soup: Soup, ring: [number, number][], eave: number, r: FarRoof, wall: THREE.Color, roof: THREE.Color) {
  let [p0, p1, p2, p3] = ring;
  const len = (a: [number, number], b: [number, number]) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  // How well an edge runs along the ridge: the measured bearing, else simply the longer walls.
  const [bx, bz] = r.bearing === null ? [0, 0] : [Math.sin((r.bearing * Math.PI) / 180), -Math.cos((r.bearing * Math.PI) / 180)];
  const along = (a: [number, number], b: [number, number]) =>
    r.bearing === null ? len(a, b) : Math.abs((b[0] - a[0]) * bx + (b[1] - a[1]) * bz) / (len(a, b) || 1);
  if (along(p0, p1) < along(p1, p2)) [p0, p1, p2, p3] = [p1, p2, p3, p0];
  const span = len(p1, p2);
  const ridge = eave + (r.rise ?? span * GABLE_PITCH);
  const m0: [number, number] = [(p0[0] + p3[0]) / 2, (p0[1] + p3[1]) / 2];
  const m1: [number, number] = [(p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2];
  // A hip's ridge stops half a span short of each end (a pyramid on a square).
  const t = r.kind === 'hip' ? Math.min(0.5, span / 2 / (len(p0, p1) || 1)) : 0;
  const r0 = soup.vert(m0[0] + (m1[0] - m0[0]) * t, ridge, m0[1] + (m1[1] - m0[1]) * t, roof);
  const r1 = soup.vert(m1[0] + (m0[0] - m1[0]) * t, ridge, m1[1] + (m0[1] - m1[1]) * t, roof);
  const e0 = soup.vert(p0[0], eave, p0[1], roof);
  const e1 = soup.vert(p1[0], eave, p1[1], roof);
  const e2 = soup.vert(p2[0], eave, p2[1], roof);
  const e3 = soup.vert(p3[0], eave, p3[1], roof);
  soup.triUp(e0, e1, r1);
  soup.triUp(e0, r1, r0);
  soup.triUp(e3, e2, r1);
  soup.triUp(e3, r1, r0);
  if (r.kind === 'hip') {
    soup.triUp(e1, e2, r1);
    soup.triUp(e3, e0, r0);
    return;
  }
  // Gable ends: wall-coloured triangles from the short walls up to the ridge, facing outward.
  const cx = (p0[0] + p1[0] + p2[0] + p3[0]) / 4;
  const cz = (p0[1] + p1[1] + p2[1] + p3[1]) / 4;
  const cap = (a: [number, number], b: [number, number], top: number) => {
    const ia = soup.vert(a[0], eave, a[1], wall);
    const ib = soup.vert(b[0], eave, b[1], wall);
    soup.triToward(ia, ib, top, (a[0] + b[0]) / 2 - cx, (a[1] + b[1]) / 2 - cz);
  };
  cap(p0, p3, r0);
  cap(p1, p2, r1);
}

function extrude(
  soup: Soup,
  ring: [number, number][],
  base: number,
  top: number,
  wall: THREE.Color,
  roof: THREE.Color,
  pitched: FarRoof | null = null,
) {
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
  if (pitched && ring.length === 4) {
    pitchedRoof(soup, ring, top, pitched, wall, roof);
    return;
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

/** A far-field building as buildBuildings draws it. */
export interface FarFootprint { id: number; ring: [number, number][]; tags: Record<string, string>; area: number }

/**
 * The far field's buildings: one ring per element (a relation's largest outer ring stands in for
 * the whole building), clear of the playable map, sheds and garages left out. The building fetch
 * (buildingfetch.ts) measures exactly these, so it reads them through here.
 */
export function farFootprints(elements: OverpassElement[]): FarFootprint[] {
  const out: FarFootprint[] = [];
  const seen = new Set<string>();
  for (const e of elements) {
    const key = `${e.type}${e.id}`;
    if (seen.has(key) || !e.tags?.building || e.tags.building === 'no' || e.tags.building === 'roof') continue;
    seen.add(key);
    const lines = featureLines(e, 'outer');
    if (!lines.length) continue;
    const ring = lines.reduce((a, b) => (Math.abs(ringArea(b)) > Math.abs(ringArea(a)) ? b : a));
    if (ring.length < 3 || ring.some(([x, z]) => inPlayable(x, z))) continue;
    const area = Math.abs(ringArea(ring));
    if (area >= MIN_FOOTPRINT) out.push({ id: e.id, ring, tags: e.tags, area });
  }
  return out;
}

/**
 * The core's building outlines as far masses: what the page draws over the core's tiles until
 * they stream in. Sheds and garages are left out as in farFootprints, and so are the outlines a
 * hand-built landmark replaces (`skip`, by name): a mass would stand where the landmark's own
 * shape is not.
 */
export function standInFootprints(outlines: readonly { id: number; outer: [number, number][]; tags: Record<string, string> }[], skip: ReadonlySet<string>): FarFootprint[] {
  const out: FarFootprint[] = [];
  for (const { id, outer, tags } of outlines) {
    if (outer.length < 3 || (tags.name && skip.has(tags.name))) continue;
    const area = Math.abs(ringArea(outer));
    if (area >= MIN_FOOTPRINT) out.push({ id, ring: outer, tags, area });
  }
  return out;
}

function buildBuildings(
  footprints: readonly FarFootprint[],
  standIns: readonly FarFootprint[],
  groundAt: (x: number, z: number) => number,
  region?: FarRegion,
  measured?: BuildingIndex,
): {
  big: Soup; tall: Soup; small: Soup; count: number; standInCount: number; blocks: FarBlock[]; stadiumParts: number;
  sources: Record<'tagged' | 'lidar' | 'assessor' | 'estimated', number>;
} {
  const big = new Soup();
  const tall = new Soup();
  const small = new Soup();
  const blocks: FarBlock[] = [];
  const sources = { tagged: 0, lidar: 0, assessor: 0, estimated: 0 };
  let count = 0;
  let standInCount = 0;
  let stadiumParts = 0;
  const lowStandIns = new Map<string, {
    id: number; score: number; corners: [number, number][]; base: number; top: number;
    tag: number; wall: THREE.Color; roof: THREE.Color; source: keyof typeof sources;
  }>();
  for (let i = 0; i < footprints.length + standIns.length; i++) {
    const standIn = i >= footprints.length;
    const { id, tags, area, ring: outline } = standIn ? standIns[i - footprints.length] : footprints[i];
    // Lumen Field and T-Mobile Park are built whole in the region (stadiums.ts): their stands,
    // roof parts and annexes in OSM would stand inside them as plain blocks.
    const [mx, mz] = outline.reduce((s, [x, z]) => [s[0] + x / outline.length, s[1] + z / outline.length], [0, 0]);
    if (onStadiumSite(mx, mz)) {
      stadiumParts++;
      continue;
    }
    let ring = outline;
    const seed = hash01(id);
    const data = measured?.find(outline) ?? null;
    const est = buildingHeight(tags, area, seed);
    const box = orientedBox(ring);
    if (box.area / area < 1 / BOX_FILL || ring.length > 48) ring = box.corners;
    let base = Infinity;
    let inRegion = false;
    for (const [x, z] of ring) {
      if (region?.inside(x, z)) inRegion = true;
      base = Math.min(base, region?.inside(x, z) ? region.groundAt(x, z) : groundAt(x, z));
    }
    base = Math.max(base, 0) - 1; // houseboats and piers stand on the water, not the seabed
    // Heights: an explicit OSM height, then lidar, then the assessor's storeys, then OSM levels
    // and the estimate. Measured heights stand on the ground at the building's middle, where the
    // lidar measured them from (the walls still reach down to the lowest corner).
    const [cx, cz] = ringCentroid(outline);
    const mid = Math.max(base + 1, region?.inside(cx, cz) ? region.groundAt(cx, cz) : groundAt(cx, cz));
    const explicit = parseFloat(tags.height ?? '') > 2;
    const lidar = !explicit && data && Number.isFinite(data.top) && Number.isFinite(data.ground) ? data : null;
    let top = base + 1 + est.h;
    let source: keyof typeof sources = est.tagged ? 'tagged' : 'estimated';
    if (lidar) {
      const flat = (lidar.roof === RoofKind.Flat || lidar.roof === RoofKind.Skillion) && area >= 150;
      top = mid + (flat ? lidar.level : lidar.top) - lidar.ground;
      source = 'lidar';
    } else if (!est.tagged && data && data.storeys > 0) {
      top = mid + (data.use === BuildingUse.Residential ? houseRidge(data.storeys) : data.storeys * LEVEL_H + 1);
      source = 'assessor';
    }
    top = Math.max(top, base + 2);
    const h = top - base - 1;
    const type = tags.building;
    const residential = type === 'house' || type === 'detached' || type === 'semidetached_house' || type === 'terrace' || type === 'bungalow' || type === 'residential';
    // Tagged or not, a small low mass on a residential footprint is a house: same siding and
    // pitched roof. Untagged small blocks in the suburbs are the bulk of the far field.
    const house = area < BIG_FOOTPRINT && h < 14 && (residential || !est.tagged);
    // A house's roof: the measured gable or hip, else a gable along the long walls; flat where
    // the lidar saw a flat roof. A measured top is the ridge, so the walls stop below it.
    let pitched: FarRoof | null = null;
    let eave = top;
    if (house && ring.length === 4 && lidar?.roof !== RoofKind.Flat && lidar?.roof !== RoofKind.Skillion) {
      const shaped = lidar && (lidar.roof === RoofKind.Gable || lidar.roof === RoofKind.Hip);
      const span = Math.min(Math.hypot(ring[1][0] - ring[0][0], ring[1][1] - ring[0][1]), Math.hypot(ring[2][0] - ring[1][0], ring[2][1] - ring[1][1]));
      const rise = shaped ? lidar.rise : span * GABLE_PITCH;
      pitched = { kind: shaped && lidar.roof === RoofKind.Hip ? 'hip' : 'gable', bearing: shaped ? lidar.bearing : null, rise };
      if (source === 'lidar' || source === 'assessor') eave = Math.max(base + 2, top - rise);
    }
    if (standIn && h < TALL_BUILDING) {
      // At distance, building volume reads before the roofline. Retain the strongest silhouette
      // in each neighbourhood cell as a box; surveyed towers still use their full outline.
      const key = `${Math.floor(cx / STAND_IN_CELL)},${Math.floor(cz / STAND_IN_CELL)}`;
      const score = area * h;
      const previous = lowStandIns.get(key);
      if (!previous || score > previous.score || (score === previous.score && id < previous.id)) {
        const colors = buildingColors(tags, h, house, seed);
        lowStandIns.set(key, {
          id, score, corners: box.corners, base, top, tag: standInTag(cx, cz), source,
          wall: wallFromRecord(data, house, seed) ?? colors.wall,
          roof: (data?.colour ? roofFromPhoto(data.colour, house) : null) ?? colors.roof,
        });
      }
    } else {
      const colors = buildingColors(tags, h, house, seed);
      const wall = wallFromRecord(data, house, seed) ?? colors.wall;
      const roof = (data?.colour ? roofFromPhoto(data.colour, house) : null) ?? colors.roof;
      const mass = house ? small : h >= TALL_BUILDING ? tall : big;
      mass.standsIn = standInTag(cx, cz);
      extrude(mass, ring, base, eave, wall, roof, pitched);
      count++;
      sources[source]++;
      if (standIn) standInCount++;
    }
    // A building the car can reach from a highway gets a plain box collider. Far from a road it
    // is scenery only: the car cannot get there.
    if (region && inRegion && ring.some(([x, z]) => region.nearRoad(x, z, 80))) {
      const collider = orientedBox(ring).corners;
      const ccx = collider.reduce((s, p) => s + p[0], 0) / 4;
      const ccz = collider.reduce((s, p) => s + p[1], 0) / 4;
      const [ux, uz] = [collider[1][0] - collider[0][0], collider[1][1] - collider[0][1]];
      const [vx, vz] = [collider[3][0] - collider[0][0], collider[3][1] - collider[0][1]];
      blocks.push({
        x: ccx, z: ccz, y0: base, y1: eave,
        hx: Math.hypot(ux, uz) / 2, hz: Math.hypot(vx, vz) / 2,
        yaw: Math.atan2(ux, uz),
      });
    }
  }
  for (const { corners, base, top, tag, wall, roof, source } of lowStandIns.values()) {
    small.standsIn = tag;
    extrude(small, corners, base, top, wall, roof);
    sources[source]++;
  }
  return { big, tall, small, count: count + lowStandIns.size, standInCount: standInCount + lowStandIns.size, blocks, stadiumParts, sources };
}

// ---------- packing ----------
/** Sort triangles into tile squares and emit one buffer set plus the tile table. */
function pack(layers: {
  soup: Soup;
  range: number | ((minX: number, minZ: number, maxX: number, maxZ: number) => number);
  /** Tile square for this soup; the horizon ring is one coarse surface and needs few draws. */
  tileSize?: number;
}[]): FarLayer {
  const verts = layers.reduce((n, l) => n + l.soup.pos.length / 3, 0);
  const pos = new Float32Array(verts * 3);
  const col = new Uint8Array(verts * 3);
  const tag = new Int16Array(verts);
  const idx = new Uint32Array(layers.reduce((n, l) => n + l.soup.idx.length, 0));
  const tiles: number[] = [];
  let base = 0;
  let at = 0;
  for (const { soup, range, tileSize = FAR_TILE } of layers) {
    const p = soup.pos;
    pos.set(p, base * 3);
    col.set(soup.col, base * 3);
    tag.set(soup.tag, base);
    const byTile = new Map<string, number[]>();
    for (let t = 0; t < soup.idx.length; t += 3) {
      const [a, b, c] = [soup.idx[t] * 3, soup.idx[t + 1] * 3, soup.idx[t + 2] * 3];
      const key = `${Math.floor((p[a] + p[b] + p[c]) / 3 / tileSize)},${Math.floor((p[a + 2] + p[b + 2] + p[c + 2]) / 3 / tileSize)}`;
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
  return { pos, col, idx, tag, tiles: new Float32Array(tiles) };
}

/**
 * `terrain`/`ground`: the finished playable terrain grid and its ground classes; the far field's
 * inner edge copies them so the two meet exactly. The horizon ring is a third, coarser layer from
 * the far field's edge out to HORIZON_AREA, so the far shores are real ground. `standIns`: the
 * core's footprints (standInFootprints), massed with the far buildings on the playable terrain.
 */
export async function buildFarField(
  terrain: Float32Array,
  ground: Uint8Array,
  region?: FarRegion,
  measured?: BuildingIndex,
  standIns: readonly FarFootprint[] = [],
): Promise<{ ground: FarLayer; buildings: FarLayer; horizon: FarLayer | null; summary: string; blocks: FarBlock[] }> {
  const dem = await readDem('far-dem.json');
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

  // The horizon DEM and its lake masks: only read when `MAP_FETCH=horizon` has run.
  const horizonReady = HORIZON_CACHE_FILES.every((f) => existsSync(new URL(f, CACHE_DIR)));
  let hdem: ((x: number, z: number) => number) | null = null;
  let hlake: Raster | null = null;
  let hx0 = 0, hz0 = 0, hx1 = 0, hz1 = 0;
  if (horizonReady) {
    const horizonDem = await readDem('horizon-dem.json');
    hdem = horizonDem;
    [hx0, hz0] = project(HORIZON_AREA.west, HORIZON_AREA.north);
    [hx1, hz1] = project(HORIZON_AREA.east, HORIZON_AREA.south);
    // 3DEP hydro-flattens lakes to a constant surface; the Sound is at sea level. Sampling the
    // DEM for flat low ground finds Lake Washington's north end (4.98 m) and Lake Sammamish
    // (8.73 m) with no OSM fetch, and the whole ring's remaining flat low cells are ponds.
    hlake = new Raster(hx0, hz0, hx1, hz1, HORIZON_DEM_RES);
    for (let r = 0; r < hlake.h; r++) {
      for (let c = 0; c < hlake.w; c++) {
        const x = hx0 + (c + 0.5) * HORIZON_DEM_RES;
        const z = hz0 + (r + 0.5) * HORIZON_DEM_RES;
        const h = horizonDem(x, z);
        if (h < LAKE_MIN_DEM || h > LAKE_LEVEL_MAX) continue;
        const lo = Math.min(h, horizonDem(x - HORIZON_DEM_RES, z), horizonDem(x + HORIZON_DEM_RES, z), horizonDem(x, z - HORIZON_DEM_RES), horizonDem(x, z + HORIZON_DEM_RES));
        const hi = Math.max(h, horizonDem(x - HORIZON_DEM_RES, z), horizonDem(x + HORIZON_DEM_RES, z), horizonDem(x, z - HORIZON_DEM_RES), horizonDem(x, z + HORIZON_DEM_RES));
        if (hi - lo < LAKE_FLAT) hlake.data[r * hlake.w + c] = 1;
      }
    }
  }

  // Keep the horizon's inner band on the far DEM (clamped at its edge) so the two layers meet at
  // the same height; only past that band does the coarse DEM take over.
  const FAR_PAD = 600;
  const farSide = (x: number, z: number) => x > fx0 && x < fx1 && z > fz0 && z < fz1;
  const onFarDem = (x: number, z: number) => x > fx0 - FAR_PAD && x < fx1 + FAR_PAD && z > fz0 - FAR_PAD && z < fz1 + FAR_PAD;
  const elev = (x: number, z: number) => (hdem && !onFarDem(x, z) ? hdem(x, z) : dem(x, z));
  const lakeAt = (x: number, z: number) => (hdem && !farSide(x, z) ? hlake!.at(x, z) : lake.at(x, z));
  const isWater = (x: number, z: number) => elev(x, z) <= WATER_DEM || lakeAt(x, z) > 0;
  const height = (x: number, z: number) => (isWater(x, z) ? SEABED : elev(x, z));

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
  // Lake water reads blue wherever its surface survives (the horizon ring keeps lake levels).
  const color = (x: number, z: number, h: number) => {
    if (lakeAt(x, z) > 0) return out.copy(GROUND_POND);
    if (h <= SEABED) return out.copy(GROUND_SEABED);
    if (pond.at(x, z)) return out.copy(GROUND_POND);
    const slope = Math.hypot(elev(x + MASK_RES, z) - elev(x - MASK_RES, z), elev(x, z + MASK_RES) - elev(x, z - MASK_RES)) / (2 * MASK_RES);
    const g = Math.max(green.mean(x, z, MASK_RES * 1.5), smoothstep(GREENBELT_SLOPE * 0.8, GREENBELT_SLOPE * 1.2, slope));
    // Dense blocks read as pavement and roofs; houses under street trees as grey-green.
    const built = smoothstep(0.12, 0.35, density.mean(x, z, DENSITY_RES) / 255);
    return out.copy(GROUND_LEAFY).lerp(GROUND_URBAN, built).lerp(GROUND_GREEN, g);
  };

  const groundBuilt = region
    ? buildRegionOuterGround(region, height, color, isWater, bounds)
    : buildGround(terrain, ground, height, color, isWater, bounds);

  // The horizon ring: sea is left to the water plane/skirt; lakes keep their hydro-flattened
  // surface and are tinted water-blue, which is what a reservoir at 9 m above the Sound needs.
  const horizonSoup = hdem
    ? buildHorizonGround(
      groundBuilt.bounds,
      { x0: hx0, z0: hz0, x1: hx1, z1: hz1 },
      (x, z) => (elev(x, z) <= WATER_DEM ? SEABED : elev(x, z)),
      color,
      (x, z) => elev(x, z) <= WATER_DEM,
    )
    : null;

  // Far footprints never touch the playable grid (farFootprints); the core's stand on its terrain.
  const groundAt = (x: number, z: number) => (inPlayable(x, z) ? sampleGrid(terrain, x, z) : isWater(x, z) ? 0 : elev(x, z));
  const { big, tall, small, count, standInCount, blocks, stadiumParts, sources } = buildBuildings(farFootprints(elements), standIns, groundAt, region, measured);
  const groundLayer = pack([{ soup: groundBuilt.soup, range: GROUND_RANGE }]);
  const buildingLayer = pack([
    { soup: tall, range: TALL_RANGE },
    { soup: big, range: BIG_RANGE },
    { soup: small, range: SMALL_RANGE },
  ]);
  const horizonLayer = horizonSoup ? pack([{ soup: horizonSoup, range: HORIZON_RANGE, tileSize: HORIZON_TILE }]) : null;
  const summary = `far field: ground ${(groundLayer.idx.length / 3 / 1000).toFixed(0)}k tris, ${count} buildings (${standInCount}/${standIns.length} stand-ins kept, ${stadiumParts} on the stadium sites left to stadiums.ts; `
    + `heights: lidar ${sources.lidar}, assessor ${sources.assessor}, tagged ${sources.tagged}, estimated ${sources.estimated}) `
    + `${(buildingLayer.idx.length / 3 / 1000).toFixed(0)}k tris (${(small.idx.length / 3 / 1000).toFixed(0)}k small-tier, `
    + `${(tall.idx.length / 3 / 1000).toFixed(1)}k skyline), `
    + `${groundLayer.tiles.length / 9 + buildingLayer.tiles.length / 9} tiles`
    + (horizonLayer
      ? `; horizon ${(horizonLayer.idx.length / 3 / 1000).toFixed(0)}k tris, ${horizonLayer.tiles.length / 9} tiles`
      : '; horizon SKIPPED, its data is not fetched (MAP_FETCH=horizon pnpm map:fetch)');
  return { ground: groundLayer, buildings: buildingLayer, horizon: horizonLayer, summary, blocks };
}
