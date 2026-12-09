/**
 * Road heights as one network solve (heights.ts), and the street surface carved from them, in the
 * core's build and every lattice square's. Every road (ground street, freeway, deck) is a profile
 * over its stations; stations OSM draws as one point share a height; a road ending on another's
 * side lies on it; where one road's ribbon lies on another's, the two either share a level (a
 * junction, a merge, a carriageway drawn over its twin) or the upper one, a deck, keeps its
 * clearance over the lower one. Ground roads follow the bare earth (a covered freeway hardly: the
 * DEM over it is the street or the building), decks are as straight as their landings and
 * clearances allow, and every road keeps the grade and the crest and sag limits of its class at
 * its design speed. On by default (ROAD_SOLVER=0: off).
 *
 * The terrain then follows the solved roads: each street cell takes the height of the roads at its
 * level whose ribbon covers it, weighted toward the nearest, so a junction is one surface and a
 * road beside another level stays its own (the cliff between them is the retaining wall).
 */
import { CELL, COLS, ROWS, X0, Z0, sampleGrid, smoothstep, type Tags } from './mapdata.ts';
import { solveHeights, type Profile, type Ref, type Relation } from './heights.ts';
import { deckFloors, EDGE_REACH, fitDeckJunctions, flatPad, isDrivableCover, isTunnel, pinnedDecks, QUAY_LEVEL, type Road } from './streets.ts';

/** What the solve needs of a road: the core's streets.ts Road and the region's highways.ts RegRoad both are. */
export interface NetRoad {
  way: { id: number; tags: Tags };
  name: string;
  width: number;
  bridge: boolean;
  /** A street span over a covered freeway (streets.ts spanCovers): a deck on the lid the bare earth holds. */
  overCover?: boolean;
  layer: number;
  pts: [number, number][];
  heights: number[];
}

/** A deck's lowest top per station (-Infinity: none) and the steepest grade it climbs at. */
export interface DeckFloor {
  floor: Float64Array;
  grade: number;
}

export interface NetworkInput<R extends NetRoad> {
  /** The bare earth. */
  ground: (x: number, z: number) => number;
  floors: ReadonlyMap<R, DeckFloor>;
  /** No ground road below this (m). */
  quay?: number;
  /**
   * Roads whose heights stand: a lattice square's runs of a structure solved once over its whole
   * length (streets.ts pinnedDecks). Every station keeps its height; the roads around it meet it.
   */
  held?: ReadonlySet<R>;
}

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
/**
 * A ground road's target is the bare earth along it smoothed by a Gaussian this wide (m): lidar
 * noise, curbs and parked cars go, hills stay. Freeways smooth over more road. The smoothing is
 * locally linear (a weighted line fit at each station, not a weighted mean), so a road's end on a
 * slope keeps the slope's height: OSM splits a street at every junction, and a mean taken from one
 * side only would sink the top end of every block and lift the bottom one by most of σ·grade.
 */
const SMOOTH: Record<string, number> = { motorway: 30, trunk: 30, motorway_link: 20, trunk_link: 20 };
const STREET_SMOOTH = 10;
/**
 * Bending stiffness by class: wavelengths below about this (m) cost more to bend than to leave
 * the target. A street's, with its target's smoothing, grades it as the old masked blur of the
 * street surface did (σ ≈ 11 m), only along the road and at its own level. A freeway's target is
 * smoothed over more road already, and its bend limit at design speed is the tighter rule. A deck
 * (held by nothing but its ends and clearances) is the least-bent line between them.
 */
const BEND_LENGTH: Record<string, number> = { motorway: 15, trunk: 15, motorway_link: 15, trunk_link: 15 };
const STREET_BEND_LENGTH = 20;
/** The bend across a joint reads stations at least this far (m) either side of it, as within a road (heights.ts)… */
const BEND_SPAN = 2;
/** …between two road ends that run on into each other (directions within about 20°)… */
const RUNS_ON = 0.94;
/** …and gives way at the price a bend within a road does (heights.ts). */
const BEND_PENALTY = 1e2;
/** Pull of a ground road toward the bare earth, per metre of road… */
const GROUND_WEIGHT = 1;
/** …and of a covered freeway's, whose bare earth is the lid, the street or the building over it. */
const COVERED_WEIGHT = 0.002;
/** A deck's pull toward the ground under it: just enough to hold a deck nothing else holds. */
const DECK_WEIGHT = 1e-6;
/** A deck end that lands on nothing sits on the ground under it this firmly. */
const LOOSE_END_WEIGHT = 1;
/** …and one left standing more than this (m) over the ground there is closed by a barricade. */
const CLOSED_DROP = 0.5;
/** A car's headroom under a deck: 16 ft. */
const HEADROOM = 4.9;
/** Deck top over the roadway under it: the headroom plus the 1.3 m deck. */
const CLEARANCE = HEADROOM + 1.3;
/** A deck whose run passes this near (m) the road under it meets it at grade. */
const MEETS_LEVEL = 0.5;
/** The Ship Canal Bridge's express deck rides one structure (8 m) under its mainline. */
const SHIP_CANAL_STACK = 8;
/** …wherever the two are this close in plan (m): OSM draws them about 8 m apart, side by side. */
const SHIP_CANAL_REACH = 16;
/** A road end this far (m) past another road's roadway edge, at its level, lies on it. */
const END_REACH = 2;
/**
 * …a deck end at a different level only if their grounds are this close (m); a street end on a
 * street only if its ground is this close to the street's, or no steeper from it than a street
 * climbs (STREET_GRADE).
 */
const END_LEVEL = 1.5;
/** A deck end lands on another road's end this near (m), or on another deck's side this near its centreline. */
const END_SNAP = 4;
const DECK_SIDE = 1.5;
/** What a metre of a landing left open costs (heights.ts penalties): a street end guessed onto a deck's side gives way first. */
const LANDING_PENALTY = 1e3;
const LOOSE_PENALTY = 10;
/**
 * A deck landing where its run line descends keeps above that line's landing height over its last
 * this much (m), to within APPROACH_SLACK: otherwise the bend across its landing (onto a street
 * that climbs on) bent the whole free deck into a sag under its landing that climbed back into it
 * (the SR 520 ramp to Montlake Blvd, 1.8 m under its landing).
 */
const APPROACH = 60;
const APPROACH_SLACK = 0.2;
/** Two roads joined at a point share a level where their ribbons overlap this near (m) it, parting beyond… */
const JOINED_NEAR = 20;
const JOINED_FAR = 60;
/** Two roads run alongside when their directions are within about 35° (|cos| above this). */
const ALONGSIDE = 0.8;
/** Ground roads alongside each other this near (m, edge to edge) share a level, fully when their edges touch. */
const NEAR_GAP = 4;
/** …while the bare earth has them within this (m) of each other, and not at all from twice that… */
const NEAR_LEVEL = 1;
/** …or within this when their roadways lap. */
const LAPPING_LEVEL = 2;
/**
 * The terrain grid stands a wall between two levels over about two cells (m). Ground roads at one
 * OSM level whose lanes have less room than that between them (a split-level street drawn as two
 * ways, OSM's widths lapping) share a level whatever the bare earth's step, up to WALL_STEP (and
 * not from WALL_FADE more): a wall there would stand in their lanes. A taller step is a real
 * retaining wall between two streets (31st Ave S's upper and lower ways at S King St, 8 m).
 */
const WALL_ROOM = 4;
const WALL_STEP = 6;
const WALL_FADE = 2;
/** A car's lanes reach to this far (m) inside its roadway's edge, and at least this far out from its centreline. */
const LANE_MARGIN = 1.9;
const LANE_REACH = 1.8;
/** …with this weight, as do overlapping roads at one level. */
const SHARE_WEIGHT = 30;
/** A deck within this far (m) of an end it lands on is landing: a road under it rides up to it instead of passing under. */
const LANDING = 8;
/** …when the two grounds there are within this (m): a deck landing a kerb's height over the road, not one passing over it. */
const RIDE_LEVEL = 1.5;
/** Freeways and their ramps. */
const FREEWAY = /^(motorway|trunk)(_link)?$/;
/** Street cells blend the roads covering them whose heights there are this close (m); further apart they are another level. */
const BLEND_LEVEL = 1;
/** Passes of the seam blur over the street cells (2 m each): grades a seam out over about 6 m. */
const SEAM_PASSES = 10;
/** Passes of the bare-earth blur (the old street surface's, σ ≈ 11 m) whose fall across a roadway its cells keep. */
const CROSS_PASSES = 45;
/** A deck's landing stub ranks after every roadway and freeway pad (ranks run -10·level + depth): it lays only cells none of them holds. */
const STUB_RANK = 50;
/** A deck landing on a ground road eases onto the street surface over this far (m). */
const DECK_EASE = 12;
/**
 * …and a freeway's deck carrying on the freeway it lands on takes that roadway's fall across where
 * it lifts its edge more than this (m); less is the surface's grain, not a fall (a 0.08 m twist laid
 * into the West Seattle Bridge's deck end at 1080,4519 stood a 0.16 m step on it).
 */
const BANK_MIN = 0.1;
/** …fitted as a line across the lanes, which no sample there may leave by more than this (m). */
const PLANE_FIT = 0.15;
/** …and lays the street surface under its last this much (m), so the ground there is its approach, not a lip. */
const LANDING_STUB = 6;
/**
 * A ground road's cells under the deck it runs onto stay its own this far (m) past its end: the
 * heightfield's cell diagonal, so the slope down to a lower roadway there starts under the deck,
 * not in the road's last metre (Eastlake Ave NE onto its span over NE Campus Pkwy).
 */
const PAST_LANDING = CELL * Math.SQRT2;
/** Spatial hash cell (m). */
const HASH = 16;

const highway = (r: NetRoad) => r.way.tags.highway ?? '';
/** A bore through a hill (deeper than a covered freeway): its bare earth is the hill over it. */
const isBore = (r: NetRoad) => isTunnel(r.way.tags) && !isDrivableCover(r.way.tags);
/** OSM's level: decks above the ground, covered freeways and bores under it; ground roads are all on the terrain. */
const levelOf = (r: NetRoad) => (r.bridge ? Math.max(1, r.layer) : isTunnel(r.way.tags) ? Math.min(-1, r.layer) : 0);
/** How far (m) a road's lanes reach out from its centreline. */
const laneReach = (r: NetRoad) => Math.max(LANE_REACH, r.width / 2 - LANE_MARGIN);
const pointKey = (x: number, z: number) => `${Math.round(x * 100)},${Math.round(z * 100)}`;

function arcLengths(pts: [number, number][]): Float64Array {
  const s = new Float64Array(pts.length);
  for (let i = 1; i < pts.length; i++) s[i] = s[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return s;
}

/** The bare earth under a station: the median of five points across the roadway, so a curb or a car in the lidar is not the road. */
function groundUnder(ground: (x: number, z: number) => number, road: NetRoad, i: number): number {
  const [x, z] = road.pts[i];
  const [ax, az] = road.pts[Math.max(0, i - 1)];
  const [bx, bz] = road.pts[Math.min(road.pts.length - 1, i + 1)];
  const len = Math.hypot(bx - ax, bz - az) || 1;
  const nx = -(bz - az) / len;
  const nz = (bx - ax) / len;
  const samples = [-0.4, -0.2, 0, 0.2, 0.4].map((f) => ground(x + nx * f * road.width, z + nz * f * road.width)).sort((a, b) => a - b);
  return samples[2];
}

/** Every road segment in a spatial hash, to find the roads over or under a point. */
class SegmentHash {
  private readonly cells = new Map<string, number[]>();
  readonly segs: { road: number; i: number }[] = [];
  constructor(private readonly roads: NetRoad[]) {
    roads.forEach((road, k) => {
      // Every query reaches at most a roadway's half width plus another's and NEAR_GAP past it.
      const pad = road.width / 2 + 12 + NEAR_GAP;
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

  /**
   * The nearest point of each road (other than `skip`) whose centreline passes within `reach(road)`
   * of (x, z); `beyond`: that point is the road's end and (x, z) lies past it, off its square end.
   */
  nearest(x: number, z: number, skip: number, reach: (road: NetRoad) => number): Map<number, { ref: Ref; d: number; dx: number; dz: number; beyond: boolean }> {
    const out = new Map<number, { ref: Ref; d: number; dx: number; dz: number; beyond: boolean }>();
    for (const id of this.cells.get(`${Math.floor(x / HASH)},${Math.floor(z / HASH)}`) ?? []) {
      const { road: k, i } = this.segs[id];
      if (k === skip) continue;
      const road = this.roads[k];
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      const vx = bx - ax;
      const vz = bz - az;
      const len2 = vx * vx + vz * vz || 1;
      const along = ((x - ax) * vx + (z - az) * vz) / len2;
      const t = Math.min(1, Math.max(0, along));
      const d = Math.hypot(x - ax - vx * t, z - az - vz * t);
      if (d > reach(road)) continue;
      const prev = out.get(k);
      if (prev && prev.d <= d) continue;
      const len = Math.sqrt(len2) || 1;
      const beyond = (i === 1 && along < 0) || (i === road.pts.length - 1 && along > 1);
      out.set(k, { ref: { p: k, i: i - 1, t }, d, dx: vx / len, dz: vz / len, beyond });
    }
    return out;
  }
}

/** Height of a ref in solved or estimated per-road heights. */
const heightAt = (h: ArrayLike<number>[], ref: Ref) => {
  const t = ref.t ?? 0;
  return t > 0 ? h[ref.p][ref.i] * (1 - t) + h[ref.p][ref.i + 1] * t : h[ref.p][ref.i];
};

/**
 * Each road's first estimate: the bare earth under a ground road; under a deck or a bore (`free`),
 * the line of its run between the grounds the run lands on. The free roads are one network joined
 * where they share a point; a point a held road shares, or a run end that meets nothing (a tunnel
 * mouth, the map's edge, a deck's side), is pinned at its ground, and every other joint takes the
 * mean of its neighbours weighted by nearness (straight along each chain, a blend where ramps
 * branch). The solve pulls a deck toward this line, not toward the ground under it: so weak a pull
 * is nothing to a short deck, but a run long enough to bend cheaply sagged toward the ground
 * (I-5's viaduct along Eastlake lay 9 to 15 m under its landings' line).
 */
function runLines(roads: NetRoad[], bare: readonly ArrayLike<number>[], free: boolean[]): ArrayLike<number>[] {
  const users = new Map<string, number[]>();
  roads.forEach((road, p) => road.pts.forEach(([x, z]) => {
    const key = pointKey(x, z);
    const list = users.get(key);
    if (list) list.push(p);
    else users.set(key, [p]);
  }));
  const nodeOf = new Map<string, number>();
  const value: number[] = [];
  const pinned: boolean[] = [];
  const links: [number, number][][] = [];
  /** Each free road's joints: its ends and every station another road shares, with their nodes. */
  const knots = roads.map(() => [] as { i: number; node: number }[]);
  const arcs = roads.map((road, p) => (free[p] ? arcLengths(road.pts) : null));
  roads.forEach((road, p) => {
    const s = arcs[p];
    if (!s) return;
    const last = road.pts.length - 1;
    road.pts.forEach(([x, z], i) => {
      const key = pointKey(x, z);
      const list = users.get(key)!;
      if (i !== 0 && i !== last && list.every((q) => q === p)) return;
      let node = nodeOf.get(key);
      if (node === undefined) {
        node = value.length;
        nodeOf.set(key, node);
        // A point a ground road holds is that road's ground.
        const held = list.find((q) => !free[q]);
        pinned.push(held !== undefined);
        value.push(held !== undefined ? bare[held][roads[held].pts.findIndex((pt) => pointKey(pt[0], pt[1]) === key)] : bare[p][i]);
        links.push([]);
      }
      const k = knots[p];
      const prev = k[k.length - 1];
      if (prev && prev.node !== node) {
        const w = 1 / Math.max(0.1, s[i] - s[prev.i]);
        links[prev.node].push([node, w]);
        links[node].push([prev.node, w]);
      }
      k.push({ i, node });
    });
  });
  links.forEach((list, n) => {
    if (list.length <= 1) pinned[n] = true;
  });
  // Gauss-Seidel over the joints: a few thousand of them, chains of tens.
  for (let iter = 0; iter < 20000; iter++) {
    let change = 0;
    for (let n = 0; n < value.length; n++) {
      if (pinned[n]) continue;
      let sw = 0;
      let sv = 0;
      for (const [m, w] of links[n]) {
        sw += w;
        sv += w * value[m];
      }
      const v = sv / sw;
      change = Math.max(change, Math.abs(v - value[n]));
      value[n] = v;
    }
    if (change < 1e-4) break;
  }
  const lines = roads.map((road, p) => (arcs[p] ? new Array<number>(road.pts.length) : bare[p])) as number[][];
  roads.forEach((_, p) => {
    const s = arcs[p];
    if (!s) return;
    const k = knots[p];
    // Every station lies between two knots (a road's ends are knots); a one-point road keeps its first.
    lines[p].fill(value[k[0].node]);
    for (let j = 1; j < k.length; j++) {
      const a = k[j - 1];
      const b = k[j];
      const span = s[b.i] - s[a.i] || 1;
      for (let i = a.i; i <= b.i; i++) lines[p][i] = value[a.node] + ((value[b.node] - value[a.node]) * (s[i] - s[a.i])) / span;
    }
  });
  return lines;
}

export interface RoadSolve<R extends NetRoad = NetRoad> {
  profiles: number;
  stations: number;
  joins: number;
  hard: number;
  soft: number;
  iterations: number;
  primal: number;
  converged: boolean;
  /** The worst limits that could not hold, described. */
  violations: string[];
  /** Deck and bore ends that land on nothing (a tunnel mouth, the map's edge). */
  loose: { road: R; end: 0 | 1 }[];
  ms: number;
}

/**
 * Solve every road's heights over the bare earth and set them on the roads. Returns what the
 * solve did.
 */
export function solveRoadHeights<R extends NetRoad>(roads: R[], input: NetworkInput<R>): RoadSolve<R> {
  const t0 = performance.now();
  const floors = input.floors;
  const levels = roads.map(levelOf);
  // First estimates, to tell which way two roads meet: ground roads on the bare earth, decks and
  // bores on the line of their run between the grounds it lands on, which is also what the solve
  // pulls them toward.
  // A held road's heights are its estimate and its ground: the roads meeting it read them.
  const held = input.held;
  const bare = roads.map((road) => (held?.has(road) ? road.heights.slice() : road.pts.map((_, i) => groundUnder(input.ground, road, i))));
  const free = roads.map((road) => !held?.has(road) && ((road.bridge && !road.overCover) || isBore(road)));
  const estimate = runLines(roads, bare, free);

  const profiles: Profile[] = roads.map((road, p) => {
    const n = road.pts.length;
    const s = arcLengths(road.pts);
    const hw = highway(road);
    const speed = DESIGN_SPEED[hw] ?? STREET_SPEED;
    const covered = isTunnel(road.way.tags) && isDrivableCover(road.way.tags);
    // Decks and bores are held by their ends and the roads they meet, not by the ground under them.
    // A street span over a covered freeway is a street on its lid, which the bare earth holds.
    const ground = bare[p];
    const sigma = SMOOTH[hw] ?? STREET_SMOOTH;
    const target = free[p] ? Float64Array.from(estimate[p]) : Float64Array.from(s, (si) => {
      // Weighted least squares of ground = a + b·(s - si); the target is a.
      let w0 = 0;
      let w1 = 0;
      let w2 = 0;
      let g0 = 0;
      let g1 = 0;
      for (let j = 0; j < n; j++) {
        const d = s[j] - si;
        if (Math.abs(d) > 3 * sigma) continue;
        const w = Math.exp((-d * d) / (2 * sigma * sigma));
        w0 += w;
        w1 += w * d;
        w2 += w * d * d;
        g0 += w * ground[j];
        g1 += w * d * ground[j];
      }
      const det = w0 * w2 - w1 * w1;
      // Too few stations spread along the road to fit a line (a short stub): the mean.
      return det > 1e-6 * w0 * w0 * sigma * sigma ? (g0 * w2 - g1 * w1) / det : g0 / w0;
    });
    const weight = new Float64Array(n).fill(free[p] ? DECK_WEIGHT : covered ? COVERED_WEIGHT : GROUND_WEIGHT);
    const profile: Profile = {
      s,
      target,
      weight,
      stiff: GROUND_WEIGHT * ((BEND_LENGTH[hw] ?? STREET_BEND_LENGTH) / (2 * Math.PI)) ** 4,
      bend: BEND_ACCEL / (speed * speed),
      grade: GRADE[hw] ?? STREET_GRADE,
      at: Float64Array.from(road.pts.flat()),
    };
    if (road.bridge) {
      const deck = floors.get(road);
      if (deck) {
        profile.lower = deck.floor;
        profile.grade = Math.min(profile.grade!, deck.grade);
      }
    } else if (!free[p]) {
      profile.lower = new Float64Array(n).fill(input.quay ?? -Infinity);
      // A covered freeway's bare earth is no floor (Freeway Park's lid, the Convention Center's street): it can only go down from it.
      if (covered) profile.upper = target.slice();
    }
    // A held road keeps its heights. Its limits stay: the bend across a joint where a road runs on
    // from it reads them.
    if (held?.has(road)) {
      profile.lower = Float64Array.from(road.heights);
      profile.upper = profile.lower;
    }
    return profile;
  });
  // A street span over a covered freeway lies on the lid, which 3DEP strips: its bare earth is the
  // trench wherever the lidar saw through (SR 520 under the Montlake lid, 6 m under Montlake Blvd).
  // Its target is the line of its run between the streets it joins, at their fitted levels (not
  // the bare earth at one point: Montlake Blvd's end stood 1.1 m over E Lake Washington Blvd), or
  // the bare earth where that stands higher; the span's estimate is its lid too.
  const lid = roads.map((road) => !!road.overCover);
  const lidLines = runLines(roads, profiles.map((pr) => pr.target), free.map((f, p) => f || lid[p]));
  roads.forEach((_, p) => {
    if (!lid[p]) return;
    const { target } = profiles[p];
    target.forEach((h, i) => (target[i] = Math.max(h, lidLines[p][i])));
    estimate[p] = target;
  });
  // A covered freeway's line between the open roads it runs on from: its bare earth is its lid, so
  // where it passes under an open carriageway that line, not the lid, says how far under it runs.
  const coverLine = runLines(roads, bare, roads.map((road, p) => free[p] || (isTunnel(road.way.tags) && isDrivableCover(road.way.tags))));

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
  const neighbours = roads.map(() => new Set<number>());
  for (const pair of shared.keys()) {
    const [a, b] = pair.split(',').map(Number);
    neighbours[a].add(b);
    neighbours[b].add(a);
  }
  const sharedPoints = (a: number, b: number) => shared.get(a < b ? `${a},${b}` : `${b},${a}`) ?? [];
  const lengths = profiles.map((pr) => pr.s[pr.s.length - 1]);
  const meetingsOf = new Map<string, [number, number, number][]>();
  /**
   * The points where two roads meet, directly or through roads between them shorter than
   * JOINED_FAR in all (a deck and the ground street it continues as, split by short ways at a
   * bridge's end), each with the length of the roads between: their ribbons share a level near
   * those, and neither passes over the other.
   */
  const meetings = (a: number, b: number) => {
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    const known = meetingsOf.get(key);
    if (known) return known;
    const pts: [number, number, number][] = sharedPoints(a, b).map(([x, z]) => [x, z, 0]);
    // Roads between, each with the road after `a` its chain starts with and the chain's length.
    const via = new Map<number, { first: number; length: number }>();
    const queue: number[] = [];
    for (const c of neighbours[a]) {
      if (c === b || lengths[c] >= JOINED_FAR) continue;
      via.set(c, { first: c, length: lengths[c] });
      queue.push(c);
    }
    for (let k = 0; k < queue.length; k++) {
      const c = queue[k];
      const { first, length } = via.get(c)!;
      if (neighbours[b].has(c)) for (const [x, z] of [...sharedPoints(a, first), ...sharedPoints(b, c)]) pts.push([x, z, length]);
      for (const d of neighbours[c]) {
        if (d === a || d === b) continue;
        const next = length + lengths[d];
        const seen = via.get(d);
        if (next >= JOINED_FAR || (seen && seen.length <= next)) continue;
        via.set(d, { first, length: next });
        queue.push(d);
      }
    }
    meetingsOf.set(key, pts);
    return pts;
  };
  const hash = new SegmentHash(roads);
  const relations: Relation[] = [];
  const soft = (a: Ref, b: Ref, weight: number) =>
    relations.push({ terms: [{ ref: a, c: 1 }, { ref: b, c: -1 }], lo: 0, hi: 0, weight });

  // A road that runs on as another one at a shared end (OSM splits a street at junctions, a deck
  // from its approach) bends across the joint as within either: the bending cost and the bend
  // limit span the joint, so a street is as smooth through its splits as between them.
  for (const list of at.values()) {
    // Each road end here: the station BEND_SPAN m in (or the far end) and the direction to it.
    const ends = list.flatMap(({ p, i }) => {
      const n = roads[p].pts.length;
      if (n < 2 || (i !== 0 && i !== n - 1)) return [];
      const s = profiles[p].s;
      const step = i === 0 ? 1 : -1;
      let j = i + step;
      while (j + step >= 0 && j + step < n && Math.abs(s[j] - s[i]) < BEND_SPAN) j += step;
      const d = Math.max(1e-3, Math.abs(s[j] - s[i]));
      const [x, z] = roads[p].pts[i];
      return [{ p, i, j, d, dx: (roads[p].pts[j][0] - x) / d, dz: (roads[p].pts[j][1] - z) / d }];
    });
    const pairs: [number, number, number][] = [];
    for (let a = 0; a < ends.length; a++) {
      for (let b = a + 1; b < ends.length; b++) {
        const cos = ends[a].dx * ends[b].dx + ends[a].dz * ends[b].dz;
        if (ends[a].p !== ends[b].p && cos < -RUNS_ON) pairs.push([cos, a, b]);
      }
    }
    const used = new Set<number>();
    for (const [, a, b] of pairs.sort((u, v) => u[0] - v[0])) {
      if (used.has(a) || used.has(b)) continue;
      used.add(a);
      used.add(b);
      const [A, B] = [ends[a], ends[b]];
      const terms = [
        { ref: { p: A.p, i: A.j }, c: 2 / (A.d * (A.d + B.d)) },
        { ref: { p: A.p, i: A.i }, c: -2 / (A.d * B.d) },
        { ref: { p: B.p, i: B.j }, c: 2 / (B.d * (A.d + B.d)) },
      ];
      const limit = Math.min(profiles[A.p].bend as number, profiles[B.p].bend as number);
      relations.push({ terms, lo: 0, hi: 0, weight: ((profiles[A.p].stiff + profiles[B.p].stiff) / 2) * ((A.d + B.d) / 2) });
      relations.push({ terms, lo: -limit, hi: limit, penalty: BEND_PENALTY });
    }
  }

  // Road ends OSM leaves loose beside another road: they lie on it. A deck end lands on another
  // road's end nearby, or on a deck's side at its level; a ground street's end on any ground road
  // it runs into, or on a deck's side when the deck's straight grade there is near the street's.
  const landed = roads.map(() => [false, false]);
  const loose: { road: R; end: 0 | 1 }[] = [];
  roads.forEach((road, p) => {
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : road.pts.length - 1;
      const [x, z] = road.pts[i];
      const users = at.get(pointKey(x, z))!;
      if (users.some((r) => r.p !== p)) {
        if (road.bridge && users.some((r) => !roads[r.p].bridge)) landed[p][e] = true;
        continue;
      }
      let best: { ref: Ref; d: number; price: number } | null = null;
      for (const [q, hit] of hash.nearest(x, z, p, (o) => o.width / 2 + END_REACH)) {
        const other = roads[q];
        if (other.way.id === road.way.id && Math.abs(hit.ref.i - (e === 0 ? 0 : other.pts.length - 1)) < 2) continue;
        let found: { ref: Ref; d: number; price: number } | null = null;
        if (road.bridge) {
          const last = other.pts.length - 1;
          for (const j of [0, last]) {
            const d = Math.hypot(other.pts[j][0] - x, other.pts[j][1] - z);
            if (d <= END_SNAP && (!other.bridge || levels[q] === levels[p]) && (!found || d < found.d)) found = { ref: { p: q, i: j }, d, price: LANDING_PENALTY };
          }
          if (!found && other.bridge && levels[q] === levels[p] && hit.d <= DECK_SIDE) found = { ref: hit.ref, d: hit.d, price: LANDING_PENALTY };
        } else if (!other.bridge) {
          // A street end lies on a street at its level only where the bare earth has it there:
          // Dexter Way N comes out of its tunnel 5 m under Aurora Ave N, 8 m from its centreline,
          // and landed on Aurora its first 10 m climbed those 5 m into a launch ramp.
          const step = Math.abs(estimate[p][i] - heightAt(estimate, hit.ref));
          if (levels[q] === levels[p] && step <= Math.max(END_LEVEL, STREET_GRADE * hit.d)) found = { ref: hit.ref, d: hit.d, price: LANDING_PENALTY };
        } else if (hit.d > other.width / 2 - 0.5 && Math.abs(estimate[p][i] - heightAt(estimate, hit.ref)) <= END_LEVEL) {
          found = { ref: hit.ref, d: hit.d, price: LOOSE_PENALTY };
        }
        if (found && (!best || found.d < best.d)) best = found;
      }
      if (best) {
        relations.push({ terms: [{ ref: { p, i }, c: 1 }, { ref: best.ref, c: -1 }], lo: 0, hi: 0, penalty: best.price });
        if (road.bridge && !roads[best.ref.p].bridge) landed[p][e] = true;
      } else if ((road.bridge || isBore(road)) && !held?.has(road)) {
        // Lands on nothing (a tunnel mouth, the map's edge): it rests on the ground there.
        profiles[p].weight[i] = LOOSE_END_WEIGHT;
        loose.push({ road, end: e });
      }
    }
  });
  // A landed deck's approach keeps above its landing where its run line descends to it, and no
  // further under it than its run line where it climbs (APPROACH): against the landing as solved,
  // since the run line pins a landing at the bare earth and the street there may stand higher.
  roads.forEach((road, p) => {
    if (!free[p] || !road.bridge) return;
    const { s } = profiles[p];
    const last = road.pts.length - 1;
    for (const e of [0, 1] as const) {
      if (!landed[p][e]) continue;
      const end = e === 0 ? 0 : last;
      for (let i = 0; i <= last; i++) {
        if (i === end || Math.abs(s[i] - s[end]) > APPROACH) continue;
        const lo = Math.min(0, estimate[p][i] - estimate[p][end]) - APPROACH_SLACK;
        relations.push({ terms: [{ ref: { p, i }, c: 1 }, { ref: { p, i: end }, c: -1 }], lo, hi: Infinity });
      }
    }
  });

  // Where one road's ribbon lies on another's.
  /** Arc length (m) along its road at a ref. */
  const arcAt = (ref: Ref) => {
    const s = profiles[ref.p].s;
    return ref.t ? s[ref.i] + ref.t * (s[ref.i + 1] - s[ref.i]) : s[ref.i];
  };
  /** Road p ends within JOINED_NEAR of arc length `at`, at a point whose roadway laps road q's. */
  const endsOn = (p: number, q: number, at: number) => ([0, 1] as const).some((e) => {
    const s = profiles[p].s;
    if ((e === 0 ? at : s[s.length - 1] - at) >= JOINED_NEAR) return false;
    const [x, z] = roads[p].pts[e === 0 ? 0 : roads[p].pts.length - 1];
    const hit = hash.nearest(x, z, p, (o) => (o === roads[q] ? (o.width + roads[p].width) / 2 : -1)).get(q);
    return !!hit && !hit.beyond;
  });
  const isShipCanal = (r: NetRoad) => r.name.includes('Ship Canal Bridge');
  /** The roads whose centrelines pass within END_SNAP of deck p's end e: they leave the junction it lands in. */
  const leaving = new Map<number, Set<number>>();
  const leavesLanding = (p: number, e: 0 | 1, q: number) => {
    let near = leaving.get(2 * p + e);
    if (!near) {
      const [x, z] = roads[p].pts[e === 0 ? 0 : roads[p].pts.length - 1];
      near = new Set(hash.nearest(x, z, p, () => END_SNAP).keys());
      leaving.set(2 * p + e, near);
    }
    return near.has(q);
  };
  roads.forEach((road, p) => {
    road.pts.forEach(([x, z], i) => {
      const [ax, az] = road.pts[Math.max(0, i - 1)];
      const [bx, bz] = road.pts[Math.min(road.pts.length - 1, i + 1)];
      const len = Math.hypot(bx - ax, bz - az) || 1;
      // Ground roads beside each other are looked at further out: the grid between them can only
      // slope across a cell or two, so roads that near share a level too. Decks beside each other
      // are looked at as far as their roadways reach: lapping decks are one surface.
      const reach = (o: NetRoad) => o.width / 2 + (road.bridge && o.bridge ? road.width / 2 + 0.5 : road.bridge || o.bridge ? 0.5 : road.width / 2 + NEAR_GAP + 2);
      for (const [q, hit] of hash.nearest(x, z, p, reach)) {
        // Past another road's end is off its roadway (its end is square): a station of the street
        // it runs on as, or of the one it ends at, is not on it.
        if (hit.beyond) continue;
        const other = roads[q];
        const inside = hit.d <= other.width / 2;
        const overlapping = hit.d <= other.width / 2 + 0.5;
        let joined = Infinity;
        for (const [jx, jz, between] of meetings(p, q)) joined = Math.min(joined, Math.hypot(jx - x, jz - z) + between);
        const atJoin = joined < JOINED_FAR && inside ? 1 - smoothstep(JOINED_NEAR, JOINED_FAR, joined) : 0;
        // One level, or alongside each other on the terrain grid, which holds one height at a
        // point. Crossing it at another level, the higher keeps the grid (solvedStreets).
        const alongside = Math.abs(((bx - ax) * hit.dx + (bz - az) * hit.dz) / len) > ALONGSIDE;
        const edgeGap = hit.d - other.width / 2 - road.width / 2;
        // Carriageways side by side are one level whatever OSM's layers say (I-5's express lanes,
        // layer -1 under the Convention Center, beside the open mainline), unless one is a bore or
        // one passes under the other (below). A street beside a covered freeway is not: the
        // freeway's bare earth is that street.
        const carriageways = FREEWAY.test(highway(road)) && FREEWAY.test(highway(other)) && !isBore(road) && !isBore(other);
        // …and one drawn along over the other at another OSM level runs either centreline in the
        // other's lanes: a stack.
        const stacked = carriageways && alongside && levels[p] !== levels[q] && hit.d <= Math.max(laneReach(road), laneReach(other));
        // A covered carriageway whose roadway laps an open one's is not one roadway with it,
        // whatever their widths say, where its line between the open roads it runs on from passes
        // under the open one's bare earth: a wall stands between them, and the open one keeps its
        // clearance over it where they are stacked (liftOverLower decks it there). Sharing a level
        // stood the express lanes' reversible ramps under Eastlake Ave 2.7 m under the express
        // lanes they pass under, whose deck then hung in the ramps' lanes. Near where they meet,
        // and where the line runs at or over the open one's level, they share it as above: at the
        // express lanes' north portal (388,-743) the line stands over I-5's lanes, and keeping
        // those a clearance over it pulled the open express lanes 7 m down beside their ramp. So do
        // carriageways beside each other whose roadways do not lap: downtown the express lanes'
        // line runs 4.5 m under the mainline beside them (300,653), and leaving its level there
        // stood a crest in the express lanes (313,675).
        if (!road.bridge && !other.bridge && carriageways && alongside && edgeGap < 0 && levels[p] !== levels[q] && Math.max(levels[p], levels[q]) >= 0 && joined >= JOINED_FAR) {
          const [lowRef, highRef]: Ref[] = levels[p] < levels[q] ? [{ p, i }, hit.ref] : [hit.ref, { p, i }];
          if (heightAt(estimate, highRef) - heightAt(coverLine, lowRef) > RIDE_LEVEL) {
            if (stacked) relations.push({ terms: [{ ref: highRef, c: 1 }, { ref: lowRef, c: -1 }], lo: CLEARANCE, hi: Infinity });
            continue;
          }
        }
        if (!road.bridge && !other.bridge && alongside && (levels[p] === levels[q] || carriageways)) {
          // …where the bare earth has them at one level: further apart there is a wall between.
          // Roadways that lap have no room for a wall: they are one level over a wider step. Streets
          // whose lanes are too near for a wall share one over any step but a cliff's, near a join
          // or not (a freeway or ramp over another beside it is lifted onto a deck: liftOverLower).
          const step = Math.abs(estimate[p][i] - heightAt(estimate, hit.ref));
          const level = edgeGap < 0 ? LAPPING_LEVEL : NEAR_LEVEL;
          const near = (1 - smoothstep(0, NEAR_GAP, Math.max(0, edgeGap))) * (1 - smoothstep(level, 2 * level, step));
          const laneGap = hit.d - laneReach(road) - laneReach(other);
          const walled = FREEWAY.test(highway(road)) || FREEWAY.test(highway(other)) ? 0 : (1 - smoothstep(WALL_ROOM - 1, WALL_ROOM + 1, laneGap)) * (1 - smoothstep(WALL_STEP, WALL_STEP + WALL_FADE, step));
          const weight = Math.max(atJoin, near, walled);
          if (weight > 0) soft({ p, i }, hit.ref, SHARE_WEIGHT * weight);
          continue;
        }
        // Decks alongside at one level whose roadways lap are one surface there, near a join or
        // not: Montlake Blvd's carriageways over the SR 520 lid meet at both ends, and between the
        // joins' reach their lapping lanes stood 0.5 m apart, a ledge across the left lane.
        const lapping = road.bridge && other.bridge && alongside && levels[p] === levels[q] ? 1 - smoothstep(-0.5, 0.5, edgeGap) : 0;
        if (joined < JOINED_FAR || lapping > 0) {
          const weight = Math.max(atJoin, lapping);
          if (weight > 0) soft({ p, i }, hit.ref, SHARE_WEIGHT * weight);
          continue;
        }
        if (!overlapping) continue;
        if (levels[p] === levels[q]) {
          if (inside) soft({ p, i }, hit.ref, SHARE_WEIGHT);
          continue;
        }
        const [up, down] = levels[p] > levels[q] ? [p, q] : [q, p];
        const upRef: Ref = up === p ? { p, i } : hit.ref;
        const downRef: Ref = up === p ? hit.ref : { p, i };
        // A road at grade crossing a covered freeway (spanCovers leaves ramps at grade) lies on the
        // lid over it. Where the bare earth has it well over the freeway (the E Lake Washington Blvd
        // ramp over the Montlake ramp under the SR 520 lid) it keeps a deck's clearance, as a street
        // span does: otherwise both followed the bare earth to 2.5 m apart, under the car's roof.
        // Where the bare earth has them at one level the lid is newer than the lidar (the ramps
        // meeting on the lid at 24th Ave E; lifting them over the freeway stood that junction on a
        // 2.6 m embankment): the road stays at grade, open over the freeway, and at the freeway's
        // level where it crosses it just short of an end that lies on it, a junction on the lid at
        // the freeway's level. Left free, the E Lake Washington Blvd ramp came down off its clearance
        // over the Montlake ramp a metre over SR 520, 8 m short of the 24th Ave E junction.
        if (!roads[up].bridge) {
          if (alongside || !isTunnel(roads[down].way.tags) || !isDrivableCover(roads[down].way.tags)) continue;
          if (Math.abs(heightAt(estimate, upRef) - heightAt(estimate, downRef)) <= RIDE_LEVEL) {
            if (inside && endsOn(up, down, arcAt(upRef))) relations.push({ terms: [{ ref: upRef, c: 1 }, { ref: downRef, c: -1 }], lo: 0, hi: 0, penalty: BEND_PENALTY });
            continue;
          }
        }
        // A deck over a road OSM draws as a bridge at the deck's own layer (one groundBridges laid
        // on the ground: Edgar Martinez Dr S under the I-90 ramp it meets) is beside it, not over it.
        const lower = roads[down];
        if (!lower.bridge && lower.way.tags.bridge && lower.way.tags.bridge !== 'no' && Math.max(1, lower.layer) >= levels[up]) {
          if (inside) soft(upRef, downRef, SHARE_WEIGHT);
          continue;
        }
        // A road under a deck's landing (a freeway, the street a ramp lands beside) rides up onto
        // it: the deck is at its level there, not over it. So does any road leaving the junction
        // the deck lands in, whatever the bare earth says of their levels: OSM drew Denny Way's deck
        // over I-5 from a node 3 m short of Eastlake Ave's, where the express-lane ramp leaves, and
        // keeping its clearance over that ramp stood the deck's landing 6 m over the junction.
        let clearance = isShipCanal(roads[up]) && isShipCanal(roads[down]) ? SHIP_CANAL_STACK : CLEARANCE;
        if (!isTunnel(roads[down].way.tags)) {
          const us = arcAt(upRef);
          const ut = profiles[up].s[profiles[up].s.length - 1];
          const step = Math.abs(heightAt(estimate, upRef) - heightAt(estimate, downRef));
          // A deck whose run passes within MEETS_LEVEL of the road under it meets that road there,
          // landing or not: OSM's bridge over a street the bare earth has at its own level (the I-90
          // ramps over 3rd Ave S) is a junction, as the old deck layout had it. Not a carriageway it
          // is stacked on: I-5's southbound deck runs 340 m over the express lanes from Republican St
          // to Lakeview Blvd, its run line straight between landings 800 m apart, and where that line
          // passed their bare earth sharing their level sagged the deck to 0.4 m over them. Nor a
          // deck at a lower OSM level that it crosses: two decks OSM layers apart cross, one over
          // the other, however near their run lines pass (SR 99's decks over the West Seattle
          // Bridge's at x -425). Decks alongside still meet: a ramp's deck merging beside I-5's
          // southbound deck at its landing (1000,4790) is one roadway with it there.
          const meets = step <= MEETS_LEVEL && !roads[up].overCover && !stacked && !(roads[down].bridge && !alongside);
          const rides = (e: 0 | 1) => (e === 0 ? us : ut - us) < LANDING && landed[up][e] && (step <= RIDE_LEVEL || leavesLanding(up, e, down));
          if (meets || rides(0) || rides(1)) {
            if (inside) soft(upRef, downRef, SHARE_WEIGHT);
            continue;
          }
          // A deck stacked on the carriageway it lands beside (the southbound deck leaves the ground
          // beside the express lanes north of Republican St) climbs off it from its landing no faster than its
          // own grade and bend limits let it, the carriageway keeping to its ground: its clearance
          // eases in over that climb, which takes a smoothstep's 1.5·C/L slope and 6·C/L² bend.
          if (stacked) {
            const from = Math.min(landed[up][0] ? us : Infinity, landed[up][1] ? ut - us : Infinity);
            const climb = Math.max((1.5 * clearance) / profiles[up].grade!, Math.sqrt((6 * clearance) / (profiles[up].bend as number)));
            clearance *= smoothstep(LANDING, LANDING + climb, from);
          }
        }
        relations.push({ terms: [{ ref: upRef, c: 1 }, { ref: downRef, c: -1 }], lo: clearance, hi: Infinity });
      }
    });
  });
  // The Ship Canal Bridge's express deck: OSM draws it beside the mainline (layers 1-2 under 3),
  // where it runs one structure below it.
  roads.forEach((road, p) => {
    if (!road.bridge || !isShipCanal(road) || road.layer >= 3) return;
    road.pts.forEach(([x, z], i) => {
      for (const hit of hash.nearest(x, z, p, (o) => (o.bridge && isShipCanal(o) && o.layer >= 3 ? SHIP_CANAL_REACH : -1)).values()) {
        relations.push({ terms: [{ ref: hit.ref, c: 1 }, { ref: { p, i }, c: -1 }], lo: SHIP_CANAL_STACK, hi: Infinity, penalty: LOOSE_PENALTY });
      }
    });
  });

  const solution = solveHeights({ profiles, joins, relations }, { log: process.env.ROAD_SOLVER_LOG ? console.log : undefined });
  if (process.env.ROAD_SOLVER_DEBUG) {
    // ROAD_SOLVER_DEBUG=<way ids>: each such road's target, bounds and solved heights (every 16th
    // station), and every relation it takes part in.
    const ids = new Set(process.env.ROAD_SOLVER_DEBUG.split(',').map(Number));
    const every16 = (a: ArrayLike<number> | undefined) => (a ? Array.from(a).filter((_, i) => i % 16 === 0).map((v) => v.toFixed(1)).join(' ') : '-');
    roads.forEach((r, p) => {
      if (!ids.has(r.way.id)) return;
      const pr = profiles[p];
      console.log(`DEBUG ${r.way.id} weight ${pr.weight[0]} target ${every16(pr.target)} upper ${every16(pr.upper)} lower ${every16(pr.lower)} solved ${every16(solution.heights[p])}`);
    });
    for (const rel of relations) {
      if (!rel.terms.some((t) => ids.has(roads[t.ref.p].way.id))) continue;
      console.log(`DEBUG ${rel.weight !== undefined ? `soft ${rel.weight.toFixed(1)}` : `hard [${rel.lo}, ${rel.hi}]`} ${rel.terms.map((t) => { const r = roads[t.ref.p]; const [x, z] = r.pts[t.ref.i]; return `${t.c > 0 ? '+' : '-'}${r.name || r.way.tags.highway} ${r.way.id}${r.bridge ? 'B' : ''}L${levels[t.ref.p]}@${Math.round(x)},${Math.round(z)}=${heightAt(solution.heights, t.ref).toFixed(2)}`; }).join(' ')}`);
    }
  }
  roads.forEach((road, p) => {
    if (!held?.has(road)) road.heights = Array.from(solution.heights[p]);
  });
  const hard = relations.filter((r) => r.weight === undefined).length;
  const where = (p: number, i: number) => {
    const road = roads[p];
    const [x, z] = road.pts[Math.min(i, road.pts.length - 1)];
    return `${road.name || road.way.tags.ref || highway(road)} ${road.way.id}${road.bridge ? ' deck' : ''} @ ${Math.round(x)},${Math.round(z)}`;
  };
  const violations = solution.violations.slice(0, 12).map((v) => {
    if (v.kind !== 'relation') return `${v.kind} ${v.by.toFixed(3)} on ${where(v.p, v.i)}`;
    const rel = relations[v.p];
    return `${rel.terms.length === 3 ? 'bend across a joint' : rel.lo > 0 ? 'clearance' : 'landing'} ${v.by.toFixed(3)}: ${rel.terms.map((t) => where(t.ref.p, t.ref.i)).join(rel.terms.length === 3 ? ' / ' : ' over ')}`;
  });
  return {
    profiles: profiles.length,
    stations: profiles.reduce((n, p) => n + p.s.length, 0),
    joins: joins.length,
    hard,
    soft: relations.length - hard,
    iterations: solution.iterations,
    primal: solution.primal,
    converged: solution.converged,
    violations,
    loose,
    ms: performance.now() - t0,
  };
}

/** A solved ground road whose roadway comes within a terrain cell of a lower one's… */
const LIFT_REACH = CELL;
/** …is a deck this far (m) either side of where it does, a shorter ground stub than LIFT_STUB at an end or between joining it. */
const LIFT_MARGIN = 4;
const LIFT_STUB = 8;

/**
 * The terrain holds one height per cell: where the solve leaves a ground road's roadway within a
 * cell of another's but more than BLEND_LEVEL over it (a ramp climbing out of the I-5 trench
 * beside the mainline, OSM's widths lapping; a street beside a covered freeway), the cells
 * between would stand a wall in one road's lanes. Those stretches of the higher road become decks
 * at their solved heights, so each road has its own surface; the cells go to the lower road.
 * Stretches near where the two roads meet are left (they share a level there). Returns the
 * decks made.
 */
function liftOverLower(roads: Road[]): Set<Road> {
  const ground = roads.filter((r) => !r.bridge && r.pts.length >= 2 && !isBore(r));
  const hash = new SegmentHash(ground);
  const heights = ground.map((r) => r.heights);
  const shared = new Map<string, number[]>();
  ground.forEach((r, k) => r.pts.forEach(([x, z]) => {
    const key = pointKey(x, z);
    const list = shared.get(key);
    if (list) list.push(k);
    else shared.set(key, [k]);
  }));
  /** The points each road shares with others, by the other road. */
  const meets = ground.map(() => new Map<number, [number, number][]>());
  ground.forEach((r, k) => r.pts.forEach((pt) => {
    for (const q of shared.get(pointKey(pt[0], pt[1]))!) {
      if (q === k) continue;
      const list = meets[k].get(q);
      if (list) list.push(pt);
      else meets[k].set(q, [pt]);
    }
  }));
  const spans = new Map<Road, [number, number][]>();
  ground.forEach((road, p) => {
    const s = arcLengths(road.pts);
    road.pts.forEach(([x, z], i) => {
      for (const [q, hit] of hash.nearest(x, z, p, (o) => o.width / 2 + road.width / 2 + LIFT_REACH)) {
        if (hit.beyond) continue;
        // Streets beside streets keep their retaining wall; a freeway or its ramp on either side does not.
        if (!FREEWAY.test(highway(road)) && !FREEWAY.test(highway(ground[q]))) continue;
        if (road.heights[i] - heightAt(heights, hit.ref) <= BLEND_LEVEL) continue;
        if ((meets[p].get(q) ?? []).some(([jx, jz]) => Math.hypot(jx - x, jz - z) < JOINED_FAR)) continue;
        const list = spans.get(road) ?? [];
        list.push([Math.max(0, s[i] - LIFT_MARGIN), Math.min(s[s.length - 1], s[i] + LIFT_MARGIN)]);
        spans.set(road, list);
        break;
      }
    });
  });
  const made = new Set<Road>();
  for (const [road, list] of spans) {
    const s = arcLengths(road.pts);
    const total = s[s.length - 1];
    const runs: [number, number][] = [];
    for (const [a, b] of list.sort((u, v) => u[0] - v[0])) {
      const last = runs[runs.length - 1];
      if (last && a - last[1] < LIFT_STUB) last[1] = Math.max(last[1], b);
      else runs.push([a, b]);
    }
    if (runs[0][0] < LIFT_STUB) runs[0][0] = 0;
    if (total - runs[runs.length - 1][1] < LIFT_STUB) runs[runs.length - 1][1] = total;
    // A point and its height at arc length `at`.
    const cut = (at: number): [[number, number], number] => {
      let i = 1;
      while (i < s.length - 1 && s[i] < at) i++;
      const f = Math.min(1, Math.max(0, (at - s[i - 1]) / (s[i] - s[i - 1] || 1)));
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      return [[ax + (bx - ax) * f, az + (bz - az) * f], road.heights[i - 1] + (road.heights[i] - road.heights[i - 1]) * f];
    };
    const piece = (a: number, b: number, bridge: boolean): Road => {
      const [p0, h0] = cut(a);
      const [p1, h1] = cut(b);
      const pts: [number, number][] = [p0];
      const hs = [h0];
      road.pts.forEach((pt, i) => {
        if (s[i] <= a + 0.5 || s[i] >= b - 0.5) return;
        pts.push(pt);
        hs.push(road.heights[i]);
      });
      pts.push(p1);
      hs.push(h1);
      return { ...road, pts, heights: hs, bridge };
    };
    const pieces: Road[] = [];
    let from = 0;
    for (const [a, b] of runs) {
      if (a - from > 0.5) pieces.push(piece(from, a, false));
      const deck = piece(a, b, true);
      pieces.push(deck);
      made.add(deck);
      from = b;
    }
    if (total - from > 0.5) pieces.push(piece(from, total, false));
    roads.splice(roads.indexOf(road), 1, ...pieces);
  }
  return made;
}

/**
 * carveRoads' RoadSolver (streets.ts): solve the network, lift the ground roads standing over a
 * lower neighbour onto decks (liftOverLower), then lay the street cells on the ground roads, each
 * cell blending the roads at its level whose ribbon covers it. In a lattice square's build the
 * runs of a structure solved over its whole length (streets.ts pinnedDecks) keep that solve's
 * heights, so every square that sees part of one lays the same deck.
 */
export function solvedStreets(terrain: Float32Array, roads: Road[], cells: readonly number[]): Float32Array {
  const held = pinnedDecks(roads);
  const solve = solveRoadHeights(roads, { ground: (x, z) => sampleGrid(terrain, x, z), floors: deckFloors(roads, terrain), quay: QUAY_LEVEL, held });
  console.log(
    `road heights: one solve over ${solve.profiles} roads, ${solve.stations} stations, ${solve.joins} shared points, ${solve.hard} clearances and landings, ${solve.soft} shared levels; ` +
      `${solve.iterations} iterations, worst violation ${solve.primal.toFixed(3)} m${solve.converged ? '' : ' (not converged)'}, ${(solve.ms / 1000).toFixed(1)} s`,
  );
  for (const line of solve.violations) console.log(`road heights: limit not held: ${line}`);
  // A deck that ends in the air (at a tunnel mouth over the roads it crosses) is closed by a
  // barricade (buildEdgeBarricades), not left as a drop. One the terrain grid's edge cut runs on in
  // the map beyond (the region's SR 520 floating span, past the core's east edge): closing it stood
  // a 1.55 m barricade across the bridge at the seam.
  const x1 = X0 + (COLS - 1) * CELL;
  const z1 = Z0 + (ROWS - 1) * CELL;
  for (const { road, end } of solve.loose) {
    if (!road.bridge) continue;
    const [x, z] = road.pts[end === 0 ? 0 : road.pts.length - 1];
    if (Math.min(x - X0, x1 - x, z - Z0, z1 - z) < EDGE_REACH) continue;
    if (road.heights[end === 0 ? 0 : road.heights.length - 1] - sampleGrid(terrain, x, z) <= CLOSED_DROP) continue;
    road.closed ??= [false, false];
    road.closed[end] = true;
  }
  const lifted = liftOverLower(roads);
  console.log(`road heights: ${lifted.size} ground stretches over a lower road beside them made decks`);
  // Crossing decks lie on one plane per junction before the street cells are laid, so the streets
  // there meet the decks' final surface; a street an arm lands on inside the junction rides it too.
  console.log(fitDeckJunctions(roads, true).summary);
  const N = terrain.length;
  const isCell = new Uint8Array(N);
  for (const k of cells) isCell[k] = 1;
  const nearD = new Float32Array(N).fill(Infinity);
  const nearH = new Float32Array(N);
  /** The best claim on each cell from past a road's end, held apart until every roadway has claimed (lay). */
  const capD = new Float32Array(N).fill(Infinity);
  const capH = new Float32Array(N);
  /** The cells such a claim holds in the end (lay's last call): past a ground road's end, under the deck it runs onto. */
  const pastEnd = new Uint8Array(N);
  const sum = new Float64Array(N);
  const total = new Float64Array(N);
  const ground = roads.filter((r) => !r.bridge && r.pts.length >= 2);
  const onGround = new Set(ground.flatMap((r) => r.pts.map(([x, z]) => pointKey(x, z))));
  // A deck landing on a ground road lays the street surface under its last LANDING_STUB m: the
  // ground there is its approach, not a lip it lands on. A lifted stretch's cells stay the lower
  // road's, and so does every cell in another roadway (a street span landing over the SR 520 lid
  // keeps off the freeway under it, whose own heights are the street surface there).
  /**
   * Each landing stub, with where the deck runs on past its inward end: that end, the way on and
   * the deck's fall per metre along it where it falls (none: the stub is the whole deck).
   */
  const stubs = new Map<Road, { x: number; z: number; ux: number; uz: number; fall: number } | null>();
  for (const road of roads) {
    if (!road.bridge || lifted.has(road) || road.pts.length < 2) continue;
    const s = arcLengths(road.pts);
    const total = s[s.length - 1];
    for (const e of [0, 1] as const) {
      const [x, z] = road.pts[e === 0 ? 0 : road.pts.length - 1];
      if (!onGround.has(pointKey(x, z))) continue;
      // The stations from the end to the first one LANDING_STUB m in (the whole deck if it is shorter).
      const last = road.pts.length - 1;
      const into = road.pts.map((_, i) => (e === 0 ? s[i] : total - s[i]));
      const k = e === 0 ? into.findIndex((d) => d >= LANDING_STUB) : into.filter((d) => d >= LANDING_STUB).length - 1;
      const [a, b] = e === 0 ? [0, k < 0 ? last : Math.max(1, k)] : [k < 0 ? 0 : Math.min(last - 1, k), last];
      const stub = { ...road, bridge: false, pts: road.pts.slice(a, b + 1), heights: road.heights.slice(a, b + 1) };
      ground.push(stub);
      const [inner, next] = e === 0 ? [b, b + 1] : [a, a - 1];
      if (k < 0 || next < 0 || next > last) stubs.set(stub, null);
      else {
        const [ix, iz] = road.pts[inner];
        const len = Math.hypot(road.pts[next][0] - ix, road.pts[next][1] - iz) || 1;
        const fall = Math.min(0, (road.heights[next] - road.heights[inner]) / len);
        stubs.set(stub, { x: ix, z: iz, ux: (road.pts[next][0] - ix) / len, uz: (road.pts[next][1] - iz) / len, fall });
      }
    }
  }
  /** Every street cell within `reach` (m) of a road's centreline: its index, distance, segment and place along it. */
  const eachCell = (road: Road, reach: number, visitCell: (k: number, d: number, i: number, t: number) => void) => {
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
          const k = r * COLS + c;
          if (!isCell[k]) continue;
          const x = X0 + c * CELL;
          const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / len2));
          const d = Math.hypot(x - ax - dx * t, z - az - dz * t);
          if (d <= reach) visitCell(k, d, i, t);
        }
      }
    }
  };
  // Nothing stands up through a lifted stretch's deck. Its cells go to the lower road, and one no
  // roadway holds falls back to the terrain, which stood through the deck where the road had been
  // cut into a hill (the E Lake Washington Blvd ramp's deck over the Montlake ramp, 1.8 m under the
  // hill's edge beside it); a ground stub's flat end under a deck that descends from it did too.
  // Such a cell keeps under the deck's surface. A cell in a roadway (past its square ends: off it)
  // is that road's, whatever stands over it.
  const inRoadway = new Uint8Array(N);
  const sweep = (road: Road, visit: (k: number, i: number, t: number) => void) => {
    const last = road.pts.length - 1;
    eachCell(road, road.width / 2, (k, _, i, t) => {
      if ((i > 1 || t > 0) && (i < last || t < 1)) visit(k, i, t);
    });
  };
  for (const road of ground) sweep(road, (k) => (inRoadway[k] = 1));
  /** The cells in a roadway at grade, landing stubs aside: past a road's square end is off it. */
  const atGrade = new Uint8Array(N);
  for (const road of ground) if (!stubs.has(road)) sweep(road, (k) => (atGrade[k] = 1));
  /** Clamp `grid` under every lifted deck, off every roadway, to the deck's surface. */
  const underLifted = (grid: Float32Array) => {
    for (const deck of lifted) {
      sweep(deck, (k, i, t) => {
        if (!inRoadway[k]) grid[k] = Math.min(grid[k], deck.heights[i - 1] + (deck.heights[i] - deck.heights[i - 1]) * t);
      });
    }
    return grid;
  };
  const fallback = underLifted(terrain.slice());
  const bare = fallback.slice();
  for (const k of cells) bare[k] = Math.max(QUAY_LEVEL, bare[k]);
  // A deck is level across, so a street is too within LANDING_STUB m of a deck's end it meets, and
  // regains the hillside's fall across its roadway (lay) over DECK_EASE m beyond: 4th Ave N's lanes
  // fell 0.5 m across to the east where the Fremont Bridge starts, whose deck end stood that high
  // over them (and faded from the deck's end on, the seam blur carried 0.15 m of it back). A
  // freeway's fall is not the bare earth's (lay) and stays. Per ground road, per station: the share
  // of the fall it keeps.
  const deckEnds = new Set<string>();
  for (const road of roads) {
    if (!road.bridge || lifted.has(road) || road.pts.length < 2) continue;
    for (const [x, z] of [road.pts[0], road.pts[road.pts.length - 1]]) deckEnds.add(pointKey(x, z));
  }
  const fallKept = new Map<Road, Float64Array>();
  for (const road of ground) {
    const keep = new Float64Array(road.pts.length).fill(1);
    const s = arcLengths(road.pts);
    if (!FREEWAY.test(highway(road))) road.pts.forEach(([x, z], j) => {
      if (!deckEnds.has(pointKey(x, z))) return;
      for (let i = 0; i < keep.length; i++) keep[i] = Math.min(keep[i], smoothstep(LANDING_STUB, LANDING_STUB + DECK_EASE, Math.abs(s[i] - s[j])));
    });
    fallKept.set(road, keep);
  }
  /** Where a deck meets a ground road: every deck's ends, lifted stretches' included. */
  const landings = new Set(roads.filter((r) => r.bridge && r.pts.length >= 2).flatMap((r) => [pointKey(...r.pts[0]), pointKey(...r.pts[r.pts.length - 1])]));
  /**
   * Lay the ground roads' heights on the street cells. With `cross` (a smoothed bare earth), a
   * cell off a road's centreline takes the road's height plus the rise of `cross` from the
   * centreline to it: a street keeps the hillside's fall across its roadway, so where one crosses
   * another on a slope each meets the other's lanes as the hill does, not as a level shelf. A
   * street's rise is never more than the bare earth's own (`even`: smoothed, but over every street
   * cell) from the centreline to the cell, nor the other way: `cross` is smoothed only among cells
   * at one level, and a pocket of them a seam cuts off takes the mean of the slope on one side of
   * it. 4th Ave N's lanes beside the slip lane from Raye St, cut off by its higher cells, took a
   * metre's fall across from the hill below them and stood a 2 m step across the lanes. A
   * freeway's bare earth is no measure of its fall (a trench, a lid, a structure beside it).
   */
  const lay = (cross?: Float32Array) => {
    nearD.fill(Infinity);
    capD.fill(Infinity);
    pastEnd.fill(0);
    sum.fill(0);
    total.fill(0);
    for (const pass of [0, 1] as const) {
      // A ground road that runs onto a deck ends there: beyond the line square across its end
      // segment, within its width, its cells lie under the deck. More than PAST_LANDING past that
      // line such a cell is the road's unless another roadway at grade holds it more than HEADROOM
      // below, one the deck spans: W Dravus St's ground run east of its bridge over 15th Ave W
      // reached 4 m past its end into 15th Ave W's lanes, 6.8 m below, and stood a ramp up to the
      // deck's underside across the curb lane. Only there: past an end at grade (a junction, a
      // dead end), or onto a deck over a roadway it does not clear (Edgar Martinez Dr S landing on
      // 3rd Ave S a metre over it, ramps landing beside one another), the cells are the end's as
      // before, so no wall moves into a road the end meets (a lower road's end keeps its cells
      // under a higher roadway too: Dexter Way N below Aurora Ave N), and a tunnel's or a stub's
      // roadway (ranked past 1) still yields to it.
      if (pass === 1) {
        for (const k of cells) {
          if (capD[k] < nearD[k] && (nearD[k] > 1 || capH[k] - nearH[k] <= HEADROOM)) {
            nearD[k] = capD[k];
            nearH[k] = capH[k];
            pastEnd[k] = 1;
          }
        }
      }
      for (const road of ground) {
        const level = levelOf(road);
        const last = road.pts.length - 1;
        const [[fx, fz], [gx, gz]] = road.pts;
        const [px, pz] = road.pts[last - 1];
        const [ex, ez] = road.pts[last];
        const stub = stubs.has(road);
        const atGrade = level === 0 && !stub;
        const firstLanding = atGrade && landings.has(pointKey(fx, fz));
        const lastLanding = atGrade && landings.has(pointKey(ex, ez));
        const firstLen = Math.hypot(gx - fx, gz - fz) || 1;
        const lastLen = Math.hypot(ex - px, ez - pz) || 1;
        const half = road.width / 2;
        const pad = stub ? 0 : flatPad(road);
        const outer = half + road.sidewalk + CELL;
        const base = cross ? road.pts.map(([x, z]) => sampleGrid(cross, x, z)) : null;
        const even = cross && !FREEWAY.test(highway(road)) ? evenBare : null;
        const evenBase = even ? road.pts.map(([x, z]) => sampleGrid(even, x, z)) : null;
        const keep = fallKept.get(road)!;
        // A stub's roadway runs on past its inward end, under the deck, at that end's level: where
        // the deck falls away from the hillside it lands on, that level would stand over it. Past
        // that end the stub's cells follow the deck down; under a deck that climbs on they keep
        // the end's level.
        const onward = stub ? stubs.get(road) : null;
        eachCell(road, outer, (k, d, i, t) => {
          let h = road.heights[i - 1] + (road.heights[i] - road.heights[i - 1]) * t;
          if (onward) h += onward.fall * Math.max(0, (X0 + (k % COLS) * CELL - onward.x) * onward.ux + (Z0 + Math.floor(k / COLS) * CELL - onward.z) * onward.uz);
          if (cross && base) {
            let rise = cross[k] - (base[i - 1] + (base[i] - base[i - 1]) * t);
            if (even && evenBase) {
              const bareRise = even[k] - (evenBase[i - 1] + (evenBase[i] - evenBase[i - 1]) * t);
              rise = Math.min(Math.max(rise, Math.min(0, bareRise)), Math.max(0, bareRise));
            }
            h += rise * (keep[i - 1] + (keep[i] - keep[i - 1]) * t);
          }
          if (pass === 0) {
            // The cell is the road's whose roadway it lies in, the higher level first (a street
            // crossing over a covered freeway), then the one it lies deeper in; then a freeway's
            // pad, the flat run of its surface out under its barriers (carveRoads); a deck's landing
            // stub last; off every roadway, the nearest roadway's. Roy St's deck lands 0.8 m from
            // the I-5 express lanes' west link and 5.5 m over it: its stub laid the link's pad at
            // its own level, and the cell's slope stood in the link's lanes.
            const rank = d <= half ? (stub ? STUB_RANK : -10 * level) + d / half : d <= half + pad ? STUB_RANK - 1 + (d - half) / pad : 100 + d - half;
            const past =
              d <= half &&
              ((lastLanding && ((X0 + (k % COLS) * CELL - ex) * (ex - px) + (Z0 + Math.floor(k / COLS) * CELL - ez) * (ez - pz)) / lastLen > PAST_LANDING) ||
                (firstLanding && ((fx - X0 - (k % COLS) * CELL) * (gx - fx) + (fz - Z0 - Math.floor(k / COLS) * CELL) * (gz - fz)) / firstLen > PAST_LANDING));
            if (past) {
              if (rank < capD[k]) {
                capD[k] = rank;
                capH[k] = h;
              }
            } else if (rank < nearD[k]) {
              nearD[k] = rank;
              nearH[k] = h;
            }
          } else if (Math.abs(h - nearH[k]) <= BLEND_LEVEL) {
            const w = (1 - smoothstep(half, outer, d)) / (0.5 + d) ** 2 + 1e-9;
            sum[k] += w * h;
            total[k] += w;
          }
        });
      }
    }
    const laid = terrain.slice();
    for (const k of cells) laid[k] = total[k] > 0 ? sum[k] / total[k] : Math.max(QUAY_LEVEL, fallback[k]);
    return laid;
  };
  /**
   * `passes` of a 3x3 blur of `src` over the street cells, each among its neighbours within
   * BLEND_LEVEL of it in `guide` (`src` itself if absent). With `pairs`, neighbours count in pairs
   * either side of a cell, and one left out (another level, off the street) leaves its opposite out
   * too, so a cell on a slope beside a wall or a street's edge keeps the slope's height there.
   */
  const blurLevels = (src: Float32Array, passes: number, guide?: Float32Array, pairs = false) => {
    let a = src.slice();
    let b = src.slice();
    for (let pass = 0; pass < passes; pass++) {
      const g = guide ?? a;
      for (const k of cells) {
        const c = k % COLS;
        let acc = 0;
        let n = 0;
        for (let dr = -COLS; dr <= COLS; dr += COLS) {
          for (let dc = -1; dc <= 1; dc++) {
            if ((c === 0 && dc < 0) || (c === COLS - 1 && dc > 0)) continue;
            const nk = k + dr + dc;
            if (nk < 0 || nk >= N || !isCell[nk] || Math.abs(g[nk] - g[k]) > BLEND_LEVEL) continue;
            const opposite = k - dr - dc;
            if (pairs && nk !== k && (c - dc < 0 || c - dc >= COLS || opposite < 0 || opposite >= N || !isCell[opposite] || Math.abs(g[opposite] - g[k]) > BLEND_LEVEL)) continue;
            acc += a[nk];
            n++;
          }
        }
        b[k] = acc / n;
      }
      [a, b] = [b, a];
    }
    return a;
  };
  // The roads' levels first, then the bare earth smoothed over the street cells at each level (the
  // old street blur, kept off the walls between levels) for the fall across each roadway. The
  // levels laid without it have a level shelf wherever a street crosses a slope, so the first
  // smoothing is kept apart only by real walls once the shelves are graded out, and the second by
  // the surface the first laid.
  const evenBare = blurLevels(bare, SEAM_PASSES, undefined, true);
  let laid = blurLevels(lay(), SEAM_PASSES);
  for (let round = 0; round < 2; round++) laid = lay(blurLevels(bare, CROSS_PASSES, laid));
  // A junction's crossing decks, laid on one plane (fitDeckJunctions gives them their bank), lay
  // the street cells their roadways cover at the street's level, so a street meets their surface,
  // not a ledge at a deck's edge (6th Ave's deck edge stood 0.3 m over Madison St's lanes). Only
  // these: a long deck at grade (Montlake Blvd over the SR 520 lid) laid its own profile on the
  // street it lands on, and the landing then eased onto that, pulling both 0.7 m down. Laid only
  // now, after the fall across the roadways: as its guide the deck's cells joined the cells under
  // it to the street's level, and their bare earth (the Montlake Cut) threw the street 3 to 5 m.
  for (const deck of roads) {
    if (!deck.bridge || !deck.bank || lifted.has(deck) || deck.pts.length < 2) continue;
    eachCell(deck, deck.width / 2, (k, _, i, t) => {
      const [ax, az] = deck.pts[i - 1];
      const [bx, bz] = deck.pts[i];
      const lateral = ((X0 + (k % COLS) * CELL - ax) * (az - bz) + (Z0 + Math.floor(k / COLS) * CELL - az) * (bx - ax)) / (Math.hypot(bx - ax, bz - az) || 1);
      const bank = deck.bank ? deck.bank[i - 1] + (deck.bank[i] - deck.bank[i - 1]) * t : 0;
      const h = deck.heights[i - 1] + (deck.heights[i] - deck.heights[i - 1]) * t + bank * lateral;
      if (Math.abs(h - laid[k]) <= BLEND_LEVEL) laid[k] = h;
    });
  }
  // Where the roadways of two roads at one level lap (OSM's widths often do), the cells change
  // hands along a seam: a few passes of a blur among street cells within BLEND_LEVEL of each
  // other grade it out, while the cliff to another level (the retaining wall) stays. Cells under a
  // lifted deck are clamped first, so the blur grades a road into its deck's descent from it, not
  // into the flat end its stub lays under the deck (a 0.6 m lip where the E Lake Washington Blvd
  // ramp's deck starts down over the Montlake ramp).
  const out = blurLevels(underLifted(laid), SEAM_PASSES);
  // The street surface is the roads' blend, a few centimetres off each road's own solve: a deck
  // landing on a ground road eases onto the surface there, not onto the solve.
  for (const road of roads) {
    if (!road.bridge || road.pts.length < 2) continue;
    const s = arcLengths(road.pts);
    const total = s[s.length - 1];
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : road.pts.length - 1;
      const [x, z] = road.pts[i];
      if (!onGround.has(pointKey(x, z))) continue;
      const by = sampleGrid(out, x, z) - road.heights[i];
      if (Math.abs(by) > BLEND_LEVEL) continue;
      const reach = Math.min(DECK_EASE, total / 2);
      road.heights = road.heights.map((h, j) => h + by * (1 - smoothstep(0, reach, e === 0 ? s[j] : total - s[j])));
    }
  }
  // A freeway's deck carrying on the freeway it lands on (one carriageway, one name, one class,
  // running straight on) takes that roadway's fall across at its end. The freeway keeps its fall
  // across up to the deck (lay; fallKept levels only streets), and a deck is level across: I-5
  // northbound's deck landed level at z 4066 on a roadway falling 0.9 m across it, a lip under the
  // low side and a step off the high one. The bank eases back to the deck's own over the length a
  // car at the freeway's design speed takes that twist at its edge within BEND_ACCEL (6·A/L² is a
  // smoothstep's sharpest bend). Only such an end: a ramp landing on a street, or a deck landing at
  // a junction, meets roadways it would twist away from.
  /** Each deck end that took its landing's fall across, and how far in. */
  const banked = new Map<Road, [0 | 1, number][]>();
  const groundEnds = new Map<string, Road[]>();
  for (const road of ground) {
    if (stubs.has(road)) continue;
    for (const p of [road.pts[0], road.pts[road.pts.length - 1]]) groundEnds.set(pointKey(...p), [...(groundEnds.get(pointKey(...p)) ?? []), road]);
  }
  for (const deck of roads) {
    if (!deck.bridge || lifted.has(deck) || deck.pts.length < 2 || !/^(motorway|trunk)$/.test(highway(deck))) continue;
    const s = arcLengths(deck.pts);
    const total = s[s.length - 1];
    const half = deck.width / 2;
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : deck.pts.length - 1;
      const [x, z] = deck.pts[i];
      const [ax, az] = deck.pts[e === 0 ? 1 : i - 1];
      const len = Math.hypot(x - ax, z - az) || 1;
      // Outward from the deck, and its +n side (stations: the left of the way's direction).
      const [ux, uz] = [(x - ax) / len, (z - az) / len];
      const [nx, nz] = e === 0 ? [uz, -ux] : [-uz, ux];
      const meeting = groundEnds.get(pointKey(x, z)) ?? [];
      const on = meeting.length === 1 ? meeting[0] : undefined;
      if (!on || highway(on) !== highway(deck) || on.name !== deck.name) continue;
      const [bx, bz] = on.pts[pointKey(...on.pts[0]) === pointKey(x, z) ? 1 : on.pts.length - 2];
      if (((bx - x) * ux + (bz - z) * uz) / (Math.hypot(bx - x, bz - z) || 1) < Math.cos(Math.PI / 12)) continue;
      // The fall across is a line fitted to the landing's surface CELL m out, across the lanes the
      // deck and the landing share (their shoulders and pads fall away to the ground beside: I-90's
      // at x 1949 read as a 0.3 m fall on a level roadway). A surface no line fits (a crown, a gore)
      // has no one fall.
      const across = Math.max(LANE_REACH, Math.min(half, on.width / 2) - LANE_REACH);
      const [cx, cz] = [x + ux * CELL, z + uz * CELL];
      const offsets = [-1, -0.5, 0, 0.5, 1].map((f) => f * across);
      const heights = offsets.map((o) => sampleGrid(out, cx + nx * o, cz + nz * o));
      const mean = heights.reduce((a, h) => a + h, 0) / heights.length;
      const fall = offsets.reduce((a, o, j) => a + o * heights[j], 0) / offsets.reduce((a, o) => a + o * o, 0);
      if (Math.abs(mean - deck.heights[i]) > BLEND_LEVEL || heights.some((h, j) => Math.abs(h - mean - fall * offsets[j]) > PLANE_FIT)) continue;
      const twist = fall - (deck.bank?.[i] ?? 0);
      if (Math.abs(twist) * half < BANK_MIN) continue;
      const reach = Math.min(total, Math.max(DECK_EASE, DESIGN_SPEED[highway(deck)] * Math.sqrt((6 * Math.abs(twist) * half) / BEND_ACCEL)));
      deck.bank = (deck.bank ?? deck.pts.map(() => 0)).map((b, j) => b + twist * (1 - smoothstep(0, reach, e === 0 ? s[j] : total - s[j])));
      banked.set(deck, [...(banked.get(deck) ?? []), [e, reach]]);
    }
  }
  // Under a deck's last stretch onto the ground, the cells the road it lands on lays past its end
  // (lay's cap) keep under the deck's surface. That road lays them at its end's level and fall
  // across, and where the deck falls away from its landing that stood over it, a step down off
  // its edge: I-5 southbound's deck at z 4791, 6 m short of its landing at 4797, ran 0.17 m under
  // such a shelf, and northbound's at z 4056 (landing at 4066) 0.3 m under its high side. So do
  // all the cells under a stretch that took its landing's fall across, which its stub laid level.
  // A cell in a roadway at grade stays that road's, so no ledge stands in the lanes of a street the
  // deck lands across.
  for (const deck of roads) {
    if (!deck.bridge || lifted.has(deck) || deck.pts.length < 2) continue;
    const last = deck.pts.length - 1;
    const ends = ([0, 1] as const).filter((e) => onGround.has(pointKey(...deck.pts[e === 0 ? 0 : last])));
    if (ends.length === 0) continue;
    const s = arcLengths(deck.pts);
    const total = s[last];
    const reach = deck.width / 2 + LANDING_STUB;
    const tilts = banked.get(deck) ?? [];
    eachCell(deck, deck.width / 2, (k, _, i, t) => {
      if (atGrade[k] || (i === 1 && t === 0) || (i === last && t === 1)) return;
      const at = s[i - 1] + (s[i] - s[i - 1]) * t;
      const h = deck.heights[i - 1] + (deck.heights[i] - deck.heights[i - 1]) * t;
      const into = (e: 0 | 1) => (e === 0 ? at : total - at);
      // Past an end, only where the deck has come down from it: under one climbing on from it, the end's level is under the deck already.
      if (!(pastEnd[k] && ends.some((e) => into(e) >= CELL && into(e) <= reach && h < deck.heights[e === 0 ? 0 : last])) && !tilts.some(([e, r]) => into(e) <= r)) return;
      const [ax, az] = deck.pts[i - 1];
      const [bx, bz] = deck.pts[i];
      const lateral = ((X0 + (k % COLS) * CELL - ax) * (az - bz) + (Z0 + Math.floor(k / COLS) * CELL - az) * (bx - ax)) / (Math.hypot(bx - ax, bz - az) || 1);
      const bank = deck.bank ? deck.bank[i - 1] + (deck.bank[i] - deck.bank[i - 1]) * t : 0;
      out[k] = Math.min(out[k], h + bank * lateral);
    });
  }
  return underLifted(out);
}
