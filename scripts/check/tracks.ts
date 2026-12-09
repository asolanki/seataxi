// Lane tracks over the shipped map: each drivable road followed onto the roads that continue it,
// resampled, its lanes laid as Traffic drives them, and the road surface under a track found
// against the collision world. Shared by roads:check (scripts/check/roads.ts) and traffic:check
// (scripts/check/traffic.ts).
import RAPIER from '@dimforge/rapier3d-compat';
import type { MapRoad as Road } from './loadmap.ts';

/** Sample spacing along every wheel track (m). */
export const STEP = 0.5;
/** Wheel tracks sit this far either side of the lane centre (src/car.ts wheel mounts, ±0.82 m). */
export const WHEEL_X = 0.82;
/** Each road is followed this far (m) onto the roads that continue it, so joints are seen whole. */
export const EXTEND = 40;
/** Freeway lanes, as Traffic lays them (src/traffic.ts). */
const FREEWAY_LANE = 3.6;
const FREEWAY_MAX_LANES = 5;
/** City lanes keep their outer wheel this far (m) inside the roadway's OSM width. */
const EDGE_KEEP = 0.3;
/** Rays start this far above the expected surface and reach this far below it (m); see Prober.surface. */
export const RAY_UP = 1.0;
export const RAY_DOWN = 2.0;
/** A hint carried this many metres from its point may be off by this grade times that distance. */
const HINT_GRADE = 0.15;
/** A surface more than this far (m) from the build's height (plus its slack) is another road's. */
const HINT_TRUST = 2.5;
/** Faces closer than this (m) under another are a deck's underside: I-5's decks are 1.3 m thick. */
const SLAB = 1.6;
/** A face whose normal's y is under this is a wall (Prober.surface). */
const WALL_NORMAL = 0.2;
/** Hits on walls a ray may spend beyond its five faces (a bound on rays down a grazed wall). */
const MAX_WALL_HITS = 40;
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

export function continuations(roads: Road[]) {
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

export function pathOf(road: Road, ends: ReturnType<typeof continuations>): Path {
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
export function resample(p: Path) {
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
export type Samples = ReturnType<typeof resample>;

/** Lanes as Traffic drives them; `lat` is metres right of the point order, `dir` the travel direction. */
export function lanesOf(road: Road): { dir: 1 | -1; lat: number; label: string }[] {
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
export class Prober {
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
    for (let n = 0, walls = 0; n < 5 && from > bottom; ) {
      this.rays++;
      this.ray.origin = { x, y: from, z };
      const hit = this.world.castRayAndGetNormal(this.ray, from - bottom, true);
      if (!hit) break;
      const y = from - hit.timeOfImpact;
      from = y - 0.05;
      // A ray running down beside a wall meets it again every few centimetres: those hits do not
      // use up its five faces. A track on a ramp under the edge of an I-90 deck (1028,2090) spent
      // them on the deck's fascia and took the deck's top, 7.5 m over the ramp, for the road.
      if (Math.abs(hit.normal.y) >= WALL_NORMAL || ++walls > MAX_WALL_HITS) n++;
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
export type Track = ReturnType<Prober['track']>;
