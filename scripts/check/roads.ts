// Road-surface audit: every lane of every drivable road, sampled against the collision geometry the
// game builds (tile heightfields and meshes, the region's meshes and blocks) and driven by a
// pitch-plane model of the taxi's suspension at the road's design speed. Finds what drives used to:
// steps, launches off crests, dips that bottom out or strike the body, solid things in a lane and
// holes in the surface. Needs a built map (map.json, map.bin, districts/, region.bin, region.json, tiles/, plain or .gz).
//
//   pnpm roads:check [--map public/map] [--json out.json] [--near x,z,r] [--top 25]
//                    [--baseline scripts/check/roads.baseline.json] [--write-baseline | --ratchet] [--trace x,z,r]
//   pnpm roads:check --selftest [--map public/map]
//
// With --baseline it exits 1 on a finding site the baseline does not hold, or a kind/severity count
// above the baseline's, printing what is new (scripts/check/baseline.ts). --write-baseline rewrites it;
// --ratchet (main's CI) rewrites it when the gate passes and this whole-map run differs. The report
// opens with the key streets (scripts/check/keystreets.ts): each one's major and severe sites, gated
// on their own against the baseline's "keyStreets" lines: neither severe nor major+severe may rise.
// --trace prints the sampled surface heights of every track within r m of (x, z). A negative x needs
// the = form: --near=-1009,-4419,30. Whole-map runs split the roads over --workers threads (default:
// up to 4); the result does not depend on the count. --selftest puts a step, a launch crest, a dip,
// a post in a lane and a hole into the loaded map at a quiet street and exits 1 unless the check
// catches each one (scripts/check/roads-selftest.ts); a few seconds.
//
// It then sums up the findings where roads at different levels meet: a finding is multi-level when
// another road within LEVEL_REACH m runs more than LEVEL_GAP m above or below it all along that reach;
// its major and severe ones within ZONE_JOIN m of each other form a zone, listed core first.
import RAPIER from '@dimforge/rapier3d-compat';
import { appendFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { parseArgs } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import * as THREE from 'three';
import { baselineGroups, countFindings, gate, printCounts, SEVERITIES, type GroupCounts, type Severity } from './baseline.ts';
import { KEY_STREETS } from './keystreets.ts';
import { runSelfTest } from './roads-selftest.ts';
import { collisionWorld, drivableRoads, openMap, type MapRoad as Road } from './loadmap.ts';

// src/car.ts pulls in src/perf.ts, which reads matchMedia at load: stub it before the import runs.
Object.assign(globalThis, { matchMedia: () => ({ matches: false }) });
const car = await import('../../src/car.ts');
/** The taxi's airtime and bump-stop rules (src/car.ts); branches with an older car differ only here. */
const AIR = { gravity: car.AIR_GRAVITY, launchKeep: car.LAUNCH_KEEP, noseFollow: car.AIR_NOSE_FOLLOW };
const STOP = { share: car.BUMP_STOP, rate: car.BUMP_STOP_RATE };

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
 * DAMPER·h / (MASS/4) ≈ 10.7·h m/s, so 8 cm is a felt jolt and 25 cm throws the corner off the road.
 */
const STEP_LIMITS = [0.08, 0.15, 0.25];
/** Seconds with all four wheels off the road at design speed: a hop, a jump, a flight. */
const AIR_LIMITS = [0.1, 0.3, 0.8];
/**
 * Dips: the suspension compressed into its bump stop (BUMP_STOP of the rest travel) is a minor one,
 * this much compression (m) a major one, and the body box striking the road a severe one.
 */
const DIP_MAJOR = 0.45;
/** A body this far (m) under the road surface has fallen through it: the drive model starts over. */
const LOST = 1;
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
/** Findings this close together (m) are one defect site. */
const MERGE = 8;
/** Findings this close (m) to the core terrain's edge are left out: the ground ends there. */
const EDGE = 15;
/** Each road is followed this far (m) onto the roads that continue it, so joints are seen whole. */
const EXTEND = 40;
/** Freeway lanes, as Traffic lays them (src/traffic.ts). */
const FREEWAY_LANE = 3.6;
const FREEWAY_MAX_LANES = 5;
/** City lanes keep their outer wheel this far (m) inside the roadway's OSM width. */
const EDGE_KEEP = 0.3;
/** Rays start this far above the expected surface and reach this far below it (m); see Prober.surface. */
const RAY_UP = 1.0;
const RAY_DOWN = 2.0;
/** A hint carried this many metres from its point may be off by this grade times that distance. */
const HINT_GRADE = 0.15;
/** A surface more than this far (m) from the build's height (plus its slack) is another road's. */
const HINT_TRUST = 2.5;
/** Faces closer than this (m) under another are a deck's underside: I-5's decks are 1.3 m thick. */
const SLAB = 1.6;
/** Multi-level: another road's wheel tracks within LEVEL_REACH m along x and z, all of them more than LEVEL_GAP m above or below the finding. */
const LEVEL_REACH = 12;
const LEVEL_GAP = 3;
/** Every LEVEL_STRIDE-th sample of a lane's surface is kept for that test (1 m). */
const LEVEL_STRIDE = 2;
/** Multi-level findings this close (m) are one zone. */
const ZONE_JOIN = 60;
/** The core: downtown, South Lake Union, Capitol Hill, First Hill, the ID. */
const CORE = { x0: -1500, x1: 2200, z0: -1600, z1: 2600 };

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
  /** Findings merged into this one: tracks, lanes and other kinds at the same site. */
  hits: number;
  /** Other kinds found at the site. */
  also: Kind[];
}

const severityOf = (v: number, limits: readonly number[]): Severity | null =>
  v >= limits[2] ? 'severe' : v >= limits[1] ? 'major' : v >= limits[0] ? 'minor' : null;

// ---- Geometry -----------------------------------------------------------------------------------
/** A road extended onto the roads that continue it at each end: points, hints, and where the road itself starts and ends (m along). */
interface Path {
  x: Float64Array;
  z: Float64Array;
  h: Float64Array;
  s: Float64Array;
  /** Arc lengths of the points with a hint of their own (ascending). */
  known: number[];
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
  for (let i = 0, j = 0; i < n; i++) {
    const x = road.pts[i * 2], z = road.pts[i * 2 + 1];
    all.push([x, z, road.hint[i]]);
    // The build's heights between this point and the next lie on the segment.
    for (; j < road.mid.length && road.mid[j] === i; j += 3) {
      const t = road.mid[j + 1];
      all.push([x + (road.pts[i * 2 + 2] - x) * t, z + (road.pts[i * 2 + 3] - z) * t, road.mid[j + 2]]);
    }
  }
  all.push(...after);
  const m = all.length;
  const x = new Float64Array(m), z = new Float64Array(m), h = new Float64Array(m), s = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    [x[i], z[i], h[i]] = all[i];
    if (i) s[i] = s[i - 1] + Math.hypot(x[i] - x[i - 1], z[i] - z[i - 1]);
  }
  const known: number[] = [];
  for (let i = 0; i < m; i++) if (!Number.isNaN(h[i])) known.push(s[i]);
  // Hints between known points follow the arc length; past the last known one they hold.
  let last = -1;
  for (let i = 0; i < m; i++) {
    if (Number.isNaN(h[i])) continue;
    if (last >= 0) for (let k = last + 1; k < i; k++) h[k] = h[last] + ((h[i] - h[last]) * (s[k] - s[last])) / (s[i] - s[last] || 1);
    else for (let k = 0; k < i; k++) h[k] = h[i];
    last = i;
  }
  if (last >= 0) for (let k = last + 1; k < m; k++) h[k] = h[last];
  return { x, z, h, s, known, s0: s[before.length], s1: s[m - after.length - 1] };
}

/** The path resampled every STEP m: centre, unit tangent, height hint and how far it may be off (m). */
function resample(p: Path) {
  const total = p.s[p.s.length - 1];
  const count = Math.floor(total / STEP) + 1;
  const cx = new Float64Array(count), cz = new Float64Array(count), hint = new Float64Array(count);
  const tx = new Float64Array(count), tz = new Float64Array(count), along = new Float64Array(count), slack = new Float64Array(count);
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
    // A hint carried from a point far away may be off by the grade over that distance.
    let lo = 0, hi = p.known.length - 1, near = Infinity;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      near = Math.min(near, Math.abs(p.known[mid] - d));
      if (p.known[mid] < d) lo = mid + 1;
      else hi = mid - 1;
    }
    slack[k] = HINT_GRADE * near;
    // Tangent over ±1.5 m: offset tracks round a corner instead of jumping across its vertex.
    at(Math.max(0, d - 1.5), ax, 0, 'x');
    at(Math.max(0, d - 1.5), az, 0, 'z');
    at(Math.min(total, d + 1.5), bx, 0, 'x');
    at(Math.min(total, d + 1.5), bz, 0, 'z');
    const l = Math.hypot(bx[0] - ax[0], bz[0] - az[0]) || 1;
    tx[k] = (bx[0] - ax[0]) / l;
    tz[k] = (bz[0] - az[0]) / l;
  }
  return { count, cx, cz, tx, tz, hint, slack, along };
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
    // Traffic's offset, kept so the outer wheel stays EDGE_KEEP inside the roadway: a road too narrow
    // for two lanes is driven on its centre line alone.
    const lat = Math.min(Math.max(road.width * 0.22, 1.25), 6, road.width / 2 - WHEEL_X - EDGE_KEEP);
    if (lat >= 1) {
      if (road.oneway) lanes.push({ dir: 1, lat, label: 'right lane' }, { dir: 1, lat: -lat, label: 'left lane' });
      else lanes.push({ dir: 1, lat, label: 'fwd lane' }, { dir: -1, lat: -lat, label: 'rev lane' });
    }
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

  /**
   * The road surface at (x, z): of the faces a ray meets going down from RAY_UP above the higher of
   * the track's own continuation (`expect`, NaN when it has none) and the build's height (`hint`, off
   * by up to `slack`) to below the lower, the one nearest the continuation, unless that strays
   * further than HINT_TRUST + slack from the hint while another face does not: then the one nearest
   * the hint. The hint keeps a track off decks overhead (I-90 under an overpass, I-5's express lanes
   * under the mainline) and out of a deck slab's underside (I-5's decks are 1.3 m thick); the
   * continuation follows the surface the car would. NaN where nothing is in reach.
   */
  surface(x: number, z: number, expect: number, hint: number, slack: number): number {
    const free = Number.isNaN(expect);
    // Start a slab's thickness higher, so a ray never starts inside a deck and meets its underside first.
    const top = (free ? hint + slack : Math.max(expect, hint)) + RAY_UP + SLAB;
    const bottom = free ? hint - HINT_TRUST - RAY_UP - slack : Math.min(expect - RAY_DOWN, hint - HINT_TRUST - slack);
    const trust = HINT_TRUST + slack;
    let from = top, above = Infinity;
    let pick = NaN, pickOff = Infinity, near = NaN, nearOff = Infinity;
    for (let n = 0; n < 5 && from > bottom; n++) {
      this.rays++;
      this.ray.origin = { x, y: from, z };
      const hit = this.world.castRay(this.ray, from - bottom, true);
      if (!hit) break;
      const y = from - hit.timeOfImpact;
      from = y - 0.05;
      // A face this close under another is that deck's underside (or has no headroom to drive in).
      const under = above - y < SLAB;
      above = y;
      if (under) continue;
      const off = Math.abs(y - hint);
      if (off < nearOff) {
        near = y;
        nearOff = off;
      }
      const d = free ? off : Math.abs(y - expect);
      if (d < pickOff) {
        pick = y;
        pickOff = d;
      }
      // Below the continuation and near the hint: nothing further down can be closer.
      if (!free && y <= expect && off <= trust) break;
    }
    return Math.abs(pick - hint) > trust && nearOff <= trust ? near : pick;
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
      // The track's own continuation: its last two samples' grade, or after a short gap its last height.
      let expect = NaN;
      if (k >= 2 && misses === 0 && !Number.isNaN(y[k - 1]) && !Number.isNaN(y[k - 2])) {
        expect = y[k - 1] + Math.max(-0.25, Math.min(0.25, y[k - 1] - y[k - 2]));
      } else if (k >= 1 && misses < 4 && !Number.isNaN(y[k - 1 - misses])) {
        expect = y[k - 1 - misses];
      }
      if (Number.isNaN(expect) && Number.isNaN(sm.hint[k])) {
        y[k] = NaN;
        continue;
      }
      y[k] = this.surface(x[k], z[k], expect, sm.hint[k], sm.slack[k]);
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
  /** Obstructions: how far into the car's width (m). */
  intrude?: number;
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
  const stopAt = STOP.share * car.SUSPENSION_REST;
  const cStatic = (M * car.GRAVITY) / (4 * car.SPRING);
  // Start where the first stretch of road is whole under the car.
  let a = 3;
  while (a < U - 3 && [ground(a - 3), ground(a), ground(a + 3)].some(Number.isNaN)) a += STEP;
  if (a >= U - 6) return;
  let theta = 0, y = 0, vy = 0, omega = 0;
  const prevC = [cStatic, cStatic];
  /** Put the car at rest on the road at `at`, moving with its grade. */
  const seat = (at: number) => {
    const slope = (ground(at + 1) - ground(at - 1)) / 2 || 0;
    theta = Math.atan(slope);
    y = ground(at) - MOUNT_Y + L - cStatic;
    vy = v * slope;
    omega = 0;
    prevC[0] = prevC[1] = cStatic;
  };
  seat(a);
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
        const stop = Math.max(0, c - stopAt) * K * STOP.rate;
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
        if (rampLast > 0.5 && vy < rampLast * AIR.launchKeep) vy = rampLast * AIR.launchKeep;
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
    const gravity = car.GRAVITY * (air > 0 ? 1 + (AIR.gravity - 1) * smoothstep(air, 0, 0.15) : 1);
    vy += (force / M - gravity) * dt;
    if (grounded) omega += (torque / inertia) * dt;
    else omega = (Math.max(-0.42, Math.min(0.42, Math.atan2(vy, v))) - theta) * AIR.noseFollow;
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
    // Fallen through the surface or off it for good: the defect is reported, drive on from here.
    if (clear < -LOST || air > 2.5) {
      const k = kAt(air > 0 ? airStart : strikeAt);
      if (inRange(k)) {
        out.push(air > 0
          ? { kind: 'launch', value: air, detail: `airborne over ${air.toFixed(1)} s at ${v} m/s: drops off or through the road`, k, track: t }
          : { kind: 'dip', value: LOST, detail: `body sinks over ${LOST} m into the road at ${v} m/s`, k, track: t });
      }
      while (a < U - 6 && [ground(a - 3), ground(a), ground(a + 3)].some(Number.isNaN)) a += STEP;
      seat(a);
      air = 0;
      strike = 0;
      strikeAt = -1;
      worstCAt = -1;
      lastLanding = time;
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
      out.push({ kind: 'obstruction', value: tallest, detail: `${tallest.toFixed(2)} m tall, ${inward.toFixed(2)} m into the car's width (${what})`, k, track: centre, intrude: inward });
      k += 6;
    } else k += 2;
  }
}

// ---- Run ----------------------------------------------------------------------------------------
/** A finding before severities and merging: plain data, so worker threads can hand it back. */
interface Sample {
  kind: Kind;
  value: number;
  detail: string;
  intrude?: number;
  x: number;
  y: number;
  z: number;
  road: string;
  road_index: number;
  kind_of_road: string;
  lane: string;
  speed: number;
}

/** Wheel tracks kept for the multi-level test: x, z, y per point and the road each belongs to. */
interface Levels {
  xzy: Float32Array;
  road: Int32Array;
  names: [number, string][];
}

interface Scan {
  samples: Sample[];
  levels: Levels;
  roads: number;
  laneKm: number;
  rays: number;
  loadMs: number;
}

/** The map's collision world and drivable roads, loaded once for any number of scans. */
export interface Loaded {
  world: RAPIER.World;
  /** What each collider is (collider handle to label), for the reports. */
  labels: Map<number, string>;
  roads: Road[];
  ends: ReturnType<typeof continuations>;
  prober: Prober;
  /** Within EDGE of where the map ends (the terrain's edge, or a joined map's open edges), where findings are dropped. */
  atEdge: (x: number, z: number) => boolean;
  loadMs: number;
}

async function loadScan(dir: string): Promise<Loaded> {
  const t0 = performance.now();
  const map = openMap(dir);
  const { world, labels } = await collisionWorld(map);
  // Each road's heights from its own route graph nodes all along it, not only where they meet its points.
  const roads = drivableRoads(map, true);
  const loadMs = performance.now() - t0;
  const ends = continuations(roads);
  const prober = new Prober(world);
  // Where the map ends: the ground stops there, so roads leaving it are not checked across it. A
  // joined map ends at its open edges (map.json `openEdges`, each a barricaded line), not at its
  // terrain's edge: the core's old edge barricades stand there only where no square joins.
  const { x0, z0, cell, cols, rows } = map.meta.terrain;
  const x1 = x0 + (cols - 1) * cell, z1 = z0 + (rows - 1) * cell;
  const open = map.meta.openEdges;
  const atEdge = (x: number, z: number) => {
    const inside = x > x0 && x < x1 && z > z0 && z < z1;
    const d = inside ? Math.min(x - x0, x1 - x, z - z0, z1 - z) : Math.max(x0 - x, x - x1, z0 - z, z - z1, 0);
    if (d < EDGE) return true;
    // An axis-aligned stretch [ax, az]-[bx, bz]: the distance to its nearest point.
    return !!open?.some(([ax, az, bx, bz]) => Math.hypot(x - Math.min(Math.max(x, ax), bx), z - Math.min(Math.max(z, az), bz)) < EDGE);
  };
  return { world, labels, roads, ends, prober, atEdge, loadMs };
}

/** Check every `parts`-th road starting at `part` (all of them near `near`, when given). */
function scanLoaded(loaded: Loaded, part: number, parts: number, near?: number[], trace?: number[]): Scan {
  const { world, labels, roads, ends, prober, atEdge, loadMs } = loaded;
  const rays = prober.rays;
  const samples: Sample[] = [];
  const levelXzy: number[] = [], levelRoad: number[] = [];
  const names: [number, string][] = [];
  let laneKm = 0;
  let checked = 0;
  roads.forEach((road, r) => {
    if (r % parts !== part) return;
    if (near) {
      // Within reach of any segment (plus the extension onto its neighbours).
      let close = false;
      const p = road.pts;
      for (let i = 0; i + 3 < p.length && !close; i += 2) {
        const dx = p[i + 2] - p[i], dz = p[i + 3] - p[i + 1];
        const f = Math.max(0, Math.min(1, ((near[0] - p[i]) * dx + (near[1] - p[i + 1]) * dz) / (dx * dx + dz * dz || 1)));
        close = Math.hypot(p[i] + dx * f - near[0], p[i + 1] + dz * f - near[1]) <= near[2] + EXTEND;
      }
      if (!close) return;
    }
    const path = pathOf(road, ends);
    if (path.h.every(Number.isNaN)) return;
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
    const label = road.name || `(unnamed ${road.kind})`;
    names.push([road.index, label]);
    const keep = (found: Raw[], lane: string) => {
      for (const f of found) {
        const x = f.track.x[f.k], z = f.track.z[f.k];
        if (atEdge(x, z)) continue;
        samples.push({
          kind: f.kind, value: f.value, detail: f.detail, intrude: f.intrude, x, y: f.track.y[f.k], z,
          road: label, road_index: road.index, kind_of_road: road.kind, lane, speed,
        });
      }
    };
    for (const lane of lanesOf(road)) {
      const found: Raw[] = [];
      const left = trackAt(lane.lat - lane.dir * WHEEL_X), right = trackAt(lane.lat + lane.dir * WHEEL_X);
      laneKm += (path.s1 - path.s0) / 1000;
      drive(left, lane.dir, speed, k0, k1, found);
      drive(right, lane.dir, speed, k0, k1, found);
      obstructions(world, prober, labels, sm, lane, left, right, k0, k1, found, trackAt(lane.lat));
      keep(found, lane.label);
    }
    for (const t of tracks.values()) {
      for (let k = k0; k <= Math.min(k1, t.y.length - 1); k += LEVEL_STRIDE) {
        if (Number.isNaN(t.y[k])) continue;
        levelXzy.push(t.x[k], t.z[k], t.y[k]);
        levelRoad.push(road.index);
      }
    }
    if (trace) {
      for (const [key, t] of tracks) {
        const rows: string[] = [];
        for (let k = 0; k < t.y.length; k++) if (Math.hypot(t.x[k] - trace[0], t.z[k] - trace[1]) <= trace[2]) rows.push(`${t.x[k].toFixed(1)},${t.z[k].toFixed(1)}:${t.y[k].toFixed(2)}`);
        if (rows.length) console.log(`trace ${road.name} #${road.index} lat ${key / 100}: ${rows.join(' ')}`);
      }
    }
    // Steps and holes belong to the surface, whichever way it is driven: once per track.
    for (const t of tracks.values()) {
      const found: Raw[] = [];
      steps(t, k0, k1, found);
      holes(t, k0, k1, found);
      keep(found, 'track');
    }
  });
  return { samples, levels: { xzy: new Float32Array(levelXzy), road: new Int32Array(levelRoad), names }, roads: checked, laneKm, rays: prober.rays - rays, loadMs };
}

async function scan(dir: string, part: number, parts: number, near?: number[], trace?: number[]): Promise<Scan> {
  return scanLoaded(await loadScan(dir), part, parts, near, trace);
}

/** Severity of a finding. */
function severity(f: Sample): Severity | null {
  switch (f.kind) {
    case 'step': return severityOf(Math.abs(f.value), STEP_LIMITS);
    case 'launch': return severityOf(f.value, AIR_LIMITS);
    case 'dip': return f.detail.startsWith('body') ? 'severe' : f.value >= DIP_MAJOR ? 'major' : 'minor';
    case 'obstruction': return f.intrude! >= INTRUDE_LIMITS[2] ? 'severe' : f.intrude! >= INTRUDE_LIMITS[1] ? 'major' : 'minor';
    case 'hole': return severityOf(f.value, HOLE_LIMITS);
  }
}

interface Zone {
  core: boolean;
  severe: number;
  /** Major and severe findings. */
  findings: number;
  x: number;
  z: number;
  roads: string[];
  kinds: Partial<Record<Kind, number>>;
}

/**
 * Which findings are multi-level (by the wheel tracks of the other roads around them), and their
 * major and severe ones joined into zones: worst first, the core's before the rest.
 */
function levelZones(findings: readonly Finding[], scans: readonly Scan[]) {
  const names = new Map(scans.flatMap((s) => s.levels.names));
  // The surface points near any finding, by LEVEL_REACH cell.
  const wanted = new Set<string>();
  for (const f of findings) {
    const cx = Math.floor(f.x / LEVEL_REACH), cz = Math.floor(f.z / LEVEL_REACH);
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) wanted.add(`${cx + dx},${cz + dz}`);
  }
  const cells = new Map<string, number[]>();
  for (const s of scans) {
    const { xzy, road } = s.levels;
    for (let i = 0; i < road.length; i++) {
      const x = xzy[i * 3], z = xzy[i * 3 + 1];
      const key = `${Math.floor(x / LEVEL_REACH)},${Math.floor(z / LEVEL_REACH)}`;
      if (!wanted.has(key)) continue;
      const list = cells.get(key);
      if (list) list.push(x, z, xzy[i * 3 + 2], road[i]);
      else cells.set(key, [x, z, xzy[i * 3 + 2], road[i]]);
    }
  }
  /** The other roads entirely above or below the finding within reach (none: not multi-level). */
  const levelled = (f: Finding): string[] => {
    const own: number[] = [];
    const range = new Map<number, [number, number]>();
    const cx = Math.floor(f.x / LEVEL_REACH), cz = Math.floor(f.z / LEVEL_REACH);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const p = cells.get(`${cx + dx},${cz + dz}`);
        if (!p) continue;
        for (let i = 0; i < p.length; i += 4) {
          if (Math.abs(p[i] - f.x) >= LEVEL_REACH || Math.abs(p[i + 1] - f.z) >= LEVEL_REACH) continue;
          const y = p[i + 2], r = p[i + 3];
          if (r === f.road_index) {
            own.push(y);
            continue;
          }
          const lh = range.get(r);
          if (lh) {
            lh[0] = Math.min(lh[0], y);
            lh[1] = Math.max(lh[1], y);
          } else range.set(r, [y, y]);
        }
      }
    }
    // A finding off the surface (a hole) is at its own road's middle height there.
    own.sort((a, b) => a - b);
    const y0 = Number.isNaN(f.y) ? own[own.length >> 1] : f.y;
    if (y0 === undefined) return [];
    return [...range].filter(([, [lo, hi]]) => lo > y0 + LEVEL_GAP || hi < y0 - LEVEL_GAP).map(([r]) => names.get(r) ?? `#${r}`);
  };
  const inCore = (f: { x: number; z: number }) => f.x >= CORE.x0 && f.x <= CORE.x1 && f.z >= CORE.z0 && f.z <= CORE.z1;
  const multi = findings.map((f) => ({ f, others: levelled(f) })).filter((m) => m.others.length);
  const totals = { severe: 0, coreSevere: 0, major: 0, coreMajor: 0 };
  for (const { f } of multi) {
    if (f.severity === 'severe') {
      totals.severe++;
      if (inCore(f)) totals.coreSevere++;
    } else if (f.severity === 'major') {
      totals.major++;
      if (inCore(f)) totals.coreMajor++;
    }
  }
  // Zones: major and severe multi-level findings west to east, each joining the first zone holding
  // one within ZONE_JOIN m. Not a chain across a whole interchange: neighbouring zones stay apart.
  const groups: (typeof multi)[] = [];
  for (const m of multi.filter((m) => m.f.severity !== 'minor').sort((a, b) => a.f.x - b.f.x || a.f.z - b.f.z)) {
    const g = groups.find((g) => g.some((o) => Math.hypot(o.f.x - m.f.x, o.f.z - m.f.z) < ZONE_JOIN));
    if (g) g.push(m);
    else groups.push([m]);
  }
  const zones: Zone[] = groups.map((g) => {
    // Roads involved: the findings' own roads count double, the roads above and below them once.
    const weight = new Map<string, number>();
    const kinds: Partial<Record<Kind, number>> = {};
    for (const { f, others } of g) {
      weight.set(f.road, (weight.get(f.road) ?? 0) + 2);
      for (const o of others) weight.set(o, (weight.get(o) ?? 0) + 1);
      kinds[f.kind] = (kinds[f.kind] ?? 0) + 1;
    }
    const x = Math.round(g.reduce((t, m) => t + m.f.x, 0) / g.length), z = Math.round(g.reduce((t, m) => t + m.f.z, 0) / g.length);
    return {
      core: inCore({ x, z }),
      severe: g.filter((m) => m.f.severity === 'severe').length,
      findings: g.length,
      x,
      z,
      roads: [...weight].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([n]) => n),
      kinds,
    };
  });
  zones.sort((a, b) => Number(b.core) - Number(a.core) || b.severe - a.severe || b.findings - a.findings || a.x - b.x || a.z - b.z);
  return { totals, zones };
}

const parsed = parseArgs({
  options: {
    map: { type: 'string', default: 'public/map' },
    json: { type: 'string' },
    near: { type: 'string' },
    top: { type: 'string', default: '25' },
    baseline: { type: 'string' },
    'write-baseline': { type: 'boolean', default: false },
    ratchet: { type: 'boolean', default: false },
    trace: { type: 'string' },
    workers: { type: 'string' },
    selftest: { type: 'boolean', default: false },
  },
  args: isMainThread ? process.argv.slice(2) : [],
});

if (!isMainThread) {
  const { dir, part, parts } = workerData as { dir: string; part: number; parts: number };
  parentPort!.postMessage(await scan(dir, part, parts));
} else if (parsed.values.selftest) {
  // Each kind of defect put back into the loaded map, and caught (scripts/check/roads-selftest.ts).
  const loaded = await loadScan(parsed.values.map);
  process.exitCode = runSelfTest({
    world: loaded.world,
    labels: loaded.labels,
    roads: loaded.roads,
    lanes: lanesOf,
    core: CORE,
    scan: (x, z, r) => scanLoaded(loaded, 0, 1, [x, z, r]).samples.flatMap((f) => {
      const sev = severity(f);
      return sev && Math.hypot(f.x - x, f.z - z) <= r ? [{ ...f, severity: sev }] : [];
    }),
  });
} else {
  const args = parsed.values;
  const started = performance.now();
  const near = args.near?.split(',').map(Number);
  const trace = args.trace?.split(',').map(Number);
  if (args.ratchet && near) throw new Error('roads:check: --ratchet needs a whole-map run, not --near');
  // A whole-map run splits the roads over worker threads, each with its own copy of the world.
  const parts = near || trace ? 1 : Number(args.workers ?? Math.min(4, availableParallelism()));
  const scans = parts === 1
    ? [await scan(args.map, 0, 1, near, trace)]
    : await Promise.all(Array.from({ length: parts }, (_, part) => new Promise<Scan>((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { dir: args.map, part, parts } });
      worker.once('message', resolve);
      worker.once('error', reject);
    })));
  const samples = scans.flatMap((s) => s.samples);

  // One defect per site: findings of any kind within MERGE m of a worse one join it. Worse is
  // severity, then kind (what a driver suffers most), then the measure, then place (deterministic).
  const order: Kind[] = ['obstruction', 'hole', 'launch', 'dip', 'step'];
  const rank = (s: Severity) => SEVERITIES.indexOf(s);
  const candidates = samples
    .map((f) => {
      const sev = severity(f);
      if (!sev || (near && Math.hypot(f.x - near[0], f.z - near[1]) > near[2])) return null;
      return {
        kind: f.kind, severity: sev, value: Math.round(f.value * 1000) / 1000, detail: f.detail,
        road: f.road, road_index: f.road_index, kind_of_road: f.kind_of_road, lane: f.lane, speed: f.speed,
        x: Math.round(f.x * 10) / 10, y: Math.round(f.y * 100) / 100, z: Math.round(f.z * 10) / 10, hits: 1, also: [] as Kind[],
      } satisfies Finding;
    })
    .filter((f): f is Finding => f !== null)
    .sort((a, b) => rank(b.severity) - rank(a.severity) || order.indexOf(a.kind) - order.indexOf(b.kind) || Math.abs(b.value) - Math.abs(a.value) || a.x - b.x || a.z - b.z || a.lane.localeCompare(b.lane));
  const findings: Finding[] = [];
  const grid = new Map<string, Finding[]>();
  for (const f of candidates) {
    const cx = Math.floor(f.x / MERGE), cz = Math.floor(f.z / MERGE);
    let site: Finding | undefined;
    for (let dx = -1; dx <= 1 && !site; dx++) {
      for (let dz = -1; dz <= 1 && !site; dz++) site = grid.get(`${cx + dx},${cz + dz}`)?.find((g) => Math.hypot(g.x - f.x, g.z - f.z) <= MERGE);
    }
    if (site) {
      site.hits++;
      if (f.kind !== site.kind && !site.also.includes(f.kind)) site.also.push(f.kind);
      continue;
    }
    findings.push(f);
    const k = `${cx},${cz}`;
    const list = grid.get(k);
    if (list) list.push(f);
    else grid.set(k, [f]);
  }

  const counts = countFindings(KINDS, findings);
  const line = (f: Finding) =>
    `${f.severity.padEnd(6)} ${f.kind.padEnd(11)} ${`${f.x},${f.z}`.padEnd(16)} y ${f.y.toFixed(1).padStart(5)}  ${f.detail}${f.also.length ? ` (+${f.also.join(', ')})` : ''}  — ${f.road} [${f.kind_of_road} #${f.road_index}, ${f.lane}, ${f.speed} m/s, ${f.hits} hit${f.hits > 1 ? 's' : ''}]`;
  const sum = (key: 'roads' | 'laneKm' | 'rays') => scans.reduce((t, s) => t + s[key], 0);
  console.log(
    `roads:check ${args.map}${near ? ` near ${near.join(',')}` : ''}: ${sum('roads')} roads, ${sum('laneKm').toFixed(0)} lane-km, ${(sum('rays') / 1e6).toFixed(1)} M rays, ${parts} thread${parts > 1 ? 's' : ''}; load ${(Math.max(...scans.map((s) => s.loadMs)) / 1000).toFixed(1)} s, total ${((performance.now() - started) / 1000).toFixed(1)} s`,
  );
  // The key streets first (scripts/check/keystreets.ts): major and severe sites per street, target zero.
  const keyStreets: GroupCounts = {};
  for (const s of KEY_STREETS) {
    const on = findings.filter((f) => s.roads.test(f.road));
    keyStreets[s.name] = { major: on.filter((f) => f.severity === 'major').length, severe: on.filter((f) => f.severity === 'severe').length };
  }
  const keyBase = args.baseline ? baselineGroups(args.baseline, 'keyStreets') : undefined;
  const keyRows = Object.entries(keyStreets).map(([name, row]) => {
    const was = keyBase?.[name];
    return { name, row, was: was ? `${was.major}/${was.severe}` : '-' };
  });
  console.log(`\nkey streets (major/severe sites; severe and major+severe never above the baseline, target 0/0):`);
  console.log(`${'street'.padEnd(14)}${'major'.padStart(7)}${'severe'.padStart(8)}${'baseline'.padStart(10)}`);
  for (const k of keyRows) console.log(`${k.name.padEnd(14)}${String(k.row.major).padStart(7)}${String(k.row.severe).padStart(8)}${k.was.padStart(10)}`);
  const keySevere = findings.filter((f) => f.severity === 'severe' && KEY_STREETS.some((s) => s.roads.test(f.road)));
  if (keySevere.length) console.log(`their severe sites${keySevere.length > 30 ? ' (worst 30)' : ''}:`);
  for (const f of keySevere.slice(0, 30)) console.log(line(f));
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### roads:check key streets (major/severe sites, target 0/0)\n\n| street | major | severe | baseline |\n|---|---:|---:|---:|\n${keyRows.map((k) => `| ${k.name} | ${k.row.major} | ${k.row.severe} | ${k.was} |`).join('\n')}\n\n`);
  }
  console.log('');
  printCounts(counts);
  const levels = levelZones(findings, scans);
  const { totals } = levels;
  console.log(
    `\nmulti-level (another road within ${LEVEL_REACH} m, over ${LEVEL_GAP} m above or below): severe ${totals.severe} (core ${totals.coreSevere}), major ${totals.major} (core ${totals.coreMajor}); ${levels.zones.length} zones (major and severe within ${ZONE_JOIN} m):`,
  );
  console.log(`${'area'.padEnd(6)}${'severe'.padStart(7)}${'major+'.padStart(7)}  ${'centre'.padEnd(12)} roads; kinds`);
  for (const zn of levels.zones) {
    console.log(
      `${(zn.core ? 'core' : 'outer').padEnd(6)}${String(zn.severe).padStart(7)}${String(zn.findings).padStart(7)}  ${`${zn.x},${zn.z}`.padEnd(12)} ${zn.roads.join(' / ')}; ${Object.entries(zn.kinds).map(([k, n]) => `${k} ${n}`).join(', ')}`,
    );
  }
  const top = Number(args.top);
  if (top > 0) {
    console.log(`\nworst ${Math.min(top, findings.length)} of ${findings.length}:`);
    for (const f of findings.slice(0, top)) console.log(line(f));
  }
  if (args.json) writeFileSync(args.json, JSON.stringify({ counts, multiLevel: levels, findings }, null, 1));
  if (args.baseline || args['write-baseline']) {
    process.exitCode = gate({
      path: args.baseline ?? 'scripts/check/roads.baseline.json',
      mode: args['write-baseline'] ? 'write' : args.ratchet ? 'ratchet' : 'check',
      kinds: KINDS,
      findings,
      // A site's reported point is its worst finding, so a change that leaves a defect as it was
      // reports it where it was, and one that moves it re-merges it within MERGE of its old point.
      // On the map change in this file's history (0be0492, mitre deck joints) every one of its
      // 1271 sites matched within MERGE this way; check changes moved 24-166 sites beyond it, which
      // is why a PR that changes this check rewrites the baseline instead.
      radius: MERGE,
      // The merge above folds a finding into a worse site within MERGE m: fixing that site uncovers it.
      absorbs: (site, f) => rank(site.severity as Severity) > rank(f.severity)
        || (site.severity === f.severity && order.indexOf(site.kind as Kind) < order.indexOf(f.kind)),
      groups: { key: 'keyStreets', counts: keyStreets },
      line,
    });
  }
}
