/**
 * Jersey barriers, shared by the core city and the highway region.
 *
 * The core and the region are two separate builds: the core road graph is `streets.ts`'s Road,
 * the region's is highways.ts's RegRoad. Their walls must look and behave identically where
 * I-5 crosses the E Roanoke seam, so the swept profile, the gore-opening rules and the
 * lane-clearance audit live here once and both builds call them.
 */
import * as THREE from 'three';
import type { MeshData } from './mapdata.ts';
import { OWNER } from './lattice.ts';

export const BARRIER_CONCRETE = new THREE.Color('#b3ada2');
export const BARRIER_FOOT = new THREE.Color('#8f897f');

/** The least either build needs to stand a wall on a road's edge. */
export interface BarrierRoad {
  pts: [number, number][];
  heights: number[];
  width: number;
  /** Lattice squares' builds: the way's points before `pts[0]`, cut off by the grid edge (streets.ts Road.lead). */
  lead?: readonly unknown[];
  /** Usable half width on the +n / -n side per station, where a median wall stands inside the ribbon. */
  edge?: [number[], number[]];
}

/** A road end, for merge-mouth detection: where it is, how wide, and how high its asphalt sits. */
export interface BarrierEnd {
  x: number;
  z: number;
  r: number;
  h: number;
  road: number;
}

/** The spatial index `barrierRuns` asks about other roadways. Both builds' indexes fit. */
export interface BarrierIndex {
  /** Segments whose roadway contains (x,z), with their interpolated height. */
  hits(x: number, z: number, skip: number): { h: number }[];
  /** Segments whose centerline is within `radius`, with height, half width and distance. */
  near(x: number, z: number, skip: number, radius: number): { h: number; half: number; distance: number }[];
}

/** Anything that can accumulate flat, vertex-coloured triangles. Both soups fit. */
export interface WallSink {
  vert(x: number, y: number, z: number, c: THREE.Color): number;
  quad(a: number, b: number, c: number, d: number): void;
}

/** A swept wall station: deck point and height, with the unit normal pointing off the deck. */
export interface WallStation {
  x: number;
  z: number;
  h: number;
  nx: number;
  nz: number;
}

/** A jersey-barrier cross-section: height above the deck, half-width of the wall at that height. */
export const JERSEY_PROFILE: readonly (readonly [number, number])[] = [
  [0.04, 0.31], // the wide foot, just clear of the asphalt
  [0.34, 0.22], // the sloped face breaks
  [0.81, 0.13], // the narrow top the car meets
];

/** Unit normal of a road at station `i`, pointing to the road's left (+n) side. */
export function stationNormal(road: { pts: [number, number][] }, i: number): [number, number] {
  const [ax, az] = road.pts[Math.max(0, i - 1)];
  const [bx, bz] = road.pts[Math.min(road.pts.length - 1, i + 1)];
  const len = Math.hypot(bx - ax, bz - az) || 1;
  return [-(bz - az) / len, (bx - ax) / len];
}

/**
 * One continuous wall along a run of stations: a sloped jersey profile stitched station to
 * station, with a top cap and vertical end caps. Per-segment boxes left a seam at every station,
 * and single-station fins read as a row of concrete tombstones.
 */
export function sweepWall(walls: WallSink, run: WallStation[], offset: number): number {
  if (run.length < 2) return 0;
  const levels = JERSEY_PROFILE.length;
  // Per station, per profile level: the two vertices across the wall (road side, outer side).
  const ring = run.map((s) => JERSEY_PROFILE.map(([y, half]) => {
    const cx = s.x + s.nx * offset;
    const cz = s.z + s.nz * offset;
    const color = y === JERSEY_PROFILE[0][0] ? BARRIER_FOOT : BARRIER_CONCRETE;
    return [
      walls.vert(cx - s.nx * half, s.h + y, cz - s.nz * half, color),
      walls.vert(cx + s.nx * half, s.h + y, cz + s.nz * half, color),
    ];
  }));
  for (let i = 1; i < ring.length; i++) {
    const a = ring[i - 1];
    const b = ring[i];
    for (let k = 0; k + 1 < levels; k++) {
      // Road-facing face, outer face; the cap is added once below, not per profile level.
      walls.quad(a[k][0], b[k][0], b[k + 1][0], a[k + 1][0]);
      walls.quad(a[k][1], a[k + 1][1], b[k + 1][1], b[k][1]);
    }
    const top = levels - 1;
    walls.quad(a[top][0], a[top][1], b[top][1], b[top][0]);
  }
  // End caps so a run reads as poured concrete, not a hollow shell.
  const cap = (r: number[][], reverse: boolean) => {
    for (let k = 0; k + 1 < levels; k++) {
      if (reverse) walls.quad(r[k][0], r[k + 1][0], r[k + 1][1], r[k][1]);
      else walls.quad(r[k][0], r[k][1], r[k + 1][1], r[k + 1][0]);
    }
  };
  cap(ring[0], false);
  cap(ring[ring.length - 1], true);
  return run.length;
}

/**
 * Where a six-metre barrier chunk can stand on one edge of a road. Open at a merging ramp's
 * asphalt or lane box, and at the terminal itself: a 45 m radius around every road end opened
 * whole interchanges and left the barrier as the gaps between its pieces.
 */
export function barrierRuns(
  road: BarrierRoad,
  index: BarrierIndex,
  self: number,
  ends: BarrierEnd[],
  side: 1 | -1,
  banned: Uint8Array | null,
): WallStation[][] {
  const offset = road.width / 2 + 0.05;
  const n = road.pts.length;
  const allowed = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (banned && banned[i]) continue;
    const [nx, nz] = stationNormal(road, i);
    const x = road.pts[i][0] + nx * offset * side;
    const z = road.pts[i][1] + nz * offset * side;
    const h = road.heights[i];
    let ok = true;
    // Another roadway overlapping this edge within a deck's depth leaves no room for a wall.
    // The tolerance is wider than a merge's height match because converging carriageways can
    // sit a metre or two apart where OSM overlaps them at the core join.
    for (const hit of index.hits(x, z, self)) {
      if (Math.abs(hit.h - h) < 2.5) { ok = false; break; }
    }
    // A barrier may not stand on another road's shoulder either. The wall is 0.62 m wide at its
    // foot, and the audit's lane box is where a car's corner can be; keep the wall itself and a
    // shoulder's width clear of it.
    if (ok) {
      for (const o of index.near(x, z, self, 22)) {
        if (o.distance < o.half + 0.8 && Math.abs(o.h - h) < 2.5) { ok = false; break; }
      }
    }
    // A ramp that ends at this edge leaves a merge mouth even when its asphalt does not quite
    // overlap: open the wall at the terminal. A road that continues as the next OSM way starts
    // at this road's own end, so that shared node is not a gore and must keep its wall.
    if (ok) {
      for (const e of ends) {
        if (e.road === self || Math.abs(e.h - h) > 6) continue;
        const shared = Math.hypot(e.x - road.pts[0][0], e.z - road.pts[0][1]) < 2.5
          || Math.hypot(e.x - road.pts[n - 1][0], e.z - road.pts[n - 1][1]) < 2.5;
        if (shared) continue;
        if (Math.hypot(x - e.x, z - e.z) < e.r + 12) { ok = false; break; }
      }
    }
    allowed[i] = ok ? 1 : 0;
  }
  const station = (i: number): WallStation => {
    const [nx, nz] = stationNormal(road, i);
    return { x: road.pts[i][0], z: road.pts[i][1], h: road.heights[i], nx: nx * side, nz: nz * side };
  };
  // A span is also checked at the middle of its chord: a converging carriageway can cross
  // between two clear stations, and that chord was the last wall segment lying in a live lane.
  const spanClear = (a: WallStation, b: WallStation): boolean => {
    const x = (a.x + b.x) / 2;
    const z = (a.z + b.z) / 2;
    const h = (a.h + b.h) / 2;
    for (const hit of index.hits(x, z, self)) if (Math.abs(hit.h - h) < 2.5) return false;
    for (const o of index.near(x, z, self, 22)) {
      if (o.distance < o.half + 0.8 && Math.abs(o.h - h) < 2.5) return false;
    }
    return true;
  };
  // Sweep contiguous allowed runs. Keep the first and last station of each run: OSM splits a
  // freeway into short ways, and starting 6 m in and stopping 3 m short left a gap at every
  // way joint. Interior stations stay at the 6 m barrier resolution.
  const runs: WallStation[][] = [];
  let i = 0;
  while (i < n) {
    if (!allowed[i]) { i++; continue; }
    let j = i;
    while (j + 1 < n && allowed[j + 1]) j++;
    const picks: number[] = [];
    // Every other station, counted from the way's first point in a lattice square's build (OWNER), so a
    // cell and its neighbour stand the same wall segments; today's map counts from the run.
    const anchor = OWNER ? -(road.lead?.length ?? 0) : i;
    for (let k = i; k <= j; k++) if (k === i || (k - anchor) % 2 === 0) picks.push(k);
    if (picks[picks.length - 1] !== j) picks.push(j);
    let run: WallStation[] = [station(picks[0])];
    for (let p = 1; p < picks.length; p++) {
      const next = station(picks[p]);
      if (spanClear(run[run.length - 1], next)) run.push(next);
      else {
        if (run.length > 1) runs.push(run);
        run = [next];
      }
    }
    if (run.length > 1) runs.push(run);
    i = j + 1;
  }
  return runs;
}

/** A station range of barrier the lane sweep found inside a live lane. */
export interface BarrierBan {
  side: 1 | -1;
  stations: Uint8Array;
}

/** The tagged part of a wall soup: the audit reads which triangle came from which generator. */
export interface TaggedSoup {
  readonly pos: number[];
  readonly col: number[];
  readonly idx: number[];
  readonly triKinds: string[];
  readonly triRoads: number[];
  vert(x: number, y: number, z: number, c: THREE.Color): number;
  quad(a: number, b: number, c: number, d: number): void;
}

/**
 * A small tagged accumulator for a build that has no Soup of its own (the core city). It packs
 * straight into a MeshData when the audit is done, so barrier triangles join the decks layer
 * with everything else the car can brush against.
 */
export class BarrierSoup implements TaggedSoup {
  readonly pos: number[] = [];
  readonly col: number[] = [];
  readonly idx: number[] = [];
  readonly triKinds: string[] = [];
  readonly triRoads: number[] = [];
  /** Which generator emitted the next triangle, and for which road (for the lane audit). */
  kind = 'barrier';
  road = -1;

  vert(x: number, y: number, z: number, c: THREE.Color): number {
    this.pos.push(x, y, z);
    this.col.push(Math.round(c.r * 255), Math.round(c.g * 255), Math.round(c.b * 255));
    return this.pos.length / 3 - 1;
  }

  quad(a: number, b: number, c: number, d: number) {
    this.idx.push(a, b, c, a, c, d);
    this.triKinds.push(this.kind, this.kind);
    this.triRoads.push(this.road, this.road);
  }

  /** Append the kept geometry to a core layer; vertex attributes stay zero (flat material). */
  appendTo(mesh: MeshData) {
    const base = mesh.pos.length / 3;
    for (let v = 0; v < this.pos.length; v += 3) {
      mesh.pos.push(this.pos[v], this.pos[v + 1], this.pos[v + 2]);
      mesh.col.push(this.col[v], this.col[v + 1], this.col[v + 2]);
      mesh.attr.push(0, 0, 0, 0);
    }
    for (const i of this.idx) mesh.idx.push(base + i);
  }
}

/** Build-time sweep audit: no wall/slab/rail triangle may sit inside a lane's 0.15..2.2 m box. */
export function auditLaneClearance(
  roads: BarrierRoad[],
  walls: TaggedSoup,
): { counts: Record<string, number>; samples: string[]; offenders: { road: number; x: number; z: number }[] } {
  const CELL = 24;
  const grid = new Map<string, number[]>();
  /** One lane line's box, and the line itself (a, b): a point must also lie within LINE_REACH of it. */
  interface Sweep { x0: number; z0: number; x1: number; z1: number; y0: number; y1: number; road: number; ax: number; az: number; bx: number; bz: number }
  // Half the lane lines' spacing, and a little: a box around a diagonal line alone reached up to a
  // metre past the lane's edge, onto the shoulder where barriers and median walls stand.
  const LINE_REACH = 0.55;
  const sweeps: Sweep[] = [];
  const add = (x0: number, z0: number, x1: number, z1: number, y0: number, y1: number, road: number) => {
    const id = sweeps.push({ x0: Math.min(x0, x1) - 0.1, z0: Math.min(z0, z1) - 0.1, x1: Math.max(x0, x1) + 0.1, z1: Math.max(z0, z1) + 0.1, y0, y1, road, ax: x0, az: z0, bx: x1, bz: z1 }) - 1;
    for (let x = Math.floor(sweeps[id].x0 / CELL); x <= Math.floor(sweeps[id].x1 / CELL); x++) {
      for (let z = Math.floor(sweeps[id].z0 / CELL); z <= Math.floor(sweeps[id].z1 / CELL); z++) {
        const k = `${x},${z}`;
        const list = grid.get(k);
        if (list) list.push(id);
        else grid.set(k, [id]);
      }
    }
  };
  roads.forEach((road, ri) => {
    if (!road.heights.length) return;
    const half = Math.max(0.5, road.width / 2 - 1.4);
    const step = 1.0;
    for (let i = 1; i < road.pts.length; i++) {
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      const ha = road.heights[i - 1];
      const hb = road.heights[i];
      const dx = bx - ax;
      const dz = bz - az;
      const len = Math.hypot(dx, dz) || 1;
      const nx = -dz / len;
      const nz = dx / len;
      // A median wall inside the ribbon is the lane's edge there, like a barrier at a road's edge.
      const lo = road.edge ? 1.4 - Math.min(road.edge[1][i - 1], road.edge[1][i]) : -half;
      const hi = road.edge ? Math.min(road.edge[0][i - 1], road.edge[0][i]) - 1.4 : half;
      for (let o = lo; o <= hi + 0.01; o += step) {
        add(ax + nx * o, az + nz * o, bx + nx * o, bz + nz * o, Math.min(ha, hb) + 0.15, Math.max(ha, hb) + 2.2, ri);
      }
    }
  });
  const counts: Record<string, number> = {};
  const samples: string[] = [];
  const offenders: { road: number; x: number; z: number }[] = [];
  for (let t = 0; t < walls.idx.length; t += 3) {
    const kind = walls.triKinds[t / 3] || 'wall';
    if (kind === 'barricade') continue;
    const road = walls.triRoads[t / 3] ?? -1;
    const a = walls.idx[t] * 3, b = walls.idx[t + 1] * 3, c = walls.idx[t + 2] * 3;
    const x0 = Math.min(walls.pos[a], walls.pos[b], walls.pos[c]);
    const x1 = Math.max(walls.pos[a], walls.pos[b], walls.pos[c]);
    const z0 = Math.min(walls.pos[a + 2], walls.pos[b + 2], walls.pos[c + 2]);
    const z1 = Math.max(walls.pos[a + 2], walls.pos[b + 2], walls.pos[c + 2]);
    const y0 = Math.min(walls.pos[a + 1], walls.pos[b + 1], walls.pos[c + 1]);
    const y1 = Math.max(walls.pos[a + 1], walls.pos[b + 1], walls.pos[c + 1]);
    let hit = false;
    let hitRoad = -1;
    // Point samples (corners, edge midpoints, centroid) avoid flagging diagonal fascia whose
    // bounding box merely clips a lane.
    const pts: [number, number, number][] = [
      [walls.pos[a], walls.pos[a + 1], walls.pos[a + 2]],
      [walls.pos[b], walls.pos[b + 1], walls.pos[b + 2]],
      [walls.pos[c], walls.pos[c + 1], walls.pos[c + 2]],
      [(walls.pos[a] + walls.pos[b]) / 2, (walls.pos[a + 1] + walls.pos[b + 1]) / 2, (walls.pos[a + 2] + walls.pos[b + 2]) / 2],
      [(walls.pos[b] + walls.pos[c]) / 2, (walls.pos[b + 1] + walls.pos[c + 1]) / 2, (walls.pos[b + 2] + walls.pos[c + 2]) / 2],
      [(walls.pos[c] + walls.pos[a]) / 2, (walls.pos[c + 1] + walls.pos[a + 1]) / 2, (walls.pos[c + 2] + walls.pos[a + 2]) / 2],
      [(walls.pos[a] + walls.pos[b] + walls.pos[c]) / 3, (walls.pos[a + 1] + walls.pos[b + 1] + walls.pos[c + 1]) / 3, (walls.pos[a + 2] + walls.pos[b + 2] + walls.pos[c + 2]) / 3],
    ];
    for (const [px, py, pz] of pts) {
      for (let gx = Math.floor(px / CELL); gx <= Math.floor(px / CELL) && !hit; gx++) {
        for (let gz = Math.floor(pz / CELL); gz <= Math.floor(pz / CELL) && !hit; gz++) {
          for (const id of grid.get(`${gx},${gz}`) ?? []) {
            const sw = sweeps[id];
            if (sw.road === road) continue;
            if (py < sw.y0 || py > sw.y1) continue;
            if (px < sw.x0 || px > sw.x1 || pz < sw.z0 || pz > sw.z1) continue;
            const vx = sw.bx - sw.ax;
            const vz = sw.bz - sw.az;
            const t = THREE.MathUtils.clamp(((px - sw.ax) * vx + (pz - sw.az) * vz) / (vx * vx + vz * vz || 1), 0, 1);
            if (Math.hypot(px - sw.ax - vx * t, pz - sw.az - vz * t) > LINE_REACH) continue;
            hit = true;
            hitRoad = sw.road;
            break;
          }
        }
      }
    }
    if (!hit) continue;
    counts[kind] = (counts[kind] ?? 0) + 1;
    if (kind === 'barrier') offenders.push({ road, x: (x0 + x1) / 2, z: (z0 + z1) / 2 });
    if (samples.filter((s) => s.startsWith(kind + ' ')).length < 2) samples.push(`${kind} road ${road} vs ${hitRoad} at ${Math.round((x0 + x1) / 2)},${Math.round(y0)}-${Math.round(y1)},${Math.round((z0 + z1) / 2)}`);
  }
  return { counts, samples, offenders };
}

/** Drop every triangle of one debug kind, keeping the kind and road tags in step for the audit. */
export function removeTrianglesByKind(soup: TaggedSoup, kind: string): number {
  const keepIdx: number[] = [];
  const keepKinds: string[] = [];
  const keepRoads: number[] = [];
  for (let t = 0; t < soup.idx.length; t += 3) {
    if ((soup.triKinds[t / 3] || '') === kind) continue;
    keepIdx.push(soup.idx[t], soup.idx[t + 1], soup.idx[t + 2]);
    keepKinds.push(soup.triKinds[t / 3]);
    keepRoads.push(soup.triRoads[t / 3]);
  }
  const removed = (soup.idx.length - keepIdx.length) / 3;
  // Compact the vertex arrays too: the re-laid barrier layer would otherwise pack the discarded
  // first pass's vertices into the binary.
  const used = new Uint8Array(soup.pos.length / 3);
  for (const v of keepIdx) used[v] = 1;
  const remap = new Int32Array(used.length);
  const pos: number[] = [];
  const col: number[] = [];
  for (let v = 0; v < used.length; v++) {
    if (!used[v]) continue;
    remap[v] = pos.length / 3;
    pos.push(soup.pos[v * 3], soup.pos[v * 3 + 1], soup.pos[v * 3 + 2]);
    col.push(soup.col[v * 3], soup.col[v * 3 + 1], soup.col[v * 3 + 2]);
  }
  for (let i = 0; i < keepIdx.length; i++) keepIdx[i] = remap[keepIdx[i]];
  soup.pos.length = 0;
  for (const v of pos) soup.pos.push(v);
  soup.col.length = 0;
  for (const v of col) soup.col.push(v);
  soup.idx.length = 0;
  for (const v of keepIdx) soup.idx.push(v);
  soup.triKinds.length = 0;
  for (const k of keepKinds) soup.triKinds.push(k);
  soup.triRoads.length = 0;
  for (const r of keepRoads) soup.triRoads.push(r);
  return removed;
}

/** A road index for barrier placement: the same 24 m grid and clearance tests as the region. */
export class BarrierRoadIndex implements BarrierIndex {
  private readonly cellSize = 24;
  private readonly cells = new Map<string, number[]>();
  private readonly segs: { x1: number; z1: number; x2: number; z2: number; half: number; h1: number; h2: number; road: number }[] = [];

  add(road: BarrierRoad, index: number) {
    if (!road.heights.length) return;
    for (let i = 1; i < road.pts.length; i++) {
      const [x1, z1] = road.pts[i - 1];
      const [x2, z2] = road.pts[i];
      const id = this.segs.push({
        x1, z1, x2, z2, half: road.width / 2,
        h1: road.heights[i - 1], h2: road.heights[i], road: index,
      }) - 1;
      const key = `${Math.floor(x1 / this.cellSize)},${Math.floor(z1 / this.cellSize)}`;
      const list = this.cells.get(key);
      if (list) list.push(id);
      else this.cells.set(key, [id]);
    }
  }

  hits(x: number, z: number, skip: number): { h: number }[] {
    const out: { h: number }[] = [];
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const id of this.cells.get(`${cx + dx},${cz + dz}`) ?? []) {
          const s = this.segs[id];
          if (s.road === skip) continue;
          const vx = s.x2 - s.x1;
          const vz = s.z2 - s.z1;
          const len2 = vx * vx + vz * vz || 1;
          const t = THREE.MathUtils.clamp(((x - s.x1) * vx + (z - s.z1) * vz) / len2, 0, 1);
          // Strictly inside the other roadway: a parallel carriageway 20 m across is not a
          // merge, but a ramp whose asphalt overlaps this edge is.
          if (Math.hypot(x - (s.x1 + vx * t), z - (s.z1 + vz * t)) > s.half - 0.1) continue;
          out.push({ h: s.h1 + (s.h2 - s.h1) * t });
        }
      }
    }
    return out;
  }

  near(x: number, z: number, skip: number, radius: number): { h: number; half: number; distance: number }[] {
    const out: { h: number; half: number; distance: number }[] = [];
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        for (const id of this.cells.get(`${cx + dx},${cz + dz}`) ?? []) {
          const s = this.segs[id];
          if (s.road === skip) continue;
          const vx = s.x2 - s.x1;
          const vz = s.z2 - s.z1;
          const len2 = vx * vx + vz * vz || 1;
          const t = THREE.MathUtils.clamp(((x - s.x1) * vx + (z - s.z1) * vz) / len2, 0, 1);
          const d = Math.hypot(x - (s.x1 + vx * t), z - (s.z1 + vz * t));
          if (d > radius) continue;
          out.push({ h: s.h1 + (s.h2 - s.h1) * t, half: s.half, distance: d });
        }
      }
    }
    return out;
  }
}
