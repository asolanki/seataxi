/**
 * The core's road heights as one network solve (heights.ts), and the street surface carved from
 * them. Every road (ground street, freeway, deck) is a profile over its stations; stations OSM
 * draws as one point share a height; a road ending on another's side lies on it; where one road's
 * ribbon lies on another's, the two either share a level (a junction, a merge, a carriageway drawn
 * over its twin) or the upper one, a deck, keeps its clearance over the lower one. Ground roads
 * follow the bare earth (a covered freeway hardly: the DEM over it is the street or the building),
 * decks are as straight as their landings and clearances allow, and every road keeps the grade and
 * the crest and sag limits of its class at its design speed. Built with ROAD_SOLVER=1.
 *
 * The terrain then follows the solved roads: each street cell takes the height of the roads at its
 * level whose ribbon covers it, weighted toward the nearest, so a junction is one surface and a
 * road beside another level stays its own (the cliff between them is the retaining wall).
 */
import { CELL, COLS, ROWS, X0, Z0, sampleGrid, smoothstep } from './mapdata.ts';
import { solveHeights, type Profile, type Ref, type Relation } from './heights.ts';
import { deckFloors, isDrivableCover, isTunnel, QUAY_LEVEL, type Road } from './streets.ts';

/** Vertical acceleration (m/s²) a car at its road's design speed may feel over a crest or a sag. */
const BEND_ACCEL = 2.5;
/** Design speed (m/s) per OSM highway class, as roads:check drives them (scripts/check/roads.ts). */
const DESIGN_SPEED: Record<string, number> = {
  motorway: 30, trunk: 30, motorway_link: 22, trunk_link: 22,
  primary: 20, secondary: 20, primary_link: 17, secondary_link: 17, tertiary: 17,
};
const STREET_SPEED = 13;
/** Steepest grade per class (m per m): Seattle's steepest streets run about 26%. */
const GRADE: Record<string, number> = { motorway: 0.08, trunk: 0.08, motorway_link: 0.12, trunk_link: 0.12 };
const STREET_GRADE = 0.3;
/** Ground wavelengths shorter than this (m) are smoothed out of a road: lidar noise, curbs, parked cars. */
const SMOOTH: Record<string, number> = { motorway: 160, trunk: 160, motorway_link: 100, trunk_link: 100 };
const STREET_SMOOTH = 60;
/** Pull of a ground road toward the bare earth, per metre of road… */
const GROUND_WEIGHT = 1;
/** …and of a covered freeway's, whose bare earth is the lid, the street or the building over it. */
const COVERED_WEIGHT = 0.002;
/** A deck's pull toward the ground under it: just enough to hold a deck nothing else holds. */
const DECK_WEIGHT = 1e-6;
/** A deck end that lands on nothing sits on the ground under it this firmly. */
const LOOSE_END_WEIGHT = 1;
/** Deck top over the roadway under it: 16 ft (4.9 m) of headroom plus the 1.3 m deck. */
const CLEARANCE = 4.9 + 1.3;
/** The Ship Canal Bridge's express deck rides one structure (8 m) under its mainline. */
const SHIP_CANAL_STACK = 8;
/** A road end this far (m) past another road's roadway edge, at its level, lies on it. */
const END_REACH = 2;
/** …a deck end at a different level only if their grounds are this close (m). */
const END_LEVEL = 1.5;
/** Two roads joined at a point share a level where their ribbons overlap this near (m) it, parting beyond… */
const JOINED_NEAR = 20;
const JOINED_FAR = 60;
/** …with this weight, as do overlapping roads at one level. */
const SHARE_WEIGHT = 30;
/** A deck within this far (m) of an end it lands on is landing: a freeway under it rides up to it instead of passing under. */
const LANDING = 8;
/** Freeways and their ramps: the roads a landing deck is ridden onto. */
const FREEWAY = /^(motorway|trunk)(_link)?$/;
/** Street cells blend the roads covering them whose heights there are this close (m); further apart they are another level. */
const BLEND_LEVEL = 1;
/** Spatial hash cell (m). */
const HASH = 16;

const highway = (r: Road) => r.way.tags.highway ?? '';
/** OSM's level: decks above the ground, covered freeways under it; ground roads are all on the terrain. */
const levelOf = (r: Road) => (r.bridge ? Math.max(1, r.layer) : isTunnel(r.way.tags) ? Math.min(-1, r.layer) : 0);
const pointKey = (x: number, z: number) => `${Math.round(x * 100)},${Math.round(z * 100)}`;

function arcLengths(pts: [number, number][]): Float64Array {
  const s = new Float64Array(pts.length);
  for (let i = 1; i < pts.length; i++) s[i] = s[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return s;
}

/** The bare earth under a station: the median of five points across the roadway, so a curb or a car in the lidar is not the road. */
function groundUnder(terrain: Float32Array, road: Road, i: number): number {
  const [x, z] = road.pts[i];
  const [ax, az] = road.pts[Math.max(0, i - 1)];
  const [bx, bz] = road.pts[Math.min(road.pts.length - 1, i + 1)];
  const len = Math.hypot(bx - ax, bz - az) || 1;
  const nx = -(bz - az) / len;
  const nz = (bx - ax) / len;
  const samples = [-0.4, -0.2, 0, 0.2, 0.4].map((f) => sampleGrid(terrain, x + nx * f * road.width, z + nz * f * road.width)).sort((a, b) => a - b);
  return samples[2];
}

/** Every road segment in a spatial hash, to find the roads over or under a point. */
class SegmentHash {
  private readonly cells = new Map<string, number[]>();
  readonly segs: { road: number; i: number }[] = [];
  constructor(private readonly roads: Road[]) {
    roads.forEach((road, k) => {
      const pad = road.width / 2 + END_REACH + 1;
      for (let i = 1; i < road.pts.length; i++) {
        const id = this.segs.push({ road: k, i }) - 1;
        const [ax, az] = road.pts[i - 1];
        const [bx, bz] = road.pts[i];
        for (let c = Math.floor((Math.min(ax, bx) - pad) / HASH); c <= Math.floor((Math.max(ax, bx) + pad) / HASH); c++) {
          for (let r = Math.floor((Math.min(az, bz) - pad) / HASH); r <= Math.floor((Math.max(az, bz) + pad) / HASH); r++) {
            const key = `${c},${r}`;
            const list = this.cells.get(key);
            if (list) list.push(id);
            else this.cells.set(key, [id]);
          }
        }
      }
    });
  }

  /** The nearest point of each road (other than `skip`) whose centreline passes within `reach(road)` of (x, z). */
  nearest(x: number, z: number, skip: number, reach: (road: Road) => number): Map<number, { ref: Ref; d: number; dx: number; dz: number }> {
    const out = new Map<number, { ref: Ref; d: number; dx: number; dz: number }>();
    for (const id of this.cells.get(`${Math.floor(x / HASH)},${Math.floor(z / HASH)}`) ?? []) {
      const { road: k, i } = this.segs[id];
      if (k === skip) continue;
      const road = this.roads[k];
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      const vx = bx - ax;
      const vz = bz - az;
      const len2 = vx * vx + vz * vz || 1;
      const t = Math.min(1, Math.max(0, ((x - ax) * vx + (z - az) * vz) / len2));
      const d = Math.hypot(x - ax - vx * t, z - az - vz * t);
      if (d > reach(road)) continue;
      const prev = out.get(k);
      if (prev && prev.d <= d) continue;
      const len = Math.sqrt(len2) || 1;
      out.set(k, { ref: { p: k, i: i - 1, t }, d, dx: vx / len, dz: vz / len });
    }
    return out;
  }
}

/** Height of a ref in solved or estimated per-road heights. */
const heightAt = (h: ArrayLike<number>[], ref: Ref) => {
  const t = ref.t ?? 0;
  return t > 0 ? h[ref.p][ref.i] * (1 - t) + h[ref.p][ref.i + 1] * t : h[ref.p][ref.i];
};

export interface RoadSolve {
  profiles: number;
  stations: number;
  joins: number;
  hard: number;
  soft: number;
  iterations: number;
  primal: number;
  converged: boolean;
  ms: number;
}

/**
 * Solve every road's heights over `terrain` (the bare earth, as moveRoadbeds, raiseLids and
 * sinkCoveredFreeway left it) and set them on the roads. Returns what the solve did.
 */
export function solveRoadHeights(terrain: Float32Array, roads: Road[]): RoadSolve {
  const t0 = performance.now();
  const floors = deckFloors(roads, terrain);
  const levels = roads.map(levelOf);
  // First estimates, to tell which way two roads meet: ground roads on the bare earth, decks on a straight line between their ends' ground.
  const estimate = roads.map((road) => {
    const ground = road.pts.map((_, i) => groundUnder(terrain, road, i));
    if (!road.bridge) return ground;
    const s = arcLengths(road.pts);
    const total = s[s.length - 1] || 1;
    return ground.map((_, i) => ground[0] + ((ground[ground.length - 1] - ground[0]) * s[i]) / total);
  });

  const profiles: Profile[] = roads.map((road) => {
    const n = road.pts.length;
    const s = arcLengths(road.pts);
    const hw = highway(road);
    const speed = DESIGN_SPEED[hw] ?? STREET_SPEED;
    const covered = isTunnel(road.way.tags) && isDrivableCover(road.way.tags);
    const target = Float64Array.from(road.pts, (_, i) => groundUnder(terrain, road, i));
    const weight = new Float64Array(n).fill(road.bridge ? DECK_WEIGHT : covered ? COVERED_WEIGHT : GROUND_WEIGHT);
    const length = SMOOTH[hw] ?? STREET_SMOOTH;
    const profile: Profile = {
      s,
      target,
      weight,
      stiff: GROUND_WEIGHT * (length / (2 * Math.PI)) ** 4,
      bend: BEND_ACCEL / (speed * speed),
      grade: GRADE[hw] ?? STREET_GRADE,
    };
    if (road.bridge) {
      const deck = floors.get(road);
      if (deck) {
        profile.lower = deck.floor;
        profile.grade = Math.min(profile.grade!, deck.grade);
      }
    } else {
      profile.lower = new Float64Array(n).fill(QUAY_LEVEL);
      // A covered freeway's bare earth is no floor (Freeway Park's lid, the Convention Center's street): it can only go down from it.
      if (covered) profile.upper = target.slice();
    }
    return profile;
  });

  // Stations drawn as one point.
  const at = new Map<string, Ref[]>();
  roads.forEach((road, p) => road.pts.forEach(([x, z], i) => {
    const key = pointKey(x, z);
    const list = at.get(key);
    if (list) list.push({ p, i });
    else at.set(key, [{ p, i }]);
  }));
  const joins: [Ref, Ref][] = [];
  /** The points each pair of roads shares (key "a,b", a < b). */
  const shared = new Map<string, [number, number][]>();
  for (const list of at.values()) {
    for (let k = 1; k < list.length; k++) joins.push([list[0], list[k]]);
    const users = [...new Set(list.map((r) => r.p))].sort((a, b) => a - b);
    for (let a = 0; a < users.length; a++) {
      for (let b = a + 1; b < users.length; b++) {
        const pair = `${users[a]},${users[b]}`;
        const pt = roads[list[0].p].pts[list[0].i];
        const pts = shared.get(pair);
        if (pts) pts.push(pt);
        else shared.set(pair, [pt]);
      }
    }
  }
  const hash = new SegmentHash(roads);
  const relations: Relation[] = [];
  const soft = (a: Ref, b: Ref, weight: number) =>
    relations.push({ terms: [{ ref: a, c: 1 }, { ref: b, c: -1 }], lo: 0, hi: 0, weight });

  // Road ends OSM leaves loose beside another road: they lie on it.
  const landed = roads.map(() => [false, false]);
  roads.forEach((road, p) => {
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : road.pts.length - 1;
      const [x, z] = road.pts[i];
      const users = at.get(pointKey(x, z))!;
      if (users.some((r) => r.p !== p)) {
        if (road.bridge && users.some((r) => !roads[r.p].bridge)) landed[p][e] = true;
        continue;
      }
      let best: { ref: Ref; d: number } | null = null;
      for (const [q, hit] of hash.nearest(x, z, p, (o) => o.width / 2 + END_REACH)) {
        const other = roads[q];
        if (other.way.id === road.way.id && Math.abs(hit.ref.i - (e === 0 ? 0 : other.pts.length - 1)) < 2) continue;
        const sameLevel = levels[q] === levels[p];
        const nearLevel = (road.bridge !== other.bridge) && Math.abs(estimate[p][i] - heightAt(estimate, hit.ref)) <= END_LEVEL;
        if (!sameLevel && !nearLevel) continue;
        if (!best || hit.d < best.d) best = { ref: hit.ref, d: hit.d };
      }
      if (best) {
        relations.push({ terms: [{ ref: { p, i }, c: 1 }, { ref: best.ref, c: -1 }], lo: 0, hi: 0 });
        if (road.bridge && !roads[best.ref.p].bridge) landed[p][e] = true;
      } else if (road.bridge) {
        // Lands on nothing (a tunnel mouth, the map's edge): it rests on the ground there.
        profiles[p].weight[i] = LOOSE_END_WEIGHT;
      }
    }
  });

  // Where one road's ribbon lies on another's.
  const isShipCanal = (r: Road) => r.name.includes('Ship Canal Bridge');
  roads.forEach((road, p) => {
    const s = profiles[p].s;
    road.pts.forEach(([x, z], i) => {
      for (const [q, hit] of hash.nearest(x, z, p, (o) => o.width / 2 + 0.5)) {
        const other = roads[q];
        const inside = hit.d <= other.width / 2;
        const pair = shared.get(p < q ? `${p},${q}` : `${q},${p}`);
        let joined = Infinity;
        for (const [jx, jz] of pair ?? []) joined = Math.min(joined, Math.hypot(jx - x, jz - z));
        if (joined < JOINED_FAR) {
          if (inside) soft({ p, i }, hit.ref, SHARE_WEIGHT * (1 - smoothstep(JOINED_NEAR, JOINED_FAR, joined)));
          continue;
        }
        if (levels[p] === levels[q]) {
          if (inside) soft({ p, i }, hit.ref, SHARE_WEIGHT);
          continue;
        }
        const [up, down] = levels[p] > levels[q] ? [p, q] : [q, p];
        if (!roads[up].bridge) continue;
        const upRef: Ref = up === p ? { p, i } : hit.ref;
        const downRef: Ref = up === p ? hit.ref : { p, i };
        // A freeway under a deck's landing rides up onto it.
        if (FREEWAY.test(highway(roads[down])) && !isTunnel(roads[down].way.tags)) {
          const us = up === p ? s[i] : profiles[q].s[hit.ref.i] + (hit.ref.t ?? 0) * (profiles[q].s[hit.ref.i + 1] - profiles[q].s[hit.ref.i]);
          const ut = profiles[up].s[profiles[up].s.length - 1];
          if ((landed[up][0] && us < LANDING) || (landed[up][1] && ut - us < LANDING)) {
            if (inside) soft(upRef, downRef, SHARE_WEIGHT);
            continue;
          }
        }
        const clearance = isShipCanal(roads[up]) && isShipCanal(roads[down]) ? SHIP_CANAL_STACK : CLEARANCE;
        relations.push({ terms: [{ ref: upRef, c: 1 }, { ref: downRef, c: -1 }], lo: clearance, hi: Infinity });
      }
    });
  });

  const solution = solveHeights({ profiles, joins, relations }, { log: process.env.ROAD_SOLVER_LOG ? console.log : undefined });
  roads.forEach((road, p) => (road.heights = Array.from(solution.heights[p])));
  const hard = relations.filter((r) => r.weight === undefined).length;
  return {
    profiles: profiles.length,
    stations: profiles.reduce((n, p) => n + p.s.length, 0),
    joins: joins.length,
    hard,
    soft: relations.length - hard,
    iterations: solution.iterations,
    primal: solution.primal,
    converged: solution.converged,
    ms: performance.now() - t0,
  };
}

/**
 * carveRoads' RoadSolver (streets.ts): solve the network, then lay the street cells on the ground
 * roads, each cell blending the roads at its level whose ribbon covers it.
 */
export function solvedStreets(terrain: Float32Array, roads: Road[], cells: readonly number[]): Float32Array {
  const solve = solveRoadHeights(terrain, roads);
  console.log(
    `road heights: one solve over ${solve.profiles} roads, ${solve.stations} stations, ${solve.joins} shared points, ${solve.hard} clearances and landings, ${solve.soft} shared levels; ` +
      `${solve.iterations} iterations, worst violation ${solve.primal.toFixed(3)} m${solve.converged ? '' : ' (not converged)'}, ${(solve.ms / 1000).toFixed(1)} s`,
  );
  const N = terrain.length;
  const isCell = new Uint8Array(N);
  for (const k of cells) isCell[k] = 1;
  const nearD = new Float32Array(N).fill(Infinity);
  const nearH = new Float32Array(N);
  const sum = new Float64Array(N);
  const total = new Float64Array(N);
  const ground = roads.filter((r) => !r.bridge && r.pts.length >= 2);
  const visit = (pass: 0 | 1) => {
    for (const road of ground) {
      const half = road.width / 2;
      const outer = half + road.sidewalk + CELL;
      for (let i = 1; i < road.pts.length; i++) {
        const [ax, az] = road.pts[i - 1];
        const [bx, bz] = road.pts[i];
        const dx = bx - ax;
        const dz = bz - az;
        const len2 = dx * dx + dz * dz || 1;
        const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - outer - X0) / CELL));
        const c1 = Math.min(COLS - 1, Math.ceil((Math.max(ax, bx) + outer - X0) / CELL));
        const r0 = Math.max(0, Math.floor((Math.min(az, bz) - outer - Z0) / CELL));
        const r1 = Math.min(ROWS - 1, Math.ceil((Math.max(az, bz) + outer - Z0) / CELL));
        for (let r = r0; r <= r1; r++) {
          const z = Z0 + r * CELL;
          for (let c = c0; c <= c1; c++) {
            const k = r * COLS + c;
            if (!isCell[k]) continue;
            const x = X0 + c * CELL;
            const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / len2));
            const d = Math.hypot(x - ax - dx * t, z - az - dz * t);
            if (d > outer) continue;
            const h = road.heights[i - 1] + (road.heights[i] - road.heights[i - 1]) * t;
            if (pass === 0) {
              if (d - half < nearD[k]) {
                nearD[k] = d - half;
                nearH[k] = h;
              }
            } else if (Math.abs(h - nearH[k]) <= BLEND_LEVEL) {
              const w = (1 - smoothstep(half, outer, d)) / (0.5 + d) ** 2 + 1e-9;
              sum[k] += w * h;
              total[k] += w;
            }
          }
        }
      }
    }
  };
  visit(0);
  visit(1);
  const out = terrain.slice();
  for (const k of cells) out[k] = total[k] > 0 ? sum[k] / total[k] : Math.max(QUAY_LEVEL, terrain[k]);
  return out;
}
