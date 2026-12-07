import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { NIGHT, bindGlyphAtlas } from './materials';
import type { GlyphAtlasMeta } from './lettering';
import type { CampMap } from './encampments';
import { Scenery } from './scenery';
import type { Neighborhood } from './streets';
import { createWater, type Water } from './water';
import { createFarField, farStandIns } from './farfield';
import { createRegion, regionStandIns, type RegionMeta } from './highways';
import { meshDecoderReady, type PackedLayerMeta } from './meshpack';
import {
  decodeStreamTile, StreamWorld, tileDistance,
  type Crop, type HeightSampler, type StreamStats, type StreamTileData, type StreamTileMeta,
} from './streamtiles';
import { Router, type Place, type RouteBackbone } from './routing';
import { completeBackbone, decodeBackbone, Districts, type DistrictMeta, type DistrictsMeta, type RouteMeta } from './districts';
import { decodeDistrict, type DistrictTables } from './tables';
import { decodeDeltas, decodeInt32, stampOf, viewOf, type BufferView } from './binview';
import { RESIDENT_RADIUS } from './streamconfig';
import type { VectorChunksMeta } from './minimap';

/**
 * The packed map index. Everything that grows with the map's area streams: the core city's
 * geometry, its 2 m terrain and rasters, its props and the scenery placed in it as 500 m tiles
 * (streamtiles.ts), the streets and the local route graph as 2 km districts (districts.ts). The
 * first drive carries only the whole-map overview rasters, the route backbone and this index; the
 * maps' vector data (vector/<id>.bin) and the street-sign atlases (signs/<id>.bin) stream per
 * district as well. A joined map's first drive carries the overview and the cliques over the core
 * only; the lattice squares' share arrives in areas.bin just after the first frame (`areas`).
 */
export interface MapMeta {
  /** This build's id: every file it wrote ends in it (src/binview.ts stampOf). */
  build: string;
  /** The full 2 m grid of the map; the core's tiles' heights are `y0 + u16 * yScale` (a lattice square's tiles carry their own: src/streamtiles.ts TileHeader.heights). */
  terrain: { cols: number; rows: number; cell: number; x0: number; z0: number; y0: number; yScale: number };
  /** The whole-map coarse terrain in map.bin (unloaded chunks and the height fallback); heights are `y0 + q * yScale`. */
  coarse: { cols: number; rows: number; cell: number; x0: number; z0: number; y0: number; yScale: number };
  /** The whole-map ground class overview, for unloaded chunks' vertex colours. */
  ground: { cols: number; rows: number; cell: number; x0: number; z0: number };
  /** Shore heights are one byte per cell: `base + q * step` metres, clamped at the top. */
  shore: { base: number; step: number };
  /** The whole-map shore overview grid (2 m near the taxi comes from resident tiles' heights). */
  shoreGrid: { cols: number; rows: number; cell: number; x0: number; z0: number };
  /** Lake-level water polygons (Lake Union, Portage Bay), projected meters, [x, z] pairs. */
  lakes: [number, number][][];
  /** The lakes as shipped: ring point counts and delta-packed decimetre planes in map.bin (decoded into `lakes`). */
  lakeRings: { counts: number[]; x: BufferView; z: BufferView };
  /** Their surface height, meters above NAVD88. */
  lakeLevel: number;
  /** Raw byte size of map.bin, so the loading screen can show real progress even when the host
   * serves the .gz file with Content-Encoding and the browser decodes it before we see it. */
  bytes: number;
  /** Packed overview rasters (terrain height deltas, ground class, shore), lake rings and the route backbone. */
  buffers: Record<string, BufferView>;
  /**
   * A joined map's areas.bin: map.bin's three overview rasters are only their `crops` over the
   * core (each in its own cells); areas.bin holds them whole, the crops zeroed, and the deferred
   * districts' cliques (RouteMeta.deferred). Absent on a map of the core alone.
   */
  areas?: { bytes: number; crops: Record<'coarse' | 'ground' | 'shore', Crop>; buffers: Record<'heights' | 'ground' | 'shore', BufferView> };
  /** The streamed core: tile size and every tile's id, min corner and compressed size. */
  tiles: { size: number; list: StreamTileMeta[] };
  /** The streamed districts: lattice and every district's id, cell, size and route-node range. */
  districts: DistrictsMeta;
  /** The route backbone's sections in map.bin. */
  route: RouteMeta;
  /** Present when the build had far-field data; fetched after the core ring is in. */
  far: PackedLayerMeta[] | null;
  /** The deferred highway region outside AREA: its layers; props and collider boxes come with region.json. */
  region: Pick<RegionMeta, 'layers'> | null;
  spawn: { x: number; z: number; yaw: number };
  /** The vector map's 2 km chunks (minimap and full map), fetched as the views need them. */
  vector: VectorChunksMeta;
  /** The core grid and every street's extent: what the full map fits at its widest. */
  streetBounds: { x0: number; z0: number; x1: number; z1: number };
  /**
   * Squares the far ground and the highway region must not draw or collide over (a joined map's
   * lattice squares, which stand where the core's far field and region were built;
   * scripts/build-map.ts joins them). Absent on a map of the core alone.
   */
  farHoles?: { x0: number; z0: number; x1: number; z1: number }[];
  /** Where each character sits in the storefront glyph atlas, public/map/glyphs.bin (scripts/lib/glyphatlas.ts). */
  glyphs: GlyphAtlasMeta;
  /** Sidewalk spots where someone may be sitting or lying: 8 floats each (scripts/lib/sitters.ts, src/sitters.ts). */
  sitters: number[];
  /** The encampment sites in each sweep state (scripts/lib/encampments.ts). */
  encampments: CampMap;
  /** Fare stops: a route node, and the node a waiting rider faces. */
  places: Place[];
  neighborhoods: Neighborhood[];
  /** Monorail beam tops (x, y, z per point), one polyline per track. */
  monorail: number[][];
  /** The Dick's Drive-Ins (scripts/lib/dicks.ts): absent from maps built before them. */
  dicks?: DicksSite[];
  /** Where people stand at the hero records' stalls and walls (scripts/lib/hero.ts): absent from maps built before them. */
  crowds?: CrowdLine[];
  attribution: string;
}

/** A Dick's place: its parking lots and the lines at its order windows, world metres. */
export interface DicksSite {
  place: string;
  /** Lot outlines as flat [x, z, x, z, ...] rings. */
  lots: number[][];
  /** One line per window: [headX, headZ, tailX, tailZ], head at the glass. */
  queues: number[][];
}

/** People standing at a stall row or a wall, busiest by day (src/streetlife.ts). */
export interface CrowdLine {
  /** From one end to the other, world metres: [x, z, x, z]; a queue's head is the first end. */
  line: [number, number, number, number];
  /** queue: one behind another, facing its head; browse: side by side, facing `face`. */
  kind: 'queue' | 'browse';
  /** Unit direction (x, z) toward the stalls or the wall. */
  face: [number, number];
}

/** The decoded overview rasters. Geometry, 2 m rasters and props arrive with the stream tiles. */
export interface MapData {
  /** Coarse heights in metres, row-major on meta.coarse. */
  heights: Float32Array;
  /** Ground class, one byte per cell on meta.ground. */
  ground: Uint8Array;
  /** Shoreline heights, one byte per cell on meta.shoreGrid (see meta.shore). */
  shore: Uint8Array;
  /** The route graph's first-drive part. */
  backbone: RouteBackbone;
}

/** What `loadMap` hands to `buildMap`, plus the load milestone for the boot-time budget. */
export interface MapPayload {
  meta: MapMeta;
  data: MapData;
  /** The spawn ring's tiles, decoded before the first frame so the taxi lands on a built street. */
  tiles: StreamTileData[];
  /** The spawn ring's districts: street tables and local graph under the taxi from frame one. */
  districts: DistrictTables[];
  /** performance.now() when the map had finished downloading and decoding. */
  loadedAt: number;
}

/** Progress callback: bytes (or maps) loaded, total if known (0 = unknown), and a status label. */
export type LoadReport = (loaded: number, total: number, label: string) => void;

/** How much of the world a device keeps resident and draws (see RenderTier in perf.ts). */
export interface WorldBudget {
  /** Tile streaming: load and unload rings (m) and decode time per frame (ms). */
  loadRadius: number;
  unloadRadius: number;
  decodeMs: number;
  /** Time per frame (ms) for building the deferred far field and region, in tasks of at most TASK_MS. */
  deferMs: number;
  /** Far-field reach (m) of the house tier and the block tier. */
  houseRange: number;
  blockRange: number;
  /** The angle (rad, about a pixel) the far field's and the stream tiles' simplified meshes may stray by; 0 draws them in full everywhere. */
  farLodAngle: number;
  /** Terrain chunks switch to their two coarsest levels at the build's distances times this. */
  terrainLodScale: number;
  /** How far from the taxi (m) trees and street furniture still cast shadows. */
  propShadowRange: number;
  /** Where canopy leaves its full detail and where the far silhouettes take over (m; src/scenery.ts setTreeDetail). */
  canopyRange: number;
  canopyFar: number;
  /** Kits draw to this share of their range (src/scenery.ts setKitRangeScale). */
  kitRangeScale: number;
}

export interface MapRuntime {
  water: Water;
  /** Hide small props far from or out of view of the camera and stream the core tiles; call once per frame, after the camera's last change. */
  updateProps(camera: THREE.Camera): void;
  /** 0 = day, 1 = night: lit windows and street lamps. */
  setNight(n: number): void;
  /** Whole-map coarse heights (see MapData); the 2 m building footprints ride in the tiles (`terrain.footprintAt`). */
  heights: Float32Array;
  /** Stand-ins for the deferred region's and far field's materials, for the loading screen's shader warm-up. */
  standIns(): THREE.Object3D[];
  /**
   * Terrain heights for traffic, people and camps: 2 m detail where a tile is resident, else the
   * 8 m coarse grid. `grid` carries the full-resolution bounds.
   */
  terrain: HeightSampler;
  /**
   * Fetch and add the far-field land and building masses. Call once, after the first frame:
   * the download and the per-layer normal passes are spread over frames so driving is not stalled.
   * It waits for the core city's near ring first, so the 18 MB ring cannot starve the colliders.
   */
  loadFarField(): Promise<void>;
  /**
   * Call with the taxi's position before the physics step. A teleport starts priority loading at
   * the destination; the return value is true until its tiles (and colliders) are in, and the
   * caller must zero the car's velocities on those frames.
   */
  streamHold(x: number, z: number): boolean;
  /** Resident tile counts, bytes and colliders, for the dev overlay and tests. */
  streamStats(): StreamStats;
  /** True when every tile overlapping (x, z) is in the world, colliders included. */
  readyAt(x: number, z: number): boolean;
  /** Resolve when every tile within `radius` of (x, z) is resident; it waits, it does not move the stream there. */
  waitForArea(x: number, z: number, radius?: number): Promise<void>;
  /** Smaller rings, shorter far-field reach and fewer prop shadows for a phone; call before the first frame, or any time. */
  setBudget(budget: WorldBudget): void;
  /** The route graph: backbone always, each district's local graph while it is loaded. */
  router: Router;
  /** The streamed districts (streets, signals, local graph); `update` it once per frame with the taxi's position. */
  districts: Districts;
  /** The streamed core (resident tiles' rasters for the minimap and water). */
  stream: StreamWorld;
  /**
   * Resolves once a joined map's areas.bin is in (the squares' overview and route cliques,
   * fetched once the first drive is); at once on a map of the core alone. Fares and timed runs wait for it:
   * they price and route across the whole map.
   */
  complete: Promise<void>;
  /** True once `complete` has resolved. */
  readonly isComplete: boolean;
}

/** Yield until just after the next animation frame, so deferred work runs as its own task between frames. */
async function nextFrame(): Promise<void> {
  await new Promise<void>((resolve) => {
    // Background tabs throttle requestAnimationFrame to nothing; the timer keeps the deferred
    // far-field load moving (while the first callback to arrive wins).
    const timer = setTimeout(resolve, 100);
    requestAnimationFrame(() => {
      clearTimeout(timer);
      setTimeout(resolve, 0);
    });
  });
}

/**
 * Run a build's steps in one task of `perFrame()` ms after every frame, timed here with
 * performance.now, until they are done; a step overruns its task by at most one step. (More,
 * shorter tasks per frame gain nothing: the browser draws a frame between any two of them.)
 */
async function runSliced(steps: Iterator<void>, perFrame: () => number): Promise<void> {
  for (;;) {
    await nextFrame();
    const until = performance.now() + perFrame();
    do {
      if (steps.next().done) return;
    } while (performance.now() < until);
  }
}

/** Download one stream tile (gzip on the wire, plain sibling as the fallback). */
function fetchStreamTile(tile: StreamTileMeta): Promise<ArrayBuffer> {
  return fetchPacked(`/map/tiles/${tile.id}.bin.gz`, `/map/tiles/${tile.id}.bin`);
}

/** Download one district blob. */
function fetchDistrict(district: DistrictMeta): Promise<ArrayBuffer> {
  return fetchPacked(`/map/districts/${district.id}.bin.gz`, `/map/districts/${district.id}.bin`);
}

/** Distance from a point to a district's square (0 inside). */
function districtDistance(meta: DistrictsMeta, d: DistrictMeta, x: number, z: number): number {
  const x0 = meta.x0 + d.i * meta.size;
  const z0 = meta.z0 + d.j * meta.size;
  return Math.hypot(Math.max(x0 - x, 0, x - (x0 + meta.size)), Math.max(z0 - z, 0, z - (z0 + meta.size)));
}

/**
 * Download and decode the playable map: the index, the heightfield and the spawn ring's tiles.
 * The index arrives first, so the spawn tiles download in parallel with map.bin. The rest of the
 * city streams after the first frame; the far field is not part of this call.
 */
export async function loadMap(report?: LoadReport): Promise<MapPayload> {
  // The index is small and arrives first; it carries the decoded size of the geometry file, which
  // is what the progress bar counts when the host sets Content-Encoding and the browser inflates
  // the .gz before handing it to us.
  let decodedBytes = 0;
  let lastLoaded = 0;
  let lastTotal = 0;
  const tracked: LoadReport = (loaded, total, label) => {
    lastLoaded = loaded;
    lastTotal = total;
    report?.(loaded, total, label);
  };
  const metaPromise = fetchJson<MapMeta>('/map/map.json.gz', '/map/map.json').then((meta) => {
    decodedBytes = meta.bytes;
    mapBuild = meta.build;
    return meta;
  });
  const binPromise = fetchPacked('/map/map.bin.gz', '/map/map.bin', tracked, 'Downloading Seattle', () => decodedBytes);
  const meta = await metaPromise;
  // The spawn ring is what the first frame needs: its buildings, decks, colliders, props and the
  // street surface under the taxi, and the districts under it (streets for traffic and the street
  // names, the local route graph). Fetch them while map.bin is still in flight.
  const spawnTiles = meta.tiles.list.filter((tile) => tileDistance(tile, meta.tiles.size, meta.spawn.x, meta.spawn.z) <= RESIDENT_RADIUS);
  const spawnDistricts = meta.districts.list.flatMap((d, index) => (districtDistance(meta.districts, d, meta.spawn.x, meta.spawn.z) <= RESIDENT_RADIUS ? [{ d, index }] : []));
  const tileTotal = spawnTiles.reduce((sum, tile) => sum + tile.bytes, 0) + spawnDistricts.reduce((sum, { d }) => sum + d.bytes, 0);
  let tileLoaded = 0;
  const tilesPromise = Promise.all(spawnTiles.map(async (tile) => {
    const buffer = await fetchStreamTile(tile);
    tileLoaded += tile.bytes;
    report?.(Math.min(tileLoaded, tileTotal), tileTotal, 'Bringing in the city');
    return decodeStreamTile(buffer, tile, meta.glyphs, meta.terrain);
  }));
  const districtsPromise = Promise.all(spawnDistricts.map(async ({ d, index }) => {
    const buffer = await fetchDistrict(d);
    tileLoaded += d.bytes;
    report?.(Math.min(tileLoaded, tileTotal), tileTotal, 'Bringing in the city');
    return decodeDistrict(buffer, index);
  }));
  // The spawn tiles' colliders decode with the meshopt decoder when they are attached.
  const [bin, tiles, districts] = await Promise.all([binPromise, tilesPromise, districtsPromise, meshDecoderReady]);
  // map.bin was already in flight before map.json named the build (a deploy can land in between).
  checkBuild('/map/map.bin', stampOf(bin));
  report?.(lastLoaded, lastTotal, 'Unpacking the map');
  const data = decodeMap(meta, bin);
  report?.(lastLoaded, lastTotal, 'Warming up the lidar');
  performance.mark('seataxi-map-loaded');
  return { meta, data, tiles, districts, loadedAt: performance.now() };
}

/** Download one 2 km chunk of the minimap's and full map's vector data (public/map/vector/<id>.bin). */
export function fetchVectorChunk(id: string): Promise<ArrayBuffer> {
  return fetchPacked(`/map/vector/${id}.bin.gz`, `/map/vector/${id}.bin`);
}

/** Read a response body, reporting byte progress as chunks arrive. */
async function readBody(res: Response, report?: LoadReport, label = '', decodedTotal?: () => number): Promise<ArrayBuffer> {
  const encodedTotal = Number(res.headers.get('content-length')) || 0;
  // With Content-Encoding set, the reader yields inflated bytes while Content-Length describes
  // the compressed file; count against the decoded size from the index instead.
  const inflated = !!res.headers.get('content-encoding');
  if (!res.body) return res.arrayBuffer();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      loaded += value.byteLength;
      if (inflated) {
        // The reader yields inflated bytes; scale the fraction onto the compressed Content-Length
        // so the screen reports wire megabytes (and the same numbers whatever the host does).
        const decoded = decodedTotal?.() ?? 0;
        if (decoded > 0 && encodedTotal > 0) report?.(Math.round((loaded / decoded) * encodedTotal), encodedTotal, label);
      } else {
        report?.(loaded, encodedTotal, label);
      }
    }
  }
  const out = new Uint8Array(loaded);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out.buffer;
}

/** The build map.json named at boot; every map file fetched after it must carry the same stamp. */
let mapBuild: string | null = null;
/** A file from another build arrived: no more map files are fetched, the page asks for a reload. */
let mapStale = false;
const staleListeners = new Set<() => void>();

/** Told once, when a map file from another build than the page's arrives (a deploy since boot). */
export function onMapStale(listener: () => void) {
  staleListeners.add(listener);
  if (mapStale) listener();
}

/** Refuse a file stamped by another build than map.json's: mixing two builds' streets, tiles and graph breaks the game. */
function checkBuild(path: string, build: string | null | undefined) {
  if (mapBuild === null || build === mapBuild) return;
  if (!mapStale) {
    mapStale = true;
    for (const listener of staleListeners) listener();
  }
  throw new Error(`SeaTaxi: ${path} is from build ${build ?? 'unknown'}, the page is on ${mapBuild}; reload`);
}

/**
 * Map files keep their names across rebuilds, so the HTTP cache must revalidate them: unchanged
 * files cost a 304, a rebuilt map is never served stale (a normal reload used to show the old map).
 */
const MAP_CACHE: RequestCache = 'no-cache';

/**
 * Fetch a gzip file and inflate it in the page, so the wire size does not depend on whether the
 * host compresses `.bin` files. If the host already applied Content-Encoding the browser has
 * decoded the body and the bytes are returned as they are; browsers without DecompressionStream
 * fall back to the uncompressed sibling file.
 */
async function fetchPacked(gzPath: string, plainPath: string, report?: LoadReport, label = '', decodedTotal?: () => number): Promise<ArrayBuffer> {
  const buffer = await fetchFile(gzPath, plainPath, report, label, decodedTotal);
  checkBuild(plainPath, stampOf(buffer));
  return buffer;
}

async function fetchFile(gzPath: string, plainPath: string, report?: LoadReport, label = '', decodedTotal?: () => number): Promise<ArrayBuffer> {
  if (mapStale) throw new Error(`SeaTaxi: ${plainPath} not fetched, the map was updated; reload`);
  if (typeof DecompressionStream !== 'undefined') {
    try {
      const res = await fetch(gzPath, { cache: MAP_CACHE });
      if (res.ok) {
        const raw = await readBody(res, report, label, decodedTotal);
        if (res.headers.get('content-encoding')) return raw;
        return new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
      }
    } catch {
      // Fall through to the plain file: an older browser or a deploy that skipped the .gz.
    }
  }
  const res = await fetch(plainPath, { cache: MAP_CACHE });
  if (!res.ok) throw new Error(`SeaTaxi: ${plainPath} returned ${res.status}`);
  return readBody(res, report, label);
}

/** A JSON map file; it names its build in a `build` key (map.json defines it). */
async function fetchJson<T extends { build: string }>(gzPath: string, plainPath: string): Promise<T> {
  const bytes = await fetchFile(gzPath, plainPath);
  const value = JSON.parse(new TextDecoder().decode(bytes)) as T;
  checkBuild(plainPath, value.build);
  return value;
}


/** Expand four 2-bit cells per byte. */
function unpack2(packed: Uint8Array, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (packed[i >> 2] >> ((i & 3) * 2)) & 3;
  return out;
}

/**
 * Visit the cells of a cols x rows grid inside `crop` (`inside`) or outside it, with each one's
 * index in the grid and in the source raster (the crop's own, or the whole grid's).
 */
function eachCell(cols: number, rows: number, [c0, r0, w, h]: Crop, inside: boolean, visit: (to: number, from: number) => void) {
  for (let r = 0; r < rows; r++) {
    const rowIn = r >= r0 && r < r0 + h;
    if (!rowIn && inside) continue;
    for (let c = 0; c < cols; c++) {
      if ((rowIn && c >= c0 && c < c0 + w) !== inside) continue;
      visit(r * cols + c, inside ? (r - r0) * w + c - c0 : r * cols + c);
    }
  }
}

/** One file's share of the overview rasters into the whole-map arrays: map.bin's crops (`inside`), or areas.bin's rest. */
function readOverview(meta: MapMeta, bin: ArrayBuffer, buffers: Record<'heights' | 'ground' | 'shore', BufferView>, data: Pick<MapData, 'heights' | 'ground' | 'shore'>, inside: boolean) {
  const whole = (grid: { cols: number; rows: number }): Crop => [0, 0, grid.cols, grid.rows];
  const crops = meta.areas?.crops ?? { coarse: whole(meta.coarse), ground: whole(meta.ground), shore: whole(meta.shoreGrid) };
  // Coarse heights: row-major Uint16 deltas, scaled to metres.
  const source = buffers.heights;
  const q = source.packed ? decodeDeltas(bin, source) as Uint16Array : viewOf<Uint16Array>(bin, source);
  const { y0, yScale } = meta.coarse;
  eachCell(meta.coarse.cols, meta.coarse.rows, crops.coarse, inside, (to, from) => { data.heights[to] = y0 + q[from] * yScale; });
  const ground = unpack2(viewOf<Uint8Array>(bin, buffers.ground), inside ? crops.ground[2] * crops.ground[3] : meta.ground.cols * meta.ground.rows);
  eachCell(meta.ground.cols, meta.ground.rows, crops.ground, inside, (to, from) => { data.ground[to] = ground[from]; });
  const shore = viewOf<Uint8Array>(bin, buffers.shore);
  eachCell(meta.shoreGrid.cols, meta.shoreGrid.rows, crops.shore, inside, (to, from) => { data.shore[to] = shore[from]; });
}

/** Expand the packed rasters into the shapes the game code uses (a joined map's squares fill in from areas.bin later: buildMap). */
function decodeMap(meta: MapMeta, bin: ArrayBuffer): MapData {
  // Whole-map arrays, so the map.bin buffer is not kept alive by views into it. Until areas.bin
  // is in, a joined map's squares have no coarse terrain drawn (StreamWorld waits) and dry shore.
  const rasters = {
    heights: new Float32Array(meta.coarse.cols * meta.coarse.rows),
    ground: new Uint8Array(meta.ground.cols * meta.ground.rows),
    shore: new Uint8Array(meta.shoreGrid.cols * meta.shoreGrid.rows).fill(255),
  };
  readOverview(meta, bin, meta.buffers as Record<'heights' | 'ground' | 'shore', BufferView>, rasters, true);
  {
    const xs = decodeInt32(bin, meta.lakeRings.x);
    const zs = decodeInt32(bin, meta.lakeRings.z);
    let at = 0;
    meta.lakes = meta.lakeRings.counts.map((n) => Array.from({ length: n }, () => {
      const p: [number, number] = [xs[at] / 10, zs[at] / 10];
      at++;
      return p;
    }));
  }
  return { ...rasters, backbone: decodeBackbone(meta, bin) };
}

export function buildMap(
  scene: THREE.Scene,
  physics: RAPIER.World,
  gradient: THREE.Texture,
  renderer: THREE.WebGLRenderer,
  { meta, data, tiles, districts }: MapPayload,
  sunDir: THREE.Vector3,
  horizon: THREE.Color,
): MapRuntime {
  // The streamed city owns the terrain chunks (coarse until each tile arrives), the per-tile
  // heightfield colliders, the resident building/deck/landmark tiles and their colliders, and the
  // street-surface rasters, and hands each tile's scenery cells to the props. The spawn ring is
  // already decoded, so the taxi lands on a finished street before the first frame is drawn.
  const props = new Scenery(gradient);
  scene.add(props.group);
  const stream = new StreamWorld(scene, physics, gradient, meta, data.heights, data.ground, fetchStreamTile, meta.spawn, renderer.capabilities.getMaxAnisotropy(), props);
  stream.addInitial(tiles);
  // The caller keeps the payload alive; let the spawn ring's decoded arrays go.
  tiles.length = 0;
  // The route backbone is resident from the start; each district's streets and local graph join
  // it as the district streams in (the spawn ring's are already decoded).
  const router = new Router(data.backbone);
  const districtStore = new Districts(meta.districts, router, fetchDistrict, districts);
  performance.mark('seataxi-stream-ready');

  // The water reads 2 m shore heights off the resident tiles near the taxi (foam and depth follow
  // the real seawall) and the 16 m overview everywhere else.
  const water = createWater(data.shore, meta.shoreGrid, meta.terrain, meta.shore, stream, renderer, meta.spawn, sunDir, horizon, meta.lakes, meta.lakeLevel);
  scene.add(water.mesh);
  if (water.lake) scene.add(water.lake);
  // Street signs are built per stream tile; their blades sample their district's atlas, fetched
  // with the first tile of the district that builds signs and freed with the last.
  stream.signs.setSource((id) => fetchPacked(`/map/signs/${id}.bin.gz`, `/map/signs/${id}.bin`));
  // Shop sign lettering: cut away until the glyph atlas (about 110 KB gzip) arrives.
  bindGlyphAtlas(meta.glyphs, fetchPacked('/map/glyphs.bin.gz', '/map/glyphs.bin'), renderer.capabilities.getMaxAnisotropy());
  performance.mark('seataxi-scene-ready');

  // A joined map's squares: their overview cells and route cliques (areas.bin), fetched now the
  // first drive is in, and retried until they arrive: fares and timed runs wait for them.
  let complete = !meta.areas;
  const areasIn = (async () => {
    while (meta.areas) {
      try {
        const bin = await fetchPacked('/map/areas.bin.gz', '/map/areas.bin');
        readOverview(meta, bin, meta.areas.buffers, data, false);
        completeBackbone(meta, data.backbone, bin);
        router.cliquesArrived();
        stream.overviewArrived();
        water.overviewArrived();
        complete = true;
        performance.mark('seataxi-areas-in');
        return;
      } catch (error) {
        // A map replaced under the page never completes: the page asks for a reload instead.
        if (mapStale) return new Promise<void>(() => {});
        console.warn('SeaTaxi: areas.bin failed to load, retrying', error);
        await new Promise((resolve) => setTimeout(resolve, 4000));
      }
    }
  })();

  // Low-detail land and building masses around the playable map arrive after the first frame.
  const far: { group: THREE.Group; update(camera: THREE.Vector3): void; setRanges?(house: number, block: number, lodAngle: number): void }[] = [];
  let budget: WorldBudget | null = null;
  let farLoad: Promise<void> | null = null;
  const deferMs = () => budget?.deferMs ?? 10;
  const loadFarField = () => {
    if (!meta.far && !meta.region) return Promise.resolve();
    farLoad ??= (async () => {
      // The far field is 10 MB of wire and would starve the core tiles, whose colliders the taxi
      // needs. Let the near ring settle first, wherever the taxi is by then (it may have been moved
      // off the spawn), then fetch the deferred worlds.
      try {
        await stream.settled();
      } catch {
        // A failed wait only delays the far field; it must never block the core city.
      }
      performance.mark('seataxi-deferred-start');
      // The region first: its colliders carry the freeways out of the core. The far field's
      // download waits for it, so the two do not split the wire, and arrives while the region builds.
      // The region's sparse props and collider boxes come with it in region.json.
      const regionBin = meta.region
        ? Promise.all([fetchPacked('/map/region.bin.gz', '/map/region.bin'), fetchJson<Omit<RegionMeta, 'layers'> & { build: string }>('/map/region.json.gz', '/map/region.json')])
        : Promise.resolve(null);
      const farBin = regionBin.catch(() => null).then(() => (meta.far ? fetchPacked('/map/far.bin.gz', '/map/far.bin') : null));
      // Each part decodes a draw unit (or builds a collider) per step, a share of every frame.
      try {
        const loaded = await regionBin;
        if (loaded && meta.region) {
          await meshDecoderReady;
          const [bin, extra] = loaded;
          const part = createRegion(scene, physics, gradient, { ...meta.region, ...extra }, bin, renderer.capabilities.getMaxAnisotropy(), meta.farHoles ?? []);
          far.push(part);
          await runSliced(part.steps, deferMs);
        }
      } catch (error) {
        console.warn('SeaTaxi: highway region failed to load', error);
      }
      performance.mark('seataxi-region-done');
      try {
        const bin = await farBin;
        if (bin && meta.far) {
          await meshDecoderReady;
          for (const layer of meta.far) {
            const part = createFarField(layer, bin, gradient, meta.farHoles ?? [], stream.resident);
            scene.add(part.group);
            if (budget) part.setRanges(budget.houseRange, budget.blockRange, budget.farLodAngle);
            far.push(part);
            await runSliced(part.steps, deferMs);
          }
        }
      } catch (error) {
        console.warn('SeaTaxi: far field failed to load', error);
      }
      performance.mark('seataxi-far-done');
      performance.mark('seataxi-deferred-done');
    })();
    return farLoad;
  };
  const updateProps = (camera: THREE.Camera) => {
    props.update(camera);
    for (const part of far) part.update(camera.position);
    stream.update(camera.position);
  };
  const setNight = (n: number) => {
    NIGHT.value = n;
    props.setNight(n);
  };
  const setBudget = (next: WorldBudget) => {
    budget = next;
    stream.setBudget(next.loadRadius, next.unloadRadius, next.decodeMs, next.blockRange, next.terrainLodScale, next.farLodAngle);
    // Districts carry streets for traffic (freeway cars reach ~820 m) and the local route graph;
    // they scale with the tile rings (desktop 1200 / 2000 m).
    districtStore.setBudget(next.loadRadius / 2, next.unloadRadius * 0.625);
    props.setShadowRange(next.propShadowRange);
    props.setTreeDetail(next.canopyRange, next.canopyFar);
    props.setKitRangeScale(next.kitRangeScale);
    stream.signs.setShadowRange(next.propShadowRange);
    for (const part of far) part.setRanges?.(next.houseRange, next.blockRange, next.farLodAngle);
  };
  return {
    water,
    updateProps,
    setNight,
    heights: data.heights,
    standIns: () => [
      ...(meta.region ? regionStandIns(meta.region, gradient, meta.farHoles ?? []) : []),
      ...(meta.far ? farStandIns(meta.far, gradient, meta.farHoles ?? [], stream.resident) : []),
    ],
    terrain: stream,
    loadFarField,
    streamHold: (x, z) => stream.streamHold(x, z),
    streamStats: () => stream.stats(),
    readyAt: (x, z) => stream.readyAt(x, z),
    waitForArea: (x, z, radius) => stream.waitForArea(x, z, radius),
    setBudget,
    router,
    districts: districtStore,
    stream,
    complete: areasIn,
    get isComplete() {
      return complete;
    },
  };
}
