// Road-surface audit: every lane of every drivable road, sampled against the collision geometry the
// game builds (tile heightfields and meshes, the region's meshes and blocks) and driven by a
// pitch-plane model of the taxi's suspension at the road's design speed. Finds what drives used to:
// steps, launches off crests, dips that bottom out or strike the body, solid things in a lane and
// holes in the surface. Needs a built map (map.json, tables.bin, region.bin, tiles/, plain or .gz).
//
//   pnpm roads:check [--map public/map] [--json out.json] [--near x,z,r] [--top 25]
//                    [--baseline scripts/check/roads.baseline.json] [--write-baseline] [--trace x,z,r]
//
// With --baseline it exits 1 when any kind/severity count is above the baseline's, printing the
// findings that are not in it (scripts/check/baseline.ts). --write-baseline rewrites the baseline.
// --trace prints the sampled surface heights of every track within r m of (x, z).
import RAPIER from '@dimforge/rapier3d-compat';
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import * as THREE from 'three';
import { countFindings, gate, printCounts, SEVERITIES, type Severity } from './baseline.ts';
import { collisionWorld, openMap, type ShippedMap } from './loadmap.ts';

// src/car.ts pulls in src/perf.ts, which reads matchMedia at load: stub it before the import runs.
Object.assign(globalThis, { matchMedia: () => ({ matches: false }) });
const car = await import('../../src/car.ts');

// ---- What a defect is ---------------------------------------------------------------------------
/** Sample spacing along every wheel track (m). */
const STEP = 0.5;
/** Wheel tracks sit this far either side of the lane centre (src/car.ts wheel mounts, ±0.82 m). */
const WHEEL_X = 0.82;
/** Wheel mounts sit this far below the body's origin (src/car.ts). */
const MOUNT_Y = -0.15;
const AXLE = car.WHEELBASE / 2;
/**
 * A height jump within one or two samples that the neighbouring samples do not share (m). The
 * wheel is a ray, so a step reaches the body undamped: the damper alone kicks that corner up by
 * DAMPER·h / (MASS/4) ≈ 10.7·h m/s, so 5 cm is a felt jolt and 25 cm throws the corner off the road.
 */
const STEP_LIMITS = [0.05, 0.12, 0.25];
/** Seconds with all four wheels off the road at design speed: a hop, a jump, a flight. */
const AIR_LIMITS = [0.1, 0.3, 0.8];
/**
 * Dips: the suspension compressed into its bump stop (BUMP_STOP of the rest travel) is a minor one,
 * this much compression (m) a major one, and the body box striking the road a severe one.
 */
const DIP_MAJOR = 0.45;
/** Lane boxes are this far above the road (m): the taxi's body clears about 0.29 m at rest. */
const BOX_CLEARANCE = 0.3;
/** How far an obstruction reaches into the car's footprint (m): brushing, in the lane, square in it. */
const INTRUDE_LIMITS = [0, 0.2, 0.6];
/** Gaps in the surface (m along the track): a seam the wheel skips, a hole, a pit. */
const HOLE_LIMITS = [0.5, 1, 3];
/** Design speed (m/s) per OSM highway class; anything else runs at the street speed. */
const DESIGN_SPEED: Record<string, number> = {
  motorway: 30, trunk: 30, motorway_link: 22, trunk_link: 22,
  primary: 20, secondary: 20, primary_link: 17, secondary_link: 17, tertiary: 17,
};
const STREET_SPEED = 13;
/** Findings of one kind this close together (m) are one defect. */
const MERGE = 8;
/** Each road is followed this far (m) onto the roads that continue it, so joints are seen whole. */
const EXTEND = 40;
/** Freeway lanes, as Traffic lays them (src/traffic.ts). */
const FREEWAY_LANE = 3.6;
const FREEWAY_MAX_LANES = 5;
/** Rays start this far above the expected surface and reach this far below it (m). */
const RAY_UP = 1.0;
const RAY_DOWN = 2.0;

type Kind = 'step' | 'launch' | 'dip' | 'obstruction' | 'hole';
const KINDS: Kind[] = ['step', 'launch', 'dip', 'obstruction', 'hole'];

interface Finding {
  kind: Kind;
  severity: Severity;
  /** Kind-specific measure: step height (m, + up in travel), air time (s), compression or strike depth (m), obstacle height (m), gap length (m). */
  value: number;
  detail: string;
  road: string;
  road_index: number;
  kind_of_road: string;
  lane: string;
  speed: number;
  x: number;
  y: number;
  z: number;
  /** Tracks/lanes that hit the same defect. */
  hits: number;
}

interface Road {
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

const severityOf = (v: number, limits: readonly number[]): Severity | null =>
  v >= limits[2] ? 'severe' : v >= limits[1] ? 'major' : v >= limits[0] ? 'minor' : null;


/** The drivable roads (what the route graph takes: rank 1+, not pedestrian), with their height hints. */
function loadRoads(map: ShippedMap): Road[] {
  const t = map.tables();
  const s = t.streets;
  const g = t.graph;
  // Graph nodes sit on road points at the build's surface height; a stacked deck shares a plan point.
  const nodes = new Map<number, number[]>();
  const key = (x: number, z: number) => Math.round(x * 10) * 1e6 + Math.round(z * 10);
  for (let n = 0; n < g.count; n++) {
    const k = key(g.pos[n * 3], g.pos[n * 3 + 2]);
    const list = nodes.get(k);
    if (list) list.push(g.pos[n * 3 + 1]);
    else nodes.set(k, [g.pos[n * 3 + 1]]);
  }
  const roads: Road[] = [];
  for (let r = 0; r < s.count; r++) {
    const kind = s.kinds[s.kind[r]];
    if (s.rank[r] < 1 || kind === 'pedestrian') continue;
    const pts = s.pts.slice(s.start[r] * 2, s.start[r + 1] * 2);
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
    roads.push({
      index: r,
      name: s.name[r] >= 0 ? s.names[s.name[r]] : '',
      kind,
      width: s.width[r],
      oneway: s.oneway[r] === 1,
      freeway: t.traffic.freeway[r] === 1,
      pts,
      hint,
    });
  }
  return roads;
}

// ---- Geometry -----------------------------------------------------------------------------------
/** A road extended onto the roads that continue it at each end: points, hints, and where the road itself starts and ends (m along). */
interface Path {
  x: Float64Array;
  z: Float64Array;
  h: Float64Array;
  s: Float64Array;
  s0: number;
  s1: number;
}

const endKey = (x: number, z: number) => `${x},${z}`;

function continuations(roads: Road[]) {
  const ends = new Map<string, { road: Road; atStart: boolean }[]>();
  for (const road of roads) {
    const n = road.pts.length / 2;
    for (const atStart of [true, false]) {
      const i = atStart ? 0 : n - 1;
      const k = endKey(road.pts[i * 2], road.pts[i * 2 + 1]);
      const list = ends.get(k);
      if (list) list.push({ road, atStart });
      else ends.set(k, [{ road, atStart }]);
    }
  }
  return ends;
}

/** Points (x, z, hint) leading away from a road's end along its best-aligned continuation, about EXTEND m. */
function extension(road: Road, atStart: boolean, ends: ReturnType<typeof continuations>): [number, number, number][] {
  const out: [number, number, number][] = [];
  let cur = road;
  let fromStart = atStart;
  let length = 0;
  const seen = new Set<Road>([road]);
  while (length < EXTEND) {
    const n = cur.pts.length / 2;
    const i = fromStart ? 0 : n - 1;
    const j = fromStart ? 1 : n - 2;
    const ex = cur.pts[i * 2], ez = cur.pts[i * 2 + 1];
    // Heading leaving the road through this end.
    let hx = ex - cur.pts[j * 2], hz = ez - cur.pts[j * 2 + 1];
    const hl = Math.hypot(hx, hz) || 1;
    hx /= hl;
    hz /= hl;
    let best: { road: Road; atStart: boolean } | null = null;
    let bestCos = Math.cos((35 * Math.PI) / 180);
    for (const e of ends.get(endKey(ex, ez)) ?? []) {
      if (seen.has(e.road)) continue;
      const m = e.road.pts.length / 2;
      const a = e.atStart ? 0 : m - 1;
      const b = e.atStart ? 1 : m - 2;
      const dx = e.road.pts[b * 2] - e.road.pts[a * 2], dz = e.road.pts[b * 2 + 1] - e.road.pts[a * 2 + 1];
      const cos = (dx * hx + dz * hz) / (Math.hypot(dx, dz) || 1);
      if (cos > bestCos) {
        bestCos = cos;
        best = e;
      }
    }
    if (!best) break;
    seen.add(best.road);
    const m = best.road.pts.length / 2;
    let px = ex, pz = ez;
    for (let k = 1; k < m && length < EXTEND; k++) {
      const idx = best.atStart ? k : m - 1 - k;
      const x = best.road.pts[idx * 2], z = best.road.pts[idx * 2 + 1];
      length += Math.hypot(x - px, z - pz);
      out.push([x, z, best.road.hint[idx]]);
      px = x;
      pz = z;
    }
    cur = best.road;
    fromStart = !best.atStart;
  }
  return out;
}

function pathOf(road: Road, ends: ReturnType<typeof continuations>): Path {
  const before = extension(road, true, ends).reverse();
  const after = extension(road, false, ends);
  const n = road.pts.length / 2;
  const all: [number, number, number][] = [...before];
  for (let i = 0; i < n; i++) all.push([road.pts[i * 2], road.pts[i * 2 + 1], road.hint[i]]);
  all.push(...after);
  const m = all.length;
  const x = new Float64Array(m), z = new Float64Array(m), h = new Float64Array(m), s = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    [x[i], z[i], h[i]] = all[i];
    if (i) s[i] = s[i - 1] + Math.hypot(x[i] - x[i - 1], z[i] - z[i - 1]);
  }
  // Hints between known points follow the arc length; past the last known one they hold.
  let last = -1;
  for (let i = 0; i < m; i++) {
    if (Number.isNaN(h[i])) continue;
    if (last >= 0) for (let k = last + 1; k < i; k++) h[k] = h[last] + ((h[i] - h[last]) * (s[k] - s[last])) / (s[i] - s[last] || 1);
    else for (let k = 0; k < i; k++) h[k] = h[i];
    last = i;
  }
  if (last >= 0) for (let k = last + 1; k < m; k++) h[k] = h[last];
  return { x, z, h, s, s0: s[before.length], s1: s[before.length + n - 1] };
}

/** The path resampled every STEP m: centre, unit tangent, height hint. */
function resample(p: Path) {
  const total = p.s[p.s.length - 1];
  const count = Math.floor(total / STEP) + 1;
  const cx = new Float64Array(count), cz = new Float64Array(count), hint = new Float64Array(count);
  const tx = new Float64Array(count), tz = new Float64Array(count), along = new Float64Array(count);
  const at = (d: number, out: Float64Array, k: number, field: 'x' | 'z' | 'h') => {
    // Binary search the segment holding arc length d.
    let lo = 0, hi = p.s.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (p.s[mid] <= d) lo = mid;
      else hi = mid;
    }
    const f = p.s[hi] > p.s[lo] ? Math.min(1, Math.max(0, (d - p.s[lo]) / (p.s[hi] - p.s[lo]))) : 0;
    out[k] = p[field][lo] + (p[field][hi] - p[field][lo]) * f;
  };
  const ax = new Float64Array(1), az = new Float64Array(1), bx = new Float64Array(1), bz = new Float64Array(1);
  for (let k = 0; k < count; k++) {
    const d = k * STEP;
    along[k] = d;
    at(d, cx, k, 'x');
    at(d, cz, k, 'z');
    at(d, hint, k, 'h');
    // Tangent over ±1.5 m: offset tracks round a corner instead of jumping across its vertex.
    at(Math.max(0, d - 1.5), ax, 0, 'x');
    at(Math.max(0, d - 1.5), az, 0, 'z');
    at(Math.min(total, d + 1.5), bx, 0, 'x');
    at(Math.min(total, d + 1.5), bz, 0, 'z');
    const l = Math.hypot(bx[0] - ax[0], bz[0] - az[0]) || 1;
    tx[k] = (bx[0] - ax[0]) / l;
    tz[k] = (bz[0] - az[0]) / l;
  }
  return { count, cx, cz, tx, tz, hint, along };
}
type Samples = ReturnType<typeof resample>;

/** Lanes as Traffic drives them; `lat` is metres right of the point order, `dir` the travel direction. */
function lanesOf(road: Road): { dir: 1 | -1; lat: number; label: string }[] {
  const lanes: { dir: 1 | -1; lat: number; label: string }[] = [];
  if (road.freeway) {
    const all = Math.min(FREEWAY_MAX_LANES, Math.max(1, Math.floor(road.width / FREEWAY_LANE)));
    if (road.oneway) {
      for (let k = 0; k < all; k++) lanes.push({ dir: 1, lat: ((all - 1) / 2 - k) * FREEWAY_LANE, label: `lane ${k + 1}` });
    } else {
      const per = Math.max(1, Math.floor(all / 2));
      for (let k = 0; k < per; k++) {
        const lat = (k + 0.5) * (road.width / 2 / per);
        lanes.push({ dir: 1, lat, label: `fwd lane ${k + 1}` }, { dir: -1, lat: -lat, label: `rev lane ${k + 1}` });
      }
    }
  } else {
    const lat = Math.min(Math.max(road.width * 0.22, 1.25), 6);
    if (road.oneway) lanes.push({ dir: 1, lat, label: 'right lane' }, { dir: 1, lat: -lat, label: 'left lane' });
    else lanes.push({ dir: 1, lat, label: 'fwd lane' }, { dir: -1, lat: -lat, label: 'rev lane' });
  }
  // The route line itself: fares are drawn on it and the drive harnesses followed it.
  lanes.push({ dir: 1, lat: 0, label: 'centre fwd' });
  if (!road.oneway) lanes.push({ dir: -1, lat: 0, label: 'centre rev' });
  return lanes;
}

// ---- Surface sampling ---------------------------------------------------------------------------
class Prober {
  readonly ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0.006, y: -1, z: 0.006 });
  rays = 0;
  constructor(readonly world: RAPIER.World) {}

  /** First surface at (x, z) going down from `top`, within `reach`; NaN if none. */
  down(x: number, z: number, top: number, reach: number): number {
    this.rays++;
    this.ray.origin = { x, y: top, z };
    const hit = this.world.castRay(this.ray, reach, true);
    return hit ? top - hit.timeOfImpact : NaN;
  }

  /** A wheel track `lat` m right of the samples: surface heights (NaN where none), positions, and distance along it. */
  track(sm: Samples, lat: number) {
    const n = sm.count;
    const y = new Float64Array(n), x = new Float64Array(n), z = new Float64Array(n), u = new Float64Array(n);
    let misses = 0;
    for (let k = 0; k < n; k++) {
      // Right of travel along +t is (-tz, tx).
      x[k] = sm.cx[k] - sm.tz[k] * lat;
      z[k] = sm.cz[k] + sm.tx[k] * lat;
      if (k) u[k] = u[k - 1] + Math.hypot(x[k] - x[k - 1], z[k] - z[k - 1]);
      let expect = sm.hint[k];
      if (k >= 2 && misses === 0 && !Number.isNaN(y[k - 1]) && !Number.isNaN(y[k - 2])) {
        expect = y[k - 1] + Math.max(-0.25, Math.min(0.25, y[k - 1] - y[k - 2]));
      } else if (k >= 1 && misses < 4 && !Number.isNaN(y[k - 1 - misses])) {
        expect = y[k - 1 - misses];
      }
      if (Number.isNaN(expect)) {
        y[k] = NaN;
        continue;
      }
      y[k] = this.down(x[k], z[k], expect + RAY_UP, RAY_UP + RAY_DOWN);
      misses = Number.isNaN(y[k]) ? misses + 1 : 0;
    }
    return { y, x, z, u };
  }
}
type Track = ReturnType<Prober['track']>;

// ---- Analyses -----------------------------------------------------------------------------------
interface Raw {
  kind: Kind;
  value: number;
  detail: string;
  k: number;
  track: Track;
}

/** Height jumps within one or two samples that neither neighbour shares. */
function steps(t: Track, k0: number, k1: number, out: Raw[]) {
  const y = t.y;
  const d = (a: number, b: number) => y[b] - y[a];
  let k = Math.max(k0, 2);
  while (k < Math.min(k1, y.length - 4)) {
    let best = 0;
    for (const span of [1, 2]) {
      const here = d(k, k + span);
      const prev = d(k - span, k);
      const next = d(k + span, k + 2 * span);
      if ([here, prev, next].some(Number.isNaN)) continue;
      const jump = Math.abs(here - prev) < Math.abs(here - next) ? here - prev : here - next;
      // The jump must stand out from both neighbours, with the same sign against each.
      if (Math.sign(here - prev) !== Math.sign(here - next)) continue;
      if (Math.abs(jump) > Math.abs(best)) best = jump;
    }
    if (Math.abs(best) >= STEP_LIMITS[0]) {
      out.push({ kind: 'step', value: best, detail: `${best > 0 ? 'up' : 'down'} ${Math.abs(best).toFixed(2)} m (in point order)`, k, track: t });
      k += 4;
    } else k++;
  }
}

/** Gaps in the surface between two sampled stretches. */
function holes(t: Track, k0: number, k1: number, out: Raw[]) {
  const y = t.y;
  let k = k0;
  while (k < k1) {
    if (!Number.isNaN(y[k]) || k === 0 || Number.isNaN(y[k - 1])) {
      k++;
      continue;
    }
    let e = k;
    while (e < y.length && Number.isNaN(y[e])) e++;
    if (e < y.length) {
      const gap = t.u[e] - t.u[k - 1] - STEP;
      out.push({ kind: 'hole', value: gap + STEP, detail: `no surface for ${(gap + STEP).toFixed(1)} m within ${RAY_UP} m above / ${RAY_DOWN} m below`, k, track: t });
    }
    k = e;
  }
}

/**
 * The taxi down one wheel track at constant speed: a body with pitch on two axles of two springs
 * each (src/car.ts: spring, damper, bump stop, ray wheels, air gravity and the launch kick). Reports
 * airs, bump-stop hits and body strikes; `dir` -1 runs the track backwards.
 */
function drive(t: Track, dir: 1 | -1, v: number, k0: number, k1: number, out: Raw[]) {
  const n = t.y.length;
  if (n < 12) return;
  const U = t.u[n - 1];
  // Ground under arc position a in travel direction: linear between samples, NaN in gaps.
  const ground = (a: number) => {
    const p = dir === 1 ? a : U - a;
    if (p < 0 || p > U) return NaN;
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (t.u[mid] <= p) lo = mid;
      else hi = mid;
    }
    const f = t.u[hi] > t.u[lo] ? (p - t.u[lo]) / (t.u[hi] - t.u[lo]) : 0;
    return t.y[lo] + (t.y[hi] - t.y[lo]) * f;
  };
  const kAt = (a: number) => {
    const p = dir === 1 ? a : U - a;
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (t.u[mid] <= p) lo = mid;
      else hi = mid;
    }
    return lo;
  };
  const inRange = (k: number) => k >= k0 && k <= k1;
  const dt = 1 / 60;
  const M = car.MASS;
  const inertia = (M / 3) * (car.HALF.y ** 2 + car.HALF.z ** 2);
  const K = car.SPRING * 2; // two wheels per axle
  const D = car.DAMPER * 2;
  const L = car.RAY_LENGTH;
  const stopAt = car.BUMP_STOP * car.SUSPENSION_REST;
  const cStatic = (M * car.GRAVITY) / (4 * car.SPRING);
  // Start where the first stretch of road is whole under the car.
  let a = 3;
  while (a < U - 3 && [ground(a - 3), ground(a), ground(a + 3)].some(Number.isNaN)) a += STEP;
  if (a >= U - 6) return;
  const slope0 = (ground(a + 1) - ground(a - 1)) / 2;
  let theta = Math.atan(slope0);
  let y = ground(a) - MOUNT_Y + L - cStatic;
  let vy = v * slope0;
  let omega = 0;
  const prevC = [cStatic, cStatic];
  let air = 0;
  let airStart = -1;
  let lastLanding = -Infinity;
  let worstC = 0, worstCAt = -1;
  let strike = 0, strikeAt = -1;
  let time = 0;
  /** Vertical speed (m/s) the road was giving the car at the last grounded step. */
  let rampLast = 0;
  const flush = () => {
    if (worstCAt >= 0 && time - lastLanding > 1) {
      const k = kAt(worstCAt);
      if (inRange(k)) out.push({ kind: 'dip', value: worstC, detail: `suspension ${worstC.toFixed(2)} m into ${car.SUSPENSION_REST} m (bump stop at ${stopAt.toFixed(2)})`, k, track: t });
    }
    worstC = 0;
    worstCAt = -1;
  };
  for (; a < U - 3; a += v * dt, time += dt) {
    const cos = Math.cos(theta), sin = Math.sin(theta);
    let force = 0, torque = 0, grounded = 0, rampSum = 0;
    for (let w = 0; w < 2; w++) {
      const arm = w === 0 ? AXLE : -AXLE;
      const wx = a + arm * cos - MOUNT_Y * sin;
      const my = y + MOUNT_Y * cos + arm * sin;
      const g = ground(wx);
      let c = Number.isNaN(g) ? 0 : L - (my - g);
      // A ray that starts under the surface misses in the game, but the body box lands on it: full travel.
      if (c <= 0) c = 0;
      else if (c > L) c = L;
      if (c > 0) {
        grounded++;
        rampSum += (ground(wx + 0.5) - ground(wx - 0.5)) * v;
        if (c > stopAt && c > worstC) {
          worstC = c;
          worstCAt = wx;
        }
        const stop = Math.max(0, c - stopAt) * K * car.BUMP_STOP_RATE;
        const f = Math.max(0, K * c + stop + (D * (c - prevC[w])) / dt);
        force += f;
        torque += f * arm * cos;
      }
      prevC[w] = c;
    }
    if (grounded === 0) {
      if (air === 0) {
        airStart = a;
        // src/car.ts launch(): keep LAUNCH_KEEP of the climb the road was giving.
        if (rampLast > 0.5 && vy < rampLast * car.LAUNCH_KEEP) vy = rampLast * car.LAUNCH_KEEP;
      }
      air += dt;
    } else {
      if (air > 0) {
        const k = kAt(airStart);
        if (air >= AIR_LIMITS[0] && inRange(k)) out.push({ kind: 'launch', value: air, detail: `${air.toFixed(2)} s airborne at ${v} m/s, lands ${(a - airStart).toFixed(0)} m on`, k, track: t });
        if (air >= AIR_LIMITS[0]) lastLanding = time;
      }
      air = 0;
      rampLast = rampSum / grounded;
    }
    const gravity = car.GRAVITY * (air > 0 ? 1 + (car.AIR_GRAVITY - 1) * smoothstep(air, 0, 0.15) : 1);
    vy += (force / M - gravity) * dt;
    if (grounded) omega += (torque / inertia) * dt;
    else omega = (Math.max(-0.42, Math.min(0.42, Math.atan2(vy, v))) - theta) * car.AIR_NOSE_FOLLOW;
    y += vy * dt;
    theta += omega * dt;
    // Body box bottom against the road, every half metre along it.
    let clear = Infinity, clearAt = a;
    const c2 = Math.cos(theta), s2 = Math.sin(theta);
    for (let zl = -car.HALF.z; zl <= car.HALF.z + 1e-6; zl += car.HALF.z / 4) {
      const bx = a + zl * c2 + car.HALF.y * s2;
      const by = y + zl * s2 - car.HALF.y * c2;
      const g = ground(bx);
      if (!Number.isNaN(g) && by - g < clear) {
        clear = by - g;
        clearAt = bx;
      }
    }
    if (clear < 0 && -clear > strike) {
      strike = -clear;
      strikeAt = clearAt;
    } else if (clear >= 0 && strikeAt >= 0) {
      const k = kAt(strikeAt);
      if (inRange(k)) out.push({ kind: 'dip', value: strike, detail: `body strikes the road by ${strike.toFixed(2)} m at ${v} m/s`, k, track: t });
      strike = 0;
      strikeAt = -1;
      worstCAt = -1; // the strike is the finding
    }
    if (grounded && worstCAt >= 0 && a - worstCAt > 6) flush();
  }
  flush();
}

const smoothstep = (x: number, e0: number, e1: number) => {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/**
 * The car's box down one lane every metre, BOX_CLEARANCE above the road plane its four wheels
 * stand on; where it meets a collider, a grid of rays over its footprint measures what stands up
 * in it and how far in from the box's sides.
 */
function obstructions(
  world: RAPIER.World,
  prober: Prober,
  labels: Map<number, string>,
  sm: Samples,
  lane: { dir: 1 | -1; lat: number },
  left: Track,
  right: Track,
  k0: number,
  k1: number,
  out: Raw[],
  centre: Track,
) {
  const shape = new RAPIER.Cuboid(car.HALF.x, car.HALF.y, car.HALF.z);
  const q = new THREE.Quaternion();
  const e = new THREE.Euler();
  const off = new THREE.Vector3();
  const reach = Math.round(AXLE / STEP);
  let k = Math.max(k0, reach);
  while (k < Math.min(k1, sm.count - reach)) {
    const yl = left.y, yr = right.y;
    const b = k - reach, f = k + reach;
    const hs = [yl[k], yr[k], yl[b], yr[b], yl[f], yr[f]];
    if (hs.some(Number.isNaN)) {
      k += 2;
      continue;
    }
    const road = (yl[k] + yr[k]) / 2;
    const ahead = ((yl[f] + yr[f]) / 2 - (yl[b] + yr[b]) / 2) / (2 * reach * STEP);
    const pitch = Math.atan(ahead) * lane.dir;
    // Lane-left is the track at lat - dir·WHEEL_X.
    const roll = Math.atan((yl[k] - yr[k]) / (2 * WHEEL_X));
    const heading = Math.atan2(sm.tx[k] * lane.dir, sm.tz[k] * lane.dir);
    e.set(-pitch, heading, roll, 'YXZ');
    q.setFromEuler(e);
    const cx = centre.x[k], cz = centre.z[k];
    off.set(0, BOX_CLEARANCE + car.HALF.y, 0).applyQuaternion(q);
    const pos = { x: cx + off.x, y: road + off.y, z: cz + off.z };
    const hit = world.intersectionWithShape(pos, q, shape);
    if (!hit) {
      k += 2;
      continue;
    }
    // Rays down from the box top on a 9 x 17 grid; heights against the wheels' road plane.
    let tallest = 0, inward = -1, what = labels.get(hit.handle) ?? '?';
    const p = new THREE.Vector3();
    for (let i = 0; i <= 8; i++) {
      const xl = -car.HALF.x + (i * 2 * car.HALF.x) / 8;
      for (let j = 0; j <= 16; j++) {
        const zl = -car.HALF.z + (j * 2 * car.HALF.z) / 16;
        p.set(xl, BOX_CLEARANCE + 2 * car.HALF.y, zl).applyQuaternion(q);
        const plane = road + Math.tan(pitch) * zl - Math.tan(roll) * -xl;
        prober.rays++;
        prober.ray.origin = { x: cx + p.x, y: road + p.y, z: cz + p.z };
        const h = world.castRay(prober.ray, 2 * car.HALF.y + BOX_CLEARANCE + 0.5, true);
        if (!h) continue;
        const rise = road + p.y - h.timeOfImpact - plane;
        if (rise < BOX_CLEARANCE) continue;
        const inside = car.HALF.x - Math.abs(xl);
        if (inside > inward) inward = inside;
        if (rise > tallest) {
          tallest = rise;
          what = labels.get(h.collider.handle) ?? '?';
        }
      }
    }
    if (inward >= 0) {
      out.push({ kind: 'obstruction', value: tallest, detail: `${tallest.toFixed(2)} m tall, ${inward.toFixed(2)} m into the car's width (${what})`, k, track: centre });
      // Severity rides on the intrusion: stash it in the detail's sort key.
      (out[out.length - 1] as Raw & { intrude?: number }).intrude = inward;
      k += 6;
    } else k += 2;
  }
}

// ---- Run ----------------------------------------------------------------------------------------
const { values: args } = parseArgs({
  options: {
    map: { type: 'string', default: 'public/map' },
    json: { type: 'string' },
    near: { type: 'string' },
    top: { type: 'string', default: '25' },
    baseline: { type: 'string' },
    'write-baseline': { type: 'boolean', default: false },
    trace: { type: 'string' },
  },
});
const started = performance.now();
const map = openMap(args.map);
const { world, labels } = await collisionWorld(map);
const roads = loadRoads(map);
const loaded = performance.now();
const near = args.near?.split(',').map(Number);
const inNear = (x: number, z: number) => !near || Math.hypot(x - near[0], z - near[1]) <= near[2];
const ends = continuations(roads);
const prober = new Prober(world);
const raw: (Raw & { road: Road; lane: string; speed: number; intrude?: number })[] = [];
let laneKm = 0;
let checked = 0;
for (const road of roads) {
  if (near) {
    let close = false;
    for (let i = 0; i < road.pts.length && !close; i += 2) close = Math.hypot(road.pts[i] - near[0], road.pts[i + 1] - near[1]) <= near[2] + 50;
    if (!close) continue;
  }
  const path = pathOf(road, ends);
  if (path.h.every(Number.isNaN)) continue;
  checked++;
  const sm = resample(path);
  const k0 = Math.round(path.s0 / STEP);
  const k1 = Math.round(path.s1 / STEP);
  const speed = DESIGN_SPEED[road.kind] ?? STREET_SPEED;
  const tracks = new Map<number, Track>();
  const trackAt = (lat: number) => {
    const key = Math.round(lat * 100);
    let t = tracks.get(key);
    if (!t) tracks.set(key, (t = prober.track(sm, lat)));
    return t;
  };
  for (const lane of lanesOf(road)) {
    const found: Raw[] = [];
    const leftLat = lane.lat - lane.dir * WHEEL_X;
    const rightLat = lane.lat + lane.dir * WHEEL_X;
    const left = trackAt(leftLat), right = trackAt(rightLat);
    laneKm += (path.s1 - path.s0) / 1000;
    for (const t of [left, right]) {
      drive(t, lane.dir, speed, k0, k1, found);
    }
    obstructions(world, prober, labels, sm, lane, left, right, k0, k1, found, trackAt(lane.lat));
    for (const f of found) raw.push({ ...f, road, lane: lane.label, speed });
  }
  // Steps and holes belong to the surface, whichever way it is driven: once per track.
  if (args.trace) {
    const [tx, tz, tr] = args.trace.split(',').map(Number);
    for (const [key, t] of tracks) {
      const rows: string[] = [];
      for (let k = 0; k < t.y.length; k++) if (Math.hypot(t.x[k] - tx, t.z[k] - tz) <= tr) rows.push(`${t.x[k].toFixed(1)},${t.z[k].toFixed(1)}:${t.y[k].toFixed(2)}`);
      if (rows.length) console.log(`trace ${road.name} #${road.index} lat ${key / 100}: ${rows.join(' ')}`);
    }
  }
  for (const t of tracks.values()) {
    const found: Raw[] = [];
    steps(t, k0, k1, found);
    holes(t, k0, k1, found);
    for (const f of found) raw.push({ ...f, road, lane: 'track', speed });
  }
}

/** Severity of a raw finding. */
function severity(f: (typeof raw)[number]): Severity | null {
  switch (f.kind) {
    case 'step': return severityOf(Math.abs(f.value), STEP_LIMITS);
    case 'launch': return severityOf(f.value, AIR_LIMITS);
    case 'dip': return f.detail.startsWith('body') ? 'severe' : f.value >= DIP_MAJOR ? 'major' : 'minor';
    case 'obstruction': return f.intrude! >= INTRUDE_LIMITS[2] ? 'severe' : f.intrude! >= INTRUDE_LIMITS[1] ? 'major' : 'minor';
    case 'hole': return severityOf(f.value, HOLE_LIMITS);
  }
}
const rank = (s: Severity) => SEVERITIES.indexOf(s);

// Merge each kind's findings within MERGE m, keeping the worst.
const findings: Finding[] = [];
const grid = new Map<string, Finding[]>();
const candidates = raw
  .map((f) => {
    const sev = severity(f);
    if (!sev) return null;
    const x = f.track.x[f.k], z = f.track.z[f.k];
    if (!inNear(x, z)) return null;
    return {
      kind: f.kind, severity: sev, value: Math.round(f.value * 1000) / 1000, detail: f.detail,
      road: f.road.name || `(unnamed ${f.road.kind})`, road_index: f.road.index, kind_of_road: f.road.kind,
      lane: f.lane, speed: f.speed, x: Math.round(x * 10) / 10, y: Math.round(f.track.y[f.k] * 100) / 100, z: Math.round(z * 10) / 10, hits: 1,
    } satisfies Finding;
  })
  .filter((f): f is Finding => f !== null)
  .sort((a, b) => rank(b.severity) - rank(a.severity) || Math.abs(b.value) - Math.abs(a.value));
for (const f of candidates) {
  const cx = Math.floor(f.x / MERGE), cz = Math.floor(f.z / MERGE);
  let merged = false;
  for (let dx = -1; dx <= 1 && !merged; dx++) {
    for (let dz = -1; dz <= 1 && !merged; dz++) {
      for (const g of grid.get(`${f.kind}:${cx + dx},${cz + dz}`) ?? []) {
        if (Math.hypot(g.x - f.x, g.z - f.z) <= MERGE) {
          g.hits++;
          merged = true;
          break;
        }
      }
    }
  }
  if (merged) continue;
  findings.push(f);
  const k = `${f.kind}:${cx},${cz}`;
  const list = grid.get(k);
  if (list) list.push(f);
  else grid.set(k, [f]);
}

const counts = countFindings(KINDS, findings);

const line = (f: Finding) =>
  `${f.severity.padEnd(6)} ${f.kind.padEnd(11)} ${`${f.x},${f.z}`.padEnd(16)} y ${f.y.toFixed(1).padStart(5)}  ${f.detail}  — ${f.road} [${f.kind_of_road} #${f.road_index}, ${f.lane}, ${f.speed} m/s, ${f.hits} hit${f.hits > 1 ? 's' : ''}]`;
const done = performance.now();
console.log(
  `roads:check ${args.map}${near ? ` near ${near.join(',')}` : ''}: ${checked} roads, ${laneKm.toFixed(0)} lane-km, ${(prober.rays / 1e6).toFixed(1)} M rays; load ${((loaded - started) / 1000).toFixed(1)} s, check ${((done - loaded) / 1000).toFixed(1)} s`,
);
printCounts(counts);
const top = Number(args.top);
if (top > 0) {
  console.log(`\nworst ${Math.min(top, findings.length)} of ${findings.length}:`);
  for (const f of findings.slice(0, top)) console.log(line(f));
}
if (args.json) writeFileSync(args.json, JSON.stringify({ counts, findings }, null, 1));

if (args.baseline || args['write-baseline']) {
  process.exitCode = gate({
    path: args.baseline ?? 'scripts/check/roads.baseline.json',
    write: args['write-baseline'],
    kinds: KINDS,
    findings,
    radius: MERGE,
    line,
  });
}
