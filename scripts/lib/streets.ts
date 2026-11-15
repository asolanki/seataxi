/**
 * Streets: road graph, terrain carving, and the street surface mesh.
 *
 * Each ground road is drawn as one cross-section strip, so curbs and sidewalks
 * belong to the street instead of being a separate layer:
 *
 *     sidewalk      curb |      roadway      | curb      sidewalk
 *   --+---------+----+---------------------+----+---------+--
 *     A         B    C                     D    E         F
 *
 * At junctions the sidewalk width and curb height fade to zero, so cross
 * traffic never hits a 15 cm lip; the fade reads as real curb ramps.
 */
import * as THREE from 'three';
import { MeshData, X0, Z0, CELL, COLS, ROWS, smoothstep, sampleGrid, type OsmWay, type Tags, type Ring, wayRing, pointInRing, ringBounds } from './mapdata.ts';

export const SIDEWALK_COLOR = new THREE.Color('#cfccc4');
export const CURB_COLOR = new THREE.Color('#a5a29a');
export const ASPHALT_COLOR = new THREE.Color('#5a6065');
const YELLOW = new THREE.Color('#e8b63c');
const WHITE = new THREE.Color('#e9e6de');
/** Seattle paints its bike lanes green along Pike/Pine, Broadway and 2nd Ave. */
const BIKE_GREEN = new THREE.Color('#4f9a5c');

const CURB_HEIGHT = 0.15;
const ROAD_LIFT = 0.02;
const MARK_LIFT = 0.045;
const PROFILE_STEP = 3; // meters between cross-sections
const PROFILE_SMOOTH = 6; // samples averaged each way along a road

/** Curb-to-curb defaults (m) when OSM has no lanes/width; downtown Seattle streets run ~14–16 m. */
const ROAD_WIDTH: Record<string, number> = {
  motorway: 12, trunk: 12, primary: 16, secondary: 14, tertiary: 13, unclassified: 11, residential: 10,
  living_street: 8, pedestrian: 9, service: 5.5,
  motorway_link: 7, trunk_link: 7, primary_link: 7, secondary_link: 7, tertiary_link: 7,
};
const ROAD_RANK: Record<string, number> = {
  motorway: 7, trunk: 6, primary: 5, secondary: 4, tertiary: 3, residential: 2, unclassified: 2, living_street: 1, pedestrian: 1, service: 0,
};
/** City streets usually carry a parking lane each side that OSM `lanes` doesn't count. */
const CURBSIDE: Record<string, number> = {
  motorway: 3, trunk: 3, primary: 4.8, secondary: 4.8, tertiary: 4.8, unclassified: 4.8, residential: 4.8, living_street: 2.4,
};
const SIDEWALK: Record<string, number> = { motorway: 2.4, primary: 3.6, secondary: 3.4, tertiary: 3.2, residential: 3, living_street: 2.4, service: 2 };
const SKIP_SERVICE: Record<string, true> = { driveway: true, parking_aisle: true, 'drive-through': true };

export interface Road {
  way: OsmWay;
  name: string;
  width: number;
  bridge: boolean;
  oneway: boolean;
  rank: number;
  sidewalk: number;
  /** OSM trolley_wire: Seattle's electric buses hang wires over these streets. */
  trolley: boolean;
  /** Painted bike lane on the right (+n) / left (-n) side of travel. */
  bike: { right: boolean; left: boolean };
  /** Resampled centerline (PROFILE_STEP apart) and its height. */
  pts: [number, number][];
  heights: number[];
}

export function roadWidth(tags: Tags): number {
  const tagged = parseFloat(tags.width ?? '');
  if (Number.isFinite(tagged)) return THREE.MathUtils.clamp(tagged, 3.5, 24);
  const lanes = parseInt(tags.lanes ?? '', 10);
  if (Number.isFinite(lanes)) return THREE.MathUtils.clamp(lanes * 3.3 + (CURBSIDE[tags.highway] ?? 1), 4, 24);
  return ROAD_WIDTH[tags.highway] ?? 8;
}

export function isDrivable(tags: Tags): boolean {
  if (!(tags.highway in ROAD_WIDTH)) return false;
  if (tags.tunnel && tags.tunnel !== 'no') return false;
  if (tags.area === 'yes') return false;
  if (tags.status === 'proposed' || tags.highway === 'construction') return false;
  if (tags.highway === 'service' && SKIP_SERVICE[tags.service ?? '']) return false;
  return true;
}

function resample(pts: [number, number][]): [number, number][] {
  const out: [number, number][] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const [ax, az] = pts[i - 1];
    const [bx, bz] = pts[i];
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / PROFILE_STEP));
    for (let k = 1; k <= n; k++) out.push([ax + ((bx - ax) * k) / n, az + ((bz - az) * k) / n]);
  }
  return out;
}

const BIKE_LANE = /^(lane|track|shared_lane_no)$/;

function bikeSides(t: Tags): { right: boolean; left: boolean } {
  const both = BIKE_LANE.test(t['cycleway:both'] ?? '') || BIKE_LANE.test(t.cycleway ?? '');
  const oneway = t.oneway === 'yes';
  return {
    right: both || BIKE_LANE.test(t['cycleway:right'] ?? ''),
    left: (both && !oneway) || BIKE_LANE.test(t['cycleway:left'] ?? ''),
  };
}

const IN_X = (x: number) => x > X0 - 40 && x < X0 + (COLS - 1) * CELL + 40;
const IN_Z = (z: number) => z > Z0 - 40 && z < Z0 + (ROWS - 1) * CELL + 40;

/** Overpass returns whole ways, so long streets run far past the map: keep only in-bounds runs. */
function clipRuns(pts: [number, number][]): [number, number][][] {
  const runs: [number, number][][] = [];
  let run: [number, number][] = [];
  for (const p of pts) {
    if (IN_X(p[0]) && IN_Z(p[1])) run.push(p);
    else if (run.length) {
      runs.push(run);
      run = [];
    }
  }
  if (run.length) runs.push(run);
  return runs.filter((r) => r.length >= 2);
}

const endKey = (x: number, z: number) => `${Math.round(x)},${Math.round(z)}`;

export function buildRoads(ways: OsmWay[], nodes: Map<number, [number, number]>, terrain: Float32Array): Road[] {
  const roads: Road[] = [];
  const bridgeWays: Road[] = [];
  const groundHeight = new Map<string, number>();

  for (const way of ways) {
    if (!isDrivable(way.tags)) continue;
    const raw = way.nodes.map((id) => nodes.get(id)).filter((p): p is [number, number] => !!p);
    if (raw.length < 2) continue;
    const bridge = !!way.tags.bridge && way.tags.bridge !== 'no';
    for (const run of clipRuns(resample(raw))) {
      const road: Road = {
        way,
        name: way.tags.name ?? '',
        width: roadWidth(way.tags),
        bridge,
        oneway: way.tags.oneway === 'yes' || way.tags.oneway === '1' || way.tags.junction === 'roundabout',
        rank: ROAD_RANK[way.tags.highway] ?? 1,
        sidewalk: SIDEWALK[way.tags.highway] ?? 3,
        trolley: way.tags.trolley_wire === 'yes' || !!way.tags['trolley_wire:forward'] || !!way.tags['trolley_wire:backward'],
        bike: bikeSides(way.tags),
        pts: run,
        heights: [],
      };
      if (bridge) {
        bridgeWays.push(road);
      } else {
        const natural = run.map(([x, z]) => sampleGrid(terrain, x, z));
        // No street is below the tide line: the bare-earth DEM calls the seawall and piers
        // water, so lift any road that sampled below quay level.
        road.heights = natural.map((_, i) => {
          let sum = 0;
          let n = 0;
          for (let k = Math.max(0, i - PROFILE_SMOOTH); k <= Math.min(natural.length - 1, i + PROFILE_SMOOTH); k++) {
            sum += natural[k];
            n++;
          }
          return Math.max(QUAY_LEVEL, sum / n);
        });
        const a = run[0];
        const b = run[run.length - 1];
        groundHeight.set(endKey(a[0], a[1]), road.heights[0]);
        groundHeight.set(endKey(b[0], b[1]), road.heights[road.heights.length - 1]);
      }
      roads.push(road);
    }
  }

  // Bridge decks: ends that meet a ground road take its height; ends that only meet other
  // decks (or were clipped at the map edge) relax toward their neighbours.
  const endHeight = new Map<string, number>();
  const neighbours = new Map<string, string[]>();
  for (const b of bridgeWays) {
    const a = b.pts[0];
    const z = b.pts[b.pts.length - 1];
    const ka = endKey(a[0], a[1]);
    const kz = endKey(z[0], z[1]);
    for (const [k, other] of [[ka, kz], [kz, ka]]) {
      if (!neighbours.has(k)) neighbours.set(k, []);
      neighbours.get(k)!.push(other);
      if (!endHeight.has(k)) endHeight.set(k, groundHeight.get(k) ?? sampleGrid(terrain, k === ka ? a[0] : z[0], k === ka ? a[1] : z[1]));
    }
  }
  for (let iter = 0; iter < 200; iter++) {
    for (const [k, nbrs] of neighbours) {
      if (groundHeight.has(k)) continue;
      endHeight.set(k, nbrs.reduce((s, m) => s + endHeight.get(m)!, 0) / nbrs.length);
    }
  }
  for (const b of bridgeWays) {
    const h0 = endHeight.get(endKey(b.pts[0][0], b.pts[0][1]))!;
    const h1 = endHeight.get(endKey(b.pts[b.pts.length - 1][0], b.pts[b.pts.length - 1][1]))!;
    b.heights = b.pts.map((_, i) => THREE.MathUtils.lerp(h0, h1, i / (b.pts.length - 1)));
  }
  return roads;
}

const SHOULDER = 4;
const QUAY_LEVEL = 2.6;

/** Flatten terrain under each ground road to its smoothed profile, blending out over a shoulder. */
export function carveRoads(terrain: Float32Array, roads: Road[]) {
  const best = new Float32Array(terrain.length).fill(Infinity); // (dist - halfWidth) of the claiming road
  const target = new Float32Array(terrain.length);
  const blend = new Float32Array(terrain.length);
  for (const road of roads) {
    if (road.bridge) continue;
    const half = road.width / 2;
    const reach = half + road.sidewalk + SHOULDER;
    for (let i = 1; i < road.pts.length; i++) {
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      const dx = bx - ax;
      const dz = bz - az;
      const len2 = dx * dx + dz * dz || 1;
      const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - reach - X0) / CELL));
      const c1 = Math.min(COLS - 1, Math.ceil((Math.max(ax, bx) + reach - X0) / CELL));
      const r0 = Math.max(0, Math.floor((Math.min(az, bz) - reach - Z0) / CELL));
      const r1 = Math.min(ROWS - 1, Math.ceil((Math.max(az, bz) + reach - Z0) / CELL));
      for (let r = r0; r <= r1; r++) {
        const z = Z0 + r * CELL;
        for (let c = c0; c <= c1; c++) {
          const x = X0 + c * CELL;
          const t = THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / len2, 0, 1);
          const dist = Math.hypot(x - (ax + dx * t), z - (az + dz * t));
          if (dist > reach) continue;
          const k = r * COLS + c;
          const inside = dist - half;
          if (inside >= best[k]) continue;
          best[k] = inside;
          target[k] = THREE.MathUtils.lerp(road.heights[i - 1], road.heights[i], t);
          blend[k] = inside <= 0 ? 1 : 1 - smoothstep(0, SHOULDER, inside);
        }
      }
    }
  }
  for (let k = 0; k < terrain.length; k++) {
    // Also lift seabed cells under a street: that is the seawall / pier apron.
    if (best[k] !== Infinity) terrain[k] = THREE.MathUtils.lerp(Math.max(terrain[k], QUAY_LEVEL), target[k], blend[k]);
  }
}

/** Distance from each point to the nearest other road's centerline, for junction detection. */
export class SegmentIndex {
  private readonly cellSize = 16;
  private readonly cells = new Map<string, number[]>();
  private readonly segs: { x1: number; z1: number; x2: number; z2: number; half: number; way: number }[] = [];

  add(road: Road) {
    if (road.bridge) return;
    for (let i = 1; i < road.pts.length; i += 4) {
      const [x1, z1] = road.pts[i - 1];
      const [x2, z2] = road.pts[Math.min(i + 3, road.pts.length - 1)];
      const id = this.segs.push({ x1, z1, x2, z2, half: road.width / 2, way: road.way.id }) - 1;
      const key = `${Math.floor(x1 / this.cellSize)},${Math.floor(z1 / this.cellSize)}`;
      const list = this.cells.get(key);
      if (list) list.push(id);
      else this.cells.set(key, [id]);
    }
  }

  /** How far (m) the point clears the edge of the nearest road that isn't `way` (-1: any road). */
  clearance(x: number, z: number, way: number): number {
    let best = Infinity;
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        for (const id of this.cells.get(`${cx + dx},${cz + dz}`) ?? []) {
          const s = this.segs[id];
          if (s.way === way) continue;
          const vx = s.x2 - s.x1;
          const vz = s.z2 - s.z1;
          const len2 = vx * vx + vz * vz || 1;
          const t = THREE.MathUtils.clamp(((x - s.x1) * vx + (z - s.z1) * vz) / len2, 0, 1);
          const d = Math.hypot(x - (s.x1 + vx * t), z - (s.z1 + vz * t)) - s.half;
          if (d < best) best = d;
        }
      }
    }
    return best;
  }
}

const CROSSWALK_BARS = 4;
const CROSSWALK_BAR = 0.55;
const CROSSWALK_GAP = 1.05;

interface Station {
  x: number;
  z: number;
  /** Unit normal pointing to the road's left (+n) side. */
  nx: number;
  nz: number;
  /** Unit direction of travel. */
  dx: number;
  dz: number;
  h: number;
  /** 0..1: sidewalks/curbs fade out at junctions. */
  kerb: number;
}

function stations(road: Road, index: SegmentIndex): Station[] {
  const pts = road.pts;
  return pts.map(([x, z], i) => {
    const [ax, az] = pts[Math.max(0, i - 1)];
    const [bx, bz] = pts[Math.min(pts.length - 1, i + 1)];
    const len = Math.hypot(bx - ax, bz - az) || 1;
    const dx = (bx - ax) / len;
    const dz = (bz - az) / len;
    const kerb = road.bridge ? 0 : THREE.MathUtils.smoothstep(index.clearance(x, z, road.way.id), 1.5, 6);
    return { x, z, nx: -dz, nz: dx, dx, dz, h: road.heights[i], kerb };
  });
}

/** Sidewalk + curb + roadway strip for one road, plus its markings. */
export function buildStreetMesh(roads: Road[], surface: MeshData, markings: MeshData) {
  const index = new SegmentIndex();
  for (const road of roads) index.add(road);

  for (const road of roads) {
    const half = road.width / 2;
    const sw = road.sidewalk;
    const st = stations(road, index);
    const ring: { A: number; B: number; C: number; D: number; E: number; F: number }[] = [];

    for (const s of st) {
      const sidewalk = sw * s.kerb;
      const curbH = CURB_HEIGHT * s.kerb;
      const p = (off: number, y: number, color: THREE.Color) =>
        surface.vert(s.x + s.nx * off, y, s.z + s.nz * off, color);
      ring.push({
        A: p(half + sidewalk, s.h + curbH, SIDEWALK_COLOR),
        B: p(half, s.h + curbH, CURB_COLOR),
        C: p(half, s.h + ROAD_LIFT, ASPHALT_COLOR),
        D: p(-half, s.h + ROAD_LIFT, ASPHALT_COLOR),
        E: p(-half, s.h + curbH, CURB_COLOR),
        F: p(-half - sidewalk, s.h + curbH, SIDEWALK_COLOR),
      });
    }
    for (let i = 1; i < st.length; i++) {
      const a = ring[i - 1];
      const b = ring[i];
      surface.quad(a.A, b.A, b.B, a.B); // sidewalk (+n side)
      surface.quad(a.B, b.B, b.C, a.C); // curb face
      surface.quad(a.C, b.C, b.D, a.D); // roadway
      surface.quad(a.D, b.D, b.E, a.E); // curb face
      surface.quad(a.E, b.E, b.F, a.F); // sidewalk (-n side)
    }

    /** Paint a strip between lateral offsets o0..o1 (+n = right of travel), skipping junctions. */
    const paint = (o0: number, o1: number, color: THREE.Color, dash?: { on: number; period: number }) => {
      let along = 0;
      for (let i = 1; i < st.length; i++) {
        const a = st[i - 1];
        const b = st[i];
        const t0 = along;
        along += Math.hypot(b.x - a.x, b.z - a.z);
        if (a.kerb < 0.95 || b.kerb < 0.95) continue;
        if (dash && t0 % dash.period >= dash.on) continue;
        markings.quad(
          markings.vert(a.x + a.nx * o0, a.h + MARK_LIFT, a.z + a.nz * o0, color),
          markings.vert(b.x + b.nx * o0, b.h + MARK_LIFT, b.z + b.nz * o0, color),
          markings.vert(b.x + b.nx * o1, b.h + MARK_LIFT, b.z + b.nz * o1, color),
          markings.vert(a.x + a.nx * o1, a.h + MARK_LIFT, a.z + a.nz * o1, color),
        );
      }
    };
    if (!road.bridge && road.rank >= 2) {
      // Double yellow down the middle of two-way streets.
      if (!road.oneway && road.width >= 6.5) {
        paint(-0.22, -0.1, YELLOW);
        paint(0.1, 0.22, YELLOW);
      }
      // Dashed white lane lines (Seattle: 10 ft dash, 30 ft gap).
      const lanes = parseInt(road.way.tags.lanes ?? '', 10);
      const dash = { on: 3, period: 12 };
      if (Number.isFinite(lanes)) {
        if (road.oneway && lanes >= 2) {
          const travel = Math.min(road.width - 1, lanes * 3.3);
          for (let k = 1; k < lanes; k++) {
            const o = -travel / 2 + (k * travel) / lanes;
            paint(o - 0.07, o + 0.07, WHITE, dash);
          }
        } else if (!road.oneway && lanes >= 4) {
          const per = Math.floor(lanes / 2);
          const travel = Math.min(road.width - 1, lanes * 3.3) / 2;
          for (const side of [1, -1]) {
            for (let k = 1; k < per; k++) {
              const o = side * ((k * travel) / per);
              paint(o - 0.07, o + 0.07, WHITE, dash);
            }
          }
        }
      }
      // Green bike lanes with a white edge line, inside the parking lane.
      for (const [on, side] of [[road.bike.right, 1], [road.bike.left, -1]] as const) {
        if (!on || road.width < 8) continue;
        const outer = half - 0.4;
        const inner = outer - 1.7;
        paint(side * inner, side * outer, BIKE_GREEN);
        paint(side * (inner - 0.16), side * inner, WHITE);
      }
    }

    // Ladder crosswalk wherever the street enters a junction.
    if (road.rank >= 1) {
      for (let i = 1; i < st.length; i++) {
        const prev = st[i - 1];
        const s = st[i];
        const enters = prev.kerb > 0.5 && s.kerb <= 0.5;
        const leaves = prev.kerb <= 0.5 && s.kerb > 0.5;
        if (!enters && !leaves) continue;
        const base = enters ? prev : s;
        const dir = enters ? 1 : -1;
        for (let k = 0; k < CROSSWALK_BARS; k++) {
          const along = (k - (CROSSWALK_BARS - 1) / 2) * (CROSSWALK_BAR + CROSSWALK_GAP) * dir;
          const y = base.h + MARK_LIFT;
          const cx = base.x + base.dx * along;
          const cz = base.z + base.dz * along;
          const hw = base.h * 0 + (road.width / 2) * 1.02;
          const w = CROSSWALK_BAR / 2;
          markings.quad(
            markings.vert(cx + base.nx * hw - base.dx * w, y, cz + base.nz * hw - base.dz * w, WHITE),
            markings.vert(cx + base.nx * hw + base.dx * w, y, cz + base.nz * hw + base.dz * w, WHITE),
            markings.vert(cx - base.nx * hw + base.dx * w, y, cz - base.nz * hw + base.dz * w, WHITE),
            markings.vert(cx - base.nx * hw - base.dx * w, y, cz - base.nz * hw - base.dz * w, WHITE),
          );
        }
      }
    }
  }

  // Bridge decks are their own surface with fascias so you can drive over them.
  for (const road of roads) {
    if (!road.bridge) continue;
    const half = road.width / 2;
    const st = stations(road, index);
    const top: number[][] = [];
    const sides: number[][] = [];
    for (const s of st) {
      const y = s.h;
      const topL = surface.vert(s.x + s.nx * half, y, s.z + s.nz * half, ASPHALT_COLOR);
      const topR = surface.vert(s.x - s.nx * half, y, s.z - s.nz * half, ASPHALT_COLOR);
      top.push([topL, topR]);
      sides.push([
        surface.vert(s.x + s.nx * half, y, s.z + s.nz * half, SIDEWALK_COLOR),
        surface.vert(s.x - s.nx * half, y, s.z - s.nz * half, SIDEWALK_COLOR),
        surface.vert(s.x + s.nx * half, y - 1.3, s.z + s.nz * half, SIDEWALK_COLOR),
        surface.vert(s.x - s.nx * half, y - 1.3, s.z - s.nz * half, SIDEWALK_COLOR),
      ]);
    }
    for (let i = 1; i < st.length; i++) {
      surface.quad(top[i - 1][0], top[i][0], top[i][1], top[i - 1][1]);
      const [a0, b0, c0, d0] = sides[i - 1];
      const [a1, b1, c1, d1] = sides[i];
      surface.quad(a0, a1, c1, c0);
      surface.quad(b0, d0, d1, b1);
      surface.quad(c0, c1, d1, d0);
    }
  }
}

// ---------- trolley wires ----------
export interface WirePole { x: number; y: number; z: number; r: number }

const WIRE_HEIGHT = 6.2;
const SPAN_EVERY = 34;

/**
 * Overhead trolleybus wires: a pair of contact wires above each direction of travel,
 * held by span wires strung between poles on either sidewalk.
 */
export function buildTrolleyWires(roads: Road[]): { segs: number[]; poles: WirePole[] } {
  const segs: number[] = [];
  const poles: WirePole[] = [];
  for (const road of roads) {
    if (!road.trolley) continue;
    const half = road.width / 2;
    const lane = road.oneway ? [0] : [-half * 0.42, half * 0.42];
    const offsets = lane.flatMap((o) => [o - 0.3, o + 0.3]);
    let along = 0;
    for (let i = 1; i < road.pts.length; i++) {
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      const len = Math.hypot(bx - ax, bz - az) || 1;
      const nx = -(bz - az) / len;
      const nz = (bx - ax) / len;
      const ya = road.heights[i - 1] + WIRE_HEIGHT;
      const yb = road.heights[i] + WIRE_HEIGHT;
      for (const o of offsets) segs.push(ax + nx * o, ya, az + nz * o, bx + nx * o, yb, bz + nz * o);
      along += len;
      if (along < SPAN_EVERY || road.bridge) continue;
      along = 0;
      const reach = half + road.sidewalk * 0.45;
      const top = road.heights[i] + WIRE_HEIGHT + 0.7;
      segs.push(bx + nx * reach, top, bz + nz * reach, bx - nx * reach, top, bz - nz * reach);
      for (const s of [1, -1]) poles.push({ x: bx + nx * reach * s, y: road.heights[i], z: bz + nz * reach * s, r: 0 });
    }
  }
  return { segs, poles };
}

// ---------- street signs ----------
const ABBREV: [RegExp, string][] = [
  [/\bNorth\b/g, 'N'], [/\bSouth\b/g, 'S'], [/\bEast\b/g, 'E'], [/\bWest\b/g, 'W'],
  [/\bStreet\b/g, 'St'], [/\bAvenue\b/g, 'Ave'], [/\bPlace\b/g, 'Pl'], [/\bBoulevard\b/g, 'Blvd'],
  [/\bDrive\b/g, 'Dr'], [/\bCourt\b/g, 'Ct'], [/\bLane\b/g, 'Ln'], [/\bTerrace\b/g, 'Ter'],
];
export const signText = (name: string) => ABBREV.reduce((s, [re, sub]) => s.replace(re, sub), name);

export interface SignData { x: number; y: number; z: number; blades: { text: string; yaw: number }[] }

export function placeSigns(roads: Road[], nodes: Map<number, [number, number]>, terrain: Float32Array): SignData[] {
  const byNode = new Map<number, { road: Road; at: number }[]>();
  for (const road of roads) {
    if (!road.name || road.bridge || road.rank < 1) continue;
    road.way.nodes.forEach((id, at) => {
      const list = byNode.get(id);
      if (list) list.push({ road, at });
      else byNode.set(id, [{ road, at }]);
    });
  }
  const signs: SignData[] = [];
  const placed: { x: number; z: number; key: string }[] = [];
  for (const [id, uses] of byNode) {
    const byName = new Map<string, { road: Road; at: number }>();
    for (const u of uses) {
      const prev = byName.get(u.road.name);
      if (!prev || u.road.rank > prev.road.rank) byName.set(u.road.name, u);
    }
    if (byName.size < 2) continue;
    const streets = [...byName.values()].sort((a, b) => b.road.rank - a.road.rank).slice(0, 2);
    const key = streets.map((s) => s.road.name).sort().join('|');
    const [nx, nz] = nodes.get(id)!;
    // Divided streets meet at several nodes; one sign per corner cluster is enough.
    if (placed.some((p) => p.key === key && Math.hypot(p.x - nx, p.z - nz) < 40)) continue;

    const dirs = streets.map(({ road, at }) => {
      const ids = road.way.nodes;
      const a = nodes.get(ids[Math.max(0, at - 1)])!;
      const b = nodes.get(ids[Math.min(ids.length - 1, at + 1)])!;
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      return [(b[0] - a[0]) / len, (b[1] - a[1]) / len] as const;
    });
    // Corner post: step off each centerline by the other street's half width plus a sidewalk.
    const x = nx + dirs[0][0] * (streets[1].road.width / 2 + 2) + dirs[1][0] * (streets[0].road.width / 2 + 2);
    const z = nz + dirs[0][1] * (streets[1].road.width / 2 + 2) + dirs[1][1] * (streets[0].road.width / 2 + 2);
    signs.push({
      x, y: sampleGrid(terrain, x, z), z,
      blades: streets.map((s, i) => ({ text: signText(s.road.name), yaw: Math.atan2(dirs[i][0], dirs[i][1]) })),
    });
    placed.push({ x: nx, z: nz, key });
  }
  return signs;
}

/** Park polygons, used to scatter trees and paint the ground. */
export function parkRings(ways: OsmWay[], relations: { id: number; members: { type: string; ref: number; role: string }[]; tags: Tags }[], byId: Map<number, OsmWay>, nodes: Map<number, [number, number]>): Ring[] {
  const rings: Ring[] = [];
  const isPark = (t: Tags) =>
    /^(park|garden|playground|pitch|common)$/.test(t.leisure ?? '') ||
    /^(grass|recreation_ground|cemetery|forest|meadow|village_green)$/.test(t.landuse ?? '') ||
    /^(wood|scrub)$/.test(t.natural ?? '');
  for (const w of ways) {
    if (!isPark(w.tags)) continue;
    const r = wayRing(w, nodes);
    if (r) rings.push(r);
  }
  for (const rel of relations) {
    if (!isPark(rel.tags)) continue;
    rings.push(...relationRingsLocal(rel, byId, nodes));
  }
  return rings;
}

// Local copy to avoid a circular import dance with mapdata's relationRings typing.
function relationRingsLocal(rel: { id: number; members: { type: string; ref: number; role: string }[]; tags: Tags }, byId: Map<number, OsmWay>, nodes: Map<number, [number, number]>): Ring[] {
  const segments = rel.members
    .filter((m) => m.type === 'way' && (m.role === 'outer' || m.role === ''))
    .map((m) => byId.get(m.ref)?.nodes.slice())
    .filter((n): n is number[] => !!n && n.length > 1);
  const rings: Ring[] = [];
  while (segments.length) {
    let ring = segments.shift()!;
    let grew = true;
    while (ring[0] !== ring[ring.length - 1] && grew) {
      grew = false;
      for (let i = 0; i < segments.length; i++) {
        const s = segments[i];
        const end = ring[ring.length - 1];
        if (s[0] === end) ring = ring.concat(s.slice(1));
        else if (s[s.length - 1] === end) ring = ring.concat(s.slice(0, -1).reverse());
        else continue;
        segments.splice(i, 1);
        grew = true;
        break;
      }
    }
    if (ring[0] !== ring[ring.length - 1]) continue;
    const pts = ring.slice(0, -1).map((id) => nodes.get(id)).filter((p): p is [number, number] => !!p);
    if (pts.length >= 3) rings.push(pts);
  }
  return rings;
}

export { pointInRing, ringBounds };
