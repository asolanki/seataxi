// The shipped map, read in Node for the headless checks (scripts/check/*): map.json, tables.bin,
// region.bin and the stream tiles, plain or .gz (CI keeps only the .gz files), and the static
// colliders the page builds from them, in one Rapier world.
import RAPIER from '@dimforge/rapier3d-compat';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { RegionMeta } from '../../src/highways.ts';
import { COLLISION_WORDS, colliderDesc, meshDecoderReady } from '../../src/meshpack.ts';
import type { BufferView, StreamTileMeta } from '../../src/streamtiles.ts';
import { decodeDeltas, decodeTables, viewOf, type MapTables, type TablesMeta } from '../../src/tables.ts';

/** The parts of map.json the checks read; the rest is there as the page sees it. */
export interface MapMeta {
  terrain: { cell: number; cols: number; rows: number; x0: number; z0: number; y0: number; yScale: number };
  tiles: { size: number; list: StreamTileMeta[] };
  region?: RegionMeta;
  tables: TablesMeta;
  [key: string]: unknown;
}

/** A section view inside a stream tile, with the crop's placement where it has one. */
export type TileSection = BufferView & { cols?: number; rows?: number; x0?: number; z0?: number };

/** A stream tile's JSON header (src/streamtiles.ts TileHeader) and the binary its sections index. */
export interface MapTile {
  meta: StreamTileMeta;
  header: Record<string, unknown> & {
    collision?: BufferView;
    groundCollision?: BufferView;
    heights?: TileSection & { cols: number; rows: number; x0: number; z0: number };
    water?: TileSection & { cols: number; rows: number; x0: number; z0: number; levels: number[] };
    ground?: TileSection & { cols: number; rows: number; x0: number; z0: number };
    field?: TileSection & { cols: number; rows: number };
  };
  buffer: ArrayBuffer;
  /** First byte of the section data (4-byte aligned after the header). */
  base: number;
}

export interface ShippedMap {
  dir: string;
  meta: MapMeta;
  /** A map file's bytes (`tiles/x0z0.bin`, `region.bin`, …), from the plain file or its .gz. */
  file(name: string): ArrayBuffer;
  tables(): MapTables;
  tile(meta: StreamTileMeta): MapTile;
  /** A tile section as its typed array (delta-packed sections unpacked). */
  section<T extends Int8Array | Int16Array | Uint16Array | Uint8Array | Int32Array | Uint32Array | Float32Array | Float64Array>(tile: MapTile, view: BufferView): T;
}

export function openMap(dir: string): ShippedMap {
  const file = (name: string) => {
    const path = join(dir, name);
    const b = existsSync(path) ? readFileSync(path) : gunzipSync(readFileSync(`${path}.gz`));
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  };
  const meta = JSON.parse(new TextDecoder().decode(file('map.json'))) as MapMeta;
  let tables: MapTables | undefined;
  return {
    dir,
    meta,
    file,
    tables: () => (tables ??= decodeTables(meta.tables, file('tables.bin'))),
    tile(tileMeta) {
      const buffer = file(`tiles/${tileMeta.id}.bin`);
      const headerLength = new DataView(buffer).getUint32(0, true);
      const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, headerLength))) as MapTile['header'];
      return { meta: tileMeta, header, buffer, base: (4 + headerLength + 3) & ~3 };
    },
    section: (tile, view) => (view.packed ? decodeDeltas(tile.buffer, tile.base, view) : viewOf(tile.buffer, tile.base, view)) as never,
  };
}

export interface CollisionWorld {
  world: RAPIER.World;
  /** Per collider handle: where it came from (`ground x0z0`, `tile x0z0`, `region`, `region block`). */
  labels: Map<number, string>;
}

/**
 * Every static collider the page creates from the map (src/streamtiles.ts ground and tile meshes,
 * src/highways.ts region meshes and blocks), all at once. Props the page places at run time (trees,
 * sitters, encampments) and knock-over furniture are not in it.
 */
export async function collisionWorld(map: ShippedMap): Promise<CollisionWorld> {
  await RAPIER.init();
  await meshDecoderReady;
  const world = new RAPIER.World({ x: 0, y: -20, z: 0 });
  const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  const labels = new Map<number, string>();
  const add = (desc: RAPIER.ColliderDesc, label: string) => {
    const c = world.createCollider(desc, body);
    c.clearShapeCache();
    labels.set(c.handle, label);
  };
  const { cell, y0, yScale } = map.meta.terrain;
  for (const meta of map.meta.tiles.list) {
    const tile = map.tile(meta);
    const { groundCollision, heights, collision } = tile.header;
    if (groundCollision) {
      const t = viewOf<Int32Array>(tile.buffer, tile.base, groundCollision);
      for (let c = 0; c < t.length / COLLISION_WORDS; c++) add(colliderDesc(tile.buffer, tile.base, t, c), `ground ${meta.id}`);
    } else if (heights) {
      // As StreamWorld.addGroundCollider: the crop's inner cells, column-major, centred.
      const q = map.section<Uint16Array>(tile, heights);
      const nc = heights.cols - 2;
      const nr = heights.rows - 2;
      const hf = new Float32Array(nc * nr);
      for (let r = 0; r < nr; r++) {
        const row = (r + 1) * heights.cols + 1;
        for (let c = 0; c < nc; c++) hf[c * nr + r] = y0 + q[row + c] * yScale;
      }
      add(
        RAPIER.ColliderDesc.heightfield(nr - 1, nc - 1, hf, { x: (nc - 1) * cell, y: 1, z: (nr - 1) * cell }, RAPIER.HeightFieldFlags.FIX_INTERNAL_EDGES)
          .setTranslation(heights.x0 + cell + ((nc - 1) * cell) / 2, 0, heights.z0 + cell + ((nr - 1) * cell) / 2),
        `ground ${meta.id}`,
      );
    }
    if (collision) {
      const t = viewOf<Int32Array>(tile.buffer, tile.base, collision);
      for (let c = 0; c < t.length / COLLISION_WORDS; c++) add(colliderDesc(tile.buffer, tile.base, t, c), `tile ${meta.id}`);
    }
  }
  const region = map.meta.region;
  if (region) {
    const bin = map.file('region.bin');
    const t = new Int32Array(bin, region.collision.offset, region.collision.length);
    for (let c = 0; c < t.length / COLLISION_WORDS; c++) add(colliderDesc(bin, 0, t, c), 'region');
    for (const b of region.blocks) {
      add(
        RAPIER.ColliderDesc.cuboid(b.hz, (b.y1 - b.y0) / 2, b.hx)
          .setTranslation(b.x, (b.y0 + b.y1) / 2, b.z)
          .setRotation({ x: 0, y: Math.sin(b.yaw / 2), z: 0, w: Math.cos(b.yaw / 2) }),
        'region block',
      );
    }
  }
  world.step(); // builds the scene-query structures
  return { world, labels };
}

/** One street (an OSM way) as the game ships it. */
export interface Street {
  /** The road's id in the shipped tables. */
  id: number;
  name: string;
  /** OSM highway class. */
  kind: string;
  /** 0 footway/service up to 7 motorway. */
  rank: number;
  /** Roadway width (m). */
  width: number;
  oneway: boolean;
  bridge: boolean;
  /** A motorway outside the core, driven on Traffic's freeway lanes. */
  freeway: boolean;
  /** x, z per point. */
  pts: Float64Array;
}

/** The street network and the route graph's nodes (x, y, z each, y on the road surface). */
export interface StreetNetwork {
  streets: Street[];
  nodes: Float64Array;
}

export function streetNetwork(map: ShippedMap): StreetNetwork {
  const t = map.tables();
  const s = t.streets;
  const streets: Street[] = [];
  for (let r = 0; r < s.count; r++) {
    streets.push({
      id: r,
      name: s.name[r] >= 0 ? s.names[s.name[r]] : '',
      kind: s.kinds[s.kind[r]],
      rank: s.rank[r],
      width: s.width[r],
      oneway: s.oneway[r] === 1,
      bridge: s.bridge[r] === 1,
      freeway: t.traffic.freeway[r] === 1,
      pts: s.pts.slice(s.start[r] * 2, s.start[r + 1] * 2),
    });
  }
  return { streets, nodes: t.graph.pos };
}

/** A drivable road with the surface height the build gave its points. */
export interface MapRoad {
  /** The road's id in the shipped tables. */
  index: number;
  name: string;
  kind: string;
  width: number;
  oneway: boolean;
  freeway: boolean;
  /** x, z per point. */
  pts: Float64Array;
  /** Surface height the build gave each point (route graph nodes), NaN where unknown. */
  hint: Float64Array;
}

/** The drivable roads (what the route graph takes: rank 1+, not pedestrian), with their height hints. */
export function drivableRoads(map: ShippedMap): MapRoad[] {
  const { streets, nodes: pos } = streetNetwork(map);
  // Graph nodes sit on road points at the build's surface height; a stacked deck shares a plan point.
  const nodes = new Map<number, number[]>();
  const key = (x: number, z: number) => Math.round(x * 10) * 1e6 + Math.round(z * 10);
  for (let n = 0; n < pos.length; n += 3) {
    const k = key(pos[n], pos[n + 2]);
    const list = nodes.get(k);
    if (list) list.push(pos[n + 1]);
    else nodes.set(k, [pos[n + 1]]);
  }
  const roads: MapRoad[] = [];
  for (const s of streets) {
    if (s.rank < 1 || s.kind === 'pedestrian') continue;
    const pts = s.pts;
    const n = pts.length / 2;
    const hint = new Float64Array(n).fill(NaN);
    const many: number[] = [];
    for (let i = 0; i < n; i++) {
      const list = nodes.get(key(pts[i * 2], pts[i * 2 + 1]));
      if (!list) continue;
      if (list.length === 1) hint[i] = list[0];
      else many.push(i);
    }
    // A shared plan point: take the height nearest the road's own neighbouring hints.
    for (const i of many) {
      const list = nodes.get(key(pts[i * 2], pts[i * 2 + 1]))!;
      let ref = NaN;
      for (let d = 1; d < n && Number.isNaN(ref); d++) ref = !Number.isNaN(hint[i - d] ?? NaN) ? hint[i - d] : hint[i + d] ?? NaN;
      hint[i] = Number.isNaN(ref) ? Math.max(...list) : list.reduce((a, b) => (Math.abs(b - ref) < Math.abs(a - ref) ? b : a));
    }
    roads.push({ index: s.id, name: s.name, kind: s.kind, width: s.width, oneway: s.oneway, freeway: s.freeway, pts, hint });
  }
  return roads;
}

/** The core's 2 m terrain (map.json `terrain`), filled from every tile's height crop; NaN off the tiles. */
export interface TerrainGrid {
  cols: number;
  rows: number;
  cell: number;
  x0: number;
  z0: number;
  /** Heights (m), row-major. */
  h: Float32Array;
  /** Bilinear height at (x, z), NaN off the grid or the tiles. */
  at(x: number, z: number): number;
}

export function terrainGrid(map: ShippedMap): TerrainGrid {
  const { cols, rows, cell, x0, z0, y0, yScale } = map.meta.terrain;
  const h = new Float32Array(cols * rows).fill(NaN);
  for (const meta of map.meta.tiles.list) {
    const tile = map.tile(meta);
    const view = tile.header.heights;
    if (!view) continue;
    const q = map.section<Uint16Array>(tile, view);
    // The crop carries a one-cell halo: its inner cells are the tile's own.
    const c0 = Math.round((view.x0 - x0) / cell);
    const r0 = Math.round((view.z0 - z0) / cell);
    for (let r = 1; r < view.rows - 1; r++) {
      const gr = r0 + r;
      if (gr < 0 || gr >= rows) continue;
      for (let c = 1; c < view.cols - 1; c++) {
        const gc = c0 + c;
        if (gc >= 0 && gc < cols) h[gr * cols + gc] = y0 + q[r * view.cols + c] * yScale;
      }
    }
  }
  return {
    cols, rows, cell, x0, z0, h,
    at(x, z) {
      const fx = (x - x0) / cell;
      const fz = (z - z0) / cell;
      const c = Math.floor(fx);
      const r = Math.floor(fz);
      if (c < 0 || r < 0 || c >= cols - 1 || r >= rows - 1) return NaN;
      const tx = fx - c;
      const tz = fz - r;
      const i = r * cols + c;
      return (h[i] * (1 - tx) + h[i + 1] * tx) * (1 - tz) + (h[i + cols] * (1 - tx) + h[i + cols + 1] * tx) * tz;
    },
  };
}

/** The water sensor's marks (scripts/lib/watertable.ts) from every tile: the surface standing over (x, z), or -Infinity. */
export function waterMarks(map: ShippedMap): (x: number, z: number) => number {
  const { cell } = map.meta.terrain;
  const crops: { data: Uint8Array; cols: number; rows: number; x0: number; z0: number; levels: number[] }[] = [];
  for (const meta of map.meta.tiles.list) {
    const tile = map.tile(meta);
    const view = tile.header.water;
    if (view) crops.push({ data: map.section<Uint8Array>(tile, view), cols: view.cols, rows: view.rows, x0: view.x0, z0: view.z0, levels: view.levels });
  }
  return (x, z) => {
    for (const w of crops) {
      const c = Math.round((x - w.x0) / cell);
      const r = Math.round((z - w.z0) / cell);
      if (c < 0 || c >= w.cols || r < 0 || r >= w.rows) continue;
      const k = w.data[r * w.cols + c];
      if (k) return w.levels[k - 1];
    }
    return -Infinity;
  };
}

/**
 * The drawn roadway's edge distance (m, negative on the asphalt) from every tile's street field
 * (scripts/lib/streets.ts StreetField, red channel), at the nearest 2 m cell; NaN off the tiles.
 * It saturates at ±6.35 m.
 */
export function roadwayEdge(map: ShippedMap): (x: number, z: number) => number {
  const { cell } = map.meta.terrain;
  const crops: { data: Uint8Array; cols: number; rows: number; x0: number; z0: number }[] = [];
  for (const meta of map.meta.tiles.list) {
    const tile = map.tile(meta);
    const { field, ground } = tile.header;
    if (field && ground) crops.push({ data: map.section<Uint8Array>(tile, field), cols: field.cols, rows: field.rows, x0: ground.x0, z0: ground.z0 });
  }
  return (x, z) => {
    for (const f of crops) {
      const c = Math.round((x - f.x0) / cell);
      const r = Math.round((z - f.z0) / cell);
      if (c >= 0 && c < f.cols && r >= 0 && r < f.rows) return (f.data[(r * f.cols + c) * 4] - 128) * 0.05;
    }
    return NaN;
  };
}

/** One layer of a stream tile (src/streamtiles.ts decodeLayer): world positions, colours, facade attributes, triangles. */
export interface TileMesh {
  pos: Float32Array;
  col: Uint8Array;
  attr?: Uint16Array;
  idx: Uint16Array | Uint32Array;
  /** The simplified triangles a tier draws far away, when the build made them. */
  lod?: Uint16Array | Uint32Array;
}

export function tileMesh(map: ShippedMap, tile: MapTile, layer: 'buildings' | 'marks' | 'decks' | 'landmarks'): TileMesh | undefined {
  type View = { pos: BufferView; col: BufferView; attr?: BufferView; idx: BufferView; lod?: BufferView; min: number[]; scale: number[] };
  const v = (tile.header.layers as Record<string, View> | undefined)?.[layer];
  if (!v) return undefined;
  const q = map.section<Int16Array>(tile, v.pos);
  const n = q.length / 3;
  const pos = new Float32Array(n * 3);
  const [mx, my, mz] = v.min;
  const [sx, sy, sz] = v.scale;
  for (let i = 0; i < n; i++) {
    pos[i * 3] = (q[i] + 32768) * sx + mx;
    pos[i * 3 + 1] = (q[n + i] + 32768) * sy + my;
    pos[i * 3 + 2] = (q[2 * n + i] + 32768) * sz + mz;
  }
  return {
    pos,
    col: viewOf<Uint8Array>(tile.buffer, tile.base, v.col),
    attr: v.attr ? viewOf<Uint16Array>(tile.buffer, tile.base, v.attr) : undefined,
    idx: map.section<Uint16Array | Uint32Array>(tile, v.idx),
    lod: v.lod ? map.section<Uint16Array | Uint32Array>(tile, v.lod) : undefined,
  };
}
