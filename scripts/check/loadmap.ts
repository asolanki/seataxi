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
