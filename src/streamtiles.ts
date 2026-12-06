import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { BUILDING_DEPTH, buildingMaterial, fieldTexture, flatMaterial, GROUND_COLORS, terrainMaterial, type ArtUniforms } from './materials';
import { decodeLetters, type GlyphAtlasMeta, type LetterRunsView } from './lettering';
import { COLLISION_WORDS, colliderDesc, releaseOnUpload, STATIC_DENSITY } from './meshpack';
import type { Scenery } from './scenery';
import type { SceneryView } from './scenerykit';
import { decodeDeltas, viewOf } from './tables';

/**
 * The core city streams in 500 m square tiles. Each tile is one small packed binary (see
 * scripts/build-map.ts) carrying its buildings, street markings, decks and landmarks, the
 * collision mesh built for its buildings, decks and landmarks (scripts/lib/collision.ts), the
 * street-surface rasters the terrain shader samples, its own 2 m heights and ground class, and
 * the instance matrices of the scenery cells centred in it (src/scenery.ts).
 *
 * map.bin keeps only whole-map rasters: an 8 m coarse terrain (drawn wherever a tile is not
 * resident, and the fallback for the game's height lookups), a 4 m ground class and 2 m shore
 * heights for the minimap and water. Each resident tile builds its own Rapier heightfield
 * collider and swaps its render chunk to 2 m; both go away when it unloads.
 *
 * Tiles arrive before the taxi can reach them and are released behind it, so the resident set
 * stays bounded while the city can keep growing.
 */

/** One typed-array slice inside a packed binary (map.bin, tables.bin, a stream tile, far.bin, region.bin). */
export interface BufferView {
  offset: number;
  length: number;
  type: 'Int8Array' | 'Int16Array' | 'Uint16Array' | 'Uint8Array' | 'Int32Array' | 'Uint32Array' | 'Float32Array' | 'Float64Array';
  /** The payload is byte planes of cumulative 16/32-bit deltas, not the typed array itself. */
  packed?: { width: 2 | 4; count: number; signed: boolean };
}

/** The pieces of a terrain grid (map.bin's coarse grid or one tile's detail crop). */
export interface TerrainGrid {
  cols: number;
  rows: number;
  cell: number;
  x0: number;
  z0: number;
}

/** One stream tile's 2 m terrain rectangle in the detail grid, as map.json writes it. */
export interface TileTerrainMeta {
  /** World origin of the crop; it may sit up to 4 m outside the tile rect (coarse-lattice snap). */
  x: number;
  z: number;
  cols: number;
  rows: number;
}

/** One stream tile: 500 m square, min corner in game metres, and its compressed wire size. */
export interface StreamTileMeta {
  id: string;
  x: number;
  z: number;
  bytes: number;
  /** Absent on tiles that carry only geometry (outside the core heightfield). */
  terrain?: TileTerrainMeta;
}

export type CoreLayerName = 'buildings' | 'marks' | 'decks' | 'landmarks';

/** One layer inside a tile payload; positions are quantized against this tile's own frame. */
interface TileLayerView {
  pos: BufferView;
  col: BufferView;
  attr?: BufferView;
  idx: BufferView;
  /** Simplified triangles over the same vertices, within `error` m of the full mesh (buildings, decks, lane paint). */
  lod?: BufferView & { error: number };
  min: [number, number, number];
  scale: [number, number, number];
}

interface RasterView extends BufferView {
  cols: number;
  rows: number;
}

/** A raster section with its world origin, for crops that are not anchored to the tile rect. */
interface CropView extends RasterView {
  x0: number;
  z0: number;
}

/** The JSON header at the front of every stream tile binary. */
interface TileHeader {
  id: string;
  x: number;
  z: number;
  layers: Partial<Record<CoreLayerName, TileLayerView>>;
  /** The tile's collision mesh: COLLISION_WORDS Int32 per trimesh collider (src/meshpack.ts). */
  collision?: BufferView;
  field?: RasterView;
  kind?: RasterView;
  /** The tile's own 2 m heights, row-major with a one-cell halo for the chunk's edge normals. */
  heights?: CropView;
  /** The tile's own ground class, one byte per 2 m cell over the crop. */
  ground?: CropView;
  /** Cells (row-major over the chunk's (cols-1) x (rows-1) quads) cut out of chunk and collider. */
  holes?: number[];
  /** With holes: the ground's collision mesh, built at map build in place of the heightfield. */
  groundCollision?: BufferView;
  /** Where water stands over the ground: the water sensor's crop (WaterCrop). */
  water?: CropView & { levels: number[] };
  /** Storefront lettering as glyph runs (src/lettering.ts). */
  letters?: LetterRunsView;
  /** The tile's traced-sign fields, one byte per texel, for its own building material. */
  art?: BufferView & { width: number; height: number };
  /** Trees, street furniture and park kits of the prop cells centred in this tile. */
  scenery?: SceneryView;
}

/** Decoded geometry for one layer of one tile, ready for three.js and Rapier. */
export interface MeshTileData {
  pos: Float32Array;
  col: Uint8Array;
  attr?: Uint16Array;
  idx: Uint16Array | Uint32Array;
  /** The layer's simplified triangles (TileLayerView.lod), when the tier may draw them. */
  lod?: { idx: Uint16Array | Uint32Array; error: number };
}

/** A tile mesh whose index buffer ends with a simplified copy of itself (StreamWorld.tileLods). */
interface TileLod {
  /** Indices of the full mesh; the simplified one follows them, `count` indices long. */
  full: number;
  count: number;
  /** The parts' largest error bound (m). */
  error: number;
  far: boolean;
}

/** A tile's collision table and the binary its streams sit in (decodeCollider reads them). */
export interface TileCollision {
  bin: ArrayBuffer;
  base: number;
  table: Int32Array;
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

/** A tile's own 2 m heights, row-major and quantized like map.bin (y0 + q * yScale). */
export interface HeightCrop {
  q: Uint16Array;
  cols: number;
  rows: number;
  /** World position of q[0], one cell outside the chunk's geometry rect. */
  x0: number;
  z0: number;
  /**
   * Cells cut out of the ground (the region's I-90 tunnel mouths, where the core's heightfield
   * would close the bore): one byte per quad of the geometry rect, (cols-3) x (rows-3), or none.
   */
  holes?: Uint8Array;
  /** Where water stands over the ground (scripts/lib/watertable.ts), for the water sensor; none on a dry tile. */
  water?: WaterCrop;
}

/** One byte per 2 m cell over the geometry rect: 0 dry, else 1 + the index in `levels` of the surface (m). */
export interface WaterCrop {
  data: Uint8Array;
  cols: number;
  rows: number;
  x0: number;
  z0: number;
  levels: number[];
}

/** A tile's own ground class raster over its geometry rect. */
export interface GroundCrop {
  data: Uint8Array;
  cols: number;
  rows: number;
  x0: number;
  z0: number;
}

/** One decoded stream tile. Field/kind arrive with the tile and dress its terrain chunk. */
export interface StreamTileData {
  id: string;
  x: number;
  z: number;
  layers: Partial<Record<CoreLayerName, MeshTileData>>;
  collision?: TileCollision;
  /** The ground's collision mesh of a tile with holes (TileHeader.groundCollision). */
  groundCollision?: TileCollision;
  field?: RasterData;
  kind?: RasterData;
  heights?: HeightCrop;
  ground?: GroundCrop;
  /** Storefront lettering quads, merged into the buildings mesh. */
  letters?: MeshTileData;
  /** The traced-sign page, bound to this tile's building material. */
  art?: ArtPageData;
  /** The tile's scenery sections, still in its buffer (Scenery.add copies them out). */
  scenery?: { bin: ArrayBuffer; base: number; view: SceneryView };
}

/** One tile's traced-sign fields (scripts/lib/storefrontkit.ts pageArt). */
export interface ArtPageData { data: Uint8Array; width: number; height: number }

/** Read-only terrain heights for the game's non-rendering consumers. */
export interface HeightSampler {
  /** The full-resolution grid: bounds for "inside the core city" checks. */
  readonly grid: TerrainGrid;
  /**
   * Ground height at (x, z): the 2 m detail where that tile is resident, else the 8 m coarse
   * grid bilinearly. Identical at a tile boundary whichever side is asked, because both crops
   * start from the same heightfield.
   */
  heightAt(x: number, z: number): number;
  /**
   * The water surface standing over (x, z) (the bay, a lake), or -Infinity: from the resident
   * tile's water marks, so off the resident tiles it is always dry.
   */
  waterAt(x: number, z: number): number;
}

export interface StreamMapMeta {
  /** The full 2 m grid the core was built on (bounds plus height quantisation). */
  terrain: TerrainGrid & { y0: number; yScale: number };
  /** The whole-map 8 m grid in map.bin: unloaded terrain chunks and the sampler's fallback. */
  coarse: TerrainGrid;
  /** The whole-map 4 m ground class, for the coarse chunks' vertex colours. */
  ground: TerrainGrid;
  tiles: { size: number; list: StreamTileMeta[] };
  /** Where each glyph sits in the storefront glyph atlas, for the tiles' lettering. */
  glyphs: GlyphAtlasMeta;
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
/**
 * Bytes of streamed vertex and index buffers handed to the renderer per frame (at least one
 * buffer). A finished tile mesh is ~3 MB; uploaded in the frame it appeared, it cost that frame
 * 10–20 ms of bufferData at the phone tier.
 */
const UPLOAD_BYTES = 1 << 20;
/** Desired tiles dropping past this factor of the load radius leave the queue un-fetched. */
const QUEUE_SLACK = 1.25;

const LAYER_ORDER: CoreLayerName[] = ['buildings', 'marks', 'decks', 'landmarks'];
const CASTS: Record<CoreLayerName, boolean> = { buildings: true, marks: false, decks: true, landmarks: true };

/**
 * Decode one layer of a tile (positions are planar x, then y, then z); `withLod` also decodes the
 * simplified buildings a tier draws far away.
 */
function decodeLayer(bin: ArrayBuffer, base: number, layer: TileLayerView, withLod: boolean): MeshTileData {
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
    lod: withLod && layer.lod ? { idx: decodeDeltas(bin, base, layer.lod) as Uint16Array | Uint32Array, error: layer.lod.error } : undefined,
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

/** `withLod`: also decode the buildings' simplified triangles (StreamWorld.tileLods). */
export function decodeTileLayer(opened: OpenedTile, name: CoreLayerName, withLod: boolean): MeshTileData | undefined {
  const layer = opened.header.layers[name];
  return layer ? decodeLayer(opened.buffer, opened.base, layer, withLod) : undefined;
}

export function tileCollision(opened: OpenedTile, name: 'collision' | 'groundCollision' = 'collision'): TileCollision | undefined {
  const view = opened.header[name];
  return view ? { bin: opened.buffer, base: opened.base, table: viewOf<Int32Array>(opened.buffer, opened.base, view) } : undefined;
}

export function decodeTileRaster(opened: OpenedTile, name: 'field' | 'kind'): RasterData | undefined {
  const view = opened.header[name];
  return view ? { data: viewOf<Uint8Array>(opened.buffer, opened.base, view), cols: view.cols, rows: view.rows } : undefined;
}

/** One tile's 2 m heights (still quantized) and its ground class. */
export function decodeTileHeights(opened: OpenedTile): HeightCrop | undefined {
  const view = opened.header.heights;
  if (!view) return undefined;
  const q = view.packed
    ? (decodeDeltas(opened.buffer, opened.base, view) as Uint16Array)
    : viewOf<Uint16Array>(opened.buffer, opened.base, view);
  if (q.length !== view.cols * view.rows) return undefined;
  let holes: Uint8Array | undefined;
  if (opened.header.holes?.length) {
    holes = new Uint8Array((view.cols - 3) * (view.rows - 3));
    for (const cell of opened.header.holes) holes[cell] = 1;
  }
  const w = opened.header.water;
  const water = w ? { data: viewOf<Uint8Array>(opened.buffer, opened.base, w), cols: w.cols, rows: w.rows, x0: w.x0, z0: w.z0, levels: w.levels } : undefined;
  return { q, cols: view.cols, rows: view.rows, x0: view.x0, z0: view.z0, holes, water };
}

export function decodeTileGround(opened: OpenedTile): GroundCrop | undefined {
  const view = opened.header.ground;
  if (!view) return undefined;
  return {
    data: viewOf<Uint8Array>(opened.buffer, opened.base, view),
    cols: view.cols,
    rows: view.rows,
    x0: view.x0,
    z0: view.z0,
  };
}

/** A tile's traced-sign page, or nothing when it has no traced signs. */
export function decodeTileArt(opened: OpenedTile): ArtPageData | undefined {
  const view = opened.header.art;
  return view ? { data: viewOf<Uint8Array>(opened.buffer, opened.base, view), width: view.width, height: view.height } : undefined;
}

/** Convenience for the spawn ring: decode every layer of a tile in one call. */
export function decodeStreamTile(buffer: ArrayBuffer, meta: StreamTileMeta, glyphs: GlyphAtlasMeta): StreamTileData {
  const opened = openStreamTile(buffer, meta);
  const layers: StreamTileData['layers'] = {};
  for (const name of LAYER_ORDER) {
    // The tier is not known yet: the simplified buildings come along, unused on a tier without them.
    const layer = decodeTileLayer(opened, name, true);
    if (layer) layers[name] = layer;
  }
  return {
    id: meta.id,
    x: meta.x,
    z: meta.z,
    layers,
    collision: tileCollision(opened),
    groundCollision: tileCollision(opened, 'groundCollision'),
    field: decodeTileRaster(opened, 'field'),
    kind: decodeTileRaster(opened, 'kind'),
    heights: decodeTileHeights(opened),
    ground: decodeTileGround(opened),
    letters: decodeLetters(opened, glyphs),
    art: decodeTileArt(opened),
    scenery: opened.header.scenery ? { bin: buffer, base: opened.base, view: opened.header.scenery } : undefined,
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
  /**
   * Indices of the merged mesh itself. When a part has simplified triangles (MeshTileData.lod),
   * a second copy of the merge follows, up to `indices`, with each part's simplified triangles in
   * place of its own, so one index buffer serves both (TileLod).
   */
  full: number;
  /** The parts' largest simplification error (m); 0 when none has simplified triangles. */
  lodError: number;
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
/** Coarse chunks already start on 8 m cells; past ~1.4 km their 32 m level is a pixel of hill. */
const COARSE_LODS: [stride: number, distance: number][] = [[1, 0], [2, 600], [4, 1400]];
const SKIRT_DEPTH = 4;
/** Vertices filled per loader step; a detail chunk (64k vertices) takes eight steps. */
const TERRAIN_VERT_SLICE = 8192;
/** GROUND_COLORS as linear RGB triples, so a vertex colour is three array copies. */
const GROUND_RGB = Float32Array.from(GROUND_COLORS.flatMap((color) => [color.r, color.g, color.b]));

/** A ground-class raster with its grid, for the terrain chunks' vertex colours. */
interface GroundGrid extends TerrainGrid {
  data: Uint8Array;
}

/**
 * Builds one terrain chunk (a whole stream tile) a slice at a time: each step fills a band of
 * positions, colours and normals or one LOD level's indices, and `lod()` hands the finished
 * chunk to the scene. Detail and coarse chunks share it; only their grids, levels and skirt
 * policy differ. Normals are central differences over the parent grid, so a detail crop's halo
 * gives the chunk edge exactly the normal the old whole-grid mesh had there.
 */
class TerrainBuild {
  private readonly nc: number;
  private readonly nr: number;
  private readonly ring: number[];
  private readonly gridVerts: number;
  private readonly pos: Float32Array;
  private readonly col: Float32Array;
  private readonly normal: Float32Array;
  private readonly indexType: Uint16ArrayConstructor | Uint32ArrayConstructor;
  /** Ground grid column/row per vertex; the ground grid is 4 m while coarse heights are 8 m. */
  private readonly groundCol: Int32Array;
  private readonly groundRow: Int32Array;
  private readonly rowStep: number;
  private readonly levels: (Uint16Array | Uint32Array)[] = [];
  private filled = 0;
  private level = 0;
  /** The LOD level's index buffer being filled, with its band cursor. */
  private index: Uint16Array | Uint32Array | null = null;
  private indexAt = 0;
  private indexRow = 0;
  private indexStride = 1;
  private indexSkirt = false;
  private bandRows = 1;
  private yMin = Infinity;
  private yMax = -Infinity;

  constructor(
    private readonly grid: TerrainGrid,
    private readonly c0: number,
    private readonly r0: number,
    nc: number,
    nr: number,
    private readonly heights: Float32Array | Uint16Array,
    private readonly base: number,
    private readonly scale: number,
    private readonly ground: GroundGrid,
    private readonly lods: [stride: number, distance: number][],
    /** Skirt every level: a chunk whose neighbours may use another grid must seal its edge. */
    private readonly skirtAll: boolean,
    /** Quads cut out of every level (HeightCrop.holes), one byte per (nc-1) x (nr-1) cell. */
    private readonly holes?: Uint8Array,
  ) {
    this.nc = nc;
    this.nr = nr;
    const ring: number[] = [];
    for (let c = 0; c < nc; c++) ring.push(c);
    for (let r = 1; r < nr; r++) ring.push(r * nc + nc - 1);
    for (let c = nc - 2; c >= 0; c--) ring.push((nr - 1) * nc + c);
    for (let r = nr - 2; r > 0; r--) ring.push(r * nc);
    this.ring = ring;
    this.gridVerts = nc * nr;
    const total = this.gridVerts + ring.length;
    this.pos = new Float32Array(total * 3);
    this.col = new Float32Array(total * 3);
    this.normal = new Float32Array(total * 3);
    this.indexType = total <= 65535 ? Uint16Array : Uint32Array;
    this.rowStep = Math.max(1, Math.floor(TERRAIN_VERT_SLICE / nc));
    this.groundCol = new Int32Array(nc);
    this.groundRow = new Int32Array(nr);
    for (let c = 0; c < nc; c++) {
      const gc = Math.round((grid.x0 + (c0 + c) * grid.cell - ground.x0) / ground.cell);
      this.groundCol[c] = Math.min(ground.cols - 1, Math.max(0, gc));
    }
    for (let r = 0; r < nr; r++) {
      const gr = Math.round((grid.z0 + (r0 + r) * grid.cell - ground.z0) / ground.cell);
      this.groundRow[r] = Math.min(ground.rows - 1, Math.max(0, gr));
    }
  }

  /** One frame-sized slice; false when every buffer is ready for `lod()`. */
  step(): boolean {
    if (this.filled < this.nr) {
      this.fillRows(Math.min(this.filled + this.rowStep, this.nr));
      return true;
    }
    if (this.level >= this.lods.length) return false;
    if (!this.index) {
      // Start this level: one buffer, then a row band per step so a 125k-triangle level never
      // lands in a single loader job.
      const stride = this.lods[this.level][0];
      const rows = Math.ceil((this.nr - 1) / stride);
      const cols = Math.ceil((this.nc - 1) / stride);
      this.indexSkirt = this.skirtAll || stride > 1;
      this.index = new this.indexType(rows * cols * 6 + (this.indexSkirt ? this.ring.length * 12 : 0));
      this.indexStride = stride;
      this.indexRow = 0;
      this.indexAt = 0;
      this.bandRows = Math.max(1, Math.floor(TERRAIN_VERT_SLICE / Math.max(1, cols)));
      return true;
    }
    this.writeIndexBand();
    return true;
  }

  /** Positions, colours and normals for rows [filled, end), then the skirt ring on the last. */
  private fillRows(end: number) {
    const { nc, grid, c0, r0, heights, scale, base, ground, pos, col, normal } = this;
    const groundData = ground.data;
    const { cols, rows, cell, x0, z0 } = grid;
    for (let r = this.filled; r < end; r++) {
      const rc = r0 + r;
      const z = z0 + rc * cell;
      const groundRow = this.groundRow[r] * ground.cols;
      const rUp = rc > 0 ? rc - 1 : 0;
      const rDown = rc < rows - 1 ? rc + 1 : rows - 1;
      const dz = (rDown - rUp) * cell;
      for (let c = 0; c < nc; c++) {
        const cc = c0 + c;
        const k = rc * cols + cc;
        const v = (r * nc + c) * 3;
        const y = heights[k] * scale + base;
        pos[v] = x0 + cc * cell;
        pos[v + 1] = y;
        pos[v + 2] = z;
        if (y < this.yMin) this.yMin = y;
        if (y > this.yMax) this.yMax = y;
        const g = groundData[groundRow + this.groundCol[c]] * 3;
        col[v] = GROUND_RGB[g];
        col[v + 1] = GROUND_RGB[g + 1];
        col[v + 2] = GROUND_RGB[g + 2];
        // Central differences in the parent grid: a detail crop's halo makes the value the same
        // on both sides of a tile boundary, and a coarse chunk clamps at its own edge.
        const left = cc > 0 ? cc - 1 : 0;
        const right = cc < cols - 1 ? cc + 1 : cols - 1;
        const nx = -((heights[rc * cols + right] - heights[rc * cols + left]) * scale) / ((right - left) * cell);
        const nz = -((heights[rDown * cols + cc] - heights[rUp * cols + cc]) * scale) / dz;
        // Math.sqrt, not Math.hypot: hypot's overflow guard is a slow generic path in V8.
        const inv = 1 / Math.sqrt(nx * nx + 1 + nz * nz);
        normal[v] = nx * inv;
        normal[v + 1] = inv;
        normal[v + 2] = nz * inv;
      }
    }
    this.filled = end;
    if (end === this.nr) this.copyRing();
  }

  /** The skirt hangs SKIRT_DEPTH below the perimeter, sealing cracks against other levels. */
  private copyRing() {
    const { ring, gridVerts, pos, col, normal } = this;
    for (let i = 0; i < ring.length; i++) {
      const from = ring[i] * 3;
      const v = (gridVerts + i) * 3;
      pos[v] = pos[from];
      pos[v + 1] = pos[from + 1] - SKIRT_DEPTH;
      pos[v + 2] = pos[from + 2];
      col[v] = col[from];
      col[v + 1] = col[from + 1];
      col[v + 2] = col[from + 2];
      normal[v] = normal[from];
      normal[v + 1] = normal[from + 1];
      normal[v + 2] = normal[from + 2];
    }
  }

  /**
   * One band of rows of the current LOD level's triangles, then its skirt and the level's
   * completion. Typed indices, not a number[]: a detail level is 125k triangles at stride 1.
   */
  private writeIndexBand() {
    const { nc, nr, ring, gridVerts, index: out } = this;
    const stride = this.indexStride;
    let o = this.indexAt;
    const rows = Math.ceil((nr - 1) / stride);
    const end = Math.min(this.indexRow + this.bandRows, rows);
    for (let row = this.indexRow; row < end; row++) {
      const r = row * stride;
      const r2 = Math.min(r + stride, nr - 1);
      for (let c = 0; c < nc - 1; c += stride) {
        const c2 = Math.min(c + stride, nc - 1);
        if (this.holes && this.cut(r, r2, c, c2)) continue;
        const a = r * nc + c;
        const b = r * nc + c2;
        const d = r2 * nc + c;
        const e = r2 * nc + c2;
        out![o++] = a; out![o++] = d; out![o++] = b;
        out![o++] = b; out![o++] = d; out![o++] = e;
      }
    }
    this.indexRow = end;
    if (end >= rows) {
      if (this.indexSkirt) {
        // The skirt follows the LOD's own step: a coarse chunk hanging a low wall under each edge
        // vertex closes the seam against a finer neighbour at a quarter of the full triangle cost.
        const step = Math.max(1, stride >> 1);
        for (let i = 0; i < ring.length; i += step) {
          const j = (i + step) % ring.length;
          // Both windings: the skirt must show from whichever side the gap is seen.
          out![o++] = ring[i]; out![o++] = gridVerts + i; out![o++] = ring[j];
          out![o++] = ring[j]; out![o++] = gridVerts + i; out![o++] = gridVerts + j;
          out![o++] = ring[i]; out![o++] = ring[j]; out![o++] = gridVerts + i;
          out![o++] = ring[j]; out![o++] = gridVerts + j; out![o++] = gridVerts + i;
        }
      }
      this.levels.push(out!.subarray(0, o) as Uint16Array | Uint32Array);
      this.index = null;
      this.level++;
    }
    this.indexAt = o;
  }

  /** Does the quad over cells [r, r2) x [c, c2) cover a hole? A coarser level drops the whole quad. */
  private cut(r: number, r2: number, c: number, c2: number): boolean {
    const holes = this.holes!;
    const w = this.nc - 1;
    for (let y = r; y < r2; y++) for (let x = c; x < c2; x++) if (holes[y * w + x]) return true;
    return false;
  }

  /**
   * Hand the finished buffers to the scene as one LOD; all levels share the vertex buffers. Each
   * buffer drops its array once WebGL has its copy (a level's index when it is first drawn). The
   * third and later levels switch at the build's distances times `scale` (a tier's terrainLodScale);
   * the first two keep theirs, so the chunk under the taxi is never coarser than the build makes it.
   */
  lod(material: THREE.Material, scale: number): THREE.LOD {
    const { nc, nr, grid, c0, r0, pos, col, normal } = this;
    const position = new THREE.BufferAttribute(pos, 3);
    const color = new THREE.BufferAttribute(col, 3);
    const normalAttr = new THREE.BufferAttribute(normal, 3);
    for (const attribute of [position, color, normalAttr]) releaseOnUpload(attribute);
    // All levels cover the same vertices: one box and one sphere serve them all.
    const box = new THREE.Box3(
      new THREE.Vector3(grid.x0 + c0 * grid.cell, this.yMin - SKIRT_DEPTH, grid.z0 + r0 * grid.cell),
      new THREE.Vector3(grid.x0 + (c0 + nc - 1) * grid.cell, this.yMax, grid.z0 + (r0 + nr - 1) * grid.cell),
    );
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const lod = new THREE.LOD();
    for (let i = 0; i < this.lods.length; i++) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', position);
      geo.setAttribute('normal', normalAttr);
      geo.setAttribute('color', color);
      const index = new THREE.BufferAttribute(this.levels[i], 1);
      releaseOnUpload(index);
      geo.setIndex(index);
      geo.boundingBox = box;
      geo.boundingSphere = sphere;
      const m = new THREE.Mesh(geo, material);
      m.receiveShadow = true;
      lod.addLevel(m, this.lods[i][1] * (i >= 2 ? scale : 1));
    }
    // LOD distances are measured from the chunk's center. The chunk never moves: its matrices are
    // set here once instead of being recomposed every frame.
    const center = box.getCenter(new THREE.Vector3());
    lod.position.copy(center);
    lod.updateMatrix();
    lod.matrixAutoUpdate = false;
    for (const level of lod.levels) {
      level.object.position.copy(center).negate();
      level.object.updateMatrix();
      level.object.matrixAutoUpdate = false;
    }
    return lod;
  }
}

/** One terrain chunk and the detail crop it covers, for swapping in a streamed street surface. */
interface TerrainPart {
  lod: THREE.LOD;
  /** The detail crop's rect (world origin and vertex counts); the street raster matches it. */
  x0: number;
  z0: number;
  cols: number;
  rows: number;
  /** True while the chunk is built from the tile's 2 m crop rather than the coarse grid. */
  detail: boolean;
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
  /** Storefront lettering quads, merged into the buildings mesh. */
  letters?: MeshTileData;
  meshes: THREE.Mesh[];
  colliders: RAPIER.Collider[];
  remaining: number;
  /** A spawn-ring tile attached behind the loading screen: its meshes go in without upload pacing. */
  immediate?: boolean;
}

/** A streamed buffer waiting for its GPU upload; `then` runs once the frame that uploaded it is drawn. */
interface Upload {
  attribute: THREE.BufferAttribute;
  index: boolean;
  then?: () => void;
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
  /** Tiles showing their own 2 m terrain chunk (the rest draw the coarse grid). */
  detail: number;
  /** Resident per-tile heightfield colliders: the ground the car can stand on. */
  grounds: number;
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

/** Integer key for a tile's crop and collider maps (tile indices stay within a few hundred). */
const tileTerrainKey = (i: number, j: number) => (i + 128) * 256 + (j + 128);
/** "No tile at this column/row" marker; tile indices are negative west and north of the origin. */
const NO_TILE = 32767;

/** Bilinear height from a resident tile's 2 m crop, clamped at the crop edge. */
function sampleCrop(crop: HeightCrop, cell: number, y0: number, yScale: number, x: number, z: number): number {
  const fx = Math.min(Math.max((x - crop.x0) / cell, 0), crop.cols - 1);
  const fz = Math.min(Math.max((z - crop.z0) / cell, 0), crop.rows - 1);
  const c = Math.min(Math.floor(fx), crop.cols - 2);
  const r = Math.min(Math.floor(fz), crop.rows - 2);
  const tx = fx - c;
  const tz = fz - r;
  const k = r * crop.cols + c;
  const q = crop.q;
  const a = y0 + q[k] * yScale;
  const b = y0 + q[k + 1] * yScale;
  const d = y0 + q[k + crop.cols] * yScale;
  const e = y0 + q[k + crop.cols + 1] * yScale;
  return (a * (1 - tx) + b * tx) * (1 - tz) + (d * (1 - tx) + e * tx) * tz;
}

/** Bilinear height from the whole-map coarse grid (already in metres), edge-clamped. */
function sampleCoarse(grid: TerrainGrid, heights: Float32Array, x: number, z: number): number {
  const fx = Math.min(Math.max((x - grid.x0) / grid.cell, 0), grid.cols - 1);
  const fz = Math.min(Math.max((z - grid.z0) / grid.cell, 0), grid.rows - 1);
  const c = Math.min(Math.floor(fx), grid.cols - 2);
  const r = Math.min(Math.floor(fz), grid.rows - 2);
  const tx = fx - c;
  const tz = fz - r;
  const k = r * grid.cols + c;
  return (heights[k] * (1 - tx) + heights[k + 1] * tx) * (1 - tz) +
    (heights[k + grid.cols] * (1 - tx) + heights[k + grid.cols + 1] * tx) * tz;
}

/**
 * Owns the streamed core: one terrain chunk per tile (coarse until the tile arrives, then its
 * own 2 m crop), the per-tile heightfield colliders, the resident building/deck/landmark tiles
 * and their colliders, and the street-surface rasters. `update` runs once per frame; it never
 * does more than a few milliseconds of work, so the download, decode and GPU upload of a growing
 * city never hitch a frame.
 */
export class StreamWorld implements HeightSampler {
  /** The full-resolution grid, for consumers' "inside the core city" checks. */
  readonly grid: TerrainGrid;
  private readonly parts = new Map<string, TerrainPart>();
  private readonly loaded = new Map<string, LoadedTile>();
  private readonly fields = new Set<string>();
  private readonly textures: THREE.Texture[] = [];
  /** Resident 2 m crops by tile key, and the colliders built from them. */
  private readonly crops = new Map<number, HeightCrop>();
  private readonly groundColliders = new Map<number, RAPIER.Collider[]>();
  /** Street-raster material per tile, kept when a chunk swaps between detail and coarse. */
  private readonly fieldMaterials = new Map<string, THREE.Material>();
  /** Detail column/row -> tile index, so heightAt finds the resident crop without string keys. */
  private readonly colTile: Int16Array;
  private readonly rowTile: Int16Array;
  private readonly groundGrid: GroundGrid;
  private readonly pending = new Map<string, number>();
  private readonly inflight = new Set<string>();
  /** Downloaded tiles waiting for decode, by id (so `ensureDesired` does not fetch them again). */
  private readonly ready = new Map<string, FetchedTile>();
  private readonly staged = new Map<string, StagedTile>();
  private readonly jobs: LoadJob[] = [];
  /** Recent ms per loader job, by label (exponential average): what the next one of its kind may cost. */
  private readonly jobMs = new Map<string, number>();
  /**
   * Streamed meshes reach the GPU a few buffers per frame before they are shown: the primer is an
   * always-drawn mesh with an empty draw range that carries this frame's buffers through the
   * renderer, which uploads them (three keys GPU buffers by attribute, so the real mesh reuses them).
   */
  private readonly primer: THREE.Mesh;
  private readonly uploads: Upload[] = [];
  private readonly primed: Upload[] = [];
  /** Shared by every layer: the same material objects the eager build used. */
  private readonly materials: Record<CoreLayerName, THREE.Material>;
  private readonly fallback: THREE.Material;
  /** A building material per resident tile with traced signs, each binding that tile's art page. */
  private readonly artMaterials = new Map<string, { material: THREE.Material; texture: THREE.Texture }>();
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
  /** Rings and per-frame decode time: the constants above, or smaller ones on a phone (setBudget). */
  private loadRadius = LOAD_RADIUS;
  private unloadRadius = UNLOAD_RADIUS;
  private decodeMs = DECODE_BUDGET_MS;
  /** Terrain chunks' LOD distances times this (RenderTier.terrainLodScale). */
  private terrainLodScale = 1;
  /** RenderTier.farLodAngle (setBudget); 0 keeps every tile's buildings in full. */
  private lodAngle = 0;
  /** Tile meshes carrying simplified buildings (addGeometry), and which range each draws. */
  private readonly tileLods = new Map<THREE.Mesh, TileLod>();

  constructor(
    private readonly scene: THREE.Scene,
    private readonly physics: RAPIER.World,
    private readonly gradient: THREE.Texture,
    private readonly map: StreamMapMeta,
    private readonly coarseHeights: Float32Array,
    coarseGround: Uint8Array,
    private readonly fetchTile: (meta: StreamTileMeta) => Promise<ArrayBuffer>,
    spawn: { x: number; z: number },
    private readonly anisotropy: number,
    /** Takes each tile's scenery cells as the tile attaches and drops them when it is released. */
    private readonly scenery: Scenery,
  ) {
    this.grid = map.terrain;
    this.groundGrid = { ...map.ground, data: coarseGround };
    this.materials = {
      buildings: buildingMaterial(gradient),
      marks: flatMaterial(gradient, { side: THREE.DoubleSide }),
      decks: flatMaterial(gradient, { side: THREE.DoubleSide }),
      landmarks: flatMaterial(gradient),
    };
    this.fallback = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient });
    this.primer = new THREE.Mesh(new THREE.BufferGeometry(), this.fallback);
    this.primer.geometry.drawRange.count = 0;
    this.primer.geometry.boundingSphere = new THREE.Sphere();
    this.primer.frustumCulled = false;
    this.primer.matrixAutoUpdate = false;
    this.primer.visible = false;
    scene.add(this.primer);
    this.staticBody = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    // Where each tile's crop lives, per detail column/row: the last column of a crop is shared
    // with the next tile and left to it (both carry the same heights there).
    this.colTile = new Int16Array(map.terrain.cols).fill(NO_TILE);
    this.rowTile = new Int16Array(map.terrain.rows).fill(NO_TILE);
    const { cell, x0, z0 } = map.terrain;
    const size = map.tiles.size;
    for (const tile of map.tiles.list) {
      if (!tile.terrain) continue;
      const i = Math.round(tile.x / size);
      const j = Math.round(tile.z / size);
      const c0 = Math.round((tile.terrain.x - x0) / cell);
      const r0 = Math.round((tile.terrain.z - z0) / cell);
      for (let c = c0; c < c0 + tile.terrain.cols - 1; c++) this.colTile[c] = i;
      for (let r = r0; r < r0 + tile.terrain.rows - 1; r++) this.rowTile[r] = j;
    }
    this.focus.set(spawn.x, spawn.z);
    this.lastCamera.set(spawn.x, spawn.z);
    this.lastUpdate = performance.now();
    this.buildTerrain();
    performance.mark('seataxi-terrain-built');
  }

  /**
   * One coarse 8 m chunk per stream tile at boot. It stands in for every tile until that tile's
   * detail arrives, so the whole city keeps its silhouette at any distance and no holes open.
   */
  private buildTerrain() {
    for (const tile of this.map.tiles.list) {
      const t = tile.terrain;
      if (!t) continue;
      const lod = this.coarseChunk(t, this.fallback);
      if (!lod) continue;
      this.scene.add(lod);
      this.parts.set(tile.id, {
        lod,
        x0: t.x,
        z0: t.z,
        cols: t.cols,
        rows: t.rows,
        detail: false,
      });
    }
    performance.mark('seataxi-terrain-mesh');
  }

  /** Integer key of a tile's crop/collider, shared by every map keyed on it. */
  private keyOf(meta: StreamTileMeta): number {
    const size = this.map.tiles.size;
    return tileTerrainKey(Math.round(meta.x / size), Math.round(meta.z / size));
  }

  /** The coarse-grid cell range matching a tile's detail crop (both edges sit on the 8 m lattice). */
  private coarseRange(t: TileTerrainMeta): [cc0: number, cr0: number, nc: number, nr: number] {
    const coarse = this.map.coarse;
    const cc0 = Math.round((t.x - coarse.x0) / coarse.cell);
    const cr0 = Math.round((t.z - coarse.z0) / coarse.cell);
    const cc1 = Math.round((t.x + (t.cols - 1) * this.map.terrain.cell - coarse.x0) / coarse.cell);
    const cr1 = Math.round((t.z + (t.rows - 1) * this.map.terrain.cell - coarse.z0) / coarse.cell);
    return [cc0, cr0, cc1 - cc0 + 1, cr1 - cr0 + 1];
  }

  /** One coarse 8 m chunk for a tile: small enough to build in a single frame-sized step. */
  private coarseChunk(t: TileTerrainMeta, material: THREE.Material): THREE.LOD | null {
    const [cc0, cr0, nc, nr] = this.coarseRange(t);
    if (nc < 2 || nr < 2) return null;
    const build = new TerrainBuild(this.map.coarse, cc0, cr0, nc, nr, this.coarseHeights, 0, 1, this.groundGrid, COARSE_LODS, true);
    while (build.step());
    return build.lod(material, this.terrainLodScale);
  }

  /**
   * The tile's ground colliders. Normally a Rapier heightfield over its crop's geometry rect:
   * neighbours share their edge row exactly (both crops sample the same heightfield), so a car
   * crossing a border meets a continuous surface; FIX_INTERNAL_EDGES keeps the seam itself from
   * producing ghost contacts. A heightfield cannot leave a cell out, so a tile with tunnel mouths
   * cut into it (the region's I-90 bores) collides with the mesh the map build made of the same
   * ground minus those cells (`ground`), its edges on the same vertices.
   */
  private addGroundCollider(meta: StreamTileMeta, crop: HeightCrop, ground: TileCollision | undefined) {
    const colliders: RAPIER.Collider[] = [];
    if (ground) {
      for (let c = 0; c < ground.table.length / COLLISION_WORDS; c++) {
        colliders.push(this.physics.createCollider(colliderDesc(ground.bin, ground.base, ground.table, c).setFriction(0.85), this.staticBody));
      }
    } else {
      // Rapier heightfields are column-major with rows along z and columns along x, centred on
      // their position; the inner cells are the geometry rect (crop index 1 is its first vertex).
      const { cell, y0, yScale } = this.map.terrain;
      const nc = crop.cols - 2;
      const nr = crop.rows - 2;
      const hf = new Float32Array(nc * nr);
      for (let r = 0; r < nr; r++) {
        const row = (r + 1) * crop.cols + 1;
        for (let c = 0; c < nc; c++) hf[c * nr + r] = y0 + crop.q[row + c] * yScale;
      }
      const desc = RAPIER.ColliderDesc.heightfield(nr - 1, nc - 1, hf, { x: (nc - 1) * cell, y: 1, z: (nr - 1) * cell }, RAPIER.HeightFieldFlags.FIX_INTERNAL_EDGES)
        .setTranslation(crop.x0 + cell + ((nc - 1) * cell) / 2, 0, crop.z0 + cell + ((nr - 1) * cell) / 2)
        .setDensity(STATIC_DENSITY);
      colliders.push(this.physics.createCollider(desc.setFriction(0.85), this.staticBody));
    }
    // Rapier holds the ground; the JS shape cache would keep a second copy per resident tile.
    for (const collider of colliders) collider.clearShapeCache();
    const key = this.keyOf(meta);
    for (const old of this.groundColliders.get(key) ?? []) this.physics.removeCollider(old, false);
    this.groundColliders.set(key, colliders);
  }

  /** Start a tile's detail chunk: its crop's inner cells, the halo for normals, its ground class. */
  private startDetail(crop: HeightCrop, ground: GroundCrop | undefined): TerrainBuild {
    const { cell, y0, yScale } = this.map.terrain;
    const grid = { cols: crop.cols, rows: crop.rows, cell, x0: crop.x0, z0: crop.z0 };
    return new TerrainBuild(grid, 1, 1, crop.cols - 2, crop.rows - 2, crop.q, y0, yScale, ground ? { ...ground, cell } : this.groundGrid, TERRAIN_LODS, false, crop.holes);
  }

  /** Hand a finished detail chunk to the scene in place of the coarse one, wearing the tile's street surface if it has arrived. */
  private swapDetail(meta: StreamTileMeta, lod: THREE.LOD) {
    const part = this.parts.get(meta.id);
    if (!part) return;
    const material = this.fieldMaterials.get(meta.id) ?? this.fallback;
    for (const level of lod.levels) (level.object as THREE.Mesh).material = material;
    this.scene.remove(part.lod);
    this.disposeLod(part.lod);
    this.scene.add(lod);
    part.lod = lod;
    part.detail = true;
  }

  /**
   * One loader slice of a detail chunk. When the buffers are complete they are queued for upload
   * (the shared vertices and the level the chunk will show from here; nearer levels upload when
   * the LOD first switches to them), and the chunk swaps in once they are on the GPU.
   */
  private stepTerrain(stage: StagedTile, build: TerrainBuild): boolean {
    if (build.step()) return true;
    const lod = build.lod(this.fallback, this.terrainLodScale);
    const distance = Math.hypot(lod.position.x - this.lastCamera.x, lod.position.z - this.lastCamera.y);
    let level = 0;
    while (level + 1 < lod.levels.length && distance >= lod.levels[level + 1].distance) level++;
    const shared = (lod.levels[0].object as THREE.Mesh).geometry;
    stage.remaining++;
    this.upload(Object.values(shared.attributes) as THREE.BufferAttribute[], (lod.levels[level].object as THREE.Mesh).geometry.index!, () => {
      this.swapDetail(stage.meta, lod);
      this.settle(stage);
    });
    return false;
  }

  /** Queue a mesh's buffers for upload; `then` runs once the last of them is on the GPU. */
  private upload(attributes: THREE.BufferAttribute[], index: THREE.BufferAttribute, then: () => void) {
    for (const attribute of attributes) this.uploads.push({ attribute, index: false });
    this.uploads.push({ attribute: index, index: true, then });
  }

  /**
   * Load the primer with the next UPLOAD_BYTES of queued buffers (one index buffer at most: the
   * renderer uploads an index only for the draw's own). Runs before the frame's render, so what
   * it loaded last frame is uploaded by now and its meshes can go in.
   */
  private primeUploads() {
    for (const done of this.primed) done.then?.();
    this.primed.length = 0;
    const geo = this.primer.geometry;
    for (const name in geo.attributes) geo.deleteAttribute(name);
    geo.setIndex(null);
    let bytes = 0;
    while (this.uploads.length > 0 && bytes < UPLOAD_BYTES) {
      const next = this.uploads[0];
      if (next.index && geo.index) break;
      this.uploads.shift();
      if (next.index) geo.setIndex(next.attribute);
      else geo.setAttribute(`upload${this.primed.length}`, next.attribute);
      bytes += next.attribute.array.byteLength;
      this.primed.push(next);
    }
    this.primer.visible = this.primed.length > 0;
  }

  /** Free a chunk's GPU buffers; its LOD levels share the same attribute arrays. */
  private disposeLod(lod: THREE.LOD) {
    for (const level of lod.levels) (level.object as THREE.Mesh).geometry.dispose();
  }

  /** Swap a tile back to its coarse chunk and drop its crop and heightfield collider. */
  private releaseTerrain(meta: StreamTileMeta) {
    const part = this.parts.get(meta.id);
    if (part && part.detail) {
      const lod = this.coarseChunk(meta.terrain!, this.fieldMaterials.get(meta.id) ?? this.fallback);
      if (lod) {
        this.scene.remove(part.lod);
        this.disposeLod(part.lod);
        this.scene.add(lod);
        part.lod = lod;
        part.detail = false;
      }
    }
    const key = this.keyOf(meta);
    const colliders = this.groundColliders.get(key);
    if (colliders) {
      for (const collider of colliders) this.physics.removeCollider(collider, false);
      this.groundColliders.delete(key);
    }
    this.crops.delete(key);
  }

  /**
   * Terrain height at (x, z): the resident tile's 2 m detail, else the coarse 8 m grid. Traffic
   * and pedestrians call this every frame, so the tile lookup is two integer arrays, and both
   * crops agree along every shared edge.
   */
  heightAt(x: number, z: number): number {
    const { cols, rows, cell, x0, z0, y0, yScale } = this.map.terrain;
    const fc = Math.floor((x - x0) / cell);
    const fr = Math.floor((z - z0) / cell);
    if (fc >= 0 && fc < cols && fr >= 0 && fr < rows) {
      const ti = this.colTile[fc];
      const tj = this.rowTile[fr];
      if (ti !== NO_TILE && tj !== NO_TILE) {
        const crop = this.crops.get(tileTerrainKey(ti, tj));
        if (crop) return sampleCrop(crop, cell, y0, yScale, x, z);
      }
    }
    return sampleCoarse(this.map.coarse, this.coarseHeights, x, z);
  }

  waterAt(x: number, z: number): number {
    const { cols, rows, cell, x0, z0 } = this.map.terrain;
    const fc = Math.floor((x - x0) / cell);
    const fr = Math.floor((z - z0) / cell);
    if (fc < 0 || fc >= cols || fr < 0 || fr >= rows) return -Infinity;
    const ti = this.colTile[fc];
    const tj = this.rowTile[fr];
    if (ti === NO_TILE || tj === NO_TILE) return -Infinity;
    const w = this.crops.get(tileTerrainKey(ti, tj))?.water;
    if (!w) return -Infinity;
    const c = Math.round((x - w.x0) / cell);
    const r = Math.round((z - w.z0) / cell);
    if (c < 0 || c >= w.cols || r < 0 || r >= w.rows) return -Infinity;
    const k = w.data[r * w.cols + c];
    return k ? w.levels[k - 1] : -Infinity;
  }

  /**
   * True when a terrain collider covers this point. Outside the core grid the highway region's
   * own colliders own the ground, so there is nothing to wait for there.
   */
  private hasGround(x: number, z: number): boolean {
    const { cols, rows, cell, x0, z0 } = this.map.terrain;
    const margin = 8;
    const x1 = x0 + (cols - 1) * cell;
    const z1 = z0 + (rows - 1) * cell;
    if (x < x0 - margin || x > x1 + margin || z < z0 - margin || z > z1 + margin) return true;
    const size = this.map.tiles.size;
    // A crop can sit up to half a coarse cell inside its tile, so ask the neighbours too.
    for (const meta of this.map.tiles.list) {
      if (!meta.terrain || tileDistance(meta, size, x, z) > 8) continue;
      if (!this.groundColliders.has(this.keyOf(meta))) return false;
    }
    return true;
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
    // Once per frame, before the render: the buffers primed last frame are on the GPU now.
    this.primeUploads();
    this.toggleTileLods(camera);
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
    // A teleport waits for its destination tiles (colliders included); the taxi also never drives
    // off the built ground: if its tile's heightfield is not in yet, hold it until it is.
    return (this.gate !== null && !this.gateCovered()) || !this.hasGround(x, z);
  }

  /** Shortest time it takes the destination ring to come in; used by the hold above. */
  private beginTeleport(x: number, z: number) {
    this.gate = { x, z };
    this.velocity.set(0, 0);
    this.focus.set(x, z);
    this.pending.clear();
    this.ensureDesired();
  }

  /** True when every tile overlapping the teleport destination is in the world, ground included. */
  private gateCovered(): boolean {
    const gate = this.gate;
    if (!gate) return true;
    const size = this.map.tiles.size;
    for (const meta of this.map.tiles.list) {
      if (tileDistance(meta, size, gate.x, gate.z) > GATE_RADIUS) continue;
      if (!this.loaded.has(meta.id)) return false;
      if (meta.terrain && !this.groundColliders.has(this.keyOf(meta))) return false;
    }
    return true;
  }

  /** Queue every wanted tile and drop the ones that fell out of range before they were fetched. */
  private ensureDesired() {
    const size = this.map.tiles.size;
    for (const meta of this.map.tiles.list) {
      const dist = tileDistance(meta, size, this.focus.x, this.focus.y);
      const wasPending = this.pending.has(meta.id);
      if (dist <= this.loadRadius) {
        if (!wasPending && !this.loaded.has(meta.id) && !this.inflight.has(meta.id) && !this.ready.has(meta.id) && !this.staged.has(meta.id)) this.pending.set(meta.id, dist);
        else if (wasPending) this.pending.set(meta.id, dist);
      } else if (wasPending && dist > this.loadRadius * QUEUE_SLACK) {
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
        .then((buffer) => { this.ready.set(meta.id, { meta, dist, buffer }); })
        .catch((error) => console.warn(`SeaTaxi: tile ${meta.id} failed to load`, error))
        .finally(() => this.inflight.delete(meta.id));
    }
  }

  /**
   * Decode and attach tiles nearest-first in frame-sized jobs: header, one collider (at most
   * 2,500 triangles), one layer's arrays, one mesh slice. Spreading the work keeps every frame
   * under the budget while a 6 MB ring comes in: after the frame's first job, a job whose recent
   * cost would carry it past the budget waits for the next frame.
   */
  private decodeBudgeted() {
    const until = performance.now() + this.decodeMs;
    let ran = false;
    for (let now = performance.now(); now < until; now = performance.now()) {
      if (this.jobs.length > 0) {
        const job = this.jobs[0];
        const expected = this.jobMs.get(job.label);
        if (ran && expected !== undefined && now + expected > until) return;
        this.jobs.shift();
        try {
          job.run();
        } catch (error) {
          console.warn(`SeaTaxi: tile ${job.tile} ${job.label} failed`, error);
        }
        ran = true;
        const ms = performance.now() - now;
        this.jobMs.set(job.label, expected === undefined ? ms : expected + (ms - expected) * 0.25);
        if (ms > this.worstStep) {
          this.worstStep = ms;
          this.worstStepLabel = `${job.tile} ${job.label}`;
        }
        if (ms > 8 && this.slowSteps.length < 40) this.slowSteps.push({ label: `${job.tile} ${job.label}`, ms: +ms.toFixed(1) });
        continue;
      }
      let item: FetchedTile | null = null;
      for (const candidate of this.ready.values()) if (!item || candidate.dist < item.dist) item = candidate;
      if (!item) return;
      this.ready.delete(item.meta.id);
      if (this.loaded.has(item.meta.id) || this.staged.has(item.meta.id)) continue;
      const size = this.map.tiles.size;
      if (tileDistance(item.meta, size, this.focus.x, this.focus.y) > this.unloadRadius) continue;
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
            this.settle(stage);
          }
        },
      });
    };
    // The ground under the taxi comes first: the tile's heightfield collider (so a teleport gate
    // can release) and its 2 m chunk, built a slice per job so no loader step exceeds the budget.
    let terrain: TerrainBuild | null = null;
    const advanceTerrain = () => {
      push('terrain build', () => {
        if (terrain && this.stepTerrain(stage, terrain)) advanceTerrain();
      });
    };
    push('terrain', () => {
      const crop = decodeTileHeights(opened);
      if (!crop) return;
      this.crops.set(this.keyOf(meta), crop);
      this.addGroundCollider(meta, crop, tileCollision(opened, 'groundCollision'));
      terrain = this.startDetail(crop, decodeTileGround(opened));
    });
    advanceTerrain();
    if (opened.header.field && opened.header.kind) {
      push('field', () => {
        const field = decodeTileRaster(opened, 'field');
        const kind = decodeTileRaster(opened, 'kind');
        if (field && kind) this.dressTerrain(meta.id, field, kind);
      });
    }
    const collision = tileCollision(opened);
    for (let c = 0; collision && c < collision.table.length / COLLISION_WORDS; c++) {
      push('collider', () => stage.colliders.push(this.addTrimesh(collision, c)));
    }
    for (const name of LAYER_ORDER) {
      if (!opened.header.layers[name]) continue;
      push(`decode ${name}`, () => {
        const layer = decodeTileLayer(opened, name, this.lodAngle > 0);
        if (layer) stage.data[name] = layer;
      });
    }
    if (opened.header.letters) push('decode letters', () => { stage.letters = decodeLetters(opened, this.map.glyphs); });
    if (opened.header.art) push('art page', () => this.bindArt(meta, decodeTileArt(opened)));
    const scenery = opened.header.scenery;
    if (scenery) push('scenery', () => this.scenery.add(meta.id, opened.buffer, opened.base, scenery));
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
    if (opened.header.layers.buildings || opened.header.layers.decks || opened.header.layers.landmarks || opened.header.letters) {
      buildMesh('buildings', true, () => {
        const parts: MeshTileData[] = [];
        for (const name of ['buildings', 'decks', 'landmarks'] as const) {
          const part = stage.data[name];
          if (part) parts.push(part);
        }
        if (stage.letters) parts.push(stage.letters);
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

  /** One piece of a staged tile has landed; the tile is resident once the last one has. */
  private settle(stage: StagedTile) {
    stage.remaining--;
    if (stage.remaining === 0) this.finishTile(stage);
  }

  private finishTile(stage: StagedTile) {
    this.staged.delete(stage.meta.id);
    this.loaded.set(stage.meta.id, { meta: stage.meta, meshes: stage.meshes, colliders: stage.colliders, bytes: stage.meta.bytes });
    this.bytes += stage.meta.bytes;
  }

  /**
   * Release meshes and colliders far behind the taxi; street rasters stay (they are cheap). One
   * tile per frame: a whole row of tiles crosses the unload radius together at speed, and their
   * colliders, meshes, props and coarse chunks released in one frame cost it ~35 ms at the phone tier.
   */
  private release() {
    const size = this.map.tiles.size;
    for (const [id, tile] of this.loaded) {
      if (tileDistance(tile.meta, size, this.focus.x, this.focus.y) <= this.unloadRadius) continue;
      for (const mesh of tile.meshes) {
        this.scene.remove(mesh);
        mesh.geometry.dispose();
      }
      for (const collider of tile.colliders) this.physics.removeCollider(collider, false);
      const art = this.artMaterials.get(id);
      if (art) {
        art.material.dispose();
        art.texture.dispose();
        this.artMaterials.delete(id);
      }
      this.scenery.remove(id);
      this.releaseTerrain(tile.meta);
      this.bytes -= tile.bytes;
      this.loaded.delete(id);
      return;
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
      if (tileDistance(meta, size, this.focus.x, this.focus.y) <= this.loadRadius && !this.loaded.has(meta.id)) return false;
    }
    return true;
  }

  /** Attach a fully decoded spawn-ring tile in one go (runs before the first frame). */
  private attachNow(tile: StreamTileData, meta: StreamTileMeta) {
    if (tile.heights) {
      this.crops.set(this.keyOf(meta), tile.heights);
      this.addGroundCollider(meta, tile.heights, tile.groundCollision);
      // Behind the loading screen a whole chunk can be built back to back.
      const build = this.startDetail(tile.heights, tile.ground);
      while (build.step()) { /* keep slicing */ }
      this.swapDetail(meta, build.lod(this.fallback, this.terrainLodScale));
    }
    if (tile.field && tile.kind) this.dressTerrain(tile.id, tile.field, tile.kind);
    const stage: StagedTile = { meta, data: tile.layers, meshes: [], colliders: [], remaining: 0, immediate: true };
    for (let c = 0; tile.collision && c < tile.collision.table.length / COLLISION_WORDS; c++) {
      stage.colliders.push(this.addTrimesh(tile.collision, c));
    }
    // The spawn ring is attached behind the loading screen, so a whole tile can be built in one
    // go; the slices still run, just back to back.
    const marks = tile.layers.marks;
    if (marks) {
      const build = this.startSolid(stage, [marks], 'marks', false);
      while (this.stepSolid(build)) { /* keep slicing */ }
    }
    if (tile.art) this.bindArt(meta, tile.art);
    if (tile.scenery) this.scenery.add(tile.id, tile.scenery.bin, tile.scenery.base, tile.scenery.view);
    const parts: MeshTileData[] = [];
    if (tile.layers.buildings) parts.push(tile.layers.buildings);
    if (tile.layers.decks) parts.push(tile.layers.decks);
    if (tile.layers.landmarks) parts.push(tile.layers.landmarks);
    if (tile.letters) parts.push(tile.letters);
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
    const full = indices;
    let lodError = 0;
    for (const p of parts) lodError = Math.max(lodError, p.lod?.error ?? 0);
    if (lodError > 0) for (const p of parts) indices += (p.lod?.idx ?? p.idx).length;
    return {
      stage, parts, layer, facade, bases,
      pos: new Float32Array(verts * 3),
      col: new Uint8Array(verts * 3),
      // The building shader always reads aFacade; a missing attribute would default to kind 1.
      attr: facade ? new Uint16Array(verts * 4) : null,
      normal: new Float32Array(verts * 3),
      idx: verts <= 65535 ? new Uint16Array(indices) : new Uint32Array(indices),
      verts, indices, full, lodError,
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
    if (b.tAt < b.full / 3) {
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
    while (b.iAt < end) {
      // After the merge, the simplified copy: each part's simplified triangles where it has them.
      const second = b.ipAt >= b.parts.length;
      const part = second ? b.ipAt - b.parts.length : b.ipAt;
      const p = b.parts[part];
      const src = second ? (p.lod?.idx ?? p.idx) : p.idx;
      if (b.pi >= src.length) {
        b.ipAt++;
        b.pi = 0;
        continue;
      }
      const n = Math.min(end - b.iAt, src.length - b.pi);
      const base = b.bases[part];
      for (let k = 0; k < n; k++) b.idx[b.iAt + k] = src[b.pi + k] + base;
      b.iAt += n;
      b.pi += n;
    }
  }

  /** Accumulate face normals for a slice of triangles (three's planar-index weighting). */
  private addSolidNormals(b: SolidBuild) {
    const tris = b.full / 3;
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

  /**
   * The tile mesh is complete: a spawn-ring tile adds it at once; a streamed one queues its
   * buffers for upload and goes in, atomically, once they are on the GPU. Either way its arrays
   * are dropped once uploaded: nothing reads a tile mesh on the CPU.
   */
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
    for (const attribute of Object.values(geo.attributes)) releaseOnUpload(attribute as THREE.BufferAttribute);
    releaseOnUpload(geo.index!);
    const lod: TileLod | null = b.lodError > 0 ? { full: b.full, count: b.indices - b.full, error: b.lodError, far: false } : null;
    if (b.stage.immediate) {
      this.addGeometry(b.stage, b.layer, geo, lod);
      return;
    }
    b.stage.remaining++;
    this.upload(Object.values(geo.attributes) as THREE.BufferAttribute[], geo.index!, () => {
      this.addGeometry(b.stage, b.layer, geo, lod);
      this.settle(b.stage);
    });
  }

  /** `lod`: the geometry's index buffer ends with a simplified copy (startSolid); it draws the full one. */
  private addGeometry(stage: StagedTile, name: CoreLayerName, geo: THREE.BufferGeometry, lod: TileLod | null) {
    const material = name === 'buildings' ? (this.artMaterials.get(stage.meta.id)?.material ?? this.materials.buildings) : this.materials[name];
    const mesh = new THREE.Mesh(geo, material);
    mesh.castShadow = CASTS[name];
    // Lettering and traced-art quads cast nothing (their fields cut them out only in colour).
    if (name === 'buildings') mesh.customDepthMaterial = BUILDING_DEPTH;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    if (lod) {
      geo.setDrawRange(0, lod.full);
      this.tileLods.set(mesh, lod);
    }
    this.scene.add(mesh);
    stage.meshes.push(mesh);
  }

  /**
   * Per tile mesh, the simplified copy where its error bound subtends less than the tier's
   * lodAngle (about a pixel) from the camera; the full mesh elsewhere and on a tier without one.
   * Released meshes drop out here.
   */
  private toggleTileLods(camera: THREE.Vector3) {
    for (const [mesh, lod] of this.tileLods) {
      if (!mesh.parent) {
        this.tileLods.delete(mesh);
        continue;
      }
      const far = this.lodAngle > 0 && mesh.geometry.boundingBox!.distanceToPoint(camera) * this.lodAngle > lod.error;
      if (far === lod.far) continue;
      lod.far = far;
      if (far) mesh.geometry.setDrawRange(lod.full, lod.count);
      else mesh.geometry.setDrawRange(0, lod.full);
    }
  }

  /** Give a tile with traced signs its own building material, bound to its art page. */
  private bindArt(meta: StreamTileMeta, page: ArtPageData | undefined) {
    if (!page || this.artMaterials.has(meta.id)) return;
    const texture = fieldTexture(page.data, page.width, page.height, this.anisotropy);
    const art: ArtUniforms = { atlas: { value: texture }, texel: { value: new THREE.Vector2(1 / page.width, 1 / page.height) } };
    this.artMaterials.set(meta.id, { material: buildingMaterial(this.gradient, art), texture });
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
    this.fieldMaterials.set(id, material);
    for (const level of part.lod.levels) (level.object as THREE.Mesh).material = material;
    this.fields.add(id);
  }

  /** Collider `c` of a tile's collision mesh; Rapier keeps its own copy of the triangles. */
  private addTrimesh(collision: TileCollision, c: number): RAPIER.Collider {
    const collider = this.physics.createCollider(colliderDesc(collision.bin, collision.base, collision.table, c).setFriction(0.5), this.staticBody);
    collider.clearShapeCache();
    return collider;
  }

  /**
   * Smaller rings and a shorter decode slice for a phone (see RenderTier): fewer tiles resident,
   * less main-thread work per frame; the terrain's coarser LOD distances scaled (TerrainBuild.lod),
   * live chunks included; and the angle (rad, about a pixel) past which tiles draw their simplified
   * copies (toggleTileLods; 0: never, and streamed tiles skip decoding them).
   */
  setBudget(loadRadius: number, unloadRadius: number, decodeMs: number, terrainLodScale: number, lodAngle: number) {
    this.loadRadius = loadRadius;
    this.unloadRadius = unloadRadius;
    this.decodeMs = decodeMs;
    this.lodAngle = lodAngle;
    const rescale = terrainLodScale / this.terrainLodScale;
    this.terrainLodScale = terrainLodScale;
    if (rescale !== 1) for (const part of this.parts.values()) for (const level of part.lod.levels.slice(2)) level.distance *= rescale;
  }

  /**
   * Resolve once the stream has caught up wherever the game needs it: no teleport held and every
   * tile within the load radius of the stream centre resident (the far-field gate). The centre stays
   * the game's (update/streamHold); a fixed point here would fight a taxi moved before it settles.
   */
  settled(): Promise<void> {
    return this.pollUntil(() => this.gate === null && this.caughtUp());
  }

  /** Resolve once every tile within `radius` of (x, z) is resident (dev checks). It does not move the stream centre. */
  waitForArea(x: number, z: number, radius = this.loadRadius): Promise<void> {
    const size = this.map.tiles.size;
    return this.pollUntil(() => {
      for (const meta of this.map.tiles.list) {
        if (tileDistance(meta, size, x, z) <= radius && !this.loaded.has(meta.id)) return false;
      }
      return true;
    });
  }

  private async pollUntil(done: () => boolean): Promise<void> {
    for (;;) {
      // Keep the stream moving when the main loop is behind or the tab is in the background.
      this.pump(false);
      if (done()) return;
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
    let detail = 0;
    for (const part of this.parts.values()) if (part.detail) detail++;
    return {
      total: this.map.tiles.list.length,
      loaded: this.loaded.size,
      fields: this.fields.size,
      detail,
      grounds: this.groundColliders.size,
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
