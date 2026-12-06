// The shipped map, read in Node for the headless checks (scripts/check/*): map.json, districts/,
// region.bin and the stream tiles, plain or .gz (CI keeps only the .gz files), and the static
// colliders the page builds from them, in one Rapier world.
import RAPIER from '@dimforge/rapier3d-compat';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { RegionMeta } from '../../src/highways.ts';
import { COLLISION_WORDS, colliderDesc, meshDecoderReady } from '../../src/meshpack.ts';
import { decodeDeltas, decodeInt32, viewOf, type BufferView } from '../../src/binview.ts';
import type { DistrictsMeta, RouteMeta } from '../../src/districts.ts';
import type { StreamTileMeta } from '../../src/streamtiles.ts';
import { decodeDistrict, positions, type DistrictTables } from '../../src/tables.ts';

/** The parts of map.json the checks read; the rest is there as the page sees it. */
export interface MapMeta {
  terrain: { cell: number; cols: number; rows: number; x0: number; z0: number; y0: number; yScale: number };
  tiles: { size: number; list: StreamTileMeta[] };
  region?: RegionMeta;
  districts: DistrictsMeta;
  route: RouteMeta;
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
  /** Every district's street tables (metro maps ship the streets per district). */
  districts(): DistrictTables[];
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
  let districts: DistrictTables[] | undefined;
  return {
    dir,
    meta,
    file,
    districts: () => (districts ??= meta.districts.list.map((d, k) => decodeDistrict(file(`districts/${d.id}.bin`), k))),
    tile(tileMeta) {
      const buffer = file(`tiles/${tileMeta.id}.bin`);
      const headerLength = new DataView(buffer).getUint32(0, true);
      const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, headerLength))) as MapTile['header'];
      return { meta: tileMeta, header, buffer, base: (4 + headerLength + 3) & ~3 };
    },
    section: (tile, view) => (view.packed ? decodeDeltas(tile.buffer, view, tile.base) : viewOf(tile.buffer, view, tile.base)) as never,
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
      const t = viewOf<Int32Array>(tile.buffer, groundCollision, tile.base);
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
      const t = viewOf<Int32Array>(tile.buffer, collision, tile.base);
      for (let c = 0; c < t.length / COLLISION_WORDS; c++) add(colliderDesc(tile.buffer, tile.base, t, c), `tile ${meta.id}`);
    }
  }
  const region = map.meta.region;
  if (region) {
    const bin = map.file('region.bin');
    const t = new Int32Array(bin, region.collision.offset, region.collision.length);
    for (let c = 0; c < t.length / COLLISION_WORDS; c++) add(colliderDesc(bin, 0, t, c), 'region');
    // Metro maps ship the region's boxes (and props) in region.json.
    const { blocks } = JSON.parse(new TextDecoder().decode(map.file('region.json'))) as Pick<RegionMeta, 'blocks'>;
    for (const b of blocks) {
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
  // A road crossing a district line is in each district it touches: keep its first copy.
  const kinds = map.meta.districts.kinds;
  const seen = new Set<number>();
  const streets: Street[] = [];
  const nodes: number[] = [];
  for (const d of map.districts()) {
    for (let r = 0; r < d.roadId.length; r++) {
      if (seen.has(d.roadId[r])) continue;
      seen.add(d.roadId[r]);
      streets.push({
        id: d.roadId[r],
        name: d.name[r] >= 0 ? d.names.get(d.name[r]) : '',
        kind: kinds[d.kind[r]],
        rank: d.rank[r],
        width: d.width[r],
        oneway: d.oneway[r] === 1,
        bridge: d.bridge[r] === 1,
        freeway: d.traffic.freeway[r] === 1,
        pts: d.pts.slice(d.start[r] * 2, d.start[r + 1] * 2),
      });
    }
    for (const v of d.route.pos) nodes.push(v);
  }
  // The backbone's transit nodes (map.bin) are not in any district's overlay.
  const route = map.meta.route;
  const transit = positions(decodeInt32(map.file('map.bin'), route.pos), route.transit);
  for (const v of transit) nodes.push(v);
  return { streets, nodes: Float64Array.from(nodes) };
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
