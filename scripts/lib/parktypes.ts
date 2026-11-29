/**
 * Shared types for the park pass: what a park contributes to the map (instanced props, trees,
 * decals, solids) and the OSM areas it reads. The prop ids are mirrored by src/map.ts (PARK_PROPS).
 */
import { CELL, COLS, pointInRing, ringBounds, ROWS, X0, Z0, type MeshData, type OsmData, type OsmWay, type Ring, type Tags } from './mapdata.ts';
import type { Road, SegmentIndex } from './streets.ts';
import type { Tree } from './city.ts';

/** Instanced park furniture and play equipment. Keep in step with PARK_PROPS in src/map.ts. */
export const enum Prop {
  Bench = 0, Table = 1, Grill = 2, Bubbler = 3, Globe = 4,
  Swings = 5, Tower = 6, Rider = 7, Hoop = 8, Goal = 9, Net = 10, Backstop = 11, Chess = 12, Boulder = 13,
}

/**
 * One placed prop. `r` is the yaw (the prop's front faces (sin r, cos r)); `s` is a per-kind
 * scalar: a bench's or table's length (m), a goal's or net's width, a swing set's bay count, a
 * boulder's size, or a colour scheme for play equipment.
 */
export interface ParkProp { kind: Prop; x: number; y: number; z: number; r: number; s: number }

export interface Placed { x: number; y: number; z: number; r: number }

/** A park-like OSM area: a way or one outer ring of a relation. */
export interface Area {
  id: number;
  name: string;
  tags: Tags;
  ring: Ring;
  minX: number; minZ: number; maxX: number; maxZ: number;
  /** Ring area (m²). */
  size: number;
}

const BUCKET = 64;

/** Point-in-area lookups over many rings, bucketed so a query touches a handful of them. */
export class AreaIndex {
  private readonly buckets = new Map<number, Area[]>();

  constructor(readonly areas: Area[]) {
    for (const a of areas) {
      for (let j = Math.floor(a.minZ / BUCKET); j <= Math.floor(a.maxZ / BUCKET); j++) {
        for (let i = Math.floor(a.minX / BUCKET); i <= Math.floor(a.maxX / BUCKET); i++) {
          const k = i * 8192 + j;
          const list = this.buckets.get(k);
          if (list) list.push(a);
          else this.buckets.set(k, [a]);
        }
      }
    }
  }

  /** Whether the point lies in any area. */
  has(x: number, z: number): boolean {
    const list = this.buckets.get(Math.floor(x / BUCKET) * 8192 + Math.floor(z / BUCKET));
    return !!list && list.some((a) => x >= a.minX && x <= a.maxX && z >= a.minZ && z <= a.maxZ && pointInRing(x, z, a.ring));
  }

  /** Every area containing the point, smallest first. */
  at(x: number, z: number): Area[] {
    const list = this.buckets.get(Math.floor(x / BUCKET) * 8192 + Math.floor(z / BUCKET));
    if (!list) return [];
    const hits = list.filter((a) => x >= a.minX && x <= a.maxX && z >= a.minZ && z <= a.maxZ && pointInRing(x, z, a.ring));
    return hits.length > 1 ? hits.sort((a, b) => a.size - b.size) : hits;
  }
}

/** Absolute shoelace area of a ring (m²). */
export function areaOf(ring: Ring): number {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, z1] = ring[i];
    const [x2, z2] = ring[(i + 1) % ring.length];
    a += x1 * z2 - x2 * z1;
  }
  return Math.abs(a) / 2;
}

export function makeArea(id: number, name: string, tags: Tags, ring: Ring): Area {
  const b = ringBounds(ring);
  return { id, name, tags, ring, minX: b.minX, minZ: b.minZ, maxX: b.maxX, maxZ: b.maxZ, size: areaOf(ring) };
}

/** Everything the park pass reads, and where it writes. */
export interface ParkContext {
  osm: OsmData;
  byId: Map<number, OsmWay>;
  terrain: Float32Array;
  roads: Road[];
  streetIndex: SegmentIndex;
  /** Undilated building footprints (one byte per terrain cell): nothing is placed inside a wall. */
  footprints: Uint8Array;
  /** Cells where the park pass drew ground or props: the tree placer keeps its scattered canopy off them. */
  blocked: Uint8Array;
  /** OSM footpath ways a hand-built site has redrawn as part of its own surface. */
  skipWays: Set<number>;
  poolAt: (x: number, z: number) => boolean;
  /** Ground decals (street-marks layer: no collider, no shadow). */
  marks: MeshData;
  /** Solids (landmarks layer: collider, shadow). */
  solids: MeshData;
  areas: AreaIndex;
  /** Collected output. */
  props: ParkProp[];
  bins: Placed[];
  trees: Tree[];
  /** Lines for the build log. */
  log: string[];
}


/** A spatial hash of line segments, for "which path is this bench beside". */
export class SegGrid {
  private readonly cells = new Map<number, { ax: number; az: number; bx: number; bz: number }[]>();
  private static readonly SIZE = 12;

  add(ax: number, az: number, bx: number, bz: number) {
    const s = SegGrid.SIZE;
    const seg = { ax, az, bx, bz };
    for (let j = Math.floor(Math.min(az, bz) / s); j <= Math.floor(Math.max(az, bz) / s); j++) {
      for (let i = Math.floor(Math.min(ax, bx) / s); i <= Math.floor(Math.max(ax, bx) / s); i++) {
        const list = this.cells.get(i * 16384 + j);
        if (list) list.push(seg);
        else this.cells.set(i * 16384 + j, [seg]);
      }
    }
  }

  /** The closest point on any segment within `reach` of (x, z), with the segment's unit direction. */
  nearest(x: number, z: number, reach: number): { d: number; px: number; pz: number; dx: number; dz: number } | null {
    const s = SegGrid.SIZE;
    const n = Math.ceil(reach / s);
    const cx = Math.floor(x / s), cz = Math.floor(z / s);
    let best: { d: number; px: number; pz: number; dx: number; dz: number } | null = null;
    for (let j = cz - n; j <= cz + n; j++) {
      for (let i = cx - n; i <= cx + n; i++) {
        for (const g of this.cells.get(i * 16384 + j) ?? []) {
          const vx = g.bx - g.ax, vz = g.bz - g.az;
          const l2 = vx * vx + vz * vz || 1;
          const t = Math.min(1, Math.max(0, ((x - g.ax) * vx + (z - g.az) * vz) / l2));
          const px = g.ax + vx * t, pz = g.az + vz * t;
          const d = Math.hypot(x - px, z - pz);
          if (d <= reach && (!best || d < best.d)) {
            const l = Math.sqrt(l2);
            best = { d, px, pz, dx: vx / l, dz: vz / l };
          }
        }
      }
    }
    return best;
  }
}

/** The terrain cell index of a world point, or -1 outside the grid. */
export function cellAt(x: number, z: number): number {
  const c = Math.round((x - X0) / CELL);
  const r = Math.round((z - Z0) / CELL);
  return c < 0 || r < 0 || c >= COLS || r >= ROWS ? -1 : r * COLS + c;
}

/** Mark every cell within `radius` of (x, z) in a cell raster. */
export function markDisc(grid: Uint8Array, x: number, z: number, radius: number) {
  const n = Math.ceil(radius / CELL);
  const c0 = Math.round((x - X0) / CELL);
  const r0 = Math.round((z - Z0) / CELL);
  for (let r = r0 - n; r <= r0 + n; r++) {
    for (let c = c0 - n; c <= c0 + n; c++) {
      if (c < 0 || r < 0 || c >= COLS || r >= ROWS) continue;
      if (Math.hypot(X0 + c * CELL - x, Z0 + r * CELL - z) <= radius + CELL * 0.5) grid[r * COLS + c] = 1;
    }
  }
}

/** Mark every cell whose centre lies inside the ring. */
export function markRing(grid: Uint8Array, ring: Ring) {
  const b = ringBounds(ring);
  for (let r = Math.max(0, Math.ceil((b.minZ - Z0) / CELL)); r <= Math.min(ROWS - 1, Math.floor((b.maxZ - Z0) / CELL)); r++) {
    for (let c = Math.max(0, Math.ceil((b.minX - X0) / CELL)); c <= Math.min(COLS - 1, Math.floor((b.maxX - X0) / CELL)); c++) {
      if (pointInRing(X0 + c * CELL, Z0 + r * CELL, ring)) grid[r * COLS + c] = 1;
    }
  }
}
