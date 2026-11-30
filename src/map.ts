import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { NIGHT } from './materials';
import type { Neighborhood } from './streets';
import { createWater, type Water } from './water';
import { createFarField, type FarLayer } from './farfield';
import { createRegion, type RegionMeta } from './highways';
import {
  decodeStreamTile, RESIDENT_RADIUS, StreamWorld, tileDistance,
  type HeightSampler, type StreamStats, type StreamTileData, type StreamTileMeta,
} from './streamtiles';
import { Router, type Place, type RouteBackbone } from './routing';
import { decodeBackbone, decodeDistrict, Districts, type DecodedDistrict, type DistrictMeta, type DistrictsMeta, type RouteMeta } from './districts';
import { decodeDeltas, decodeInt32, viewOf, type BufferView } from './binview';

/**
 * The packed map index. Everything that grows with the map's area streams: the core city's
 * geometry, its 2 m terrain and rasters and its props as 500 m tiles (streamtiles.ts), the
 * streets and the local route graph as 2 km districts (districts.ts). The first drive carries
 * only the whole-map overview rasters, the route backbone and this index.
 */
export interface MapMeta {
  /** The full 2 m grid the core was built on; heights are `y0 + u16 * yScale`. */
  terrain: { cols: number; rows: number; cell: number; x0: number; z0: number; y0: number; yScale: number };
  /** The whole-map coarse terrain in map.bin (unloaded chunks and the height fallback); heights are `terrain.y0 + q * yScale`. */
  coarse: { cols: number; rows: number; cell: number; x0: number; z0: number; yScale: number };
  /** The whole-map ground class overview, for the full map and unloaded chunks' vertex colours. */
  ground: { cols: number; rows: number; cell: number; x0: number; z0: number };
  /** Shore heights are one byte per cell: `base + q * step` metres, clamped at the top. */
  shore: { base: number; step: number };
  /** The whole-map shore overview grid (2 m near the taxi comes from resident tiles' heights). */
  shoreGrid: { cols: number; rows: number; cell: number; x0: number; z0: number };
  /** The whole-map footprint overview grid (one bit per block of 2 m cells, sampled at the block centre). */
  footprintGrid: { cols: number; rows: number; cell: number; x0: number; z0: number };
  /** Lake-level water polygons (Lake Union, Portage Bay), projected meters, [x, z] pairs. */
  lakes: [number, number][][];
  /** The lakes as shipped: ring point counts and delta-packed decimetre planes in map.bin (decoded into `lakes`). */
  lakeRings: { counts: number[]; x: BufferView; z: BufferView };
  /** Their surface height, meters above NAVD88. */
  lakeLevel: number;
  /** Raw byte size of map.bin, so the loading screen can show real progress even when the host
   * serves the .gz file with Content-Encoding and the browser decodes it before we see it. */
  bytes: number;
  /** Packed overview rasters: terrain height deltas, ground class, shore, footprints. */
  buffers: Record<string, BufferView>;
  /** The streamed core: tile size and every tile's id, min corner and compressed size. */
  tiles: { size: number; list: StreamTileMeta[] };
  /** The streamed districts: lattice and every district's id, cell, size and route-node range. */
  districts: DistrictsMeta;
  /** The route backbone's sections in map.bin. */
  route: RouteMeta;
  /** Present when the build had far-field data; fetched after the core ring is in. */
  far: FarLayerMeta[] | null;
  /** The deferred highway region outside AREA: its layers; props and collider boxes come with region.json. */
  region: Pick<RegionMeta, 'layers'> | null;
  spawn: { x: number; z: number; yaw: number };
  places: Place[];
  /** Major roads for the full map away from the taxi (whole metres). */
  overview: { roads: { k: number; w: number; h: string; p: number[] }[] };
  /** The overview as shipped in map.bin (decoded into `overview`). */
  overviewRoads: { classes: string[]; attrs: BufferView; counts: BufferView; x: BufferView; z: BufferView };
  neighborhoods: Neighborhood[];
  /** Monorail beam tops (x, y, z per point), one polyline per track. */
  monorail: number[][];
  attribution: string;
}

/** A deferred far-field layer: positions quantized over the whole (city-scale) layer. */
export interface FarLayerMeta {
  pos: BufferView;
  col: BufferView;
  idx: BufferView;
  /** Per tile: index start, index count, bounds min xyz, bounds max xyz, draw distance. */
  tiles: BufferView;
  min: [number, number, number];
  scale: [number, number, number];
  receiveShadow: boolean;
}

/** The decoded overview rasters. Geometry, 2 m rasters and props arrive with the stream tiles. */
export interface MapData {
  /** Coarse heights in metres, row-major on meta.coarse. */
  heights: Float32Array;
  /** Ground class, one byte per cell on meta.ground. */
  ground: Uint8Array;
  /** Shoreline heights, one byte per cell on meta.shoreGrid (see meta.shore). */
  shore: Uint8Array;
  /** Building footprints, 0/1 per cell on meta.footprintGrid. */
  footprints: Uint8Array;
  /** The route graph's first-drive part. */
  backbone: RouteBackbone;
}

/** What `loadMap` hands to `buildMap`, plus the load milestone for the boot-time budget. */
export interface MapPayload {
  meta: MapMeta;
  data: MapData;
  /** The spawn ring's tiles, decoded before the first frame so the taxi lands on a built street. */
  tiles: StreamTileData[];
  /** The spawn ring's districts: streets, signals and local graph under the taxi from frame one. */
  districts: DecodedDistrict[];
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
  /** Far-field reach (m) of the house tier and the block tier. */
  houseRange: number;
  blockRange: number;
  /** How far from the taxi (m) trees and street furniture still cast shadows. */
  propShadowRange: number;
}

export interface MapRuntime {
  water: Water;
  /** Hide small props far from the camera and stream the core tiles; call once per frame. */
  updateProps(camera: THREE.Vector3): void;
  /** 0 = day, 1 = night: lit windows and street lamps. */
  setNight(n: number): void;
  /** Whole-map rasters, shared with the minimap and water (see MapData). */
  heights: Float32Array;
  ground: Uint8Array;
  shore: Uint8Array;
  footprints: Uint8Array;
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
  /** Resolve when every tile within `radius` of (x, z) is resident. */
  waitForArea(x: number, z: number, radius?: number): Promise<void>;
  /** Smaller rings, shorter far-field reach and fewer prop shadows for a phone; call before the first frame, or any time. */
  setBudget(budget: WorldBudget): void;
  /** The route graph: backbone always, each district's local graph while it is loaded. */
  router: Router;
  /** The streamed districts (streets, signals, local graph); `update` it once per frame with the taxi's position. */
  districts: Districts;
  /** The streamed core (resident tiles' rasters for the minimap and water). */
  stream: StreamWorld;
}

/** Yield to the next animation frame so deferred work lands between frames, not inside one. */
async function nextFrame(): Promise<void> {
  await new Promise<void>((resolve) => {
    // Background tabs throttle requestAnimationFrame to nothing; the timer keeps the deferred
    // far-field load moving (while the first callback to arrive wins).
    const timer = setTimeout(resolve, 100);
    requestAnimationFrame(() => {
      clearTimeout(timer);
      resolve();
    });
  });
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
    return decodeStreamTile(buffer, tile);
  }));
  const districtsPromise = Promise.all(spawnDistricts.map(async ({ d, index }) => {
    const buffer = await fetchDistrict(d);
    tileLoaded += d.bytes;
    report?.(Math.min(tileLoaded, tileTotal), tileTotal, 'Bringing in the city');
    return decodeDistrict(buffer, index);
  }));
  const [bin, tiles, districts] = await Promise.all([binPromise, tilesPromise, districtsPromise]);
  report?.(lastLoaded, lastTotal, 'Unpacking the map');
  const data = decodeMap(meta, bin);
  report?.(lastLoaded, lastTotal, 'Warming up the lidar');
  performance.mark('seataxi-map-loaded');
  return { meta, data, tiles, districts, loadedAt: performance.now() };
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

async function fetchJson<T>(gzPath: string, plainPath: string): Promise<T> {
  const bytes = await fetchPacked(gzPath, plainPath);
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}


/** Expand four 2-bit cells per byte. */
function unpack2(packed: Uint8Array, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (packed[i >> 2] >> ((i & 3) * 2)) & 3;
  return out;
}

/** Expand eight 1-bit cells per byte. */
function unpack1(packed: Uint8Array, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (packed[i >> 3] >> (i & 7)) & 1;
  return out;
}

/** Undo the row-major Uint16 delta encoding and scale the coarse heights in one pass. */
function decodeHeights(meta: MapMeta, bin: ArrayBuffer): Float32Array {
  const source = meta.buffers.heights;
  const q = source.packed ? decodeDeltas(bin, source) as Uint16Array : viewOf<Uint16Array>(bin, source);
  const { y0 } = meta.terrain;
  const yScale = meta.coarse.yScale;
  const heights = new Float32Array(q.length);
  for (let i = 0; i < q.length; i++) heights[i] = y0 + q[i] * yScale;
  return heights;
}

/** Decode a deferred far-field layer (positions quantized once over the whole layer). */
function decodeFarLayer(bin: ArrayBuffer, layer: FarLayerMeta): FarLayer {
  const q = viewOf<Int16Array>(bin, layer.pos);
  const pos = new Float32Array(q.length);
  const [mx, my, mz] = layer.min;
  const [sx, sy, sz] = layer.scale;
  for (let i = 0; i < q.length; i += 3) {
    pos[i] = (q[i] + 32768) * sx + mx;
    pos[i + 1] = (q[i + 1] + 32768) * sy + my;
    pos[i + 2] = (q[i + 2] + 32768) * sz + mz;
  }
  return {
    pos,
    col: viewOf<Uint8Array>(bin, layer.col),
    idx: viewOf<Uint32Array>(bin, layer.idx),
    tiles: viewOf<Float32Array>(bin, layer.tiles),
  };
}

/**
 * Expand the packed rasters into the shapes the game code uses (copies: map.bin can go), and fill
 * the index's lakes and road overview from their packed sections.
 */
function decodeMap(meta: MapMeta, bin: ArrayBuffer): MapData {
  const ground = unpack2(viewOf<Uint8Array>(bin, meta.buffers.ground), meta.ground.cols * meta.ground.rows);
  const footprints = unpack1(viewOf<Uint8Array>(bin, meta.buffers.footprints), meta.footprintGrid.cols * meta.footprintGrid.rows);
  const shore = viewOf<Uint8Array>(bin, meta.buffers.shore).slice();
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
  {
    const o = meta.overviewRoads;
    const attrs = viewOf<Uint8Array>(bin, o.attrs);
    const counts = viewOf<Uint16Array>(bin, o.counts);
    const xs = decodeDeltas(bin, o.x) as Int16Array;
    const zs = decodeDeltas(bin, o.z) as Int16Array;
    let at = 0;
    meta.overview = {
      roads: Array.from(counts, (n, k) => {
        const p: number[] = [];
        for (let i = 0; i < n; i++, at++) p.push(xs[at], zs[at]);
        return { k: attrs[k * 3], w: attrs[k * 3 + 1] / 4, h: o.classes[attrs[k * 3 + 2]], p };
      }),
    };
  }
  return { heights: decodeHeights(meta, bin), ground, shore, footprints, backbone: decodeBackbone(meta, bin) };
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
  // street-surface rasters. The spawn ring is already decoded, so the taxi lands on a finished
  // street before the first frame is drawn.
  const stream = new StreamWorld(scene, physics, gradient, meta, data.heights, data.ground, fetchStreamTile, meta.spawn, renderer.capabilities.getMaxAnisotropy());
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
  performance.mark('seataxi-scene-ready');

  // Low-detail land and building masses around the playable map arrive after the first frame.
  const far: { group: THREE.Group; update(camera: THREE.Vector3): void; setRanges?(house: number, block: number): void }[] = [];
  let budget: WorldBudget | null = null;
  let farLoad: Promise<void> | null = null;
  const loadFarField = () => {
    if (!meta.far && !meta.region) return Promise.resolve();
    farLoad ??= (async () => {
      // The far field is 25 MB of wire and would starve the core tiles, whose colliders the taxi
      // needs. Let the near ring settle first, then fetch both deferred worlds side by side.
      try {
        await stream.waitForArea(meta.spawn.x, meta.spawn.z);
      } catch {
        // A failed wait only delays the far field; it must never block the core city.
      }
      performance.mark('seataxi-deferred-start');
      const farBin = meta.far ? fetchPacked('/map/far.bin.gz', '/map/far.bin') : Promise.resolve(null);
      const regionBin = meta.region
        ? Promise.all([fetchPacked('/map/region.bin.gz', '/map/region.bin'), fetchJson<Omit<RegionMeta, 'layers'>>('/map/region.json.gz', '/map/region.json')])
        : Promise.resolve(null);
      try {
        const bin = await farBin;
        if (bin && meta.far) {
          for (const layerMeta of meta.far) {
            // One layer per frame: each normal pass covers every vertex of that layer.
            await nextFrame();
            const layer = decodeFarLayer(bin, layerMeta);
            await nextFrame();
            const part = createFarField([{ layer, receiveShadow: layerMeta.receiveShadow }], gradient);
            scene.add(part.group);
            if (budget) part.setRanges(budget.houseRange, budget.blockRange);
            far.push(part);
          }
        }
      } catch (error) {
        console.warn('SeaTaxi: far field failed to load', error);
      }
      performance.mark('seataxi-far-done');
      try {
        const loaded = await regionBin;
        if (loaded && meta.region) {
          await nextFrame();
          const [bin, extra] = loaded;
          const part = createRegion(scene, physics, gradient, { ...meta.region, ...extra }, bin, renderer.capabilities.getMaxAnisotropy());
          far.push(part);
        }
      } catch (error) {
        console.warn('SeaTaxi: highway region failed to load', error);
      }
      performance.mark('seataxi-deferred-done');
    })();
    return farLoad;
  };
  const updateProps = (camera: THREE.Vector3) => {
    for (const part of far) part.update(camera);
    stream.update(camera);
  };
  const setNight = (n: number) => {
    NIGHT.value = n;
    stream.props.setNight(n);
  };
  const setBudget = (next: WorldBudget) => {
    budget = next;
    stream.setBudget(next.loadRadius, next.unloadRadius, next.decodeMs, next.blockRange);
    // Districts carry streets for traffic (freeway cars reach ~820 m) and the local route graph;
    // they scale with the tile rings (desktop 1200 / 2000 m).
    districtStore.setBudget(next.loadRadius / 2, next.unloadRadius * 0.625);
    stream.props.setShadowRange(next.propShadowRange);
    for (const part of far) part.setRanges?.(next.houseRange, next.blockRange);
  };
  return {
    water,
    updateProps,
    setNight,
    heights: data.heights,
    ground: data.ground,
    shore: data.shore,
    footprints: data.footprints,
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
  };
}
