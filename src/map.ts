import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { NIGHT } from './materials';
import { buildSigns, type SignData } from './signs';
import type { Neighborhood, StreetNetwork } from './streets';
import { createWater, type Water } from './water';
import { createFarField, type FarLayer } from './farfield';
import { createRegion, type RegionMeta } from './highways';
import {
  decodeStreamTile, LOAD_RADIUS, RESIDENT_RADIUS, StreamWorld, tileDistance,
  type BufferView, type StreamStats, type StreamTileData, type StreamTileMeta,
} from './streamtiles';
import type { Place, RouteGraph } from './routing';

/**
 * The packed map index. The core city's geometry and street rasters are streamed as 500 m
 * tiles (see streamtiles.ts); only the heightfield, ground class and minimap footprints ride
 * in map.bin with the first drive.
 */
export interface MapMeta {
  /** Heights are `y0 + u16 * yScale` on a cols x rows grid at `cell` m. */
  terrain: { cols: number; rows: number; cell: number; x0: number; z0: number; y0: number; yScale: number };
  /** Lake-level water polygons (Lake Union, Portage Bay), projected meters, [x, z] pairs. */
  lakes: [number, number][][];
  /** Their surface height, meters above NAVD88. */
  lakeLevel: number;
  /** Raw byte size of map.bin, so the loading screen can show real progress even when the host
   * serves the .gz file with Content-Encoding and the browser decodes it before we see it. */
  bytes: number;
  /** Packed rasters: terrain height deltas, ground class, footprints. */
  buffers: Record<string, BufferView>;
  /** The streamed core: tile size and every tile's id, min corner and compressed size. */
  tiles: { size: number; list: StreamTileMeta[] };
  /** Present when the build had far-field data; fetched after the core ring is in. */
  far: FarLayerMeta[] | null;
  /** The deferred highway region outside AREA; fetched with the far field. */
  region: RegionMeta | null;
  spawn: { x: number; z: number; yaw: number };
  signs: SignData[];
  trees: { x: number; y: number; z: number; s: number; t: number; r: number }[];
  signals: { x: number; y: number; z: number; r: number }[];
  lamps: { x: number; y: number; z: number; r: number }[];
  hydrants: { x: number; y: number; z: number; r: number }[];
  bins: { x: number; y: number; z: number; r: number }[];
  streets: StreetNetwork;
  neighborhoods: Neighborhood[];
  graph: RouteGraph;
  places: Place[];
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

/** The decoded core map rasters. Geometry and street surfaces arrive with the stream tiles. */
export interface MapData {
  heights: Float32Array;
  ground: Uint8Array;
  footprints: Uint8Array;
}

/** What `loadMap` hands to `buildMap`, plus the load milestone for the boot-time budget. */
export interface MapPayload {
  meta: MapMeta;
  data: MapData;
  /** The spawn ring's tiles, decoded before the first frame so the taxi lands on a built street. */
  tiles: StreamTileData[];
  /** performance.now() when the map had finished downloading and decoding. */
  loadedAt: number;
}

/** Progress callback: bytes (or maps) loaded, total if known (0 = unknown), and a status label. */
export type LoadReport = (loaded: number, total: number, label: string) => void;

export interface MapRuntime {
  water: Water;
  /** Hide small props far from the camera and stream the core tiles; call once per frame. */
  updateProps(camera: THREE.Vector3): void;
  /** 0 = day, 1 = night: lit windows and street lamps. */
  setNight(n: number): void;
  /** Terrain-grid rasters, shared with the minimap. */
  heights: Float32Array;
  ground: Uint8Array;
  footprints: Uint8Array;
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
  const metaPromise = fetchJson('/map/map.json.gz', '/map/map.json').then((meta) => {
    decodedBytes = meta.bytes;
    return meta;
  });
  const binPromise = fetchPacked('/map/map.bin.gz', '/map/map.bin', tracked, 'Downloading Seattle', () => decodedBytes);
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
    return decodeStreamTile(buffer, tile);
  }));
  const [bin, tiles] = await Promise.all([binPromise, tilesPromise]);
  report?.(lastLoaded, lastTotal, 'Unpacking the map');
  const data = decodeMap(meta, bin);
  report?.(lastLoaded, lastTotal, 'Warming up the lidar');
  performance.mark('seataxi-map-loaded');
  return { meta, data, tiles, loadedAt: performance.now() };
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
 * Fetch a gzip file and inflate it in the page, so the wire size does not depend on whether the
 * host compresses `.bin` files. If the host already applied Content-Encoding the browser has
 * decoded the body and the bytes are returned as they are; browsers without DecompressionStream
 * fall back to the uncompressed sibling file.
 */
async function fetchPacked(gzPath: string, plainPath: string, report?: LoadReport, label = '', decodedTotal?: () => number): Promise<ArrayBuffer> {
  if (typeof DecompressionStream !== 'undefined') {
    try {
      const res = await fetch(gzPath);
      if (res.ok) {
        const raw = await readBody(res, report, label, decodedTotal);
        if (res.headers.get('content-encoding')) return raw;
        return new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
      }
    } catch {
      // Fall through to the plain file: an older browser or a deploy that skipped the .gz.
    }
  }
  const res = await fetch(plainPath);
  if (!res.ok) throw new Error(`SeaTaxi: ${plainPath} returned ${res.status}`);
  return readBody(res, report, label);
}

async function fetchJson(gzPath: string, plainPath: string): Promise<MapMeta> {
  const bytes = await fetchPacked(gzPath, plainPath);
  return JSON.parse(new TextDecoder().decode(bytes)) as MapMeta;
}

/** Typed-array view of one packed buffer (sections are 4-byte aligned by the build). */
function viewOf<T extends Int16Array | Uint16Array | Uint8Array | Uint32Array | Float32Array>(bin: ArrayBuffer, b: BufferView): T {
  switch (b.type) {
    case 'Int16Array': return new Int16Array(bin, b.offset, b.length) as T;
    case 'Uint16Array': return new Uint16Array(bin, b.offset, b.length) as T;
    case 'Uint32Array': return new Uint32Array(bin, b.offset, b.length) as T;
    case 'Float32Array': return new Float32Array(bin, b.offset, b.length) as T;
    default: return new Uint8Array(bin, b.offset, b.length) as T;
  }
}

/**
 * Undo the build's delta byte planes: each plane holds one byte of the difference from the
 * previous element, so accumulations rebuild the exact Int16 positions or Uint16/Uint32 indices.
 */
function decodeDeltas(bin: ArrayBuffer, b: BufferView): Int16Array | Uint16Array | Uint32Array {
  const { width, count, signed } = b.packed!;
  const bytes = viewOf<Uint8Array>(bin, b);
  const mask = width === 2 ? 0xffff : 0xffffffff;
  const accumulate = (out: Uint16Array | Uint32Array | Int16Array) => {
    let previous = 0;
    for (let i = 0; i < count; i++) {
      let delta = 0;
      for (let k = 0; k < width; k++) delta |= bytes[k * count + i] << (8 * k);
      previous = (previous + delta) & mask;
      out[i] = previous;
    }
    return out;
  };
  if (signed) return accumulate(new Int16Array(count)) as Int16Array;
  return width === 2 ? accumulate(new Uint16Array(count)) as Uint16Array : accumulate(new Uint32Array(count)) as Uint32Array;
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

/** Undo the row-major Uint16 delta encoding and scale the heights in one pass. */
function decodeHeights(meta: MapMeta, bin: ArrayBuffer): Float32Array {
  const source = meta.buffers.terrain;
  const q = source.packed ? decodeDeltas(bin, source) as Uint16Array : viewOf<Uint16Array>(bin, source);
  const { y0, yScale } = meta.terrain;
  const heights = new Float32Array(q.length);
  let prev = 0;
  for (let i = 0; i < q.length; i++) {
    prev = (prev + q[i]) & 0xffff;
    heights[i] = y0 + prev * yScale;
  }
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

/** Expand the packed rasters into the shapes the game code uses. */
function decodeMap(meta: MapMeta, bin: ArrayBuffer): MapData {
  const n = meta.terrain.cols * meta.terrain.rows;
  const ground = unpack2(viewOf<Uint8Array>(bin, meta.buffers.ground), n);
  const footprints = unpack1(viewOf<Uint8Array>(bin, meta.buffers.footprints), n);
  return { heights: decodeHeights(meta, bin), ground, footprints };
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
  // The streamed city owns the terrain chunks, the resident building/deck/landmark tiles and
  // their colliders, and the street-surface rasters. The spawn ring is already decoded, so the
  // taxi lands on a finished street before the first frame is drawn.
  const stream = new StreamWorld(scene, physics, gradient, meta, data.heights, data.ground, fetchStreamTile, meta.spawn);
  stream.addInitial(tiles);
  performance.mark('seataxi-stream-ready');

  const water = createWater(data.heights, meta.terrain, sunDir, horizon, meta.lakes, meta.lakeLevel);
  scene.add(water.mesh);
  if (water.lake) scene.add(water.lake);
  const props = scenery(meta, gradient);
  scene.add(props.group);
  scene.add(buildSigns(meta.signs, renderer.capabilities.getMaxAnisotropy()));
  performance.mark('seataxi-scene-ready');

  // Low-detail land and building masses around the playable map arrive after the first frame.
  const far: { group: THREE.Group; update(camera: THREE.Vector3): void }[] = [];
  let farLoad: Promise<void> | null = null;
  const loadFarField = () => {
    if (!meta.far && !meta.region) return Promise.resolve();
    farLoad ??= (async () => {
      // The far field is 25 MB of wire and would starve the core tiles, whose colliders the taxi
      // needs. Let the near ring settle first, then fetch both deferred worlds side by side.
      try {
        await stream.waitForArea(meta.spawn.x, meta.spawn.z, LOAD_RADIUS);
      } catch {
        // A failed wait only delays the far field; it must never block the core city.
      }
      performance.mark('seataxi-deferred-start');
      const farBin = meta.far ? fetchPacked('/map/far.bin.gz', '/map/far.bin') : Promise.resolve(null);
      const regionBin = meta.region ? fetchPacked('/map/region.bin.gz', '/map/region.bin') : Promise.resolve(null);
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
            far.push(part);
          }
        }
      } catch (error) {
        console.warn('SeaTaxi: far field failed to load', error);
      }
      performance.mark('seataxi-far-done');
      try {
        const bin = await regionBin;
        if (bin && meta.region) {
          await nextFrame();
          const part = createRegion(scene, physics, gradient, meta.region, bin, renderer.capabilities.getMaxAnisotropy());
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
  return {
    water,
    updateProps,
    setNight,
    heights: data.heights,
    ground: data.ground,
    footprints: data.footprints,
    loadFarField,
    streamHold: (x, z) => stream.streamHold(x, z),
    streamStats: () => stream.stats(),
    readyAt: (x, z) => stream.readyAt(x, z),
    waitForArea: (x, z, radius) => stream.waitForArea(x, z, radius),
  };
}

const TILE = 300;
/** Props (trees, lights, signals) are sub-pixel well before this; their tiles switch off past it. */
const PROP_RANGE = 950;

const tileKey = (x: number, z: number) => `${Math.floor(x / TILE)},${Math.floor(z / TILE)}`;

/**
 * Trees, signals, lights and corner props, instanced per map tile: tiles outside the view (or
 * the shadow frustum) are culled, and tiles beyond PROP_RANGE are switched off entirely.
 */
function scenery(meta: MapMeta, gradient: THREE.Texture): { group: THREE.Group; update(camera: THREE.Vector3): void; setNight(n: number): void } {
  const group = new THREE.Group();
  const tiles: { mesh: THREE.InstancedMesh; x: number; z: number }[] = [];
  const up = new THREE.Vector3(0, 1, 0);
  const q = new THREE.Quaternion();
  const v = new THREE.Vector3();
  const one = new THREE.Vector3(1, 1, 1);

  interface Placement { x: number; z: number; matrix: THREE.Matrix4; color?: THREE.Color }
  const instance = (geo: THREE.BufferGeometry, material: THREE.Material, placements: Placement[], shadow: boolean) => {
    const byTile = new Map<string, Placement[]>();
    for (const p of placements) {
      const key = tileKey(p.x, p.z);
      const list = byTile.get(key);
      if (list) list.push(p);
      else byTile.set(key, [p]);
    }
    for (const list of byTile.values()) {
      const mesh = new THREE.InstancedMesh(geo, material, list.length);
      list.forEach((p, i) => {
        mesh.setMatrixAt(i, p.matrix);
        if (p.color) mesh.setColorAt(i, p.color);
      });
      mesh.castShadow = shadow;
      mesh.receiveShadow = true;
      mesh.computeBoundingSphere();
      group.add(mesh);
      tiles.push({ mesh, x: (Math.floor(list[0].x / TILE) + 0.5) * TILE, z: (Math.floor(list[0].z / TILE) + 0.5) * TILE });
    }
  };
  const at = (x: number, y: number, z: number, r: number, scale = one) =>
    new THREE.Matrix4().compose(v.set(x, y, z), q.setFromAxisAngle(up, r), scale);

  // Two canopy silhouettes: a stacked-cone Douglas fir and a lumpy broadleaf cluster.
  const fir = mergeGeometries([
    new THREE.ConeGeometry(1.0, 1.35, 7).translate(0, 0.65, 0),
    new THREE.ConeGeometry(0.78, 1.15, 7).translate(0, 1.25, 0),
    new THREE.ConeGeometry(0.52, 1.0, 7).translate(0, 1.85, 0),
  ]);
  // Lumps get sphere normals (not facet normals) so the toon ramp paints soft, readable bands.
  const lump = (r: number, x: number, y: number, z: number) => {
    const g = new THREE.IcosahedronGeometry(r, 1);
    const p = g.attributes.position as THREE.BufferAttribute;
    const n = g.attributes.normal as THREE.BufferAttribute;
    for (let i = 0; i < p.count; i++) {
      const v3 = new THREE.Vector3().fromBufferAttribute(p, i).normalize();
      n.setXYZ(i, v3.x, v3.y, v3.z);
    }
    return g.translate(x, y, z);
  };
  const broadleaf = mergeGeometries([
    lump(0.62, 0, 0.55, 0),
    lump(0.48, 0.42, 0.42, 0.18),
    lump(0.46, -0.38, 0.45, -0.2),
    lump(0.42, 0.05, 0.95, -0.1),
  ]);
  const toon = new THREE.MeshToonMaterial({ gradientMap: gradient });
  // November in Seattle: evergreens stay dark, a share of the street maples have turned.
  const AUTUMN = ['#c98a2e', '#d6a23a', '#b5532f'].map((c) => new THREE.Color(c));
  const trunks: Placement[] = [];
  const firs: Placement[] = [];
  const leafy: Placement[] = [];
  for (const t of meta.trees) {
    if (t.t === 1) {
      const h = 7 + t.s * 7;
      trunks.push({ x: t.x, z: t.z, matrix: at(t.x, t.y - 0.2, t.z, t.r, new THREE.Vector3(0.9, 1.6 * t.s, 0.9)) });
      firs.push({
        x: t.x, z: t.z,
        matrix: at(t.x, t.y + 1.2, t.z, t.r, new THREE.Vector3(1.9 * t.s, h / 2.4, 1.9 * t.s)),
        color: new THREE.Color().setHSL(0.36 + (t.r % 0.3) * 0.1, 0.32, 0.17 + (t.s - 0.75) * 0.06),
      });
    } else {
      const trunkH = 2.2 * t.s;
      const crown = 3.6 * t.s;
      const pick = (t.r * 1000) % 1;
      trunks.push({ x: t.x, z: t.z, matrix: at(t.x, t.y - 0.2, t.z, t.r, new THREE.Vector3(t.s, trunkH, t.s)) });
      leafy.push({
        x: t.x, z: t.z,
        matrix: at(t.x, t.y + trunkH - 0.4, t.z, t.r, new THREE.Vector3(crown, crown * 0.95, crown)),
        color: pick < 0.16 ? AUTUMN[Math.floor(pick * 18.75) % AUTUMN.length] : new THREE.Color().setHSL(0.24 + pick * 0.05, 0.42, 0.27 + (t.s - 0.75) * 0.08),
      });
    }
  }
  instance(new THREE.CylinderGeometry(0.14, 0.24, 1, 5).translate(0, 0.5, 0), new THREE.MeshLambertMaterial({ color: '#4a3a2c' }), trunks, true);
  instance(fir, toon, firs, true);
  instance(broadleaf, toon, leafy, true);

  // Traffic signals: pole, mast arm, head — merged so each tile is one draw.
  const signal = mergeGeometries([
    new THREE.CylinderGeometry(0.09, 0.11, 5.2, 6).translate(0, 2.6, 0),
    new THREE.CylinderGeometry(0.07, 0.07, 4.2, 5).rotateZ(Math.PI / 2).translate(2.1, 5.05, 0),
    new THREE.BoxGeometry(0.34, 1.0, 0.3).translate(3.7, 4.45, 0),
  ]);
  const posts = (list: { x: number; y: number; z: number; r: number }[]) => list.map((p) => ({ x: p.x, z: p.z, matrix: at(p.x, p.y, p.z, p.r) }));
  instance(signal, new THREE.MeshToonMaterial({ color: '#3f4a43', gradientMap: gradient }), posts(meta.signals), true);
  // Cobra-head street light: tall pole, arm out over the road (+z), flat luminaire that glows at night.
  instance(
    mergeGeometries([
      new THREE.CylinderGeometry(0.09, 0.14, 8.6, 6).translate(0, 4.3, 0),
      new THREE.CylinderGeometry(0.05, 0.05, 2.0, 5).rotateX(Math.PI / 2 - 0.12).translate(0, 8.75, 0.95),
    ]),
    new THREE.MeshToonMaterial({ color: '#7d8580', gradientMap: gradient }),
    posts(meta.lamps),
    true,
  );
  const luminaire = new THREE.MeshToonMaterial({ color: '#7d8580', emissive: LAMP_GLOW, emissiveIntensity: 0, gradientMap: gradient });
  instance(new THREE.BoxGeometry(0.42, 0.16, 0.85).translate(0, 8.82, 2.05), luminaire, posts(meta.lamps), false);
  // Seattle hydrants are yellow; city trash cans are dark green.
  instance(
    mergeGeometries([
      new THREE.CylinderGeometry(0.16, 0.19, 0.62, 8).translate(0, 0.31, 0),
      new THREE.SphereGeometry(0.17, 8, 4, 0, Math.PI * 2, 0, Math.PI / 2).translate(0, 0.62, 0),
      new THREE.CylinderGeometry(0.06, 0.06, 0.46, 6).rotateZ(Math.PI / 2).translate(0, 0.42, 0),
    ]),
    new THREE.MeshToonMaterial({ color: '#e0b632', gradientMap: gradient }),
    posts(meta.hydrants),
    false,
  );
  instance(
    mergeGeometries([
      new THREE.CylinderGeometry(0.32, 0.29, 0.95, 10).translate(0, 0.475, 0),
      new THREE.CylinderGeometry(0.34, 0.34, 0.08, 10).translate(0, 0.99, 0),
    ]),
    new THREE.MeshToonMaterial({ color: '#2f4a3a', gradientMap: gradient }),
    posts(meta.bins),
    false,
  );

  return {
    group,
    update(camera) {
      for (const t of tiles) t.mesh.visible = Math.hypot(t.x - camera.x, t.z - camera.z) < PROP_RANGE;
    },
    setNight(n) {
      luminaire.emissiveIntensity = n * LAMP_GLOW_INTENSITY;
    },
  };
}

