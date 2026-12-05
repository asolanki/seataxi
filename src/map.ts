import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { NIGHT, bindGlyphAtlas } from './materials';
import type { GlyphAtlasMeta } from './lettering';
import type { CampMap } from './encampments';
import { Scenery } from './scenery';
import { buildSigns, type SignAtlas, type SignData } from './signs';
import type { Neighborhood } from './streets';
import { createWater, type Water } from './water';
import { createFarField, farStandIns } from './farfield';
import { createRegion, regionStandIns, type RegionMeta } from './highways';
import { meshDecoderReady, type PackedLayerMeta } from './meshpack';
import {
  decodeStreamTile, RESIDENT_RADIUS, StreamWorld, tileDistance,
  type BufferView, type HeightSampler, type StreamStats, type StreamTileData, type StreamTileMeta,
} from './streamtiles';
import type { Place } from './routing';
import { decodeDeltas, decodeTables, viewOf, type MapTables, type TablesMeta } from './tables';
import { decodeVectorMap, type VectorMap } from './vectormap';

/**
 * The packed map index. The core city's geometry, its 2 m terrain and the street rasters are
 * streamed as 500 m tiles (see streamtiles.ts), with the scenery placed in them; only whole-map
 * rasters ride in map.bin with the first drive: the coarse terrain, ground class and shoreline heights.
 */
export interface MapMeta {
  /** The full 2 m grid the core was built on; heights are `y0 + u16 * yScale`. */
  terrain: { cols: number; rows: number; cell: number; x0: number; z0: number; y0: number; yScale: number };
  /** The whole-map 8 m terrain shipped in map.bin (unloaded chunks and the height fallback). */
  coarse: { cols: number; rows: number; cell: number; x0: number; z0: number };
  /** The whole-map 4 m ground class, for unloaded chunks' vertex colours. */
  ground: { cols: number; rows: number; cell: number; x0: number; z0: number };
  /** Shore heights are one byte per 2 m cell: `base + q * step` metres, clamped at the top. */
  shore: { base: number; step: number };
  /** Lake-level water polygons (Lake Union, Portage Bay), projected meters, [x, z] pairs. */
  lakes: [number, number][][];
  /** Their surface height, meters above NAVD88. */
  lakeLevel: number;
  /** Raw byte size of map.bin, so the loading screen can show real progress even when the host
   * serves the .gz file with Content-Encoding and the browser decodes it before we see it. */
  bytes: number;
  /** Packed rasters: terrain height deltas, ground class, shore heights. */
  buffers: Record<string, BufferView>;
  /** The streamed core: tile size and every tile's id, min corner and compressed size. */
  tiles: { size: number; list: StreamTileMeta[] };
  /** Present when the build had far-field data; fetched after the core ring is in. */
  far: PackedLayerMeta[] | null;
  /** The deferred highway region outside AREA; fetched with the far field. */
  region: RegionMeta | null;
  spawn: { x: number; z: number; yaw: number };
  signs: SignData[];
  /** Slot table of the prebaked blade atlas, public/map/signs.bin. */
  signAtlas: SignAtlas;
  /** Where each character sits in the storefront glyph atlas, public/map/glyphs.bin (scripts/lib/glyphatlas.ts). */
  glyphs: GlyphAtlasMeta;
  /** Sidewalk spots where someone may be sitting or lying: 8 floats each (scripts/lib/sitters.ts, src/sitters.ts). */
  sitters: number[];
  /** The encampment sites in each sweep state (scripts/lib/encampments.ts). */
  encampments: CampMap;
  neighborhoods: Neighborhood[];
  /** Fare stops: a route node, and the node a waiting rider faces. */
  places: Place[];
  /** The route graph, streets, their lookup grids and the street props, in tables.bin. */
  tables: TablesMeta;
  /** Monorail beam tops (x, y, z per point), one polyline per track. */
  monorail: number[][];
  /** The Dick's Drive-Ins (scripts/lib/dicks.ts): absent from maps built before them. */
  dicks?: DicksSite[];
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

/** The decoded core map rasters. Geometry and street surfaces arrive with the stream tiles. */
export interface MapData {
  /** Coarse 8 m heights in metres, row-major on meta.coarse. */
  heights: Float32Array;
  /** 4 m ground class, one byte per cell on meta.ground. */
  ground: Uint8Array;
  /** 2 m shoreline heights, one byte per cell on meta.terrain (see meta.shore). */
  shore: Uint8Array;
}

/** What `loadMap` hands to `buildMap`, plus the load milestone for the boot-time budget. */
export interface MapPayload {
  meta: MapMeta;
  data: MapData;
  tables: MapTables;
  /** The spawn ring's tiles, decoded before the first frame so the taxi lands on a built street. */
  tiles: StreamTileData[];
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
}

export interface MapRuntime {
  water: Water;
  /** Hide small props far from or out of view of the camera and stream the core tiles; call once per frame, after the camera's last change. */
  updateProps(camera: THREE.Camera): void;
  /** 0 = day, 1 = night: lit windows and street lamps. */
  setNight(n: number): void;
  /** The whole-map coarse heights (see MapData). */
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

/**
 * Download and decode the playable map: the index, the heightfield, the lookup tables and the
 * spawn ring's tiles. The index arrives first, so the spawn tiles download in parallel with
 * map.bin. The rest of the city streams after the first frame; the far field is not part of this call.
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
  const metaPromise = fetchJson('/map/map.json.gz', '/map/map.json').then((meta) => {
    decodedBytes = meta.bytes;
    return meta;
  });
  const binPromise = fetchPacked('/map/map.bin.gz', '/map/map.bin', tracked, 'Downloading Seattle', () => decodedBytes);
  const tablesPromise = fetchPacked('/map/tables.bin.gz', '/map/tables.bin');
  const meta = await metaPromise;
  // The spawn ring is what the first frame needs: its buildings, decks, colliders and the street
  // surface under the taxi. Fetch it while map.bin is still in flight.
  const spawnTiles = meta.tiles.list.filter((tile) => tileDistance(tile, meta.tiles.size, meta.spawn.x, meta.spawn.z) <= RESIDENT_RADIUS);
  const tileTotal = spawnTiles.reduce((sum, tile) => sum + tile.bytes, 0);
  let tileLoaded = 0;
  const tilesPromise = Promise.all(spawnTiles.map(async (tile) => {
    const buffer = await fetchStreamTile(tile);
    tileLoaded += tile.bytes;
    report?.(Math.min(tileLoaded, tileTotal), tileTotal, 'Bringing in the city');
    return decodeStreamTile(buffer, tile, meta.glyphs);
  }));
  // The spawn tiles' colliders decode with the meshopt decoder when they are attached.
  const [bin, tiles, tablesBin] = await Promise.all([binPromise, tilesPromise, tablesPromise, meshDecoderReady]);
  report?.(lastLoaded, lastTotal, 'Unpacking the map');
  const data = decodeMap(meta, bin);
  const tables = decodeTables(meta.tables, tablesBin);
  report?.(lastLoaded, lastTotal, 'Warming up the lidar');
  performance.mark('seataxi-map-loaded');
  return { meta, data, tables, tiles, loadedAt: performance.now() };
}

/** Download and decode the minimap's and full map's vector data (public/map/vector.bin). */
export async function loadVectorMap(): Promise<VectorMap> {
  return decodeVectorMap(await fetchPacked('/map/vector.bin.gz', '/map/vector.bin'));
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

async function fetchJson(gzPath: string, plainPath: string): Promise<MapMeta> {
  const bytes = await fetchPacked(gzPath, plainPath);
  return JSON.parse(new TextDecoder().decode(bytes)) as MapMeta;
}

/** Expand four 2-bit cells per byte. */
function unpack2(packed: Uint8Array, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (packed[i >> 2] >> ((i & 3) * 2)) & 3;
  return out;
}

/** Undo the row-major Uint16 delta encoding and scale the coarse heights in one pass. */
function decodeHeights(meta: MapMeta, bin: ArrayBuffer): Float32Array {
  const source = meta.buffers.heights;
  const q = source.packed ? decodeDeltas(bin, 0, source) as Uint16Array : viewOf<Uint16Array>(bin, 0, source);
  const { y0, yScale } = meta.terrain;
  const heights = new Float32Array(q.length);
  for (let i = 0; i < q.length; i++) heights[i] = y0 + q[i] * yScale;
  return heights;
}

/** Expand the packed rasters into the shapes the game code uses. */
function decodeMap(meta: MapMeta, bin: ArrayBuffer): MapData {
  const ground = unpack2(viewOf<Uint8Array>(bin, 0, meta.buffers.ground), meta.ground.cols * meta.ground.rows);
  // A copy, so the 6 MB map.bin buffer is not kept alive by a view into it.
  const shore = new Uint8Array(viewOf<Uint8Array>(bin, 0, meta.buffers.shore));
  return { heights: decodeHeights(meta, bin), ground, shore };
}

export function buildMap(
  scene: THREE.Scene,
  physics: RAPIER.World,
  gradient: THREE.Texture,
  renderer: THREE.WebGLRenderer,
  { meta, data, tiles }: MapPayload,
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
  performance.mark('seataxi-stream-ready');

  // The water reads the 2 m shoreline raster: foam and depth follow the real seawall rather than
  // an 8 m average of it.
  const water = createWater(data.shore, meta.terrain, meta.shore, sunDir, horizon, meta.lakes, meta.lakeLevel);
  scene.add(water.mesh);
  if (water.lake) scene.add(water.lake);
  // The blade atlas (about 1 MB gzip) arrives on its own; the posts stand meanwhile.
  scene.add(buildSigns(meta.signs, meta.signAtlas, fetchPacked('/map/signs.bin.gz', '/map/signs.bin'), renderer.capabilities.getMaxAnisotropy()));
  // Shop sign lettering: cut away until the glyph atlas (about 110 KB gzip) arrives.
  bindGlyphAtlas(meta.glyphs, fetchPacked('/map/glyphs.bin.gz', '/map/glyphs.bin'), renderer.capabilities.getMaxAnisotropy());
  performance.mark('seataxi-scene-ready');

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
      const regionBin = meta.region ? fetchPacked('/map/region.bin.gz', '/map/region.bin') : Promise.resolve(null);
      const farBin = regionBin.catch(() => null).then(() => (meta.far ? fetchPacked('/map/far.bin.gz', '/map/far.bin') : null));
      // Each part decodes a draw unit (or builds a collider) per step, a share of every frame.
      try {
        const bin = await regionBin;
        if (bin && meta.region) {
          await meshDecoderReady;
          const part = createRegion(scene, physics, gradient, meta.region, bin, renderer.capabilities.getMaxAnisotropy());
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
            const part = createFarField(layer, bin, gradient);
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
    stream.setBudget(next.loadRadius, next.unloadRadius, next.decodeMs, next.terrainLodScale, next.farLodAngle);
    props.setShadowRange(next.propShadowRange);
    for (const part of far) part.setRanges?.(next.houseRange, next.blockRange, next.farLodAngle);
  };
  return {
    water,
    updateProps,
    setNight,
    heights: data.heights,
    standIns: () => [...(meta.region ? regionStandIns(meta.region, gradient) : []), ...(meta.far ? farStandIns(meta.far, gradient) : [])],
    terrain: stream,
    loadFarField,
    streamHold: (x, z) => stream.streamHold(x, z),
    streamStats: () => stream.stats(),
    readyAt: (x, z) => stream.readyAt(x, z),
    waitForArea: (x, z, radius) => stream.waitForArea(x, z, radius),
    setBudget,
  };
}
