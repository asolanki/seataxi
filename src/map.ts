import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { NIGHT, flatMaterial } from './materials';
import { parkPropParts, parkPropScale } from './parkprops';
import { buildSigns, type SignData } from './signs';
import type { Neighborhood, StreetNetwork } from './streets';
import { createWater, type Water } from './water';
import { createFarField, type FarLayer } from './farfield';
import { createRegion, type RegionMeta } from './highways';
import {
  decodeStreamTile, RESIDENT_RADIUS, StreamWorld, tileDistance,
  type BufferView, type HeightSampler, type StreamStats, type StreamTileData, type StreamTileMeta,
} from './streamtiles';
import { Router, type Place, type RouteBackbone } from './routing';
import { decodeBackbone, decodeDistrict, Districts, type DecodedDistrict, type DistrictMeta, type DistrictsMeta, type RouteMeta } from './districts';
import { decodeDeltas, decodeInt32, viewOf } from './binview';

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
}

const LAMP_GLOW = new THREE.Color('#ffc978'); // sodium-ish warm white
const LAMP_GLOW_INTENSITY = 1.6;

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
  const stream = new StreamWorld(scene, physics, gradient, meta, data.heights, data.ground, fetchStreamTile, meta.spawn);
  stream.addInitial(tiles);
  // The route backbone is resident from the start; each district's streets and local graph join
  // it as the district streams in (the spawn ring's are already decoded).
  const router = new Router(data.backbone);
  const districtStore = new Districts(meta.districts, router, fetchDistrict, districts);
  performance.mark('seataxi-stream-ready');

  // The water reads the 2 m shoreline raster: foam and depth follow the real seawall rather than
  // an 8 m average of it.
  const water = createWater(data.shore, meta.terrain, meta.shore, sunDir, horizon, meta.lakes, meta.lakeLevel);
  scene.add(water.mesh);
  if (water.lake) scene.add(water.lake);
  const props = scenery(meta, gradient);
  scene.add(props.group);
  scene.add(buildSigns(meta.signs, renderer.capabilities.getMaxAnisotropy()));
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
    props.update(camera);
    for (const part of far) part.update(camera);
    stream.update(camera);
  };
  const setNight = (n: number) => {
    NIGHT.value = n;
    props.setNight(n);
  };
  const setBudget = (next: WorldBudget) => {
    budget = next;
    stream.setBudget(next.loadRadius, next.unloadRadius, next.decodeMs);
    // Districts carry streets for traffic (freeway cars reach ~820 m) and the local route graph;
    // they scale with the tile rings (desktop 1200 / 2000 m).
    districtStore.setBudget(next.loadRadius / 2, next.unloadRadius * 0.625);
    props.setShadowRange(next.propShadowRange);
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
  };
}

const TILE = 300;
/** Props (trees, lights, signals) are sub-pixel well before this; their tiles switch off past it. */
const PROP_RANGE = 950;
/**
 * The shadow map only covers 240 m around the car, so a prop tile beyond this contributes no
 * shadow; switching its casters off saves a shadow draw and its instances every frame.
 */
const PROP_SHADOW_RANGE = 240;
/** Past this distance from a tile's near edge the canopy swaps to its cheap silhouette. */
const TREE_LOD_RANGE = 420;

const tileKey = (x: number, z: number) => `${Math.floor(x / TILE)},${Math.floor(z / TILE)}`;

/** One instance transform of a prop geometry (world space), with an optional per-tree colour. */
interface Placement { x: number; z: number; matrix: THREE.Matrix4; color?: THREE.Color }

/** One geometry instance baked into a tile's merged street-furniture mesh. */
interface Baked { geo: THREE.BufferGeometry; color: THREE.Color; matrix: THREE.Matrix4; glow: boolean }

/** One draw in the prop group and the tile it belongs to, for distance culling and LOD. */
interface PropDraw {
  mesh: THREE.Mesh | THREE.InstancedMesh;
  x: number;
  z: number;
  fine?: THREE.BufferGeometry;
  coarse?: THREE.BufferGeometry;
  canCast: boolean;
}

/** One 300 m prop tile: canopy instances plus the street furniture baked into two draws. */
interface PropTile {
  x: number;
  z: number;
  trunks: Placement[];
  firs: Placement[];
  leafy: Placement[];
  cast: Baked[];
  soft: Baked[];
}

/**
 * Trees, signals, lights and corner props, batched per map tile. Trees stay instanced (14k of
 * them share four small geometries); the street furniture — a few dozen boxes and cylinders per
 * tile whose transforms never move — is baked into one mesh per tile so a whole block of lamps,
 * signals, hydrants and bins costs two draws instead of five. Tiles outside the view (or the
 * shadow frustum) are culled, tiles beyond PROP_RANGE switch off, and canopy swaps to a cheap
 * silhouette away from the car.
 */
function scenery(meta: MapMeta, gradient: THREE.Texture): { group: THREE.Group; update(camera: THREE.Vector3): void; setNight(n: number): void; setShadowRange(m: number): void } {
  const group = new THREE.Group();
  const draws: PropDraw[] = [];
  const up = new THREE.Vector3(0, 1, 0);
  const q = new THREE.Quaternion();
  const v = new THREE.Vector3();
  const one = new THREE.Vector3(1, 1, 1);
  const at = (x: number, y: number, z: number, r: number, scale = one) =>
    new THREE.Matrix4().compose(v.set(x, y, z), q.setFromAxisAngle(up, r), scale);

  /**
   * Bake the tile's furniture into one draw: positions and normals transformed into world space,
   * the per-part material colour into vertex colours, and a 1-bit glow flag for the luminaire
   * glass (the only part that changes with night). Quantized normals/colours keep the merged
   * mesh at ~19 bytes a vertex instead of 36.
   */
  const bake = (parts: Baked[], material: THREE.Material, shadow: boolean): THREE.Mesh => {
    let verts = 0;
    let indexCount = 0;
    for (const p of parts) {
      verts += p.geo.attributes.position.count;
      indexCount += p.geo.index ? p.geo.index.count : p.geo.attributes.position.count;
    }
    const pos = new Float32Array(verts * 3);
    const nor = new Int8Array(verts * 3);
    const col = new Uint8Array(verts * 3);
    const glow = new Uint8Array(verts);
    const idx = new Uint32Array(indexCount);
    const normalMatrix = new THREE.Matrix3();
    let vBase = 0;
    let o = 0;
    let iAt = 0;
    for (const p of parts) {
      const e = p.matrix.elements;
      normalMatrix.getNormalMatrix(p.matrix);
      const n = normalMatrix.elements;
      const count = p.geo.attributes.position.count;
      const pa = p.geo.attributes.position.array as ArrayLike<number>;
      const na = p.geo.attributes.normal.array as ArrayLike<number>;
      for (let i = 0; i < count; i++) {
        const x = pa[i * 3], y = pa[i * 3 + 1], z = pa[i * 3 + 2];
        pos[o] = x * e[0] + y * e[4] + z * e[8] + e[12];
        pos[o + 1] = x * e[1] + y * e[5] + z * e[9] + e[13];
        pos[o + 2] = x * e[2] + y * e[6] + z * e[10] + e[14];
        const nx = na[i * 3], ny = na[i * 3 + 1], nz = na[i * 3 + 2];
        nor[o] = Math.round((nx * n[0] + ny * n[3] + nz * n[6]) * 127);
        nor[o + 1] = Math.round((nx * n[1] + ny * n[4] + nz * n[7]) * 127);
        nor[o + 2] = Math.round((nx * n[2] + ny * n[5] + nz * n[8]) * 127);
        col[o] = Math.round(p.color.r * 255);
        col[o + 1] = Math.round(p.color.g * 255);
        col[o + 2] = Math.round(p.color.b * 255);
        glow[vBase + i] = p.glow ? 255 : 0;
        o += 3;
      }
      const gi = p.geo.index;
      if (gi) {
        const ia = gi.array as ArrayLike<number>;
        for (let i = 0; i < gi.count; i++) idx[iAt++] = vBase + ia[i];
      } else {
        for (let i = 0; i < count; i++) idx[iAt++] = vBase + i;
      }
      vBase += count;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3, true));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3, true));
    geo.setAttribute('aGlow', new THREE.BufferAttribute(glow, 1, true));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, material);
    mesh.castShadow = shadow;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
    return mesh;
  };

  // Two canopy silhouettes: a stacked-cone Douglas fir and a lumpy broadleaf cluster. Each has a
  // cheap variant sharing the same instance transforms, so the distance swap is one pointer.
  const firGeo = (seg: number) => mergeGeometries([
    new THREE.ConeGeometry(1.0, 1.35, seg).translate(0, 0.65, 0),
    new THREE.ConeGeometry(0.78, 1.15, seg).translate(0, 1.25, 0),
    new THREE.ConeGeometry(0.52, 1.0, seg).translate(0, 1.85, 0),
  ]);
  // Lumps get sphere normals (not facet normals) so the toon ramp paints soft, readable bands.
  const lump = (detail: number, r: number, x: number, y: number, z: number) => {
    const g = new THREE.IcosahedronGeometry(r, detail);
    const p = g.attributes.position as THREE.BufferAttribute;
    const n = g.attributes.normal as THREE.BufferAttribute;
    for (let i = 0; i < p.count; i++) {
      const v3 = new THREE.Vector3().fromBufferAttribute(p, i).normalize();
      n.setXYZ(i, v3.x, v3.y, v3.z);
    }
    return g.translate(x, y, z);
  };
  const broadleafGeo = (detail: number) => mergeGeometries([
    lump(detail, 0.62, 0, 0.55, 0),
    lump(detail, 0.48, 0.42, 0.42, 0.18),
    lump(detail, 0.46, -0.38, 0.45, -0.2),
    lump(detail, 0.42, 0.05, 0.95, -0.1),
  ]);
  const trunkGeo = (seg: number) => new THREE.CylinderGeometry(0.14, 0.24, 1, seg).translate(0, 0.5, 0);

  // Street furniture: one geometry per kind, then baked with a colour. The lamp is a pole plus
  // the flat luminaire glass whose vertices carry the glow flag.
  const signalGeo = mergeGeometries([
    new THREE.CylinderGeometry(0.09, 0.11, 5.2, 6).translate(0, 2.6, 0),
    new THREE.CylinderGeometry(0.07, 0.07, 4.2, 5).rotateZ(Math.PI / 2).translate(2.1, 5.05, 0),
    new THREE.BoxGeometry(0.34, 1.0, 0.3).translate(3.7, 4.45, 0),
  ]);
  const poleGeo = mergeGeometries([
    new THREE.CylinderGeometry(0.09, 0.14, 8.6, 6).translate(0, 4.3, 0),
    new THREE.CylinderGeometry(0.05, 0.05, 2.0, 5).rotateX(Math.PI / 2 - 0.12).translate(0, 8.75, 0.95),
  ]);
  const luminaireGeo = new THREE.BoxGeometry(0.42, 0.16, 0.85).translate(0, 8.82, 2.05);
  const hydrantGeo = mergeGeometries([
    new THREE.CylinderGeometry(0.16, 0.19, 0.62, 8).translate(0, 0.31, 0),
    new THREE.SphereGeometry(0.17, 8, 4, 0, Math.PI * 2, 0, Math.PI / 2).translate(0, 0.62, 0),
    new THREE.CylinderGeometry(0.06, 0.06, 0.46, 6).rotateZ(Math.PI / 2).translate(0, 0.42, 0),
  ]);
  const binGeo = mergeGeometries([
    new THREE.CylinderGeometry(0.32, 0.29, 0.95, 10).translate(0, 0.475, 0),
    new THREE.CylinderGeometry(0.34, 0.34, 0.08, 10).translate(0, 0.99, 0),
  ]);
  const SIGNAL_COLOR = new THREE.Color('#3f4a43');
  const POLE_COLOR = new THREE.Color('#7d8580');
  const HYDRANT_COLOR = new THREE.Color('#e0b632');
  const BIN_COLOR = new THREE.Color('#2f4a3a');

  // Night glow on the luminaire glass. It replaces the old per-lamp emissive material, so the
  // lamps and the street furniture can share one draw; intensity matches LAMP_GLOW_INTENSITY.
  const glowLevel = { value: 0 };
  const glowColor = { value: LAMP_GLOW.clone() };
  const softMaterial = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient });
  softMaterial.onBeforeCompile = (shader) => {
    shader.uniforms.glowLevel = glowLevel;
    shader.uniforms.glowColor = glowColor;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aGlow;\nvarying float vGlow;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlow = aGlow;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vGlow;\nuniform float glowLevel;\nuniform vec3 glowColor;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += glowColor * vGlow * glowLevel;');
  };

  const buckets = new Map<string, PropTile>();
  const bucketAt = (x: number, z: number): PropTile => {
    const key = tileKey(x, z);
    let tile = buckets.get(key);
    if (!tile) {
      tile = {
        x: (Math.floor(x / TILE) + 0.5) * TILE,
        z: (Math.floor(z / TILE) + 0.5) * TILE,
        trunks: [], firs: [], leafy: [], cast: [], soft: [],
      };
      buckets.set(key, tile);
    }
    return tile;
  };

  // November in Seattle: evergreens stay dark, a share of the street maples have turned.
  const AUTUMN = ['#c98a2e', '#d6a23a', '#b5532f'].map((c) => new THREE.Color(c));
  // Colour classes the build gives mapped and curated trees (scripts/lib/species.ts: Leaf and Needle):
  // maples, oaks, planes and ginkgos have turned; magnolia and the conifers have not. Class 0 is the
  // default mix; shrubs without a class are glossy evergreens.
  const LEAF_COLORS = ['', '#cf7a25', '#a8402f', '#d9b23a', '#9a6232', '#2e5a3a', '#b4743a', '#b79a58', '#4e8040'].map((c) => (c ? new THREE.Color(c) : null));
  const NEEDLE_COLORS = ['', '#3d6560', '#477a3c', '#b4742f'].map((c) => (c ? new THREE.Color(c) : null));
  for (const t of meta.trees) {
    const tile = bucketAt(t.x, t.z);
    const shade = 0.9 + ((t.r * 977) % 1) * 0.2;
    if (t.t === 2) {
      // A shrub: no trunk, a squat bush standing on the ground.
      const crown = 2 * t.s;
      tile.leafy.push({
        x: t.x, z: t.z,
        matrix: at(t.x, t.y - 0.02, t.z, t.r, new THREE.Vector3(crown, crown * 0.8, crown)),
        color: (LEAF_COLORS[t.c ?? 5] ?? LEAF_COLORS[5]!).clone().multiplyScalar(shade),
      });
    } else if (t.t === 1) {
      const h = 7 + t.s * 7;
      const needle = t.c ? NEEDLE_COLORS[t.c] : null;
      tile.trunks.push({ x: t.x, z: t.z, matrix: at(t.x, t.y - 0.2, t.z, t.r, new THREE.Vector3(0.9, 1.6 * t.s, 0.9)) });
      tile.firs.push({
        x: t.x, z: t.z,
        matrix: at(t.x, t.y + 1.2, t.z, t.r, new THREE.Vector3(1.9 * t.s, h / 2.4, 1.9 * t.s)),
        color: needle ? needle.clone().multiplyScalar(shade) : new THREE.Color().setHSL(0.36 + (t.r % 0.3) * 0.1, 0.32, 0.17 + (t.s - 0.75) * 0.06),
      });
    } else {
      const trunkH = 2.2 * t.s;
      const crown = 3.6 * t.s;
      const pick = (t.r * 1000) % 1;
      const leaf = t.c ? LEAF_COLORS[t.c] : null;
      tile.trunks.push({ x: t.x, z: t.z, matrix: at(t.x, t.y - 0.2, t.z, t.r, new THREE.Vector3(t.s, trunkH, t.s)) });
      tile.leafy.push({
        x: t.x, z: t.z,
        matrix: at(t.x, t.y + trunkH - 0.4, t.z, t.r, new THREE.Vector3(crown, crown * 0.95, crown)),
        color: leaf
          ? leaf.clone().multiplyScalar(shade)
          : pick < 0.16 ? AUTUMN[Math.floor(pick * 18.75) % AUTUMN.length] : new THREE.Color().setHSL(0.24 + pick * 0.05, 0.42, 0.27 + (t.s - 0.75) * 0.08),
      });
    }
  }
  const furniture = (list: { x: number; y: number; z: number; r: number }[], geo: THREE.BufferGeometry, color: THREE.Color, glow: boolean) => {
    for (const p of list) {
      const tile = bucketAt(p.x, p.z);
      (glow ? tile.soft : tile.cast).push({ geo, color, matrix: at(p.x, p.y, p.z, p.r), glow });
    }
  };
  // Signals and lamp poles cast the thin street shadows; hydrants, bins and the lamp glass never
  // did, so they stay in the no-shadow batch to keep the image identical.
  furniture(meta.signals, signalGeo, SIGNAL_COLOR, false);
  furniture(meta.lamps, poleGeo, POLE_COLOR, false);
  furniture(meta.lamps, luminaireGeo, POLE_COLOR, true);
  furniture(meta.hydrants, hydrantGeo, HYDRANT_COLOR, false);
  furniture(meta.bins, binGeo, BIN_COLOR, false);
  // Park furniture and play equipment: kits scaled by the build's size, baked with the lamps and bins.
  const parkProps = meta.parkProps ?? [];
  for (let i = 0; i + 5 < parkProps.length; i += 6) {
    const [kind, x, y, z, r, size] = parkProps.slice(i, i + 6);
    const parts = parkPropParts(kind, size);
    if (!parts) continue;
    const tile = bucketAt(x, z);
    const scale = parkPropScale(kind, size);
    for (const part of parts) (part.glow ? tile.soft : tile.cast).push({ geo: part.geo, color: part.color, matrix: at(x, y, z, r, scale), glow: part.glow });
  }

  const trunkFine = trunkGeo(5);
  const trunkCoarse = trunkGeo(4);
  const firFine = firGeo(7);
  const firCoarse = firGeo(4);
  const leafFine = broadleafGeo(1);
  const leafCoarse = broadleafGeo(0);
  const trunkMaterial = new THREE.MeshLambertMaterial({ color: '#4a3a2c' });
  const toon = new THREE.MeshToonMaterial({ gradientMap: gradient });
  const castingMaterial = flatMaterial(gradient);

  for (const tile of buckets.values()) {
    const instanced = (fine: THREE.BufferGeometry, coarse: THREE.BufferGeometry, material: THREE.Material, list: Placement[]) => {
      if (!list.length) return;
      const mesh = new THREE.InstancedMesh(fine, material, list.length);
      list.forEach((p, i) => {
        mesh.setMatrixAt(i, p.matrix);
        if (p.color) mesh.setColorAt(i, p.color);
      });
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.computeBoundingSphere();
      group.add(mesh);
      draws.push({ mesh, x: tile.x, z: tile.z, fine, coarse, canCast: true });
    };
    instanced(trunkFine, trunkCoarse, trunkMaterial, tile.trunks);
    instanced(firFine, firCoarse, toon, tile.firs);
    instanced(leafFine, leafCoarse, toon, tile.leafy);
    if (tile.cast.length) draws.push({ mesh: bake(tile.cast, castingMaterial, true), x: tile.x, z: tile.z, canCast: true });
    if (tile.soft.length) draws.push({ mesh: bake(tile.soft, softMaterial, false), x: tile.x, z: tile.z, canCast: false });
  }

  /** Props farther than this from the taxi stop casting shadows (the shadow box is smaller on phones). */
  let shadowRange = PROP_SHADOW_RANGE;
  return {
    group,
    update(camera) {
      for (const d of draws) {
        if (Math.hypot(d.x - camera.x, d.z - camera.z) >= PROP_RANGE) {
          if (d.mesh.visible) d.mesh.visible = false;
          continue;
        }
        d.mesh.visible = true;
        const dx = Math.max(Math.abs(d.x - camera.x) - TILE / 2, 0);
        const dz = Math.max(Math.abs(d.z - camera.z) - TILE / 2, 0);
        const near = Math.hypot(dx, dz);
        if (d.fine && d.coarse) {
          const want = near > TREE_LOD_RANGE ? d.coarse : d.fine;
          if (d.mesh.geometry !== want) d.mesh.geometry = want;
        }
        const cast = d.canCast && near < shadowRange;
        if (d.mesh.castShadow !== cast) d.mesh.castShadow = cast;
      }
    },
    setNight(n) {
      glowLevel.value = n * LAMP_GLOW_INTENSITY;
    },
    setShadowRange(m) {
      shadowRange = m;
    },
  };
}

