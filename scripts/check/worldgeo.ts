// Spatial lookups shared by the world:check sections (scripts/check/world.ts): streets by grid cell,
// the solid surfaces of a tile's meshes by grid cell, and a few plane helpers. Everything is built
// from the shipped map (scripts/check/loadmap.ts).
import type { StreamTileMeta } from '../../src/streamtiles.ts';
import type { Severity } from './baseline.ts';
import { drivableRoads, streetNetwork, terrainGrid, tileMesh, type MapTile, type ShippedMap, type TerrainGrid, type TileMesh } from './loadmap.ts';

/** One world:check finding. */
export interface Finding {
  section: 'buildings' | 'props' | 'places' | 'water' | 'signs' | 'seams';
  kind: string;
  severity: Severity;
  /** What it is: a street, a place, a sign's text. */
  name: string;
  x: number;
  y?: number;
  z: number;
  /** The measure the severity comes from, in `unit`. */
  value: number;
  unit: string;
  detail: string;
  /** Raw findings merged into this one. */
  hits?: number;
}

/** The severity a measure reaches against [minor, major, severe] limits, or null under all three. */
export function severityOf(v: number, limits: readonly number[]): Severity | null {
  return v >= limits[2] ? 'severe' : v >= limits[1] ? 'major' : v >= limits[0] ? 'minor' : null;
}

/** Elliott Bay's surface (src/water.ts WATER_LEVEL). */
export const SEA_LEVEL = 0.8;

type Layer = 'buildings' | 'marks' | 'decks' | 'landmarks';

/** Distance from (x, z) to segment a-b, and where along it (0-1) the nearest point lies. */
export function segDistance(x: number, z: number, ax: number, az: number, bx: number, bz: number): { d: number; t: number } {
  const vx = bx - ax;
  const vz = bz - az;
  const l2 = vx * vx + vz * vz;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * vx + (z - az) * vz) / l2)) : 0;
  return { d: Math.hypot(x - ax - vx * t, z - az - vz * t), t };
}

export function pointInRing(x: number, z: number, ring: readonly (readonly [number, number])[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i];
    const [xj, zj] = ring[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/** A polyline street for the lookups: x, z per point, an optional surface height per point (NaN unknown). */
export interface LineFeature {
  id: number;
  pts: Float64Array;
  /** Half the roadway (m). */
  half: number;
  hint?: Float64Array;
}

export interface SegmentHit<T extends LineFeature> {
  line: T;
  /** Segment index (its first point). */
  i: number;
  /** Distance from the centreline (m). */
  d: number;
  /** Position along the segment (0-1). */
  t: number;
  /** Signed side: + on the (-dz, dx) side of the point order. */
  side: number;
  /** The road surface height there from the hints, NaN when unknown. */
  y: number;
}

/** Street segments bucketed by `cell` m squares, each padded by its half width plus `pad`. */
export class SegmentGrid<T extends LineFeature> {
  private readonly cells = new Map<number, number[]>();
  private readonly segs: { line: T; i: number }[] = [];
  constructor(readonly lines: readonly T[], readonly cell = 16, pad = 8) {
    for (const line of lines) {
      const n = line.pts.length / 2;
      for (let i = 0; i < n - 1; i++) {
        const ax = line.pts[i * 2], az = line.pts[i * 2 + 1], bx = line.pts[i * 2 + 2], bz = line.pts[i * 2 + 3];
        const r = line.half + pad;
        const id = this.segs.push({ line, i }) - 1;
        for (let cz = Math.floor((Math.min(az, bz) - r) / cell); cz <= Math.floor((Math.max(az, bz) + r) / cell); cz++) {
          for (let cx = Math.floor((Math.min(ax, bx) - r) / cell); cx <= Math.floor((Math.max(ax, bx) + r) / cell); cx++) {
            const k = (cx + 32768) * 65536 + cz + 32768;
            const list = this.cells.get(k);
            if (list) list.push(id);
            else this.cells.set(k, [id]);
          }
        }
      }
    }
  }

  /** Every segment whose centreline passes within `reach(line)` of (x, z) (reach no more than half + pad). */
  near(x: number, z: number, reach: (line: T) => number): SegmentHit<T>[] {
    const list = this.cells.get((Math.floor(x / this.cell) + 32768) * 65536 + Math.floor(z / this.cell) + 32768);
    const out: SegmentHit<T>[] = [];
    if (!list) return out;
    for (const id of list) {
      const { line, i } = this.segs[id];
      const p = line.pts;
      const ax = p[i * 2], az = p[i * 2 + 1], bx = p[i * 2 + 2], bz = p[i * 2 + 3];
      const { d, t } = segDistance(x, z, ax, az, bx, bz);
      if (d > reach(line)) continue;
      const side = Math.sign(-(bz - az) * (x - ax) + (bx - ax) * (z - az));
      const h = line.hint;
      const y = h ? h[i] * (1 - t) + h[i + 1] * t : NaN;
      out.push({ line, i, d, t, side, y });
    }
    return out;
  }
}

/**
 * The non-vertical triangles of some tile layers (roofs, floors, ceilings, decks), bucketed by
 * 4 m cells, for vertical probes: what solid surface is under or over a point.
 */
export class SurfaceGrid {
  private readonly cells = new Map<number, number[]>();
  /** x, y, z of each triangle's three corners. */
  private readonly tri: number[] = [];
  /** Top edges of walls: x, y, z of both ends, bucketed by 2 m cells. */
  private readonly edgeCells = new Map<number, number[]>();
  private readonly edge: number[] = [];
  private static readonly CELL = 4;

  add(mesh: TileMesh, minNy = 0.15) {
    const { pos, idx } = mesh;
    const C = SurfaceGrid.CELL;
    for (let i = 0; i < idx.length; i += 3) {
      const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
      const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
      const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz);
      if (len < 1e-6) continue;
      if (Math.abs(ny) / len < 0.3) this.addTopEdge(pos, a, b, c);
      if (Math.abs(ny) / len < minNy) continue;
      const t = this.tri.length / 9;
      this.tri.push(pos[a], pos[a + 1], pos[a + 2], pos[b], pos[b + 1], pos[b + 2], pos[c], pos[c + 1], pos[c + 2]);
      const x0 = Math.min(pos[a], pos[b], pos[c]), x1 = Math.max(pos[a], pos[b], pos[c]);
      const z0 = Math.min(pos[a + 2], pos[b + 2], pos[c + 2]), z1 = Math.max(pos[a + 2], pos[b + 2], pos[c + 2]);
      for (let cz = Math.floor(z0 / C); cz <= Math.floor(z1 / C); cz++) {
        for (let cx = Math.floor(x0 / C); cx <= Math.floor(x1 / C); cx++) {
          const k = (cx + 32768) * 65536 + cz + 32768;
          const list = this.cells.get(k);
          if (list) list.push(t);
          else this.cells.set(k, [t]);
        }
      }
    }
  }

  /** A steep (wall) triangle with a level top edge: keep that edge (stacked sections stand on it). */
  private addTopEdge(pos: Float32Array, a: number, b: number, c: number) {
    const [p, q, r] = [a, b, c].sort((u, v) => pos[v + 1] - pos[u + 1]);
    if (Math.abs(pos[p + 1] - pos[q + 1]) > 0.02 || pos[p + 1] - pos[r + 1] < 0.05) return;
    if (Math.hypot(pos[q] - pos[p], pos[q + 2] - pos[p + 2]) < 0.05) return;
    const e = this.edge.length / 6;
    this.edge.push(pos[p], pos[p + 1], pos[p + 2], pos[q], pos[q + 1], pos[q + 2]);
    for (let cz = Math.floor(Math.min(pos[p + 2], pos[q + 2]) / 2); cz <= Math.floor(Math.max(pos[p + 2], pos[q + 2]) / 2); cz++) {
      for (let cx = Math.floor(Math.min(pos[p], pos[q]) / 2); cx <= Math.floor(Math.max(pos[p], pos[q]) / 2); cx++) {
        const k = (cx + 32768) * 65536 + cz + 32768;
        const list = this.edgeCells.get(k);
        if (list) list.push(e);
        else this.edgeCells.set(k, [e]);
      }
    }
  }

  /** Some wall's top edge runs within `reach` m of (x, z) at height y (within tol below, `over` above). */
  onEdge(x: number, z: number, y: number, tol = 0.06, over = 0.06, reach = 0.15): boolean {
    const list = this.edgeCells.get((Math.floor(x / 2) + 32768) * 65536 + Math.floor(z / 2) + 32768);
    if (!list) return false;
    const p = this.edge;
    for (const e of list) {
      const o = e * 6;
      const ey = p[o + 1];
      if (ey < y - tol || ey > y + over) continue;
      if (segDistance(x, z, p[o], p[o + 2], p[o + 3], p[o + 5]).d < reach) return true;
    }
    return false;
  }

  /** Heights of every surface over (x, z), unsorted. */
  heights(x: number, z: number): number[] {
    const C = SurfaceGrid.CELL;
    const list = this.cells.get((Math.floor(x / C) + 32768) * 65536 + Math.floor(z / C) + 32768);
    const out: number[] = [];
    if (!list) return out;
    const p = this.tri;
    for (const t of list) {
      const o = t * 9;
      const ax = p[o], az = p[o + 2], bx = p[o + 3], bz = p[o + 5], cx = p[o + 6], cz = p[o + 8];
      const det = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
      if (Math.abs(det) < 1e-9) continue;
      const l1 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / det;
      const l2 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / det;
      const l3 = 1 - l1 - l2;
      const e = -1e-4;
      if (l1 < e || l2 < e || l3 < e) continue;
      out.push(l1 * p[o + 1] + l2 * p[o + 4] + l3 * p[o + 7]);
    }
    return out;
  }

  /** The highest surface at or below y + tol over (x, z), or -Infinity. */
  below(x: number, z: number, y: number, tol = 0.05): number {
    let best = -Infinity;
    for (const h of this.heights(x, z)) if (h <= y + tol && h > best) best = h;
    return best;
  }

  /** The lowest surface above y over (x, z), or Infinity. */
  above(x: number, z: number, y: number): number {
    let best = Infinity;
    for (const h of this.heights(x, z)) if (h > y && h < best) best = h;
    return best;
  }
}

/** Solid surfaces of the core layers around each tile, built on demand and kept for the last few tiles. */
export class TileSurfaces {
  private readonly cache = new Map<string, SurfaceGrid>();
  constructor(
    private readonly world: World,
    private readonly layers: readonly Layer[],
    private readonly keep = 6,
  ) {}

  /** The surfaces of `tile` and its eight neighbours (meshes reach across tile edges). */
  around(tile: MapTile): SurfaceGrid {
    const hit = this.cache.get(tile.meta.id);
    if (hit) return hit;
    const grid = new SurfaceGrid();
    const { map } = this.world;
    const size = map.meta.tiles.size;
    for (const meta of map.meta.tiles.list) {
      if (Math.abs(meta.x - tile.meta.x) > size || Math.abs(meta.z - tile.meta.z) > size) continue;
      const t = meta === tile.meta ? tile : map.tile(meta);
      for (const layer of this.layers) {
        const mesh = this.world.mesh(t, layer);
        if (mesh) grid.add(mesh);
      }
    }
    this.cache.set(tile.meta.id, grid);
    if (this.cache.size > this.keep) this.cache.delete(this.cache.keys().next().value!);
    return grid;
  }
}

/** Findings of one kind within `radius` m of each other are one defect: keep the worst (largest |value|). */
export function mergeNear<T extends { kind: string; x: number; z: number; value: number; hits?: number }>(list: T[], radius: number): T[] {
  const sorted = [...list].sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
  const kept: T[] = [];
  const cell = radius;
  const grid = new Map<string, T[]>();
  for (const f of sorted) {
    const cx = Math.floor(f.x / cell), cz = Math.floor(f.z / cell);
    let host: T | undefined;
    for (let dz = -1; dz <= 1 && !host; dz++) {
      for (let dx = -1; dx <= 1 && !host; dx++) {
        host = grid.get(`${cx + dx},${cz + dz}`)?.find((k) => k.kind === f.kind && Math.hypot(k.x - f.x, k.z - f.z) <= radius);
      }
    }
    if (host) {
      host.hits = (host.hits ?? 1) + (f.hits ?? 1);
      continue;
    }
    kept.push(f);
    const key = `${cx},${cz}`;
    const bucket = grid.get(key);
    if (bucket) bucket.push(f);
    else grid.set(key, [f]);
  }
  return kept;
}

/** A street for the lookups, with what the sections ask of it. */
export interface StreetLine extends LineFeature {
  name: string;
  kind: string;
  rank: number;
  bridge: boolean;
  freeway: boolean;
  /** Sidewalk width per side where people walk it (m), else 0. */
  sidewalk: number;
}

/** Everything the sections share, loaded once. */
export interface World {
  map: ShippedMap;
  terrain: TerrainGrid;
  /** Every street (footways and service roads too). */
  streets: SegmentGrid<StreetLine>;
  /** The drivable roads (scripts/check/loadmap.ts drivableRoads), with surface heights. */
  roads: SegmentGrid<StreetLine>;
  /** Streets people walk beside, with their sidewalk widths. */
  walks: SegmentGrid<StreetLine>;
  /** Buildings, landmarks and decks as surfaces. */
  surfaces: TileSurfaces;
  /** A tile layer as checked: decoded, with any recall case's edit applied. */
  mesh(tile: MapTile, layer: Layer): TileMesh | undefined;
  /** Recall cases' mesh edits, applied by `mesh`. */
  edits: ((tile: MapTile, layer: Layer, mesh: TileMesh) => void)[];
  /** Under the bay or a lake-level lake at ground height g. */
  wet(x: number, z: number, g: number): boolean;
  /** The nearest named street, for naming a finding. */
  nearName(x: number, z: number): string;
  /** data/cache/buildings.bin when the map build's source data is here. */
  buildingsBin?: string;
  /** --near: only the tiles within r m of (x, z) are checked. */
  focus?: { x: number; z: number; r: number };
  /** The tiles to check (all, or those near the focus). */
  tiles(): StreamTileMeta[];
}

export function loadWorld(map: ShippedMap, buildingsBin?: string): World {
  const terrain = terrainGrid(map);
  const tables = map.tables();
  const net = streetNetwork(map);
  const hints = new Map(drivableRoads(map).map((r) => [r.index, r.hint]));
  const all: StreetLine[] = net.streets.map((s) => ({
    id: s.id, pts: s.pts, half: s.width / 2, name: s.name, kind: s.kind, rank: s.rank, bridge: s.bridge, freeway: s.freeway,
    sidewalk: tables.life.mask[s.id] & 1 ? tables.life.sidewalk[s.id] : 0, hint: hints.get(s.id),
  }));
  const lakes = (map.meta.lakes as [number, number][][]) ?? [];
  const lakeLevel = map.meta.lakeLevel as number;
  const lakeBoxes = lakes.map((ring) => {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const [x, z] of ring) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
    return { ring, x0, z0, x1, z1 };
  });
  const named = new SegmentGrid(all.filter((s) => s.name), 32, 40);
  const world: World = {
    map, terrain,
    streets: new SegmentGrid(all),
    roads: new SegmentGrid(all.filter((s) => s.hint)),
    walks: new SegmentGrid(all.filter((s) => s.sidewalk > 0)),
    surfaces: undefined as unknown as TileSurfaces,
    edits: [],
    mesh(tile, layer) {
      const m = tileMesh(map, tile, layer);
      if (m) for (const edit of world.edits) edit(tile, layer, m);
      return m;
    },
    wet(x, z, g) {
      if (g < SEA_LEVEL - 0.2) return true;
      if (g >= lakeLevel - 0.2) return false;
      return lakeBoxes.some((b) => x >= b.x0 && x <= b.x1 && z >= b.z0 && z <= b.z1 && pointInRing(x, z, b.ring));
    },
    nearName(x, z) {
      let best = '', bestD = Infinity;
      for (const hit of named.near(x, z, (l) => l.half + 40)) if (hit.d < bestD) { bestD = hit.d; best = hit.line.name; }
      return best ? `${best} @${Math.round(x)},${Math.round(z)}` : `@${Math.round(x)},${Math.round(z)}`;
    },
    buildingsBin,
    tiles() {
      const f = world.focus;
      const size = map.meta.tiles.size;
      return f ? map.meta.tiles.list.filter((t) => Math.hypot(Math.max(t.x - f.x, 0, f.x - t.x - size), Math.max(t.z - f.z, 0, f.z - t.z - size)) <= f.r) : map.meta.tiles.list;
    },
  };
  world.surfaces = new TileSurfaces(world, ['buildings', 'landmarks', 'decks']);
  return world;
}
