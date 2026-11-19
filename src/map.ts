import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { buildingMaterial, flatMaterial, NIGHT, terrainMaterial } from './materials';
import { buildSigns, type SignData } from './signs';
import type { Neighborhood, StreetNetwork } from './streets';
import { createWater, type Water } from './water';
import { createFarField, type FarLayer } from './farfield';
import { createRegion, type RegionMeta } from './highways';
import type { Place, RouteGraph } from './routing';

/** One typed-array slice inside map.bin (or far.bin for far layers). */
export interface BufferView {
  offset: number;
  length: number;
  type: 'Int16Array' | 'Uint16Array' | 'Uint8Array' | 'Uint32Array' | 'Float32Array';
  /** The payload is byte planes of cumulative 16/32-bit deltas, not the typed array itself. */
  packed?: { width: 2 | 4; count: number; signed: boolean };
}

/** One 300 m map tile: vertex/index slices plus the tile-local dequantization frame. */
export interface TileMeta {
  /** First vertex in the layer's position/color/attribute arrays. */
  v: number;
  /** Vertex count. */
  n: number;
  /** First index in the layer's index array. */
  i: number;
  /** Index count. */
  c: number;
  /** Dequantization, per axis: coordinate = (stored + 32768) * scale + min. */
  min: [number, number, number];
  scale: [number, number, number];
}

/** One tiled, quantized core mesh layer: positions in mm-precision per-tile Int16. */
export interface MeshLayerMeta {
  /** Planar Int16: every tile's x values, then y, then z (tile `v` indexes all three planes). */
  pos: BufferView;
  col: BufferView;
  /** Facade attributes (u, v, seed, kind), buildings only. */
  attr?: BufferView;
  idx: BufferView;
  tiles: TileMeta[];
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

export type LayerName = 'buildings' | 'marks' | 'decks' | 'landmarks';

/** Layout of public/map/map.json, written by scripts/build-map.ts. */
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
  /** Packed rasters: terrain height deltas, ground class, street field, street kind, footprints. */
  buffers: Record<string, BufferView>;
  layers: Partial<Record<LayerName, MeshLayerMeta>>;
  /** Present when the build had far-field data; fetched after the first frame. */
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

/** A core mesh tile decoded into the arrays three.js and Rapier want. */
export interface MeshTile {
  pos: Float32Array;
  col: Uint8Array;
  attr?: Uint16Array;
  idx: Uint16Array | Uint32Array;
}

/** The decoded core map, ready to hand to the GPU and Rapier. */
export interface MapData {
  heights: Float32Array;
  ground: Uint8Array;
  footprints: Uint8Array;
  /** RGBA8 street SDF + direction, interleaved for the terrain shader. */
  field: Uint8Array;
  /** RGBA8 one-hot surface kinds, interleaved for the terrain shader. */
  kind: Uint8Array;
  layers: Partial<Record<LayerName, MeshTile[]>>;
}

/** What `loadMap` hands to `buildMap`, plus the load milestone for the boot-time budget. */
export interface MapPayload {
  meta: MapMeta;
  data: MapData;
  /** performance.now() when the map had finished downloading and decoding. */
  loadedAt: number;
}

/** Progress callback: bytes (or maps) loaded, total if known (0 = unknown), and a status label. */
export type LoadReport = (loaded: number, total: number, label: string) => void;

export interface MapRuntime {
  water: Water;
  /** Hide small props far from the camera; call once per frame. */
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
   */
  loadFarField(): Promise<void>;
}

const CHUNK = 128; // terrain cells per render chunk side
const GROUND_COLORS = [new THREE.Color('#8f8b82'), new THREE.Color('#6a9a58'), new THREE.Color('#5f6f62')]; // urban, green, seabed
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

/**
 * Download and decode the playable map. The JSON index and the packed geometry stream in
 * parallel; the core geometry is inflated in-page, dequantized, and returned ready for
 * `buildMap`. The far field is not part of this call — see `MapRuntime.loadFarField`.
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
  const [meta, bin] = await Promise.all([metaPromise, binPromise]);
  report?.(lastLoaded, lastTotal, 'Unpacking the map');
  const data = decodeMap(meta, bin);
  report?.(lastLoaded, lastTotal, 'Warming up the lidar');
  return { meta, data, loadedAt: performance.now() };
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

/** Decode one tiled layer into the per-tile geometry arrays the renderer and Rapier use. */
function decodeLayer(bin: ArrayBuffer, layer: MeshLayerMeta): MeshTile[] {
  // Positions are stored planar across the whole layer: tile `v` indexes each plane.
  const q = layer.pos.packed ? decodeDeltas(bin, layer.pos) as Int16Array : viewOf<Int16Array>(bin, layer.pos);
  const col = viewOf<Uint8Array>(bin, layer.col);
  const attr = layer.attr ? viewOf<Uint16Array>(bin, layer.attr) : undefined;
  const idx = layer.idx.packed
    ? decodeDeltas(bin, layer.idx) as Uint16Array | Uint32Array
    : layer.idx.type === 'Uint32Array' ? viewOf<Uint32Array>(bin, layer.idx) : viewOf<Uint16Array>(bin, layer.idx);
  const total = layer.tiles.reduce((sum, t) => sum + t.n, 0);
  return layer.tiles.map((t) => {
    const pos = new Float32Array(t.n * 3);
    const [mx, my, mz] = t.min;
    const [sx, sy, sz] = t.scale;
    for (let i = 0; i < t.n; i++) {
      pos[i * 3] = (q[t.v + i] + 32768) * sx + mx;
      pos[i * 3 + 1] = (q[total + t.v + i] + 32768) * sy + my;
      pos[i * 3 + 2] = (q[2 * total + t.v + i] + 32768) * sz + mz;
    }
    return {
      pos,
      col: col.subarray(t.v * 3, (t.v + t.n) * 3),
      attr: attr?.subarray(t.v * 4, (t.v + t.n) * 4),
      idx: (idx as Uint16Array | Uint32Array).subarray(t.i, t.i + t.c),
    };
  });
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

/** Expand the packed rasters and tiled core layers into the shapes the game code uses. */
function decodeMap(meta: MapMeta, bin: ArrayBuffer): MapData {
  const n = meta.terrain.cols * meta.terrain.rows;
  const ground = unpack2(viewOf<Uint8Array>(bin, meta.buffers.ground), n);
  const footprints = unpack1(viewOf<Uint8Array>(bin, meta.buffers.footprints), n);
  // One-hot street kinds (2 bits per cell) become the RGBA8 texture the terrain shader expects.
  const packedKind = viewOf<Uint8Array>(bin, meta.buffers.streetKind);
  const kind = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) kind[i * 4 + ((packedKind[i >> 2] >> ((i & 3) * 2)) & 3)] = 255;
  // The street field is planar on disk; interleave for the sampler.
  const planar = viewOf<Uint8Array>(bin, meta.buffers.streetField);
  const field = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    field[i * 4] = planar[i];
    field[i * 4 + 1] = planar[n + i];
    field[i * 4 + 2] = planar[2 * n + i];
    field[i * 4 + 3] = planar[3 * n + i];
  }
  const layers: MapData['layers'] = {};
  for (const name of ['buildings', 'marks', 'decks', 'landmarks'] as const) {
    const layer = meta.layers[name];
    if (layer) layers[name] = decodeLayer(bin, layer);
  }
  return { heights: decodeHeights(meta, bin), ground, footprints, field, kind, layers };
}

export function buildMap(
  scene: THREE.Scene,
  physics: RAPIER.World,
  gradient: THREE.Texture,
  renderer: THREE.WebGLRenderer,
  { meta, data }: MapPayload,
  sunDir: THREE.Vector3,
  horizon: THREE.Color,
): MapRuntime {
  const { cols, rows, cell, x0, z0 } = meta.terrain;
  const field = new THREE.DataTexture(data.field, cols, rows, THREE.RGBAFormat);
  field.magFilter = field.minFilter = THREE.LinearFilter;
  field.needsUpdate = true;
  const kind = new THREE.DataTexture(data.kind, cols, rows, THREE.RGBAFormat);
  kind.magFilter = kind.minFilter = THREE.LinearFilter;
  kind.needsUpdate = true;
  const ground = terrainMaterial(gradient, { field, kind, grid: new THREE.Vector4(x0, z0, cell, 0), size: new THREE.Vector2(cols, rows) });
  buildTerrain(scene, physics, ground, meta, data.heights, data.ground);

  // Buildings and markings were split into 300 m tiles at build time so both the main and the
  // shadow pass can frustum-cull them. The tiles are already dequantized; the same fixed body
  // carries every static trimesh (one collider per tile, exactly the same triangles).
  const staticBody = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const addLayer = (name: LayerName, material: THREE.Material, castShadow: boolean, collide: boolean) => {
    for (const tile of data.layers[name] ?? []) {
      const object = new THREE.Mesh(tileGeometry(tile), material);
      object.castShadow = castShadow;
      object.receiveShadow = true;
      scene.add(object);
      if (collide) addTrimesh(staticBody, physics, tile.pos, tile.idx);
    }
  };
  addLayer('buildings', buildingMaterial(gradient), true, true);
  addLayer('marks', flatMaterial(gradient, { side: THREE.DoubleSide }), false, false);
  addLayer('decks', flatMaterial(gradient, { side: THREE.DoubleSide }), true, true);
  addLayer('landmarks', flatMaterial(gradient), true, true);

  const water = createWater(data.heights, meta.terrain, sunDir, horizon, meta.lakes, meta.lakeLevel);
  scene.add(water.mesh);
  if (water.lake) scene.add(water.lake);
  const props = scenery(meta, gradient);
  scene.add(props.group);
  scene.add(buildSigns(meta.signs, renderer.capabilities.getMaxAnisotropy()));

  // Low-detail land and building masses around the playable map arrive after the first frame.
  const far: { group: THREE.Group; update(camera: THREE.Vector3): void }[] = [];
  let farLoad: Promise<void> | null = null;
  const loadFarField = () => {
    if (!meta.far && !meta.region) return Promise.resolve();
    farLoad ??= (async () => {
      // Both deferred worlds are large; fetch them side by side and build one layer per frame.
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
    })();
    return farLoad;
  };
  const updateProps = (camera: THREE.Vector3) => {
    props.update(camera);
    for (const part of far) part.update(camera);
  };
  const setNight = (n: number) => {
    NIGHT.value = n;
    props.setNight(n);
  };
  return { water, updateProps, setNight, heights: data.heights, ground: data.ground, footprints: data.footprints, loadFarField };
}

/** Build one tile's geometry from decoded arrays; the attributes are views into the map buffer. */
function tileGeometry(tile: MeshTile): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(tile.pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(tile.col, 3, true));
  if (tile.attr) geo.setAttribute('aFacade', new THREE.BufferAttribute(tile.attr, 4));
  geo.setIndex(new THREE.BufferAttribute(tile.idx, 1));
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  return geo;
}

/** Terrain LOD: full 2 m grid up close, every 2nd vertex past the first distance, every 4th past the second. */
const TERRAIN_LODS: [stride: number, distance: number][] = [[1, 0], [2, 380], [4, 850]];
const SKIRT_DEPTH = 4;

/**
 * One terrain chunk as a LOD. All levels share the vertex buffers and only differ in index
 * stride; a skirt hanging below the chunk edge hides cracks where neighbours use another level.
 */
function terrainChunk(meta: MapMeta, heights: Float32Array, ground: Uint8Array, material: THREE.Material, r0: number, c0: number): THREE.LOD {
  const { cols, rows, cell, x0, z0 } = meta.terrain;
  const nr = Math.min(CHUNK, rows - 1 - r0) + 1;
  const nc = Math.min(CHUNK, cols - 1 - c0) + 1;
  const ring: number[] = [];
  for (let c = 0; c < nc; c++) ring.push(c);
  for (let r = 1; r < nr; r++) ring.push(r * nc + nc - 1);
  for (let c = nc - 2; c >= 0; c--) ring.push((nr - 1) * nc + c);
  for (let r = nr - 2; r > 0; r--) ring.push(r * nc);
  const grid = nr * nc;
  const pos = new Float32Array((grid + ring.length) * 3);
  const col = new Float32Array((grid + ring.length) * 3);
  for (let r = 0; r < nr; r++) {
    for (let c = 0; c < nc; c++) {
      const k = (r0 + r) * cols + (c0 + c);
      const v = (r * nc + c) * 3;
      pos[v] = x0 + (c0 + c) * cell;
      pos[v + 1] = heights[k];
      pos[v + 2] = z0 + (r0 + r) * cell;
      GROUND_COLORS[ground[k]].toArray(col, v);
    }
  }
  ring.forEach((g, i) => {
    const v = (grid + i) * 3;
    pos.set(pos.subarray(g * 3, g * 3 + 3), v);
    pos[v + 1] -= SKIRT_DEPTH;
    col.set(col.subarray(g * 3, g * 3 + 3), v);
  });

  const indices = (stride: number, skirt: boolean) => {
    const out: number[] = [];
    for (let r = 0; r < nr - 1; r += stride) {
      const r2 = Math.min(r + stride, nr - 1);
      for (let c = 0; c < nc - 1; c += stride) {
        const c2 = Math.min(c + stride, nc - 1);
        const a = r * nc + c;
        const b = r * nc + c2;
        const d = r2 * nc + c;
        const e = r2 * nc + c2;
        out.push(a, d, b, b, d, e);
      }
    }
    if (skirt) {
      for (let i = 0; i < ring.length; i++) {
        const j = (i + 1) % ring.length;
        // Both windings: the skirt must show from whichever side the gap is seen.
        out.push(ring[i], grid + i, ring[j], ring[j], grid + i, grid + j);
        out.push(ring[i], ring[j], grid + i, ring[j], grid + j, grid + i);
      }
    }
    return out;
  };

  // Normals from the full-resolution surface, shared by every level; skirts copy their edge's.
  const position = new THREE.BufferAttribute(pos, 3);
  const color = new THREE.BufferAttribute(col, 3);
  const full = new THREE.BufferGeometry();
  full.setAttribute('position', position);
  full.setIndex(indices(1, false));
  full.computeVertexNormals();
  const normal = full.getAttribute('normal') as THREE.BufferAttribute;
  ring.forEach((g, i) => normal.setXYZ(grid + i, normal.getX(g), normal.getY(g), normal.getZ(g)));

  const lod = new THREE.LOD();
  for (const [stride, distance] of TERRAIN_LODS) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', position);
    geo.setAttribute('normal', normal);
    geo.setAttribute('color', color);
    geo.setIndex(indices(stride, stride > 1));
    geo.computeBoundingSphere();
    const m = new THREE.Mesh(geo, material);
    m.receiveShadow = true;
    lod.addLevel(m, distance);
  }
  // LOD distances are measured from the chunk's center.
  const box = new THREE.Box3().setFromBufferAttribute(position);
  const center = box.getCenter(new THREE.Vector3());
  lod.position.copy(center);
  for (const level of lod.levels) level.object.position.copy(center).negate();
  return lod;
}

function buildTerrain(
  scene: THREE.Scene,
  physics: RAPIER.World,
  material: THREE.Material,
  meta: MapMeta,
  heights: Float32Array,
  ground: Uint8Array,
) {
  const { cols, rows, cell, x0, z0 } = meta.terrain;
  for (let r0 = 0; r0 < rows - 1; r0 += CHUNK) {
    for (let c0 = 0; c0 < cols - 1; c0 += CHUNK) {
      scene.add(terrainChunk(meta, heights, ground, material, r0, c0));
    }
  }

  // Rapier heightfields are column-major with rows along z and columns along x, centered on the body.
  const hf = new Float32Array(rows * cols);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) hf[c * rows + r] = heights[r * cols + c];
  const body = physics.createRigidBody(
    RAPIER.RigidBodyDesc.fixed().setTranslation(x0 + ((cols - 1) * cell) / 2, 0, z0 + ((rows - 1) * cell) / 2),
  );
  physics.createCollider(
    // FIX_INTERNAL_EDGES: no ghost contacts on triangle seams when the chassis scrapes the road.
    RAPIER.ColliderDesc.heightfield(rows - 1, cols - 1, hf, { x: (cols - 1) * cell, y: 1, z: (rows - 1) * cell }, RAPIER.HeightFieldFlags.FIX_INTERNAL_EDGES).setFriction(0.85),
    body,
  );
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

function addTrimesh(body: RAPIER.RigidBody, physics: RAPIER.World, pos: Float32Array, idx: Uint16Array | Uint32Array) {
  if (idx.length === 0) return;
  // Rapier takes Uint32 indices; tiles store Uint16 to halve the download.
  const indices = idx instanceof Uint32Array ? idx : Uint32Array.from(idx);
  physics.createCollider(RAPIER.ColliderDesc.trimesh(pos, indices, RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES).setFriction(0.5), body);
}
