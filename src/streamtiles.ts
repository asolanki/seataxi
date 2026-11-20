import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { buildingMaterial, flatMaterial, terrainMaterial } from './materials';

/**
 * The core city streams in 500 m square tiles. Each tile is one small packed binary (see
 * scripts/build-map.ts) carrying its buildings, street markings, decks and landmarks, the
 * building/deck/landmark trimeshes that collide, and the street-surface rasters the terrain
 * shader samples. The terrain heightfield itself is small enough to stay whole: it is what the
 * minimap, traffic and water all read, and the car always has ground under it.
 *
 * Tiles arrive before the taxi can reach them and are released behind it, so the resident set
 * stays bounded while the city can keep growing.
 */

/** One typed-array slice inside a packed binary (map.bin, a stream tile, far.bin, region.bin). */
export interface BufferView {
  offset: number;
  length: number;
  type: 'Int16Array' | 'Uint16Array' | 'Uint8Array' | 'Uint32Array' | 'Float32Array';
  /** The payload is byte planes of cumulative 16/32-bit deltas, not the typed array itself. */
  packed?: { width: 2 | 4; count: number; signed: boolean };
}

/** One stream tile: 500 m square, min corner in game metres, and its compressed wire size. */
export interface StreamTileMeta {
  id: string;
  x: number;
  z: number;
  bytes: number;
}

export type CoreLayerName = 'buildings' | 'marks' | 'decks' | 'landmarks';

/** One layer inside a tile payload; positions are quantized against this tile's own frame. */
interface TileLayerView {
  pos: BufferView;
  col: BufferView;
  attr?: BufferView;
  idx: BufferView;
  min: [number, number, number];
  scale: [number, number, number];
  /** Collider layers: contiguous index ranges, each at most 2,500 triangles (build order). */
  groups?: { i: number; c: number }[];
}

interface RasterView extends BufferView {
  cols: number;
  rows: number;
}

/** The JSON header at the front of every stream tile binary. */
interface TileHeader {
  id: string;
  x: number;
  z: number;
  layers: Partial<Record<CoreLayerName, TileLayerView>>;
  field?: RasterView;
  kind?: RasterView;
}

/** Decoded geometry for one layer of one tile, ready for three.js and Rapier. */
export interface MeshTileData {
  pos: Float32Array;
  col: Uint8Array;
  attr?: Uint16Array;
  idx: Uint16Array | Uint32Array;
  groups?: { i: number; c: number }[];
}

/** A fetched tile whose layers are still packed; header parsing does no geometry work. */
export interface OpenedTile {
  meta: StreamTileMeta;
  buffer: ArrayBuffer;
  header: TileHeader;
  /** First byte of the section data inside `buffer` (4-byte aligned after the JSON header). */
  base: number;
}

export interface RasterData {
  data: Uint8Array;
  cols: number;
  rows: number;
}

/** One decoded stream tile. Field/kind arrive with the tile and dress its terrain chunk. */
export interface StreamTileData {
  id: string;
  x: number;
  z: number;
  layers: Partial<Record<CoreLayerName, MeshTileData>>;
  field?: RasterData;
  kind?: RasterData;
}

/** The pieces of the terrain grid a tile needs, matching MapMeta.terrain. */
export interface TerrainGrid {
  cols: number;
  rows: number;
  cell: number;
  x0: number;
  z0: number;
}

export interface StreamMapMeta {
  terrain: TerrainGrid;
  tiles: { size: number; list: StreamTileMeta[] };
}

/** Resident radius of the first drive, shared with the build log (`RESIDENT_RADIUS` there). */
export const RESIDENT_RADIUS = 800;

/** Tiles this close (to the tile's edge) stream in; at 150 mph the leading edge is ~35 s out. */
export const LOAD_RADIUS = 2400;
/** Meshes and colliders are released past this distance, well beyond the load radius. */
export const UNLOAD_RADIUS = 3200;
/** Seconds of travel the stream centre leads the camera so colliders land before the taxi. */
const LOOKAHEAD = 1.6;
/** The camera-derived velocity is clamped here (m/s): 150 mph is 67 m/s. */
const MAX_SPEED = 80;
/** A centre jump larger than this in one frame is a teleport, not driving. */
const TELEPORT_JUMP = 120;
/** A teleport destination's tiles inside this radius must be resident before the car may move. */
const GATE_RADIUS = 210;
/** Tile fetches in flight at once; more would crowd out the page's own requests. */
const MAX_INFLIGHT = 4;
/** Tile decoding (dequantize, normals, GPU attributes, Rapier trimeshes) per frame. */
const DECODE_BUDGET_MS = 5;
/**
 * A tile's meshes are built across several loader jobs: positions copied, then indices, then
 * face normals, then the normalize/bounds/radius passes. The largest city tile is ~83k vertices
 * / 44k triangles, so these slices keep any single job well inside the 5 ms frame budget even on
 * a slow machine; the whole tile still attaches in a fraction of a second. Lane paint uses the
 * same builder (it is a 33k-vertex tile mesh of its own on the big blocks).
 */
const SOLID_VERT_SLICE = 4096;
const SOLID_TRI_SLICE = 6000;
const SOLID_PASS_SLICE = 12288;
/** Desired tiles dropping past this factor of the load radius leave the queue un-fetched. */
const QUEUE_SLACK = 1.25;

const LAYER_ORDER: CoreLayerName[] = ['buildings', 'marks', 'decks', 'landmarks'];
/** Mirrors the build: only these layers get collision trimeshes. */
const COLLIDES: Record<CoreLayerName, boolean> = { buildings: true, marks: false, decks: true, landmarks: true };
const CASTS: Record<CoreLayerName, boolean> = { buildings: true, marks: false, decks: true, landmarks: true };

/** Typed-array view of a section at `base` bytes into the buffer. */
function viewOf<T extends Int16Array | Uint16Array | Uint8Array | Uint32Array | Float32Array>(bin: ArrayBuffer, base: number, b: BufferView): T {
  const at = base + b.offset;
  switch (b.type) {
    case 'Int16Array': return new Int16Array(bin, at, b.length) as T;
    case 'Uint16Array': return new Uint16Array(bin, at, b.length) as T;
    case 'Uint32Array': return new Uint32Array(bin, at, b.length) as T;
    case 'Float32Array': return new Float32Array(bin, at, b.length) as T;
    default: return new Uint8Array(bin, at, b.length) as T;
  }
}

/** Undo the build's byte planes of cumulative deltas. */
function decodeDeltas(bin: ArrayBuffer, base: number, b: BufferView): Int16Array | Uint16Array | Uint32Array {
  const { width, count, signed } = b.packed!;
  const bytes = viewOf<Uint8Array>(bin, base, b);
  const mask = width === 2 ? 0xffff : 0xffffffff;
  const out = signed ? new Int16Array(count) : width === 2 ? new Uint16Array(count) : new Uint32Array(count);
  let previous = 0;
  for (let i = 0; i < count; i++) {
    let delta = 0;
    for (let k = 0; k < width; k++) delta |= bytes[k * count + i] << (8 * k);
    previous = (previous + delta) & mask;
    out[i] = previous;
  }
  return out as Int16Array | Uint16Array | Uint32Array;
}

/** Decode one layer of a tile (positions are planar x, then y, then z). */
function decodeLayer(bin: ArrayBuffer, base: number, layer: TileLayerView): MeshTileData {
  const q = layer.pos.packed ? (decodeDeltas(bin, base, layer.pos) as Int16Array) : viewOf<Int16Array>(bin, base, layer.pos);
  const n = q.length / 3;
  const pos = new Float32Array(n * 3);
  const [mx, my, mz] = layer.min;
  const [sx, sy, sz] = layer.scale;
  for (let i = 0; i < n; i++) {
    pos[i * 3] = (q[i] + 32768) * sx + mx;
    pos[i * 3 + 1] = (q[n + i] + 32768) * sy + my;
    pos[i * 3 + 2] = (q[2 * n + i] + 32768) * sz + mz;
  }
  const idx = layer.idx.packed
    ? (decodeDeltas(bin, base, layer.idx) as Uint16Array | Uint32Array)
    : layer.idx.type === 'Uint32Array'
      ? viewOf<Uint32Array>(bin, base, layer.idx)
      : viewOf<Uint16Array>(bin, base, layer.idx);
  return {
    pos,
    col: viewOf<Uint8Array>(bin, base, layer.col),
    attr: layer.attr ? viewOf<Uint16Array>(bin, base, layer.attr) : undefined,
    idx,
    groups: layer.groups,
  };
}

/**
 * Read the header of a stream tile: uint32 header length, JSON header, then the 4-byte aligned
 * binary the header's offsets point into. Layer arrays stay packed until asked for, which lets
 * the loader spread dequantization, geometry and collider work across frames.
 */
export function openStreamTile(buffer: ArrayBuffer, meta: StreamTileMeta): OpenedTile {
  const bytes = new Uint8Array(buffer);
  const headerLength = new DataView(buffer).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + headerLength))) as TileHeader;
  return { meta, buffer, header, base: (4 + headerLength + 3) & ~3 };
}

export function decodeTileLayer(opened: OpenedTile, name: CoreLayerName): MeshTileData | undefined {
  const layer = opened.header.layers[name];
  return layer ? decodeLayer(opened.buffer, opened.base, layer) : undefined;
}

export function decodeTileRaster(opened: OpenedTile, name: 'field' | 'kind'): RasterData | undefined {
  const view = opened.header[name];
  return view ? { data: viewOf<Uint8Array>(opened.buffer, opened.base, view), cols: view.cols, rows: view.rows } : undefined;
}

/** Convenience for the spawn ring: decode every layer of a tile in one call. */
export function decodeStreamTile(buffer: ArrayBuffer, meta: StreamTileMeta): StreamTileData {
  const opened = openStreamTile(buffer, meta);
  const layers: StreamTileData['layers'] = {};
  for (const name of LAYER_ORDER) {
    const layer = decodeTileLayer(opened, name);
    if (layer) layers[name] = layer;
  }
  return {
    id: meta.id,
    x: meta.x,
    z: meta.z,
    layers,
    field: decodeTileRaster(opened, 'field'),
    kind: decodeTileRaster(opened, 'kind'),
  };
}

/**
 * A tile's building/deck/landmark merge or its lane-paint mesh under construction. The build is
 * split across loader jobs so no frame pays for a whole 83k-vertex tile: vertex copies, index
 * copies, face normals, normalize, bounds and radius each take a fixed-size slice, and the
 * finished geometry is handed to the scene only when the last slice lands.
 */
interface SolidBuild {
  stage: StagedTile;
  parts: MeshTileData[];
  /** Material and shadow flags the finished mesh is added with. */
  layer: CoreLayerName;
  /** Buildings write a facade; decks and landmarks get zeroes; marks do not use one. */
  facade: boolean;
  /** First merged vertex index of each part, for the index rebase. */
  bases: number[];
  pos: Float32Array;
  col: Uint8Array;
  attr: Uint16Array | null;
  normal: Float32Array;
  idx: Uint16Array | Uint32Array;
  verts: number;
  indices: number;
  /** Vertex copy cursor: which part, which vertex within it, and how many are merged. */
  vAt: number;
  pAt: number;
  pv: number;
  /** Index copy cursor. */
  iAt: number;
  ipAt: number;
  pi: number;
  /** Face-normal, normalize, bounds and radius cursors. */
  tAt: number;
  nAt: number;
  bAt: number;
  rAt: number;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  cx: number;
  cy: number;
  cz: number;
  radiusSq: number;
}

/**
 * Terrain LOD by chunk-centre distance: the full 2 m grid up close, then 4 m, 8 m and 16 m.
 * A 500 m chunk at 2 m is 125k triangles and only the ground under the car reads at that
 * resolution; past 1.1 km the 16 m grid is still finer than a pixel of hill silhouette.
 */
const TERRAIN_LODS: [stride: number, distance: number][] = [[1, 0], [2, 260], [4, 600], [8, 1150]];
const SKIRT_DEPTH = 4;

/**
 * One terrain chunk as a LOD, covering a whole stream tile. All levels share the vertex buffers
 * and only differ in index stride; a skirt hanging below the chunk edge hides cracks where
 * neighbours use another level.
 */
function terrainChunk(
  grid: TerrainGrid,
  heights: Float32Array,
  ground: Uint8Array,
  material: THREE.Material,
  c0: number,
  c1: number,
  r0: number,
  r1: number,
): THREE.LOD {
  const { cols, cell, x0, z0 } = grid;
  const nr = r1 - r0 + 1;
  const nc = c1 - c0 + 1;
  const ring: number[] = [];
  for (let c = 0; c < nc; c++) ring.push(c);
  for (let r = 1; r < nr; r++) ring.push(r * nc + nc - 1);
  for (let c = nc - 2; c >= 0; c--) ring.push((nr - 1) * nc + c);
  for (let r = nr - 2; r > 0; r--) ring.push(r * nc);
  const gridVerts = nr * nc;
  const pos = new Float32Array((gridVerts + ring.length) * 3);
  const col = new Float32Array((gridVerts + ring.length) * 3);
  let yMin = Infinity;
  let yMax = -Infinity;
  for (let r = 0; r < nr; r++) {
    for (let c = 0; c < nc; c++) {
      const k = (r0 + r) * cols + (c0 + c);
      const v = (r * nc + c) * 3;
      const y = heights[k];
      pos[v] = x0 + (c0 + c) * cell;
      pos[v + 1] = y;
      pos[v + 2] = z0 + (r0 + r) * cell;
      if (y < yMin) yMin = y;
      if (y > yMax) yMax = y;
      GROUND_COLORS[ground[k]].toArray(col, v);
    }
  }
  ring.forEach((g, i) => {
    const v = (gridVerts + i) * 3;
    pos.set(pos.subarray(g * 3, g * 3 + 3), v);
    pos[v + 1] -= SKIRT_DEPTH;
    col.set(col.subarray(g * 3, g * 3 + 3), v);
  });

  // Normals straight from the heightfield (central differences), so they are identical on both
  // sides of a chunk seam and cost a pass instead of a full triangle-normal accumulation.
  const normal = new Float32Array((gridVerts + ring.length) * 3);
  for (let r = 0; r < nr; r++) {
    const r0g = Math.max(r0 + r - 1, 0);
    const r1g = Math.min(r0 + r + 1, grid.rows - 1);
    const dz = (r1g - r0g) * cell;
    for (let c = 0; c < nc; c++) {
      const c0g = Math.max(c0 + c - 1, 0);
      const c1g = Math.min(c0 + c + 1, grid.cols - 1);
      const row = (r0 + r) * cols;
      const nx = -(heights[row + c1g] - heights[row + c0g]) / ((c1g - c0g) * cell);
      const nz = -(heights[r1g * cols + c0 + c] - heights[r0g * cols + c0 + c]) / dz;
      const inv = 1 / Math.hypot(nx, 1, nz);
      const v = (r * nc + c) * 3;
      normal[v] = nx * inv;
      normal[v + 1] = inv;
      normal[v + 2] = nz * inv;
    }
  }
  ring.forEach((g, i) => {
    normal.copyWithin((gridVerts + i) * 3, g * 3, g * 3 + 3);
  });

  // Typed index buffers: a 500 m chunk is 125k triangles, and staging them through a number[]
  // costs more than the whole node/edge pass. A chunk is under 65k vertices, so Uint16 fits.
  const IndexArray = gridVerts + ring.length <= 65535 ? Uint16Array : Uint32Array;
  const indices = (stride: number, skirt: boolean) => {
    const rr = Math.ceil((nr - 1) / stride);
    const rc = Math.ceil((nc - 1) / stride);
    const out = new IndexArray(rr * rc * 6 + (skirt ? ring.length * 12 : 0));
    let o = 0;
    for (let r = 0; r < nr - 1; r += stride) {
      const r2 = Math.min(r + stride, nr - 1);
      for (let c = 0; c < nc - 1; c += stride) {
        const c2 = Math.min(c + stride, nc - 1);
        const a = r * nc + c;
        const b = r * nc + c2;
        const d = r2 * nc + c;
        const e = r2 * nc + c2;
        out[o++] = a; out[o++] = d; out[o++] = b;
        out[o++] = b; out[o++] = d; out[o++] = e;
      }
    }
    if (skirt) {
      // The skirt is a hidden crack filler, so it follows the LOD's own step: a coarse chunk
      // hanging a low wall under each 8 m edge vertex closes the seam against a finer neighbour
      // (which has its own finer skirt) at a quarter of the full-resolution triangle cost.
      const step = Math.max(1, stride >> 1);
      for (let i = 0; i < ring.length; i += step) {
        const j = (i + step) % ring.length;
        // Both windings: the skirt must show from whichever side the gap is seen.
        out[o++] = ring[i]; out[o++] = gridVerts + i; out[o++] = ring[j];
        out[o++] = ring[j]; out[o++] = gridVerts + i; out[o++] = gridVerts + j;
        out[o++] = ring[i]; out[o++] = ring[j]; out[o++] = gridVerts + i;
        out[o++] = ring[j]; out[o++] = gridVerts + j; out[o++] = gridVerts + i;
      }
    }
    return out.subarray(0, o);
  };

  const position = new THREE.BufferAttribute(pos, 3);
  const color = new THREE.BufferAttribute(col, 3);
  const normalAttr = new THREE.BufferAttribute(normal, 3);
  // All three levels cover the same vertices: one box and one sphere serve them all.
  const box = new THREE.Box3(
    new THREE.Vector3(x0 + c0 * cell, yMin - SKIRT_DEPTH, z0 + r0 * cell),
    new THREE.Vector3(x0 + c1 * cell, yMax, z0 + r1 * cell),
  );
  const sphere = box.getBoundingSphere(new THREE.Sphere());

  const lod = new THREE.LOD();
  for (const [stride, distance] of TERRAIN_LODS) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', position);
    geo.setAttribute('normal', normalAttr);
    geo.setAttribute('color', color);
    geo.setIndex(new THREE.BufferAttribute(indices(stride, stride > 1), 1));
    geo.boundingBox = box;
    geo.boundingSphere = sphere;
    const m = new THREE.Mesh(geo, material);
    m.receiveShadow = true;
    lod.addLevel(m, distance);
  }
  // LOD distances are measured from the chunk's center.
  const center = box.getCenter(new THREE.Vector3());
  lod.position.copy(center);
  for (const level of lod.levels) level.object.position.copy(center).negate();
  return lod;
}

const GROUND_COLORS = [new THREE.Color('#8f8b82'), new THREE.Color('#6a9a58'), new THREE.Color('#5f6f62')]; // urban, green, seabed

/** One terrain chunk and the raster grid it covers, for swapping in a streamed street surface. */
interface TerrainPart {
  lod: THREE.LOD;
  x0: number;
  z0: number;
  cols: number;
  rows: number;
}

/** A stream tile that is in the world: its meshes (if any) and their colliders. */
interface LoadedTile {
  meta: StreamTileMeta;
  meshes: THREE.Mesh[];
  colliders: RAPIER.Collider[];
  bytes: number;
}

interface FetchedTile {
  meta: StreamTileMeta;
  dist: number;
  buffer: ArrayBuffer;
}

/** A fetched tile whose pieces are being decoded/attached a job at a time. */
interface StagedTile {
  meta: StreamTileMeta;
  opened?: OpenedTile;
  data: Partial<Record<CoreLayerName, MeshTileData>>;
  meshes: THREE.Mesh[];
  colliders: RAPIER.Collider[];
  remaining: number;
}

/** One frame-sized step of the streamed loader (header, layer decode, mesh, collider group). */
interface LoadJob {
  tile: string;
  label: string;
  run: () => void;
}

export interface StreamStats {
  total: number;
  /** Tiles decoded and in the world (mesh, colliders and/or street surface). */
  loaded: number;
  /** Tiles whose street surface is dressed on the terrain. */
  fields: number;
  pending: number;
  inflight: number;
  colliders: number;
  /** Decoded bytes of resident tiles. */
  bytes: number;
  /** Longest single-tile decode+attach in the spawn ring, ms (before the first frame). */
  worstAttach: number;
  /** Longest single loader job since the first frame, ms: the stream's real frame spike. */
  worstStep: number;
  /** `<tile> <job>` of the worst loader job. */
  worstStepLabel: string;
  /** Every loader job over 8 ms, newest last (capped), so hitches can be traced. */
  slowSteps: { label: string; ms: number }[];
  gate: boolean;
  center: [number, number];
}

/** Minecraft-style floor division for tile indices that go negative west of the origin. */
export const tileIndex = (v: number, size: number) => Math.floor(v / size);

/** Distance from a point to a tile's rectangle (0 inside). */
export function tileDistance(meta: StreamTileMeta, size: number, x: number, z: number): number {
  const dx = Math.max(meta.x - x, 0, x - (meta.x + size));
  const dz = Math.max(meta.z - z, 0, z - (meta.z + size));
  return Math.hypot(dx, dz);
}

/**
 * Owns the streamed core: terrain chunks (built whole from the heightfield), the resident
 * building/deck/landmark tiles and their colliders, and the street-surface rasters. `update`
 * runs once per frame; it never does more than a few milliseconds of work, so the download,
 * decode and GPU upload of a growing city never hitch a frame.
 */
export class StreamWorld {
  private readonly parts = new Map<string, TerrainPart>();
  private readonly loaded = new Map<string, LoadedTile>();
  private readonly fields = new Set<string>();
  private readonly textures: THREE.Texture[] = [];
  private readonly pending = new Map<string, number>();
  private readonly inflight = new Set<string>();
  private readonly ready: FetchedTile[] = [];
  private readonly staged = new Map<string, StagedTile>();
  private readonly jobs: LoadJob[] = [];
  /** Shared by every layer: the same material objects the eager build used. */
  private readonly materials: Record<CoreLayerName, THREE.Material>;
  private readonly fallback: THREE.Material;
  private readonly staticBody: RAPIER.RigidBody;
  private readonly focus = new THREE.Vector2();
  private readonly velocity = new THREE.Vector2();
  private readonly targetVelocity = new THREE.Vector2();
  private readonly lastCamera = new THREE.Vector2();
  private lastUpdate = 0;
  private lastHold: { x: number; z: number } | null = null;
  private gate: { x: number; z: number } | null = null;
  private bytes = 0;
  private worstAttach = 0;
  private worstStep = 0;
  private worstStepLabel = '';
  private readonly slowSteps: { label: string; ms: number }[] = [];
  private nearMarked = false;
  private firstFrameMarked = false;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly physics: RAPIER.World,
    private readonly gradient: THREE.Texture,
    private readonly map: StreamMapMeta,
    private readonly heights: Float32Array,
    private readonly ground: Uint8Array,
    private readonly fetchTile: (meta: StreamTileMeta) => Promise<ArrayBuffer>,
    spawn: { x: number; z: number },
  ) {
    this.materials = {
      buildings: buildingMaterial(gradient),
      marks: flatMaterial(gradient, { side: THREE.DoubleSide }),
      decks: flatMaterial(gradient, { side: THREE.DoubleSide }),
      landmarks: flatMaterial(gradient),
    };
    this.fallback = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient });
    this.staticBody = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    this.focus.set(spawn.x, spawn.z);
    this.lastCamera.set(spawn.x, spawn.z);
    this.lastUpdate = performance.now();
    this.buildTerrain();
    performance.mark('seataxi-terrain-built');
  }

  /** One terrain chunk per stream tile, all resident: the ground is read by half the game. */
  private buildTerrain() {
    const { cols, rows, cell, x0, z0 } = this.map.terrain;
    const size = this.map.tiles.size;
    const clampCol = (v: number) => Math.max(0, Math.min(cols - 1, v));
    const clampRow = (v: number) => Math.max(0, Math.min(rows - 1, v));
    for (const tile of this.map.tiles.list) {
      const c0 = clampCol(Math.round((tile.x - x0) / cell));
      const c1 = clampCol(Math.round((tile.x + size - x0) / cell));
      const r0 = clampRow(Math.round((tile.z - z0) / cell));
      const r1 = clampRow(Math.round((tile.z + size - z0) / cell));
      if (c1 <= c0 || r1 <= r0) continue;
      const lod = terrainChunk(this.map.terrain, this.heights, this.ground, this.fallback, c0, c1, r0, r1);
      this.scene.add(lod);
      this.parts.set(tile.id, { lod, x0: x0 + c0 * cell, z0: z0 + r0 * cell, cols: c1 - c0 + 1, rows: r1 - r0 + 1 });
    }
    performance.mark('seataxi-terrain-mesh');

    // Rapier heightfields are column-major with rows along z and columns along x, centered on the body.
    const hf = new Float32Array(rows * cols);
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) hf[c * rows + r] = this.heights[r * cols + c];
    const body = this.physics.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setTranslation(x0 + ((cols - 1) * cell) / 2, 0, z0 + ((rows - 1) * cell) / 2),
    );
    this.physics.createCollider(
      // FIX_INTERNAL_EDGES: no ghost contacts on triangle seams when the chassis scrapes the road.
      RAPIER.ColliderDesc.heightfield(rows - 1, cols - 1, hf, { x: (cols - 1) * cell, y: 1, z: (rows - 1) * cell }, RAPIER.HeightFieldFlags.FIX_INTERNAL_EDGES).setFriction(0.85),
      body,
    );
    performance.mark('seataxi-heightfield');
  }

  /** Add a tile that was fetched before the first frame (the spawn ring). */
  addInitial(tiles: StreamTileData[]) {
    for (const tile of tiles) {
      const meta = this.map.tiles.list.find((m) => m.id === tile.id);
      if (!meta) continue;
      const t0 = performance.now();
      this.attachNow(tile, meta);
      this.worstAttach = Math.max(this.worstAttach, performance.now() - t0);
    }
  }

  /**
   * Per-frame streaming. The centre leads the camera by its own velocity, and a jump larger than
   * a teleport pulls the queue to the destination immediately.
   */
  update(camera: THREE.Vector3) {
    if (!this.firstFrameMarked) {
      this.firstFrameMarked = true;
      performance.mark('seataxi-first-frame');
    }
    const now = performance.now();
    if (this.gate) {
      // A held teleport owns the stream centre until its destination is resident.
      this.focus.set(this.gate.x, this.gate.z);
    } else {
      const dt = Math.min((now - this.lastUpdate) / 1000, 0.25);
      const dx = camera.x - this.lastCamera.x;
      const dz = camera.z - this.lastCamera.y;
      if (Math.hypot(dx, dz) > TELEPORT_JUMP) {
        this.beginTeleport(camera.x, camera.z);
        this.lastCamera.set(camera.x, camera.z);
        this.lastUpdate = now;
        this.pump(true);
        return;
      }
      if (dt > 0) {
        const scale = Math.min(1, MAX_SPEED / Math.max(1e-3, Math.hypot(dx, dz) / dt));
        this.targetVelocity.set((dx / dt) * scale, (dz / dt) * scale);
        this.velocity.lerp(this.targetVelocity, 0.4);
        this.focus.set(camera.x + this.velocity.x * LOOKAHEAD, camera.z + this.velocity.y * LOOKAHEAD);
      }
    }
    this.lastCamera.set(camera.x, camera.z);
    this.lastUpdate = now;
    this.pump(true);
  }

  /**
   * Called by the game with the taxi's position before the physics step (see main.ts). A jump
   * starts priority loading at the destination and returns true until the destination tiles are
   * resident: the caller must hold the car (zero its velocities) on those frames.
   */
  streamHold(x: number, z: number): boolean {
    if (Number.isFinite(x) && Number.isFinite(z)) {
      const fromHold = this.lastHold !== null && Math.hypot(x - this.lastHold.x, z - this.lastHold.z) > TELEPORT_JUMP;
      // Also catch a car that was teleported before the game started watching it (dev tools, a
      // dispatch that moves it a whole neighbourhood): on the first call it is nowhere near the
      // camera. Only then: afterwards every jump shows up in `fromHold`, and a camera that is
      // deliberately elsewhere (the dev free camera) must not re-teleport the stream every frame,
      // which released and refetched the camera's tiles each frame (~17 ms of CPU).
      const fromView = this.lastHold === null && Math.hypot(x - this.lastCamera.x, z - this.lastCamera.y) > TELEPORT_JUMP * 2;
      if (fromHold || fromView) {
        this.beginTeleport(x, z);
        this.pump(true);
      }
      this.lastHold = { x, z };
    }
    return this.gate !== null && !this.gateCovered();
  }

  /** Shortest time it takes the destination ring to come in; used by the hold above. */
  private beginTeleport(x: number, z: number) {
    this.gate = { x, z };
    this.velocity.set(0, 0);
    this.focus.set(x, z);
    this.pending.clear();
    this.ensureDesired();
  }

  /** True when every tile overlapping the teleport destination is in the world. */
  private gateCovered(): boolean {
    const gate = this.gate;
    if (!gate) return true;
    const size = this.map.tiles.size;
    for (const meta of this.map.tiles.list) {
      if (tileDistance(meta, size, gate.x, gate.z) <= GATE_RADIUS && !this.loaded.has(meta.id)) return false;
    }
    return true;
  }

  /** Queue every wanted tile and drop the ones that fell out of range before they were fetched. */
  private ensureDesired() {
    const size = this.map.tiles.size;
    for (const meta of this.map.tiles.list) {
      const dist = tileDistance(meta, size, this.focus.x, this.focus.y);
      const wasPending = this.pending.has(meta.id);
      if (dist <= LOAD_RADIUS) {
        if (!wasPending && !this.loaded.has(meta.id) && !this.inflight.has(meta.id)) this.pending.set(meta.id, dist);
        else if (wasPending) this.pending.set(meta.id, dist);
      } else if (wasPending && dist > LOAD_RADIUS * QUEUE_SLACK) {
        this.pending.delete(meta.id);
      }
    }
    if (this.gate && this.gateCovered()) this.gate = null;
  }

  /** Start fetches nearest-first, at most MAX_INFLIGHT at a time. */
  private startFetches() {
    while (this.inflight.size < MAX_INFLIGHT && this.pending.size > 0) {
      const size = this.map.tiles.size;
      let best: StreamTileMeta | null = null;
      let bestDist = Infinity;
      for (const meta of this.map.tiles.list) {
        const dist = this.pending.get(meta.id);
        if (dist === undefined || dist > bestDist) continue;
        // Prefer the destination while a teleport is held.
        const score = this.gate ? Math.hypot(meta.x + size / 2 - this.gate.x, meta.z + size / 2 - this.gate.z) : dist;
        if (score < bestDist) { bestDist = score; best = meta; }
      }
      if (!best) return;
      const meta = best;
      this.pending.delete(meta.id);
      this.inflight.add(meta.id);
      const size2 = this.map.tiles.size;
      const dist = tileDistance(meta, size2, this.focus.x, this.focus.y);
      this.fetchTile(meta)
        .then((buffer) => this.ready.push({ meta, dist, buffer }))
        .catch((error) => console.warn(`SeaTaxi: tile ${meta.id} failed to load`, error))
        .finally(() => this.inflight.delete(meta.id));
    }
  }

  /**
   * Decode and attach tiles nearest-first in frame-sized jobs: header, one layer's arrays,
   * one mesh (normals), then collider groups of at most 2,500 triangles. Spreading the work
   * keeps every frame under the budget while a 6 MB ring comes in.
   */
  private decodeBudgeted() {
    const until = performance.now() + DECODE_BUDGET_MS;
    while (performance.now() < until) {
      if (this.jobs.length > 0) {
        const job = this.jobs.shift()!;
        const t0 = performance.now();
        try {
          job.run();
        } catch (error) {
          console.warn(`SeaTaxi: tile ${job.tile} ${job.label} failed`, error);
        }
        const ms = performance.now() - t0;
        if (ms > this.worstStep) {
          this.worstStep = ms;
          this.worstStepLabel = `${job.tile} ${job.label}`;
        }
        if (ms > 8 && this.slowSteps.length < 40) this.slowSteps.push({ label: `${job.tile} ${job.label}`, ms: +ms.toFixed(1) });
        continue;
      }
      if (this.ready.length === 0) return;
      this.ready.sort((a, b) => a.dist - b.dist);
      const item = this.ready.shift()!;
      if (this.loaded.has(item.meta.id) || this.staged.has(item.meta.id)) continue;
      const size = this.map.tiles.size;
      if (tileDistance(item.meta, size, this.focus.x, this.focus.y) > UNLOAD_RADIUS) continue;
      this.enqueueTile(openStreamTile(item.buffer, item.meta));
    }
  }

  /** Split one fetched tile into frame-sized jobs; the tile is resident when the last one runs. */
  private enqueueTile(opened: OpenedTile) {
    const meta = opened.meta;
    const stage: StagedTile = { meta, opened, data: {}, meshes: [], colliders: [], remaining: 0 };
    this.staged.set(meta.id, stage);
    const push = (label: string, run: () => void) => {
      stage.remaining++;
      this.jobs.push({
        tile: meta.id,
        label,
        run: () => {
          try {
            run();
          } finally {
            stage.remaining--;
            if (stage.remaining === 0) this.finishTile(stage);
          }
        },
      });
    };
    if (opened.header.field && opened.header.kind) {
      push('field', () => {
        const field = decodeTileRaster(opened, 'field');
        const kind = decodeTileRaster(opened, 'kind');
        if (field && kind) this.dressTerrain(meta.id, field, kind);
      });
    }
    for (const name of LAYER_ORDER) {
      if (!opened.header.layers[name]) continue;
      push(`decode ${name}`, () => {
        const layer = decodeTileLayer(opened, name);
        if (layer) stage.data[name] = layer;
      });
      if (!COLLIDES[name]) continue;
      const groups = opened.header.layers[name]?.groups ?? [];
      for (const group of groups) {
        push(`collider ${name}`, () => {
          const layer = stage.data[name];
          if (!layer) return;
          stage.colliders.push(this.addTrimesh(layer.pos, layer.idx.subarray(group.i, group.i + group.c)));
        });
      }
    }
    /**
     * One mesh per tile, built a fixed slice per job and re-queued until complete: the merged
     * buildings/decks/landmarks, and lane paint as its own no-shadow draw. The decode jobs run
     * first, so the layer data is read when the init job runs, not when it is queued.
     */
    const buildMesh = (layer: CoreLayerName, facade: boolean, partsOf: () => MeshTileData[]) => {
      let build: SolidBuild | null = null;
      push(`${layer} init`, () => {
        const parts = partsOf();
        if (parts.length) build = this.startSolid(stage, parts, layer, facade);
      });
      const advance = () => {
        push(`${layer} build`, () => {
          if (build && this.stepSolid(build)) advance();
        });
      };
      advance();
    };
    if (opened.header.layers.buildings || opened.header.layers.decks || opened.header.layers.landmarks) {
      buildMesh('buildings', true, () => {
        const parts: MeshTileData[] = [];
        for (const name of ['buildings', 'decks', 'landmarks'] as const) {
          const part = stage.data[name];
          if (part) parts.push(part);
        }
        return parts;
      });
    }
    if (opened.header.layers.marks) {
      buildMesh('marks', false, () => {
        const part = stage.data.marks;
        return part ? [part] : [];
      });
    }
  }

  private finishTile(stage: StagedTile) {
    this.staged.delete(stage.meta.id);
    this.loaded.set(stage.meta.id, { meta: stage.meta, meshes: stage.meshes, colliders: stage.colliders, bytes: stage.meta.bytes });
    this.bytes += stage.meta.bytes;
  }

  /** Release meshes and colliders far behind the taxi; street rasters stay (they are cheap). */
  private release() {
    const size = this.map.tiles.size;
    for (const [id, tile] of this.loaded) {
      if (tileDistance(tile.meta, size, this.focus.x, this.focus.y) <= UNLOAD_RADIUS) continue;
      for (const mesh of tile.meshes) {
        this.scene.remove(mesh);
        mesh.geometry.dispose();
      }
      for (const collider of tile.colliders) this.physics.removeCollider(collider, false);
      this.bytes -= tile.bytes;
      this.loaded.delete(id);
    }
  }

  private pump(forceRelease: boolean) {
    this.ensureDesired();
    this.startFetches();
    this.decodeBudgeted();
    if (forceRelease) this.release();
    if (!this.nearMarked && this.gate === null && this.caughtUp()) {
      this.nearMarked = true;
      performance.mark('seataxi-stream-caught-up');
    }
  }

  /** True when every tile within the load radius of the focus is resident. */
  private caughtUp(): boolean {
    const size = this.map.tiles.size;
    for (const meta of this.map.tiles.list) {
      if (tileDistance(meta, size, this.focus.x, this.focus.y) <= LOAD_RADIUS && !this.loaded.has(meta.id)) return false;
    }
    return true;
  }

  /** Attach a fully decoded spawn-ring tile in one go (runs before the first frame). */
  private attachNow(tile: StreamTileData, meta: StreamTileMeta) {
    if (tile.field && tile.kind) this.dressTerrain(tile.id, tile.field, tile.kind);
    const stage: StagedTile = { meta, data: tile.layers, meshes: [], colliders: [], remaining: 0 };
    for (const name of LAYER_ORDER) {
      const layer = tile.layers[name];
      if (!layer) continue;
      if (!COLLIDES[name]) continue;
      for (const group of layer.groups ?? [{ i: 0, c: layer.idx.length }]) {
        stage.colliders.push(this.addTrimesh(layer.pos, layer.idx.subarray(group.i, group.i + group.c)));
      }
    }
    // The spawn ring is attached behind the loading screen, so a whole tile can be built in one
    // go; the slices still run, just back to back.
    const marks = tile.layers.marks;
    if (marks) {
      const build = this.startSolid(stage, [marks], 'marks', false);
      while (this.stepSolid(build)) { /* keep slicing */ }
    }
    const parts: MeshTileData[] = [];
    if (tile.layers.buildings) parts.push(tile.layers.buildings);
    if (tile.layers.decks) parts.push(tile.layers.decks);
    if (tile.layers.landmarks) parts.push(tile.layers.landmarks);
    if (parts.length) {
      // The spawn ring is attached behind the loading screen, so a whole tile can be built in
      // one go; the slices still run, just back to back.
      const build = this.startSolid(stage, parts, 'buildings', true);
      while (this.stepSolid(build)) { /* keep slicing */ }
    }
    this.loaded.set(tile.id, { meta, meshes: stage.meshes, colliders: stage.colliders, bytes: meta.bytes });
    this.bytes += meta.bytes;
  }

  /**
   * Allocate the arrays for one tile mesh (the merged solids or its lane paint); the passes
   * below fill them a slice at a time.
   */
  private startSolid(stage: StagedTile, parts: MeshTileData[], layer: CoreLayerName, facade: boolean): SolidBuild {
    let verts = 0;
    let indices = 0;
    const bases: number[] = [];
    for (const p of parts) {
      bases.push(verts);
      verts += p.pos.length / 3;
      indices += p.idx.length;
    }
    return {
      stage, parts, layer, facade, bases,
      pos: new Float32Array(verts * 3),
      col: new Uint8Array(verts * 3),
      // The building shader always reads aFacade; a missing attribute would default to kind 1.
      attr: facade ? new Uint16Array(verts * 4) : null,
      normal: new Float32Array(verts * 3),
      idx: verts <= 65535 ? new Uint16Array(indices) : new Uint32Array(indices),
      verts, indices,
      vAt: 0, pAt: 0, pv: 0,
      iAt: 0, ipAt: 0, pi: 0,
      tAt: 0, nAt: 0, bAt: 0, rAt: 0,
      minX: Infinity, minY: Infinity, minZ: Infinity,
      maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity,
      cx: 0, cy: 0, cz: 0, radiusSq: 0,
    };
  }

  /** One frame-sized step of the build; false once the mesh is in the world (or nothing to build). */
  private stepSolid(b: SolidBuild): boolean {
    if (b.verts === 0) return false;
    if (b.vAt < b.verts) {
      this.copySolidVerts(b);
      return true;
    }
    if (b.iAt < b.indices) {
      this.copySolidIndices(b);
      return true;
    }
    if (b.tAt < b.indices / 3) {
      this.addSolidNormals(b);
      return true;
    }
    if (b.nAt < b.verts) {
      this.normalizeSolid(b);
      return true;
    }
    if (b.bAt < b.verts) {
      this.boundSolid(b);
      return true;
    }
    if (b.rAt < b.verts) {
      this.radiusSolid(b);
      return true;
    }
    this.finishSolid(b);
    return false;
  }

  private copySolidVerts(b: SolidBuild) {
    const end = Math.min(b.vAt + SOLID_VERT_SLICE, b.verts);
    while (b.vAt < end && b.pAt < b.parts.length) {
      const p = b.parts[b.pAt];
      const count = p.pos.length / 3;
      if (b.pv >= count) {
        b.pAt++;
        b.pv = 0;
        continue;
      }
      const n = Math.min(end - b.vAt, count - b.pv);
      b.pos.set(p.pos.subarray(b.pv * 3, (b.pv + n) * 3), b.vAt * 3);
      b.col.set(p.col.subarray(b.pv * 3, (b.pv + n) * 3), b.vAt * 3);
      if (p.attr && b.attr) b.attr.set(p.attr.subarray(b.pv * 4, (b.pv + n) * 4), b.vAt * 4);
      b.vAt += n;
      b.pv += n;
    }
  }

  private copySolidIndices(b: SolidBuild) {
    const end = Math.min(b.iAt + SOLID_VERT_SLICE * 3, b.indices);
    while (b.iAt < end && b.ipAt < b.parts.length) {
      const p = b.parts[b.ipAt];
      if (b.pi >= p.idx.length) {
        b.ipAt++;
        b.pi = 0;
        continue;
      }
      const n = Math.min(end - b.iAt, p.idx.length - b.pi);
      const base = b.bases[b.ipAt];
      for (let k = 0; k < n; k++) b.idx[b.iAt + k] = p.idx[b.pi + k] + base;
      b.iAt += n;
      b.pi += n;
    }
  }

  /** Accumulate face normals for a slice of triangles (three's planar-index weighting). */
  private addSolidNormals(b: SolidBuild) {
    const tris = b.indices / 3;
    const end = Math.min(b.tAt + SOLID_TRI_SLICE, tris);
    const { pos, idx, normal } = b;
    for (let t = b.tAt; t < end; t++) {
      const i = t * 3;
      const a = idx[i], c = idx[i + 1], d = idx[i + 2];
      const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
      const bx = pos[c * 3], by = pos[c * 3 + 1], bz = pos[c * 3 + 2];
      const cx = pos[d * 3], cy = pos[d * 3 + 1], cz = pos[d * 3 + 2];
      const cbx = cx - bx, cby = cy - by, cbz = cz - bz;
      const abx = ax - bx, aby = ay - by, abz = az - bz;
      const nx = cby * abz - cbz * aby;
      const ny = cbz * abx - cbx * abz;
      const nz = cbx * aby - cby * abx;
      normal[a * 3] += nx;
      normal[a * 3 + 1] += ny;
      normal[a * 3 + 2] += nz;
      normal[c * 3] += nx;
      normal[c * 3 + 1] += ny;
      normal[c * 3 + 2] += nz;
      normal[d * 3] += nx;
      normal[d * 3 + 1] += ny;
      normal[d * 3 + 2] += nz;
    }
    b.tAt = end;
  }

  private normalizeSolid(b: SolidBuild) {
    const end = Math.min(b.nAt + SOLID_PASS_SLICE, b.verts);
    const n = b.normal;
    for (let v = b.nAt; v < end; v++) {
      const o = v * 3;
      const x = n[o], y = n[o + 1], z = n[o + 2];
      const l = Math.sqrt(x * x + y * y + z * z) || 1;
      n[o] = x / l;
      n[o + 1] = y / l;
      n[o + 2] = z / l;
    }
    b.nAt = end;
  }

  private boundSolid(b: SolidBuild) {
    const end = Math.min(b.bAt + SOLID_PASS_SLICE, b.verts);
    const p = b.pos;
    let { minX, minY, minZ, maxX, maxY, maxZ } = b;
    for (let v = b.bAt; v < end; v++) {
      const o = v * 3;
      const x = p[o], y = p[o + 1], z = p[o + 2];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
    b.minX = minX; b.minY = minY; b.minZ = minZ;
    b.maxX = maxX; b.maxY = maxY; b.maxZ = maxZ;
    b.bAt = end;
  }

  /** Second bounding pass, matching three's centre-then-max-radius sphere. */
  private radiusSolid(b: SolidBuild) {
    if (b.rAt === 0) {
      b.cx = (b.minX + b.maxX) / 2;
      b.cy = (b.minY + b.maxY) / 2;
      b.cz = (b.minZ + b.maxZ) / 2;
    }
    const end = Math.min(b.rAt + SOLID_PASS_SLICE, b.verts);
    const p = b.pos;
    let radiusSq = b.radiusSq;
    for (let v = b.rAt; v < end; v++) {
      const o = v * 3;
      const dx = p[o] - b.cx, dy = p[o + 1] - b.cy, dz = p[o + 2] - b.cz;
      const d = dx * dx + dy * dy + dz * dz;
      if (d > radiusSq) radiusSq = d;
    }
    b.radiusSq = radiusSq;
    b.rAt = end;
  }

  /** Hand the finished tile mesh to the scene in one step; the tile appears atomically. */
  private finishSolid(b: SolidBuild) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(b.pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(b.col, 3, true));
    geo.setAttribute('normal', new THREE.BufferAttribute(b.normal, 3));
    if (b.attr) geo.setAttribute('aFacade', new THREE.BufferAttribute(b.attr, 4));
    geo.setIndex(new THREE.BufferAttribute(b.idx, 1));
    geo.boundingBox = new THREE.Box3(
      new THREE.Vector3(b.minX, b.minY, b.minZ),
      new THREE.Vector3(b.maxX, b.maxY, b.maxZ),
    );
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(b.cx, b.cy, b.cz), Math.sqrt(b.radiusSq));
    this.addGeometry(b.stage, b.layer, geo);
  }

  private addGeometry(stage: StagedTile, name: CoreLayerName, geo: THREE.BufferGeometry) {
    const mesh = new THREE.Mesh(geo, this.materials[name]);
    mesh.castShadow = CASTS[name];
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    this.scene.add(mesh);
    stage.meshes.push(mesh);
  }

  /** Swap a tile's high-resolution street surface (field + kind) onto its terrain chunk. */
  private dressTerrain(id: string, field: RasterData, kind: RasterData) {
    const part = this.parts.get(id);
    if (!part || this.fields.has(id)) return;
    const make = (raster: RasterData) => {
      const texture = new THREE.DataTexture(raster.data, raster.cols, raster.rows, THREE.RGBAFormat);
      texture.magFilter = texture.minFilter = THREE.LinearFilter;
      texture.needsUpdate = true;
      this.textures.push(texture);
      return texture;
    };
    const fieldTexture = make(field);
    const kindTexture = make(kind);
    const material = terrainMaterial(this.gradient, {
      field: fieldTexture,
      kind: kindTexture,
      grid: new THREE.Vector4(part.x0, part.z0, this.map.terrain.cell, 0),
      size: new THREE.Vector2(part.cols, part.rows),
    });
    for (const level of part.lod.levels) (level.object as THREE.Mesh).material = material;
    this.fields.add(id);
  }

  private addTrimesh(pos: Float32Array, idx: Uint16Array | Uint32Array): RAPIER.Collider {
    // Rapier takes Uint32 indices; tiles store Uint16 where they fit.
    const indices = idx instanceof Uint32Array ? idx : Uint32Array.from(idx);
    return this.physics.createCollider(
      RAPIER.ColliderDesc.trimesh(pos, indices, RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES).setFriction(0.5),
      this.staticBody,
    );
  }

  /** Resolve once every tile within `radius` of (x, z) is resident (dev checks and the far-field gate). */
  async waitForArea(x: number, z: number, radius = LOAD_RADIUS): Promise<void> {
    const size = this.map.tiles.size;
    for (;;) {
      // Drive the stream from the wait's own point when the main loop is paused or behind.
      this.focus.set(x, z);
      this.pump(false);
      let ready = true;
      for (const meta of this.map.tiles.list) {
        if (tileDistance(meta, size, x, z) <= radius && !this.loaded.has(meta.id)) { ready = false; break; }
      }
      if (ready) return;
      // Background tabs throttle requestAnimationFrame to nothing; the timer keeps the wait moving.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 120);
        requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
      });
    }
  }

  /** True when every tile overlapping (x, z) is resident, colliders included. */
  readyAt(x: number, z: number): boolean {
    const size = this.map.tiles.size;
    for (const meta of this.map.tiles.list) {
      if (tileDistance(meta, size, x, z) === 0 && !this.loaded.has(meta.id)) return false;
    }
    return true;
  }

  stats(): StreamStats {
    let colliders = 0;
    for (const tile of this.loaded.values()) colliders += tile.colliders.length;
    return {
      total: this.map.tiles.list.length,
      loaded: this.loaded.size,
      fields: this.fields.size,
      pending: this.pending.size,
      inflight: this.inflight.size,
      colliders,
      bytes: this.bytes,
      worstAttach: this.worstAttach,
      worstStep: this.worstStep,
      worstStepLabel: this.worstStepLabel,
      slowSteps: this.slowSteps,
      gate: this.gate !== null && !this.gateCovered(),
      center: [this.focus.x, this.focus.y],
    };
  }
}
