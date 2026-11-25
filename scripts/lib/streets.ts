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
import { MeshData, X0, Z0, CELL, COLS, ROWS, LAKE_LEVEL, smoothstep, sampleGrid, type OsmWay, type Tags, type Ring, wayRing, pointInRing, ringBounds } from './mapdata.ts';
import { AREA, REGION } from '../area.ts';
import {
  auditLaneClearance, barrierRuns, BarrierRoadIndex, BarrierSoup, removeTrianglesByKind, stationNormal, sweepWall,
  type BarrierBan,
} from './barriers.ts';

const ASPHALT_COLOR = new THREE.Color('#5a6065');
const FASCIA_COLOR = new THREE.Color('#b9b4aa');
const PARAPET_COLOR = new THREE.Color('#c8c3b7');
const PARAPET_TOP = new THREE.Color('#a8a49a');
/** Low concrete parapet along every deck edge: a bridge is not a ledge to slide off. */
const PARAPET_HEIGHT = 0.9;
const PARAPET_THICK = 0.32;
const YELLOW = new THREE.Color('#e8b63c');
const WHITE = new THREE.Color('#e9e6de');
/** Seattle paints its bike lanes green along Pike/Pine, Broadway and 2nd Ave. */
const BIKE_GREEN = new THREE.Color('#4f9a5c');

const MARK_LIFT = 0.045;
const PROFILE_STEP = 3; // meters between cross-sections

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
/** Sidewalk width per side. Alleys, pedestrian streets and freeways have none. */
const SIDEWALK: Record<string, number> = {
  motorway: 0, motorway_link: 0, trunk: 0, primary: 3.6, secondary: 3.4, tertiary: 3.2, unclassified: 2.8, residential: 2.8,
  living_street: 0, pedestrian: 0, service: 0,
};

/** Street surface kinds, read by the terrain shader (src/materials.ts). Keep in sync. */
export const enum Surface { Asphalt = 0, Pavers = 1, Concrete = 2, Alley = 3 }
/** OSM `surface` wins (Seattle has a lot of concrete streets, and brick at the Market). */
function surfaceOf(tags: Tags): Surface {
  // The highway region draws every freeway lane in dark asphalt; the core used to honour I-5's
  // `surface=concrete` tag, so the pale carriageway changed colour at the E Roanoke seam and
  // white lane paint washed out on it. Match the region on the motorway network.
  if (/^(motorway|trunk)(_link)?$/.test(tags.highway ?? '')) return Surface.Asphalt;
  const surface = tags.surface ?? '';
  if (/^(sett|paving_stones|bricks?|cobblestone|pebblestone)$/.test(surface)) return Surface.Pavers;
  if (surface.startsWith('concrete')) return Surface.Concrete;
  if (surface) return tags.highway === 'service' ? Surface.Alley : Surface.Asphalt;
  if (tags.highway === 'pedestrian') return Surface.Pavers;
  return tags.highway === 'service' ? Surface.Alley : Surface.Asphalt;
}
const SKIP_SERVICE: Record<string, true> = { driveway: true, parking_aisle: true, 'drive-through': true };

export interface Road {
  way: OsmWay;
  name: string;
  width: number;
  bridge: boolean;
  /** OSM `layer`: a deck's place in a stack (the Ship Canal Bridge's mainline is 3, its express lanes 1–2). */
  layer: number;
  oneway: boolean;
  rank: number;
  sidewalk: number;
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

/** A street-class OSM way, whichever level it runs at. */
export function isRoadway(tags: Tags): boolean {
  if (!(tags.highway in ROAD_WIDTH)) return false;
  if (tags.area === 'yes') return false;
  if (tags.status === 'proposed' || tags.highway === 'construction') return false;
  if (tags.highway === 'service' && SKIP_SERVICE[tags.service ?? '']) return false;
  return true;
}

/** Real tunnels; passages under buildings (Pike St under the Convention Center) are streets. */
export const isTunnel = (tags: Tags) => !!tags.tunnel && tags.tunnel !== 'no' && tags.tunnel !== 'building_passage';

/**
 * The downtown mainline is OSM-covered where it runs under Freeway Park and the Convention
 * Center. The core keeps those short lidded runs at grade (structures.ts skips their lids), so
 * they are drivable even though they carry `tunnel=yes`; every other tunnel stays a tunnel.
 */
const isDowntownMainlineCover = (tags: Tags) =>
  /^I ?5$/.test(tags.ref ?? '') && tags.highway === 'motorway' && Number(tags.layer ?? 0) >= -2;
export const isDrivable = (tags: Tags) => isRoadway(tags) && (!isTunnel(tags) || isDowntownMainlineCover(tags));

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

// Streets stop a few meters inside the terrain grid: past it there is nothing to drive on.
const IN_X = (x: number) => x > X0 + 4 && x < X0 + (COLS - 1) * CELL - 4;
const IN_Z = (z: number) => z > Z0 + 4 && z < Z0 + (ROWS - 1) * CELL - 4;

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

/** A way's resampled centerline, cut into the runs that lie inside the map. */
export function centerlineRuns(way: OsmWay, nodes: Map<number, [number, number]>): [number, number][][] {
  const raw = way.nodes.map((id) => nodes.get(id)).filter((p): p is [number, number] => !!p);
  return raw.length < 2 ? [] : clipRuns(resample(raw));
}

export const endKey = (x: number, z: number) => `${Math.round(x)},${Math.round(z)}`;

/** Drivable OSM ways as resampled, map-clipped centerlines. Heights come later, from carveRoads. */
export function buildRoads(ways: OsmWay[], nodes: Map<number, [number, number]>): Road[] {
  const roads: Road[] = [];
  for (const way of ways) {
    if (!isDrivable(way.tags)) continue;
    const layer = Number.parseInt(way.tags.layer ?? '0', 10);
    for (const run of centerlineRuns(way, nodes)) {
      roads.push({
        way,
        name: way.tags.name ?? '',
        width: roadWidth(way.tags),
        bridge: !!way.tags.bridge && way.tags.bridge !== 'no',
        layer: Number.isFinite(layer) ? layer : 0,
        oneway: way.tags.oneway === 'yes' || way.tags.oneway === '1' || way.tags.junction === 'roundabout',
        rank: ROAD_RANK[way.tags.highway] ?? 1,
        sidewalk: SIDEWALK[way.tags.highway] ?? 3,
        bike: bikeSides(way.tags),
        pts: run,
        heights: [],
      });
    }
  }
  return roads;
}

const SHOULDER = 5;
/** No street is below the tide line: the bare-earth DEM calls the seawall and piers water. */
const QUAY_LEVEL = 2.6;
/** Masked 3x3 box-blur passes over street cells: σ ≈ CELL·√(2n/3) ≈ 11 m. */
const SMOOTH_PASSES = 45;

/**
 * Street surface: one smooth height field over the whole street network (roadway and
 * sidewalks), so crossing streets meet at a single height and lidar noise never reaches the
 * tires. The blur only mixes street cells with street cells — hills keep their grade, but
 * junctions, curbs and parked-car bumps in the lidar vanish. Surrounding ground then blends
 * in over a shoulder, and every road profile is re-sampled from the result, so the street
 * you see is exactly the surface the car drives on.
 */
export interface StreetField {
  /** RGBA8 per terrain cell: roadway SDF, sidewalk SDF (both 128 + m/0.05), cos 2θ, sin 2θ of the nearest street. */
  field: Uint8Array;
  /** One-hot RGBA8 surface of the nearest street (asphalt, pavers, concrete, alley): filtered linearly, it gives smooth seams. */
  kind: Uint8Array;
}

const SDF_STEP = 0.05;
const sdfByte = (d: number) => 128 + THREE.MathUtils.clamp(Math.round(d / SDF_STEP), -127, 127);

/** `locked` cells (freeway lids, see structures.ts) keep their height: shoulders never ramp them down. */
export function carveRoads(terrain: Float32Array, roads: Road[], locked?: Uint8Array, tunnels?: TunnelLine[]): StreetField {
  const N = terrain.length;
  const edge = new Float32Array(N).fill(Infinity); // meters beyond the nearest street's outer (sidewalk) edge
  const roadD = new Float32Array(N).fill(Infinity); // meters beyond the nearest roadway edge (<0: on the road)
  const dirX = new Float32Array(N);
  const dirZ = new Float32Array(N);
  const kind = new Uint8Array(N);
  for (const road of roads) {
    if (road.bridge) continue;
    const half = road.width / 2;
    const outer = half + road.sidewalk;
    const reach = outer + SHOULDER;
    const surface = surfaceOf(road.way.tags);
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
          const k = r * COLS + c;
          if (dist - outer < edge[k]) edge[k] = dist - outer;
          if (dist - half < roadD[k]) {
            roadD[k] = dist - half;
            dirX[k] = dx;
            dirZ[k] = dz;
            kind[k] = surface;
          }
        }
      }
    }
  }

  const street = new Uint8Array(N);
  const cells: number[] = [];
  const shoulder: number[] = [];
  for (let k = 0; k < N; k++) {
    if (edge[k] <= 0) {
      street[k] = 1;
      cells.push(k);
    } else if (edge[k] <= SHOULDER) shoulder.push(k);
  }

  // Masked blur of the street surface.
  let a = terrain.slice();
  for (const k of cells) a[k] = Math.max(a[k], QUAY_LEVEL);
  let b = a.slice();
  for (let pass = 0; pass < SMOOTH_PASSES; pass++) {
    for (const k of cells) {
      const c = k % COLS;
      let sum = 0;
      let n = 0;
      for (let dr = -COLS; dr <= COLS; dr += COLS) {
        for (let dc = -1; dc <= 1; dc++) {
          if ((c === 0 && dc < 0) || (c === COLS - 1 && dc > 0)) continue;
          const nk = k + dr + dc;
          if (nk < 0 || nk >= N || !street[nk]) continue;
          sum += a[nk];
          n++;
        }
      }
      b[k] = sum / n;
    }
    [a, b] = [b, a];
  }

  // Carry the street height outward into the shoulder, then blend back to natural ground.
  const ext = new Float32Array(N).fill(NaN);
  for (const k of cells) ext[k] = a[k];
  for (let pass = 0; pass < Math.ceil(SHOULDER / CELL) + 1; pass++) {
    for (const k of shoulder) {
      if (!Number.isNaN(ext[k])) continue;
      let sum = 0;
      let n = 0;
      for (const nk of [k - 1, k + 1, k - COLS, k + COLS]) {
        if (nk < 0 || nk >= N || Number.isNaN(ext[nk])) continue;
        sum += ext[nk];
        n++;
      }
      if (n) ext[k] = sum / n;
    }
  }
  for (const k of cells) terrain[k] = a[k];
  for (const k of shoulder) {
    if (locked?.[k]) continue;
    if (!Number.isNaN(ext[k])) terrain[k] = THREE.MathUtils.lerp(ext[k], terrain[k], smoothstep(0, SHOULDER, edge[k]));
  }

  for (const road of roads) if (!road.bridge) road.heights = road.pts.map(([x, z]) => sampleGrid(terrain, x, z));
  solveBridges(roads, terrain, street);
  if (tunnels?.length) blendTunnelMouths(terrain, roads, street, tunnels);
  openUnderpasses(roads, terrain, locked);

  const field = new Uint8Array(N * 4);
  for (let k = 0; k < N; k++) {
    // Walk SDF <= road SDF everywhere: a street with no sidewalk simply has walk == road.
    field[k * 4] = sdfByte(roadD[k]);
    field[k * 4 + 1] = sdfByte(edge[k]);
    const th = Math.atan2(dirZ[k], dirX[k]);
    field[k * 4 + 2] = Math.round((Math.cos(2 * th) * 0.5 + 0.5) * 255);
    field[k * 4 + 3] = Math.round((Math.sin(2 * th) * 0.5 + 0.5) * 255);
  }
  const oneHot = new Uint8Array(N * 4);
  for (let k = 0; k < N; k++) oneHot[k * 4 + kind[k]] = 255;
  return { field, kind: oneHot };
}

export interface Linked { pts: [number, number][] }

/** Distance along a polyline at each of its points. */
function cumulativeLengths(pts: [number, number][]): Float64Array {
  const along = new Float64Array(pts.length);
  for (let i = 1; i < pts.length; i++) along[i] = along[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return along;
}

/**
 * End heights for runs linked end to end (bridge decks, tunnel tubes). `fixed` pins an end
 * (where a ground street meets it); an end no other run shares — a tunnel mouth, the map
 * edge — sits on the terrain; ends shared only between runs interpolate up the runs that meet
 * there, weighted by their lengths, so a long ladder of OSM ways still reads as one grade.
 */
export function solveEnds<T extends Linked>(runs: T[], terrain: Float32Array, fixed: (key: string) => number | undefined): Map<T, [number, number]> {
  const endHeight = new Map<string, number>();
  const neighbours = new Map<string, { key: string; weight: number }[]>();
  const keys = runs.map((r) => [endKey(r.pts[0][0], r.pts[0][1]), endKey(r.pts[r.pts.length - 1][0], r.pts[r.pts.length - 1][1])] as const);
  runs.forEach((r, i) => {
    const [ka, kz] = keys[i];
    // A joint between a 40 m and a 170 m run sits 40/210 of the way down the pair, not halfway.
    const weight = 1 / Math.max(1, cumulativeLengths(r.pts)[r.pts.length - 1]);
    for (const [k, other, p] of [[ka, kz, r.pts[0]], [kz, ka, r.pts[r.pts.length - 1]]] as const) {
      if (!neighbours.has(k)) neighbours.set(k, []);
      neighbours.get(k)!.push({ key: other, weight });
      if (!endHeight.has(k)) endHeight.set(k, fixed(k) ?? sampleGrid(terrain, p[0], p[1]));
    }
  });
  const free = [...neighbours].filter(([k, nbrs]) => fixed(k) === undefined && nbrs.length > 1);
  for (let iter = 0; iter < 300; iter++) {
    for (const [k, nbrs] of free) {
      let sum = 0;
      let total = 0;
      for (const n of nbrs) {
        sum += endHeight.get(n.key)! * n.weight;
        total += n.weight;
      }
      endHeight.set(k, sum / total);
    }
  }
  return new Map(runs.map((r, i) => [r, [endHeight.get(keys[i][0])!, endHeight.get(keys[i][1])!]]));
}

/** Heights where ground streets end, read from the terrain as it stands. */
function groundEnds(roads: Road[], terrain: Float32Array): Map<string, number> {
  const ends = new Map<string, number>();
  for (const r of roads) {
    if (r.bridge) continue;
    for (const [x, z] of [r.pts[0], r.pts[r.pts.length - 1]]) ends.set(endKey(x, z), sampleGrid(terrain, x, z));
  }
  return ends;
}

/** Ground under a deck is cut to at least this far below it, this far out past its edges. */
const DECK_CUT = 0.3;
const DECK_CUT_MARGIN = 1;
/** …and the cut eases back to natural ground over this much ground beside it (a bank, not a wall). */
const DECK_CUT_BLEND = 7;
/** The cut fades in from each abutment, so the deck lands flush on the street instead of on a lip. */
const DECK_CUT_FADE = 6;
/** Profile relaxation passes: enough for a 200 m deck's curvature to spread out end to end. */
const DECK_SMOOTH_PASSES = 6000;
/** A tunnel mouth draws the deck's grade this far into the passage before natural ground. */
const MOUTH_BLEND = 30;
const MOUTH_SIDE = 4;
const MOUTH_MARGIN = 0.6;
/** A "bridge" whose straight deck never stands this far above the ground is really a street (OSM layer=1 on a lid). */
const GROUNDED_BRIDGE = 2.5;

/** A tunnel's centerline and width, enough to blend a landing into its mouth. */
export interface TunnelLine {
  pts: [number, number][];
  width: number;
  /** Freeway lids are not passages; a bridge landing on one must not cut the lid open. */
  lid?: boolean;
}

/** Unit direction of a polyline at each of its points. */
function directions(pts: [number, number][]): [number, number][] {
  return pts.map((_, i) => {
    const [ax, az] = pts[Math.max(0, i - 1)];
    const [bx, bz] = pts[Math.min(pts.length - 1, i + 1)];
    const len = Math.hypot(bx - ax, bz - az) || 1;
    return [(bx - ax) / len, (bz - az) / len];
  });
}

/**
 * Run before carving: OSM bridges whose straight deck would never clear the ground under it
 * (or would sink into it), over no other street, become ground streets — carved and painted
 * like one. Returns how many.
 */
export function groundBridges(roads: Road[], terrain: Float32Array): number {
  const ground = groundEnds(roads, terrain);
  const index = new SegmentIndex();
  for (const r of roads) index.add(r);
  const bridges = roads.filter((r) => r.bridge);
  const ends = solveEnds(bridges, terrain, (k) => ground.get(k));
  let n = 0;
  for (const br of bridges) {
    const [h0, h1] = ends.get(br)!;
    const last = br.pts.length - 1;
    let lift = 0;
    let over = false;
    const dirs = directions(br.pts);
    br.pts.forEach(([x, z], i) => {
      lift = Math.max(lift, THREE.MathUtils.lerp(h0, h1, i / last) - sampleGrid(terrain, x, z));
      // Clear of the streets the deck lands on, does it cross another one?
      if (i * PROFILE_STEP > 8 && (last - i) * PROFILE_STEP > 8 && index.clearance(x, z, br.way.id, dirs[i]) < 0) over = true;
    });
    if (lift < GROUNDED_BRIDGE && !over) {
      br.bridge = false;
      n++;
    }
  }
  return n;
}

/** Roadway under a deck to the deck's top: 16 ft (4.9 m) vertical clearance plus the fascia. */
const OVERPASS_CLEARANCE = 4.9 + 1.3;
/**
 * Steepest grade a deck takes to climb over a street: as steep as a downtown Seattle avenue.
 * A street too deep to clear at this grade gets what the grade allows; climbing at 60% would
 * be a ramp, not a bridge.
 */
const OVERPASS_GRADE = 0.16;
/**
 * Water has no street under a deck to set its headroom, so a deck crossing it gets a floor:
 * a boat's clearance under a low bascule or girder bridge. The two high crossings — the Ship
 * Canal Bridge's mainline and the Aurora Bridge — stand 167 ft (51 m) over the water, and the
 * Ship Canal express lanes ride one full structure below the mainline, converging at the
 * abutments as the real ones do.
 */
const WATER_DECK_CLEARANCE = 2.4;
const HIGH_DECK_CLEARANCE = 50;
const SHIP_CANAL_STACK = 8;
/** A deck OSM marks as one of the two high crossings. */
const isHighDeck = (road: Road) =>
  (road.name.includes('Ship Canal Bridge') && road.layer >= 3) || road.way.tags['bridge:name'] === 'Aurora Bridge';
/**
 * A high span lifts off its abutments at no more than a steep arterial's grade, not a stair at
 * the shore: the Aurora Bridge has to reach its 50 m clearance from a low Fremont abutment.
 */
const HIGH_BRIDGE_GRADE = 0.08;
/** The express deck tracks the mainline while the two are this close in plan. */
const SHIP_CANAL_REACH = 45;

/** One bridge run, oriented along the chain it belongs to. */
interface DeckStep {
  road: Road;
  /** The run's points run backwards along this step. */
  reverse: boolean;
  startKey: string;
  endKey: string;
}

const deckKey = (road: Road, atStart: boolean) => {
  const [x, z] = atStart ? road.pts[0] : road.pts[road.pts.length - 1];
  return endKey(x, z);
};

/** The road oriented to start at `fromKey`, or null when it has no end there. */
function deckStep(road: Road, fromKey: string): DeckStep | null {
  const k0 = deckKey(road, true);
  const k1 = deckKey(road, false);
  if (k0 === fromKey) return { road, reverse: false, startKey: k0, endKey: k1 };
  if (k1 === fromKey) return { road, reverse: true, startKey: k1, endKey: k0 };
  return null;
}

/**
 * The flattest deck between its end heights that still clears every street beneath it. Starting
 * from the straight grade, each pass lifts any station that is too low and relaxes every other
 * station toward its neighbours' mean: the result is one smooth vertical curve, not a straight
 * grade with a local hump that has to dive back to the abutment.
 */
function deckProfile(s: Float64Array, h0: number, h1: number, bounds: Float64Array): Float64Array {
  const n = s.length;
  const h = new Float64Array(n);
  const total = s[n - 1] || 1;
  for (let i = 0; i < n; i++) h[i] = h0 + (h1 - h0) * (s[i] / total);
  if (n < 3) {
    h[0] = h0;
    h[n - 1] = h1;
    return h;
  }
  const next = new Float64Array(n);
  for (let iter = 0; iter < DECK_SMOOTH_PASSES; iter++) {
    next[0] = h0;
    next[n - 1] = h1;
    for (let i = 1; i < n - 1; i++) next[i] = Math.max(bounds[i], (h[i - 1] + 2 * h[i] + h[i + 1]) * 0.25);
    h.set(next);
  }
  for (let i = 1; i < n - 1; i++) h[i] = Math.max(h[i], bounds[i]);
  h[0] = h0;
  h[n - 1] = h1;
  return h;
}

/**
 * Lowest deck top (m) each station must reach. A road whose surface is within half a metre of
 * the deck's straight grade meets it at a junction, so it needs no headroom; a road meaningfully
 * below passes under and needs OVERPASS_CLEARANCE. Terrain (a lid over the freeway, a hillside)
 * is not used as the obstacle's height: only the street a car can actually drive on is — except
 * over water, where the floor is the boat clearance (or the Ship Canal Bridge's high deck).
 */
function deckBounds(index: SegmentIndex, terrain: Float32Array, pts: [number, number][], s: Float64Array, dirs: [number, number][], h0: number, h1: number, roadAt: Road[]): Float64Array {
  const n = pts.length;
  const bounds = new Float64Array(n).fill(-Infinity);
  const total = s[n - 1] || 1;
  for (let i = 1; i < n - 1; i++) {
    // No obstacle check at the abutments: the deck there is already on the street.
    if (s[i] < 8 || total - s[i] < 8) continue;
    const base = h0 + (h1 - h0) * (s[i] / total);
    // A deep street on a short deck cannot be cleared without a ramp: cap the lift at the
    // steepest grade a car can climb from either abutment.
    const cap = Math.min(h0 + OVERPASS_GRADE * s[i], h1 + OVERPASS_GRADE * (total - s[i]));
    for (const c of index.underpasses(pts[i][0], pts[i][1], roadAt[i].way.id, dirs[i], 0.5)) {
      if (!Number.isFinite(c.h) || c.h >= base - 0.5) continue;
      bounds[i] = Math.max(bounds[i], Math.min(c.h + OVERPASS_CLEARANCE, cap));
    }
    // A roadway sharing the deck's footprint at the same level is not an underpass: the two
    // carriageways of one freeway are mapped a few metres apart, so their ribbons overlap. The
    // deck must ride on that surface, or the ground stands up through its edge. A real stacked
    // roadway several metres below is left alone.
    for (const o of index.overlapping(pts[i][0], pts[i][1], roadAt[i].way.id, 0.5)) {
      if (!Number.isFinite(o.h) || o.h < base - 2 || o.h > base + 3) continue;
      bounds[i] = Math.max(bounds[i], o.h + 0.05);
    }
    // Water: a boat needs headroom, and a high-level crossing has a real deck height. The lift
    // is spread over the span at a freeway grade so a deck that lands low at both shores still
    // climbs in a curve instead of stepping up at the first station over the water. The test is
    // the lake surface, not just the dropped bed: 3DEP hydro-flattens the cuts to ~5 m, so the
    // Fremont Cut's bed reads as land at 0.2 m.
    if (sampleGrid(terrain, pts[i][0], pts[i][1]) < LAKE_LEVEL - 0.5) {
      const high = isHighDeck(roadAt[i]);
      const floor = LAKE_LEVEL + (high ? HIGH_DECK_CLEARANCE : WATER_DECK_CLEARANCE);
      bounds[i] = Math.max(bounds[i], high ? Math.min(floor, Math.min(h0 + HIGH_BRIDGE_GRADE * s[i], h1 + HIGH_BRIDGE_GRADE * (total - s[i]))) : floor);
    }
  }
  return bounds;
}

/**
 * A bridge that lands on a tunnel mouth (no ground street at that end) carries its grade into
 * the passage. The lid beside a portal is often a couple of metres above the tunnel floor;
 * stepping off the deck onto it drops the car through the air. Ease the deck's end slope into
 * the natural passage floor over MOUTH_BLEND metres inside the tube's width, with a short bank
 * at the sides. Only mouths a bridge actually lands on are touched.
 */
function blendTunnelMouths(terrain: Float32Array, roads: Road[], street: Uint8Array, tunnels: TunnelLine[]) {
  const mouths = new Map<string, { tube: TunnelLine; fromStart: boolean }>();
  for (const t of tunnels) {
    if (t.lid || t.pts.length < 3) continue;
    for (const fromStart of [true, false]) {
      const [x, z] = fromStart ? t.pts[0] : t.pts[t.pts.length - 1];
      const k = endKey(x, z);
      if (!mouths.has(k)) mouths.set(k, { tube: t, fromStart });
    }
  }
  const done = new Set<string>();
  for (const br of roads) {
    if (!br.bridge) continue;
    for (const end of [0, br.pts.length - 1] as const) {
      if (end === 0 && br.pts.length < 2) continue;
      const key = endKey(br.pts[end][0], br.pts[end][1]);
      const mouth = mouths.get(key);
      if (!mouth || done.has(key)) continue;
      done.add(key);
      const tube = mouth.tube;
      const pts = mouth.fromStart ? tube.pts : tube.pts.slice().reverse();
      const along = cumulativeLengths(pts);
      const total = along[along.length - 1];
      const L = Math.min(MOUTH_BLEND, total);
      if (L < 5) continue;
      const h0 = br.heights[end];
      const near = end === br.pts.length - 1 ? end - 1 : 1;
      const m0 = THREE.MathUtils.clamp((h0 - br.heights[near]) / Math.max(1, Math.hypot(br.pts[end][0] - br.pts[near][0], br.pts[end][1] - br.pts[near][1])), -0.3, 0.3);
      // Natural floor and its slope where the ramp ends, from the ground as it stands.
      let j = 1;
      while (j < pts.length - 1 && along[j] < L) j++;
      const seg = along[j] - along[j - 1] || 1;
      const f = (L - along[j - 1]) / seg;
      const px = pts[j - 1][0] + (pts[j][0] - pts[j - 1][0]) * f;
      const pz = pts[j - 1][1] + (pts[j][1] - pts[j - 1][1]) * f;
      const h1 = sampleGrid(terrain, px, pz);
      const at = (d: number) => {
        let k = 1;
        while (k < pts.length - 1 && along[k] < d) k++;
        const f = THREE.MathUtils.clamp((d - along[k - 1]) / (along[k] - along[k - 1] || 1), 0, 1);
        return sampleGrid(terrain, pts[k - 1][0] + (pts[k][0] - pts[k - 1][0]) * f, pts[k - 1][1] + (pts[k][1] - pts[k - 1][1]) * f);
      };
      const m1 = THREE.MathUtils.clamp((at(Math.min(total, L + 2)) - at(Math.max(0, L - 2))) / 4, -0.25, 0.25);
      const ramp = (d: number) => {
        const q = THREE.MathUtils.clamp(d / L, 0, 1);
        const q2 = q * q;
        const q3 = q2 * q;
        return (2 * q3 - 3 * q2 + 1) * h0 + (q3 - 2 * q2 + q) * L * m0 + (-2 * q3 + 3 * q2) * h1 + (q3 - q2) * L * m1;
      };
      const half = tube.width / 2 + MOUTH_MARGIN;
      const reach = half + MOUTH_SIDE;
      for (let i = 1; i < pts.length && along[i - 1] < L; i++) {
        const [ax, az] = pts[i - 1];
        const [bx, bz] = pts[i];
        const dx = bx - ax;
        const dz = bz - az;
        const len2 = dx * dx + dz * dz || 1;
        const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - reach - X0) / CELL));
        const c1 = Math.min(COLS - 1, Math.ceil((Math.max(ax, bx) + reach - X0) / CELL));
        const r0 = Math.max(0, Math.floor((Math.min(az, bz) - reach - Z0) / CELL));
        const r1 = Math.min(ROWS - 1, Math.ceil((Math.max(az, bz) + reach - Z0) / CELL));
        for (let r = r0; r <= r1; r++) {
          for (let c = c0; c <= c1; c++) {
            const k = r * COLS + c;
            if (street[k]) continue;
            const x = X0 + c * CELL;
            const z = Z0 + r * CELL;
            const q = THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / len2, 0, 1);
            const d = along[i - 1] + q * Math.sqrt(len2);
            if (d > L) continue;
            const lateral = Math.hypot(x - (ax + dx * q), z - (az + dz * q));
            if (lateral > reach) continue;
            const target = ramp(d);
            terrain[k] = lateral <= half ? target : THREE.MathUtils.lerp(target, terrain[k], smoothstep(0, MOUTH_SIDE, lateral - half));
          }
        }
      }
    }
  }
}

/** Deck top to the roadway under it: the clearance a street under a deck keeps (16 ft plus the fascia). */
const UNDERPASS_HEADROOM = 4.9 + 1.3;
/** How far the cut eases back to the freeway's own grade on each side of a low deck. */
const UNDERPASS_BLEND = 90;
/** A deck within this much of its own end is landing on a street, not spanning one. */
const UNDERPASS_END = 8;
/** The cut fades out over this distance from a bridge landing: the landing height is pinned. */
const UNDERPASS_LANDING = 4;
/** Only freeways and their ramps are cut: a city street under a low bridge stays as the DEM has it. */
const UNDERPASS_CLASS = /^(motorway|trunk)(_link)?$/;

/** One deck segment, enough to ask what stands over a point of roadway. */
interface DeckRibbon {
  x1: number;
  z1: number;
  x2: number;
  z2: number;
  h1: number;
  h2: number;
  half: number;
}

/**
 * A deck that cannot clear the freeway under it — the freeway is too close to the deck's low
 * end for the bridge's grade cap — would put its fascia through a car. Rather than steepen the
 * bridge, the freeway is cut down under it, as a freeway in a trench. The cut eases back to the
 * road's own grade over UNDERPASS_BLEND each way, and the ground is lowered with it, so the
 * surface the car drives on is the one its markings are drawn from.
 */
function openUnderpasses(roads: Road[], terrain: Float32Array, locked?: Uint8Array) {
  const decks: DeckRibbon[] = [];
  for (const r of roads) {
    if (!r.bridge) continue;
    let along = 0;
    const lengths: number[] = [0];
    for (let i = 1; i < r.pts.length; i++) {
      along += Math.hypot(r.pts[i][0] - r.pts[i - 1][0], r.pts[i][1] - r.pts[i - 1][1]);
      lengths.push(along);
    }
    for (let i = 1; i < r.pts.length; i++) {
      if (lengths[i - 1] < UNDERPASS_END || along - lengths[i] < UNDERPASS_END) continue;
      decks.push({
        x1: r.pts[i - 1][0],
        z1: r.pts[i - 1][1],
        x2: r.pts[i][0],
        z2: r.pts[i][1],
        h1: r.heights[i - 1],
        h2: r.heights[i],
        half: r.width / 2,
      });
    }
  }
  if (!decks.length) return;

  // A deck end that lands on a ground street is pinned to the ground there: the cut has to fade
  // out before it, or the street steps down off its own bridge onto the lowered freeway.
  const bridgeEnds = new Set<string>();
  for (const r of roads) if (r.bridge) for (const p of [r.pts[0], r.pts[r.pts.length - 1]]) bridgeEnds.add(endKey(p[0], p[1]));
  const LANDING_CELL = 24;
  const landingCells = new Map<string, [number, number][]>();
  for (const r of roads) {
    if (r.bridge) continue;
    for (const p of [r.pts[0], r.pts[r.pts.length - 1]]) {
      if (!bridgeEnds.has(endKey(p[0], p[1]))) continue;
      const key = `${Math.floor(p[0] / LANDING_CELL)},${Math.floor(p[1] / LANDING_CELL)}`;
      const list = landingCells.get(key);
      if (list) list.push(p);
      else landingCells.set(key, [p]);
    }
  }
  /** 0 at a bridge landing, 1 beyond UNDERPASS_LANDING: the cut must not move a pinned landing. */
  const landingFade = (x: number, z: number) => {
    let best = UNDERPASS_LANDING;
    const c = Math.floor(x / LANDING_CELL);
    const r = Math.floor(z / LANDING_CELL);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const [lx, lz] of landingCells.get(`${c + dx},${r + dz}`) ?? []) {
          const d = Math.hypot(x - lx, z - lz);
          if (d < best) best = d;
        }
      }
    }
    return smoothstep(0, UNDERPASS_LANDING, best);
  };

  const DECK_CELL = 16;
  const hash = new Map<string, number[]>();
  decks.forEach((d, id) => {
    const c0 = Math.floor((Math.min(d.x1, d.x2) - d.half - 1) / DECK_CELL);
    const c1 = Math.floor((Math.max(d.x1, d.x2) + d.half + 1) / DECK_CELL);
    const r0 = Math.floor((Math.min(d.z1, d.z2) - d.half - 1) / DECK_CELL);
    const r1 = Math.floor((Math.max(d.z1, d.z2) + d.half + 1) / DECK_CELL);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const key = `${c},${r}`;
        const list = hash.get(key);
        if (list) list.push(id);
        else hash.set(key, [id]);
      }
    }
  });
  /** Lowest deck top over the point (Infinity when no deck covers it). */
  const lowest = (x: number, z: number, margin: number) => {
    let low = Infinity;
    const c = Math.floor(x / DECK_CELL);
    const r = Math.floor(z / DECK_CELL);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const id of hash.get(`${c + dx},${r + dz}`) ?? []) {
          const d = decks[id];
          const vx = d.x2 - d.x1;
          const vz = d.z2 - d.z1;
          const len2 = vx * vx + vz * vz || 1;
          const t = ((x - d.x1) * vx + (z - d.z1) * vz) / len2;
          // A ribbon, not a capsule: a point past the segment's end belongs to the next one.
          if (t < 0 || t > 1) continue;
          if (Math.hypot(x - (d.x1 + vx * t), z - (d.z1 + vz * t)) - d.half > margin) continue;
          const h = d.h1 + (d.h2 - d.h1) * t;
          if (h < low) low = h;
        }
      }
    }
    return low;
  };

  // Every required cut becomes a smooth depth field in world space, so a run boundary in the
  // middle of an underpass cannot leave a step: both sides of the split are cut alike, and the
  // depth eases to zero over UNDERPASS_BLEND.
  const cuts = new Float32Array(terrain.length);
  let changed = false;
  for (const road of roads) {
    if (road.bridge || !UNDERPASS_CLASS.test(road.way.tags.highway) || road.pts.length < 3) continue;
    const n = road.pts.length;
    const half = road.width / 2;
    const s = cumulativeLengths(road.pts);
    const need = new Float64Array(n);
    let any = false;
    for (let i = 1; i < n - 1; i++) {
      const [x, z] = road.pts[i];
      const under = lowest(x, z, 0.5);
      // Only a deck really over the roadway, and meaningfully above it, is an underpass.
      if (!Number.isFinite(under) || under - road.heights[i] < 0.5) continue;
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i + 1];
      const len = Math.hypot(bx - ax, bz - az) || 1;
      const nx = -(bz - az) / len;
      const nz = (bx - ax) / len;
      // The binding point is the deck's lowest corner over the carriageway, not its centre line.
      let low = Infinity;
      let covered = 0;
      for (let k = 0; k <= 4; k++) {
        const o = -half + (k * road.width) / 4;
        const h = lowest(x + nx * o, z + nz * o, 0.8);
        if (!Number.isFinite(h)) continue;
        covered++;
        if (h < low) low = h;
      }
      // A deck covering only part of the carriageway is a junction, not an underpass.
      if (covered < 5) continue;
      const depth = road.heights[i] + UNDERPASS_HEADROOM - low;
      if (depth > 0.05) {
        need[i] = depth;
        any = true;
      }
    }
    if (!any) continue;
    const depthAt = (d: number) => {
      let m = 0;
      for (let i = 0; i < n; i++) {
        if (need[i] === 0) continue;
        const v = need[i] * (1 - smoothstep(0, UNDERPASS_BLEND, Math.abs(d - s[i])));
        if (v > m) m = v;
      }
      return m;
    };
    const outer = half + road.sidewalk;
    const reach = outer + SHOULDER;
    const lay = (ax: number, az: number, bx: number, bz: number, s0: number, s1: number) => {
      const dx = bx - ax;
      const dz = bz - az;
      const len2 = dx * dx + dz * dz || 1;
      const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - reach - X0) / CELL));
      const c1 = Math.min(COLS - 1, Math.ceil((Math.max(ax, bx) + reach - X0) / CELL));
      const r0 = Math.max(0, Math.floor((Math.min(az, bz) - reach - Z0) / CELL));
      const r1 = Math.min(ROWS - 1, Math.ceil((Math.max(az, bz) + reach - Z0) / CELL));
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          const k = r * COLS + c;
          if (locked?.[k]) continue;
          const x = X0 + c * CELL;
          const z = Z0 + r * CELL;
          const t = THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / len2, 0, 1);
          const d = Math.hypot(x - (ax + dx * t), z - (az + dz * t));
          if (d > reach) continue;
          const depth = depthAt(s0 + (s1 - s0) * t);
          if (depth <= 0) continue;
          const v = (d <= outer ? depth : depth * (1 - smoothstep(0, SHOULDER, d - outer))) * landingFade(x, z);
          if (v > cuts[k]) cuts[k] = v;
        }
      }
    };
    for (let i = 1; i < n; i++) lay(road.pts[i - 1][0], road.pts[i - 1][1], road.pts[i][0], road.pts[i][1], s[i - 1], s[i]);
    // Carry the cut past each run end along its tangent: the next OSM run of the same freeway is
    // a separate road here, and the dip must not stop at the split.
    for (const end of [0, n - 1] as const) {
      const [ex, ez] = road.pts[end];
      const [ix, iz] = road.pts[end === 0 ? 1 : n - 2];
      const len = Math.hypot(ex - ix, ez - iz) || 1;
      const ux = (ex - ix) / len;
      const uz = (ez - iz) / len;
      const outward = end === 0 ? -1 : 1;
      lay(ex, ez, ex + ux * UNDERPASS_BLEND, ez + uz * UNDERPASS_BLEND, s[end], s[end] + outward * UNDERPASS_BLEND);
    }
    changed = true;
  }
  if (!changed) return;
  for (let k = 0; k < terrain.length; k++) if (cuts[k] > 0) terrain[k] -= cuts[k];
  // The cut moved the ground the ground roads are sampled from: re-read every one of them, so
  // the paint and the collider agree with the surface the car drives on.
  for (const r of roads) if (!r.bridge) r.heights = r.pts.map(([x, z]) => sampleGrid(terrain, x, z));
}

/**
 * Bridge decks: a chain of OSM ways sharing interior nodes is one structure, so its ends are
 * solved together and its profile is one smooth curve between the streets/tunnel floors it
 * lands on. A deck rises over a street beneath it only as much as the clearance requires.
 * Ground standing up into a deck is cut down beneath it, easing to natural ground beside it, so
 * a park lid meets the deck edge instead of leaving a stair-stepped trench.
 */
function solveBridges(roads: Road[], terrain: Float32Array, street: Uint8Array) {
  const ground = groundEnds(roads, terrain);
  const index = new SegmentIndex();
  for (const r of roads) index.add(r);
  const bridges = roads.filter((r) => r.bridge);
  const ends = solveEnds(bridges, terrain, (k) => ground.get(k));

  // Which runs meet at each end, and where does a ground street pin that end down?
  const at = new Map<string, { road: Road; atStart: boolean }[]>();
  for (const road of bridges) {
    for (const atStart of [true, false]) {
      const k = deckKey(road, atStart);
      const list = at.get(k);
      if (list) list.push({ road, atStart });
      else at.set(k, [{ road, atStart }]);
    }
  }
  const boundary = (k: string) => ground.has(k) || (at.get(k)?.length ?? 0) !== 2;

  const solved = new Set<Road>();
  // Higher decks first: the Ship Canal Bridge's express lanes read the mainline's solved profile
  // to ride one structure below it, so the mainline has to be laid before them.
  const shipMain = bridges.filter((r) => r.name.includes('Ship Canal Bridge') && r.layer >= 3);
  for (const seed of [...bridges].sort((a, b) => b.layer - a.layer)) {
    if (solved.has(seed)) continue;
    const chain: DeckStep[] = [deckStep(seed, deckKey(seed, true))!];
    let simple = true;
    // Walk back to the chain's start.
    for (;;) {
      const step = chain[0];
      if (boundary(step.startKey)) break;
      const other = at.get(step.startKey)!.find((e) => !(e.road === step.road && e.atStart === !step.reverse));
      const prev = other ? deckStep(other.road, deckKey(other.road, !other.atStart)) : null;
      if (!prev || chain.some((x) => x.road === prev.road)) {
        simple = false;
        break;
      }
      chain.unshift(prev);
    }
    // …and forward to its end.
    if (simple) {
      for (;;) {
        const step = chain[chain.length - 1];
        if (boundary(step.endKey)) break;
        const other = at.get(step.endKey)!.find((e) => !(e.road === step.road && e.atStart === step.reverse));
        const next = other ? deckStep(other.road, step.endKey) : null;
        if (!next || chain.some((x) => x.road === next.road)) {
          simple = false;
          break;
        }
        chain.push(next);
      }
    }

    if (!simple) {
      // A branch or a loop: solve this run on its own rather than inventing a joint grade.
      solved.add(seed);
      const [h0, h1] = ends.get(seed)!;
      const s = cumulativeLengths(seed.pts);
      const dirs = directions(seed.pts);
      const bounds = deckBounds(index, terrain, seed.pts, s, dirs, h0, h1, seed.pts.map(() => seed));
      seed.heights = [...deckProfile(s, h0, h1, bounds)];
      continue;
    }

    // Lay the chain's runs head to tail, keeping a map back to each run's own point order.
    const pts: [number, number][] = [];
    const stationRoad: Road[] = [];
    const assign: { road: Road; index: number; station: number }[] = [];
    for (const step of chain) {
      solved.add(step.road);
      const src = step.reverse ? step.road.pts.slice().reverse() : step.road.pts;
      let base = pts.length;
      let first = 0;
      const lastPoint = pts[pts.length - 1];
      if (lastPoint && endKey(lastPoint[0], lastPoint[1]) === endKey(src[0][0], src[0][1])) {
        first = 1;
        base = pts.length - 1;
      }
      for (let j = first; j < src.length; j++) {
        pts.push(src[j]);
        stationRoad.push(step.road);
      }
      for (let j = 0; j < src.length; j++) assign.push({ road: step.road, index: step.reverse ? step.road.pts.length - 1 - j : j, station: base + j });
    }

    const firstStep = chain[0];
    const lastStep = chain[chain.length - 1];
    const h0 = ends.get(firstStep.road)![firstStep.reverse ? 1 : 0];
    const h1 = ends.get(lastStep.road)![lastStep.reverse ? 0 : 1];
    const s = cumulativeLengths(pts);
    const dirs = directions(pts);
    const bounds = deckBounds(index, terrain, pts, s, dirs, h0, h1, stationRoad);
    // The Ship Canal Bridge's express lanes are drawn beside the mainline in OSM, not under it
    // (layers 1–2 vs the mainline's 3, at nearly the same plan position). Where an express span
    // runs under the mainline, hold it a full structure below the mainline's solved profile. Both
    // ends stay pinned to the ground the OSM ways land on, so the decks converge at the
    // abutments and the approaches climb in one continuous curve.
    if (shipMain.length) {
      for (let i = 1; i < pts.length - 1; i++) {
        const host = stationRoad[i];
        if (!host.name.includes('Ship Canal Bridge') || host.layer >= 3) continue;
        let mainH = -Infinity;
        for (const main of shipMain) {
          if (main.heights.length !== main.pts.length) continue;
          for (let j = 0; j < main.pts.length; j++) {
            if (Math.hypot(main.pts[j][0] - pts[i][0], main.pts[j][1] - pts[i][1]) > SHIP_CANAL_REACH) continue;
            mainH = Math.max(mainH, main.heights[j]);
          }
        }
        if (Number.isFinite(mainH)) bounds[i] = Math.max(bounds[i], mainH - SHIP_CANAL_STACK);
      }
    }
    const h = deckProfile(s, h0, h1, bounds);
    for (const a of assign) a.road.heights[a.index] = h[a.station];
  }

  // Cut the ground out from under every deck, easing up to natural ground beside it.
  for (const br of bridges) {
    const half = br.width / 2;
    const last = br.pts.length - 1;
    const along = cumulativeLengths(br.pts);
    const reach = half + DECK_CUT_MARGIN + DECK_CUT_BLEND;
    for (let i = 1; i <= last; i++) {
      const [ax, az] = br.pts[i - 1];
      const [bx, bz] = br.pts[i];
      const dx = bx - ax;
      const dz = bz - az;
      const len2 = dx * dx + dz * dz || 1;
      const cut = DECK_CUT * smoothstep(0, DECK_CUT_FADE, Math.min(along[i - 1], along[last] - along[i]));
      const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - reach - X0) / CELL));
      const c1 = Math.min(COLS - 1, Math.ceil((Math.max(ax, bx) + reach - X0) / CELL));
      const r0 = Math.max(0, Math.floor((Math.min(az, bz) - reach - Z0) / CELL));
      const r1 = Math.min(ROWS - 1, Math.ceil((Math.max(az, bz) + reach - Z0) / CELL));
      for (let r = r0; r <= r1; r++) {
        for (let c = c0; c <= c1; c++) {
          const k = r * COLS + c;
          if (street[k]) continue;
          const x = X0 + c * CELL;
          const z = Z0 + r * CELL;
          const t = THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / len2, 0, 1);
          const d = Math.hypot(x - (ax + dx * t), z - (az + dz * t));
          if (d > reach) continue;
          const deckY = THREE.MathUtils.lerp(br.heights[i - 1], br.heights[i], t) - cut;
          if (d <= half + DECK_CUT_MARGIN) terrain[k] = Math.min(terrain[k], deckY);
          else {
            const f = smoothstep(0, DECK_CUT_BLEND, d - (half + DECK_CUT_MARGIN));
            terrain[k] = Math.min(terrain[k], THREE.MathUtils.lerp(deckY, terrain[k], f));
          }
        }
      }
    }
  }
}

/**
 * Build diagnostic: how bumpy the drivable surface is along street centerlines.
 * A "kink" is a >3 cm change in slope over half a meter — enough to jolt a car at speed.
 */
export function roadRoughness(roads: Road[], terrain: Float32Array): string {
  let n = 0;
  let kinks = 0;
  let worst = 0;
  let at = '';
  for (const road of roads) {
    if (road.bridge) continue;
    let p2 = NaN;
    let p1 = NaN;
    for (let i = 1; i < road.pts.length; i++) {
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      const len = Math.hypot(bx - ax, bz - az);
      for (let s = 0; s < len; s += 0.5) {
        const y = sampleGrid(terrain, ax + ((bx - ax) * s) / len, az + ((bz - az) * s) / len);
        if (!Number.isNaN(p2)) {
          const k = Math.abs(y - 2 * p1 + p2);
          n++;
          if (k > 0.03) kinks++;
          if (k > worst) {
            worst = k;
            at = `${road.name || road.way.tags.highway} @ ${Math.round(ax)},${Math.round(az)}`;
          }
        }
        p2 = p1;
        p1 = y;
      }
    }
  }
  return `${((kinks / Math.max(1, n)) * 100).toFixed(2)}% kinked (${kinks}/${n}), worst ${worst.toFixed(2)} m (${at})`;
}

/** |cos| of the angle above which another road runs alongside rather than across. */
const ALONGSIDE = 0.8;

/** Distance from each point to the nearest other road's centerline, for junction detection. */
export class SegmentIndex {
  private readonly cellSize = 16;
  private readonly cells = new Map<string, number[]>();
  private readonly segs: { x1: number; z1: number; x2: number; z2: number; half: number; way: number; h1: number; h2: number; layer: number }[] = [];

  add(road: Road) {
    if (road.bridge) return;
    const layer = parseInt(road.way.tags.layer ?? '0', 10);
    for (let i = 1; i < road.pts.length; i += 4) {
      const [x1, z1] = road.pts[i - 1];
      const j = Math.min(i + 3, road.pts.length - 1);
      const [x2, z2] = road.pts[j];
      const id = this.segs.push({
        x1, z1, x2, z2, half: road.width / 2, way: road.way.id,
        h1: road.heights[i - 1] ?? NaN, h2: road.heights[j] ?? NaN,
        layer: Number.isFinite(layer) ? layer : 0,
      }) - 1;
      const key = `${Math.floor(x1 / this.cellSize)},${Math.floor(z1 / this.cellSize)}`;
      const list = this.cells.get(key);
      if (list) list.push(id);
      else this.cells.set(key, [id]);
    }
  }

  /**
   * How far (m) the point clears the edge of the nearest road that isn't `way` (-1: any road).
   * With `across` (a unit direction), only roads that cross it count, not ones running alongside.
   */
  clearance(x: number, z: number, way: number, across?: [number, number]): number {
    let best = Infinity;
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        for (const id of this.cells.get(`${cx + dx},${cz + dz}`) ?? []) {
          const s = this.segs[id];
          if (s.way === way) continue;
          if (across && Math.abs(across[0] * (s.x2 - s.x1) + across[1] * (s.z2 - s.z1)) > ALONGSIDE * Math.hypot(s.x2 - s.x1, s.z2 - s.z1)) continue;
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

  /**
   * Roads crossing the point whose roadway edge is within `margin` of it, with the roadway's
   * height there and its OSM layer. Roads running alongside are left out, as in `clearance`.
   */
  underpasses(x: number, z: number, way: number, across: [number, number], margin: number): { h: number; layer: number }[] {
    const out: { h: number; layer: number }[] = [];
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        for (const id of this.cells.get(`${cx + dx},${cz + dz}`) ?? []) {
          const s = this.segs[id];
          if (s.way === way) continue;
          const vx = s.x2 - s.x1;
          const vz = s.z2 - s.z1;
          const len = Math.hypot(vx, vz) || 1;
          if (Math.abs(across[0] * vx + across[1] * vz) > ALONGSIDE * len) continue;
          const len2 = vx * vx + vz * vz || 1;
          const t = THREE.MathUtils.clamp(((x - s.x1) * vx + (z - s.z1) * vz) / len2, 0, 1);
          if (Math.hypot(x - (s.x1 + vx * t), z - (s.z1 + vz * t)) - s.half > margin) continue;
          out.push({ h: s.h1 + (s.h2 - s.h1) * t, layer: s.layer });
        }
      }
    }
    return out;
  }

  /**
   * Roads whose roadway covers the point, whatever their heading, with their surface height
   * and how far inside their edge it is (negative = overlapping). Two carriageways of one
   * freeway are mapped a few metres apart, so their ribbons overlap; a deck over one of them
   * must ride on its surface, not through it.
   */
  overlapping(x: number, z: number, way: number, margin: number): { h: number; d: number }[] {
    const out: { h: number; d: number }[] = [];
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
          if (d > margin) continue;
          out.push({ h: s.h1 + (s.h2 - s.h1) * t, d });
        }
      }
    }
    return out;
  }
}
const CROSSWALK_LENGTH = 3;
const CROSSWALK_BAR = 0.6;
const CROSSWALK_PITCH = 1.2;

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
    // Freeways and ramps have no sidewalk: their lane paint must not fade at a stacked
    // carriageway or a merge that overlaps them in plan. The old clearance test saw the
    // express lanes directly under the mainline and dropped every I-5 lane dash (the
    // "wide parking lot"). Only surface streets fade their paint at junctions.
    const kerb = road.sidewalk === 0 ? 1 : THREE.MathUtils.smoothstep(index.clearance(x, z, road.way.id), 1.5, 6);
    return { x, z, nx: -dz, nz: dx, dx, dz, h: road.heights[i], kerb };
  });
}

/** One road's bounding box, so a deck only tests nearby roads for junctions. */
interface RoadSpan {
  road: Road;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

/**
 * Openings in a deck's edge where another road joins or crosses it at deck level. The gap is the
 * other road's half-width plus sidewalk, projected along the deck. A road passing underneath a
 * viaduct is not a junction and leaves the parapet and fascia closed. Returns merged intervals
 * along the deck (m), so a four-way deck crossing counts once per deck run.
 */
function deckOpenings(road: Road, spans: RoadSpan[], along: Float64Array): [number, number][] {
  const total = along[along.length - 1];
  const gaps: [number, number][] = [];
  const dirAt = (r: Road, i: number): [number, number] => {
    const [ax, az] = r.pts[Math.max(0, i - 1)];
    const [bx, bz] = r.pts[Math.min(r.pts.length - 1, i + 1)];
    const len = Math.hypot(bx - ax, bz - az) || 1;
    return [(bx - ax) / len, (bz - az) / len];
  };
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const [x, z] of road.pts) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  for (const span of spans) {
    const other = span.road;
    // A way split at a joint is the same deck: no opening, the parapet runs on.
    if (other === road || (road.name !== '' && other.name === road.name)) continue;
    if (span.maxX < minX - 40 || span.minX > maxX + 40 || span.maxZ < minZ - 40 || span.minZ > maxZ + 40) continue;
    let best = Infinity;
    let bi = 0;
    let oi = 0;
    for (let i = 0; i < road.pts.length; i++) {
      const [ax, az] = road.pts[i];
      for (let j = 0; j < other.pts.length; j++) {
        const dx = ax - other.pts[j][0];
        const dz = az - other.pts[j][1];
        const d2 = dx * dx + dz * dz;
        if (d2 < best) {
          best = d2;
          bi = i;
          oi = j;
        }
      }
    }
    const reach = road.width / 2 + other.width / 2 + other.sidewalk + 2;
    if (best > reach * reach) continue;
    const hb = road.heights[bi];
    const ho = other.heights[oi];
    // A street below (or a deck above) is not a junction; only a shared deck level breaks the edge.
    if (!Number.isFinite(hb) || !Number.isFinite(ho) || Math.abs(hb - ho) > 1.5) continue;
    const [bx, bz] = dirAt(road, bi);
    const [ox, oz] = dirAt(other, oi);
    const sin = Math.abs(bx * oz - bz * ox);
    const gap = Math.min(30, (other.width / 2 + other.sidewalk + 1) / Math.max(0.5, sin));
    gaps.push([Math.max(0, along[bi] - gap), Math.min(total, along[bi] + gap)]);
  }
  gaps.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const gap of gaps) {
    const last = merged[merged.length - 1];
    if (last && gap[0] <= last[1] + 0.01) last[1] = Math.max(last[1], gap[1]);
    else merged.push([...gap]);
  }
  return merged;
}

/**
 * Road markings and bridge decks. The roadway, curbs and sidewalks themselves are drawn by
 * the terrain shader from the street field, so corners and junctions come out clean.
 */
export function buildStreetMesh(roads: Road[], markings: MeshData, decks: MeshData, freeways?: Set<Road>): { openings: number; runs: number } {
  const index = new SegmentIndex();
  for (const road of roads) index.add(road);
  const spans: RoadSpan[] = roads.map((road) => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [x, z] of road.pts) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    }
    return { road, minX, maxX, minZ, maxZ };
  });
  let openings = 0;
  let runs = 0;

  for (const road of roads) {
    if (road.bridge) continue;
    const half = road.width / 2;
    const st = stations(road, index);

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
    const freeway = !!freeways?.has(road);
    if (!road.bridge && (road.rank >= 2 || freeway)) {
      // Double yellow down the middle of two-way streets.
      if (!freeway && !road.oneway && road.width >= 6.5) {
        paint(-0.22, -0.1, YELLOW);
        paint(0.1, 0.22, YELLOW);
      }
      // Dashed white lane lines (Seattle: 10 ft dash, 30 ft gap).
      const tagged = parseInt(road.way.tags.lanes ?? '', 10);
      const lanes = Number.isFinite(tagged) && tagged > 0
        ? tagged
        : freeway ? Math.max(2, Math.round((road.width - 3) / 3.3)) : NaN;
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
      // A freeway's white edge line marks the right shoulder: the core widths carry a 1.5 m
      // shoulder each side (roadWidth adds CURBSIDE), so put the line at the shoulder edge
      // rather than half a metre from the asphalt, where it read as a parking-lane stripe.
      if (freeway) {
        const count = Number.isFinite(lanes) ? lanes : Math.max(2, Math.round(road.width / 3.3));
        const shoulder = THREE.MathUtils.clamp((road.width - count * 3.3) / 2, 0.4, 1.6);
        const edge = half - shoulder;
        paint(-edge, -edge + 0.15, WHITE);
        paint(edge - 0.15, edge, WHITE);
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

    // Continental crosswalk where the street meets a junction, with a stop bar behind it.
    // A freeway has no corners to cross: painting one across the lanes reads as a surface street.
    if (road.rank >= 1 && !/^(motorway|trunk)/.test(road.way.tags.highway)) {
      const quad = (cx: number, cz: number, y: number, s: Station, halfAlong: number, o0: number, o1: number) =>
        markings.quad(
          markings.vert(cx + s.nx * o0 - s.dx * halfAlong, y, cz + s.nz * o0 - s.dz * halfAlong, WHITE),
          markings.vert(cx + s.nx * o0 + s.dx * halfAlong, y, cz + s.nz * o0 + s.dz * halfAlong, WHITE),
          markings.vert(cx + s.nx * o1 + s.dx * halfAlong, y, cz + s.nz * o1 + s.dz * halfAlong, WHITE),
          markings.vert(cx + s.nx * o1 - s.dx * halfAlong, y, cz + s.nz * o1 - s.dz * halfAlong, WHITE),
        );
      for (let i = 1; i < st.length; i++) {
        const prev = st[i - 1];
        const cur = st[i];
        const enters = prev.kerb > 0.5 && cur.kerb <= 0.5;
        const leaves = prev.kerb <= 0.5 && cur.kerb > 0.5;
        if (!enters && !leaves) continue;
        const base = enters ? prev : cur;
        // `toward` points into the junction along the street.
        const toward = enters ? 1 : -1;
        const y = base.h + MARK_LIFT;
        const bars = Math.max(2, Math.floor((road.width - 0.6) / CROSSWALK_PITCH));
        for (let k = 0; k < bars; k++) {
          const o = -road.width / 2 + 0.3 + (k + 0.5) * ((road.width - 0.6) / bars);
          quad(base.x, base.z, y, base, CROSSWALK_LENGTH / 2, o - CROSSWALK_BAR / 2, o + CROSSWALK_BAR / 2);
        }
        // Stop bar across the approach lanes (right half on two-way streets).
        if (road.rank >= 2 && road.width >= 6) {
          const back = -toward * (CROSSWALK_LENGTH / 2 + 1.2);
          const sx = base.x + base.dx * back;
          const sz = base.z + base.dz * back;
          // Traffic entering the junction keeps right: that's the +n side when travelling `toward`.
          const [o0, o1] = road.oneway ? [-road.width / 2 + 0.3, road.width / 2 - 0.3] : toward > 0 ? [0.3, road.width / 2 - 0.3] : [-road.width / 2 + 0.3, -0.3];
          quad(sx, sz, y, base, 0.22, o0, o1);
        }
      }
    }
  }

  // Bridge decks: their own mesh (it is also their collider), with fascias.
  for (const road of roads) {
    if (!road.bridge) continue;
    const half = road.width / 2;
    const st = stations(road, index);
    const along = cumulativeLengths(road.pts);
    const gaps = deckOpenings(road, spans, along);
    openings += gaps.length;
    if (gaps.length) runs++;
    const top: number[][] = [];
    const sides: number[][] = [];
    for (const s of st) {
      const y = s.h;
      const topL = decks.vert(s.x + s.nx * half, y, s.z + s.nz * half, ASPHALT_COLOR);
      const topR = decks.vert(s.x - s.nx * half, y, s.z - s.nz * half, ASPHALT_COLOR);
      top.push([topL, topR]);
      sides.push([
        decks.vert(s.x + s.nx * half, y, s.z + s.nz * half, FASCIA_COLOR),
        decks.vert(s.x - s.nx * half, y, s.z - s.nz * half, FASCIA_COLOR),
        decks.vert(s.x + s.nx * half, y - 1.3, s.z + s.nz * half, FASCIA_COLOR),
        decks.vert(s.x - s.nx * half, y - 1.3, s.z - s.nz * half, FASCIA_COLOR),
      ]);
    }
    for (let i = 1; i < st.length; i++) {
      decks.quad(top[i - 1][0], top[i][0], top[i][1], top[i - 1][1]);
      const open = gaps.some(([a, b]) => (along[i - 1] + along[i]) / 2 >= a && (along[i - 1] + along[i]) / 2 <= b);
      const [a0, b0, c0, d0] = sides[i - 1];
      const [a1, b1, c1, d1] = sides[i];
      if (!open) {
        decks.quad(a0, a1, c1, c0);
        decks.quad(b0, d0, d1, b1);
      }
      decks.quad(c0, c1, d1, d0);
    }
    const freeway = !!freeways?.has(road);
    // Low parapets: they keep the car on the deck and read as a bridge edge from the park.
    // A freeway deck gets the swept jersey wall laid after this mesh instead; a second wall at
    // the same edge would z-fight and read as two barriers.
    if (!freeway) for (const side of [1, -1]) {
      const inner = side * (half - PARAPET_THICK);
      const outer = side * half;
      for (let i = 1; i < st.length; i++) {
        if (gaps.some(([a, b]) => (along[i - 1] + along[i]) / 2 >= a && (along[i - 1] + along[i]) / 2 <= b)) continue;
        const a = st[i - 1];
        const b = st[i];
        const axI = a.x + a.nx * inner;
        const azI = a.z + a.nz * inner;
        const bxI = b.x + b.nx * inner;
        const bzI = b.z + b.nz * inner;
        const axO = a.x + a.nx * outer;
        const azO = a.z + a.nz * outer;
        const bxO = b.x + b.nx * outer;
        const bzO = b.z + b.nz * outer;
        decks.quad(
          decks.vert(axI, a.h, azI, PARAPET_COLOR),
          decks.vert(bxI, b.h, bzI, PARAPET_COLOR),
          decks.vert(bxI, b.h + PARAPET_HEIGHT, bzI, PARAPET_COLOR),
          decks.vert(axI, a.h + PARAPET_HEIGHT, azI, PARAPET_COLOR),
        );
        decks.quad(
          decks.vert(axO, a.h, azO, PARAPET_COLOR),
          decks.vert(axO, a.h + PARAPET_HEIGHT, azO, PARAPET_COLOR),
          decks.vert(bxO, b.h + PARAPET_HEIGHT, bzO, PARAPET_COLOR),
          decks.vert(bxO, b.h, bzO, PARAPET_COLOR),
        );
        decks.quad(
          decks.vert(axI, a.h + PARAPET_HEIGHT, azI, PARAPET_TOP),
          decks.vert(bxI, b.h + PARAPET_HEIGHT, bzI, PARAPET_TOP),
          decks.vert(bxO, b.h + PARAPET_HEIGHT, bzO, PARAPET_TOP),
          decks.vert(axO, a.h + PARAPET_HEIGHT, azO, PARAPET_TOP),
        );
      }
    }
    // The street paint continues over the deck: a blank grey slab reads as a car park.
    const line = (o0: number, o1: number, color: THREE.Color) => {
      for (let i = 1; i < st.length; i++) {
        const a = st[i - 1];
        const b = st[i];
        markings.quad(
          markings.vert(a.x + a.nx * o0, a.h + MARK_LIFT, a.z + a.nz * o0, color),
          markings.vert(b.x + b.nx * o0, b.h + MARK_LIFT, b.z + b.nz * o0, color),
          markings.vert(b.x + b.nx * o1, b.h + MARK_LIFT, b.z + b.nz * o1, color),
          markings.vert(a.x + a.nx * o1, a.h + MARK_LIFT, a.z + a.nz * o1, color),
        );
      }
    };
    const dashLine = (o: number, color: THREE.Color) => {
      for (let i = 1; i < st.length; i++) {
        if (((along[i - 1] + along[i]) / 2) % 12 >= 3) continue;
        const a = st[i - 1];
        const b = st[i];
        markings.quad(
          markings.vert(a.x + a.nx * (o - 0.07), a.h + MARK_LIFT, a.z + a.nz * (o - 0.07), color),
          markings.vert(b.x + b.nx * (o - 0.07), b.h + MARK_LIFT, b.z + b.nz * (o - 0.07), color),
          markings.vert(b.x + b.nx * (o + 0.07), b.h + MARK_LIFT, b.z + b.nz * (o + 0.07), color),
          markings.vert(a.x + a.nx * (o + 0.07), a.h + MARK_LIFT, a.z + a.nz * (o + 0.07), color),
        );
      }
    };
    if (freeway) {
      // A freeway deck is a carriageway, not a car park: lane dashes all the way across, and
      // the solid edge line at the shoulder instead of tucked behind the old parapet.
      const tagged = parseInt(road.way.tags.lanes ?? '', 10);
      const lanes = Number.isFinite(tagged) && tagged > 0
        ? tagged
        : Math.max(2, Math.round((road.width - 3) / 3.3));
      const travel = Math.min(road.width - 1, lanes * 3.3);
      for (let k = 1; k < lanes; k++) dashLine(-travel / 2 + (k * travel) / lanes, WHITE);
      const shoulder = THREE.MathUtils.clamp((road.width - lanes * 3.3) / 2, 0.4, 1.6);
      const edge = half - shoulder;
      line(-edge, -edge + 0.15, WHITE);
      line(edge - 0.15, edge, WHITE);
    } else {
      if (!road.oneway && road.width >= 6.5) {
        line(-0.22, -0.1, YELLOW);
        line(0.1, 0.22, YELLOW);
      }
      if (road.width >= 7) {
        line(-half + PARAPET_THICK + 0.17, -half + PARAPET_THICK + 0.3, WHITE);
        line(half - PARAPET_THICK - 0.3, half - PARAPET_THICK - 0.17, WHITE);
      }
    }
  }
  return { openings, runs };
}

// ---------- core freeways ----------
/** Motorway refs whose carriageways continue into the region as I-5 and I-90. */
const FREEWAY_REF = /^I ?(?:5|90)(?:\s|$)/;

/**
 * The core's I-5 and its ramps: the roads whose jersey walls must continue the region's at the
 * city edge. Seeded by ref, then flooded through motorway links the way highways.ts selects the
 * region's ramps, so an off-ramp that touches I-5 gets the same walls on both sides of the seam.
 * SR 99, Aurora and the Colman Dock trunks are excluded: they are surface streets with kerbs,
 * not the continuous motorway the region walls.
 */
export function freewayRoads(roads: Road[]): Set<Road> {
  const byNode = new Map<number, Road[]>();
  for (const road of roads) {
    for (const node of new Set(road.way.nodes)) {
      const list = byNode.get(node);
      if (list) list.push(road);
      else byNode.set(node, [road]);
    }
  }
  const selected = new Set<Road>();
  const queue: Road[] = [];
  for (const road of roads) {
    const tags = road.way.tags;
    if (!/^(motorway|trunk)$/.test(tags.highway ?? '')) continue;
    const refs = (tags.ref ?? '').toUpperCase().replace(/-/g, ' ').split(';');
    if (!refs.some((r) => FREEWAY_REF.test(r.trim()))) continue;
    selected.add(road);
    queue.push(road);
  }
  while (queue.length) {
    const road = queue.pop()!;
    for (const node of road.way.nodes) {
      for (const other of byNode.get(node) ?? []) {
        if (selected.has(other) || !/^(motorway_link|trunk_link)$/.test(other.way.tags.highway ?? '')) continue;
        selected.add(other);
        queue.push(other);
      }
    }
  }
  return selected;
}

export interface CoreBarrierAudit {
  /** Barrier triangles emitted after the last pass. */
  walls: number;
  /** Re-layout passes the lane sweep forced. */
  passes: number;
  /** Barrier triangles reopened because they sat in a live lane. */
  reopened: number;
  /** Per-kind audit counts (empty means the audit found nothing). */
  counts: Record<string, number>;
  samples: string[];
  /** Offenders left after the last pass: the acceptance gate. */
  left: number;
}

// ---------- map-edge barricades ----------
/** A road run ending this close (m) to the terrain grid's edge was cut there by the map, not by OSM. */
const EDGE_REACH = 12;
const BARRICADE_ORANGE = new THREE.Color('#f26a1b');
const BARRICADE_WHITE = new THREE.Color('#f2f0ea');
const BARRICADE_LEG = new THREE.Color('#5c5a55');
/** Rails of a Type III barricade: [bottom, top] above the road (m). Solid boxes, not panels. */
const BARRICADE_RAILS: [number, number][] = [[0.45, 0.75], [0.85, 1.15], [1.25, 1.55]];
const BARRICADE_DEPTH = 0.25;
/** Width (m) of each orange or white stripe across a rail. */
const BARRICADE_STRIPE = 0.9;

/**
 * Grid sides with nothing drivable beyond them: the highway region does not extend past AREA
 * there, so a road cut by the map edge would run off the end of the world into the far field
 * (which has no colliders).
 */
function openSides() {
  return {
    north: REGION.north <= AREA.north,
    south: REGION.south >= AREA.south,
    west: REGION.west >= AREA.west,
    east: REGION.east <= AREA.east,
  };
}

/**
 * A striped ROAD CLOSED barricade across every road run the map edge cuts on an open side, in
 * the collidable deck layer: the city ends at a closed road, not a drop. Returns how many.
 */
export function buildEdgeBarricades(roads: Road[], decks: MeshData): number {
  const open = openSides();
  const x1 = X0 + (COLS - 1) * CELL;
  const z1 = Z0 + (ROWS - 1) * CELL;
  const atOpenEdge = (x: number, z: number) =>
    (open.west && x - X0 < EDGE_REACH) || (open.east && x1 - x < EDGE_REACH)
    || (open.north && z - Z0 < EDGE_REACH) || (open.south && z1 - z < EDGE_REACH);
  let count = 0;
  for (const road of roads) {
    if (road.pts.length < 2 || road.heights.length !== road.pts.length) continue;
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : road.pts.length - 1;
      const [x, z] = road.pts[i];
      if (!atOpenEdge(x, z)) continue;
      const [ox, oz] = road.pts[e === 0 ? 1 : road.pts.length - 2];
      const len = Math.hypot(x - ox, z - oz) || 1;
      const dx = (x - ox) / len; // along the road, outward
      const dz = (z - oz) / len;
      const nx = -dz; // across the road
      const nz = dx;
      const h = road.heights[i];
      const corner = (o: number, s: number, y: number): [number, number, number] => [x + nx * o + dx * s, y, z + nz * o + dz * s];
      // A box over [o0, o1] across, [-t, t] along, [y0, y1] up; each face wound to face outward.
      const box = (o0: number, o1: number, t: number, y0: number, y1: number, c: THREE.Color) => {
        const faces: [number, number, number][][] = [
          [[o0, -t, y0], [o1, -t, y0], [o1, -t, y1], [o0, -t, y1]],
          [[o0, t, y0], [o0, t, y1], [o1, t, y1], [o1, t, y0]],
          [[o0, -t, y0], [o0, -t, y1], [o0, t, y1], [o0, t, y0]],
          [[o1, -t, y0], [o1, t, y0], [o1, t, y1], [o1, -t, y1]],
          [[o0, -t, y1], [o1, -t, y1], [o1, t, y1], [o0, t, y1]],
          [[o0, -t, y0], [o0, t, y0], [o1, t, y0], [o1, -t, y0]],
        ];
        const mid = corner((o0 + o1) / 2, 0, (y0 + y1) / 2);
        for (const f of faces) {
          const v = f.map(([o, s, y]) => corner(o, s, y));
          const ux = v[1][0] - v[0][0], uy = v[1][1] - v[0][1], uz = v[1][2] - v[0][2];
          const wx = v[2][0] - v[0][0], wy = v[2][1] - v[0][1], wz = v[2][2] - v[0][2];
          const fx = uy * wz - uz * wy, fy = uz * wx - ux * wz, fz = ux * wy - uy * wx;
          const cx = (v[0][0] + v[2][0]) / 2 - mid[0], cy = (v[0][1] + v[2][1]) / 2 - mid[1], cz = (v[0][2] + v[2][2]) / 2 - mid[2];
          const q = v.map(([vx, vy, vz]) => decks.vert(vx, vy, vz, c));
          if (fx * cx + fy * cy + fz * cz >= 0) decks.quad(q[0], q[1], q[2], q[3]);
          else decks.quad(q[3], q[2], q[1], q[0]);
        }
      };
      const half = road.width / 2 + 0.3;
      const strips = Math.max(2, Math.round((half * 2) / BARRICADE_STRIPE));
      for (const [y0, y1] of BARRICADE_RAILS) {
        for (let k = 0; k < strips; k++) {
          const o0 = -half + (k * 2 * half) / strips;
          const o1 = -half + ((k + 1) * 2 * half) / strips;
          box(o0, o1, BARRICADE_DEPTH / 2, h + y0, h + y1, k % 2 ? BARRICADE_WHITE : BARRICADE_ORANGE);
        }
      }
      for (const side of [1, -1] as const) {
        const o = (half - 0.4) * side;
        box(o - 0.08, o + 0.08, 0.08, h, h + BARRICADE_RAILS[BARRICADE_RAILS.length - 1][1], BARRICADE_LEG);
      }
      count++;
    }
  }
  return count;
}

/**
 * Jersey walls along both edges of every core freeway and ramp, with the region's lane sweep as
 * the acceptance gate. A span the sweep finds inside a live lane is banned and the wall is laid
 * again around the opening, so a ramp merge can never carry a wall across its own lane.
 */
export function buildCoreFreewayBarriers(roads: Road[], freeways: Set<Road>, decks: MeshData): CoreBarrierAudit {
  const index = new BarrierRoadIndex();
  roads.forEach((road, i) => index.add(road, i));
  const ends = roads.flatMap((road, i) => {
    if (!road.heights.length) return [];
    const last = road.pts.length - 1;
    return [0, last].map((k) => ({
      x: road.pts[k][0], z: road.pts[k][1], r: road.width / 2, h: road.heights[k], road: i,
    }));
  });
  const soup = new BarrierSoup();
  const lay = (bans: Map<number, BarrierBan[]>) => {
    roads.forEach((road, i) => {
      if (!freeways.has(road) || !road.heights.length) return;
      soup.kind = 'barrier';
      soup.road = i;
      for (const side of [1, -1] as const) {
        const ban = bans.get(i)?.find((b) => b.side === side)?.stations ?? null;
        for (const run of barrierRuns(road, index, i, ends, side, ban)) sweepWall(soup, run, road.width / 2 + 0.05);
      }
    });
  };
  lay(new Map());
  let audit = auditLaneClearance(roads, soup);
  let passes = 0;
  let reopened = 0;
  const bans = new Map<number, BarrierBan[]>();
  while (passes < 3 && audit.offenders.length) {
    const tried = audit.offenders.length;
    for (const hit of audit.offenders) {
      const road = roads[hit.road];
      if (!road) continue;
      let best = 0;
      let bestD = Infinity;
      for (let i = 0; i < road.pts.length; i++) {
        const d = Math.hypot(road.pts[i][0] - hit.x, road.pts[i][1] - hit.z);
        if (d < bestD) { bestD = d; best = i; }
      }
      const [nx, nz] = stationNormal(road, best);
      const side: 1 | -1 = (hit.x - road.pts[best][0]) * nx + (hit.z - road.pts[best][1]) * nz >= 0 ? 1 : -1;
      const list = bans.get(hit.road) ?? [];
      let ban = list.find((b) => b.side === side);
      if (!ban) {
        ban = { side, stations: new Uint8Array(road.pts.length) };
        list.push(ban);
        bans.set(hit.road, list);
      }
      // A barrier span is one 6 m segment: ban the stations within 10 m of the offending
      // triangle so the rebuilt wall ends clear of the lane, not on its edge.
      for (let i = Math.max(0, best - 2); i <= Math.min(road.pts.length - 1, best + 2); i++) {
        if (Math.hypot(road.pts[i][0] - hit.x, road.pts[i][1] - hit.z) < 10) ban.stations[i] = 1;
      }
    }
    removeTrianglesByKind(soup, 'barrier');
    lay(bans);
    audit = auditLaneClearance(roads, soup);
    passes++;
    reopened += tried;
    console.log(`core freeway barrier sweep pass ${passes}: ${tried} lane tris reopened, ${audit.offenders.length} left`);
  }
  soup.appendTo(decks);
  return {
    walls: soup.idx.length / 3,
    passes,
    reopened,
    counts: audit.counts,
    samples: audit.samples,
    left: audit.offenders.length,
  };
}

// ---------- street network export (HUD street names, minimap, routing) ----------
/** Douglas-Peucker: drop points within `tol` meters of the simplified line. */
function simplify(pts: [number, number][], tol: number): [number, number][] {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const [ax, az] = pts[a];
    const [bx, bz] = pts[b];
    const len = Math.hypot(bx - ax, bz - az) || 1;
    let worst = -1;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs((bx - ax) * (az - pts[i][1]) - (ax - pts[i][0]) * (bz - az)) / len;
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (worst > tol) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

export interface StreetNetwork {
  names: string[];
  /** n: name index (-1 unnamed), k: rank, w: roadway width, b: bridge, o: one-way, h: highway class, p: flat x,z list (0.1 m). */
  roads: { n: number; k: number; w: number; b: number; o: number; h: string; p: number[] }[];
}

export function exportStreets(roads: Road[]): StreetNetwork {
  const names: string[] = [];
  const index = new Map<string, number>();
  const out: StreetNetwork['roads'] = [];
  for (const r of roads) {
    const label = r.name ? signText(r.name) : r.way.tags.ref ? r.way.tags.ref.split(';')[0] : '';
    let n = -1;
    if (label) {
      if (!index.has(label)) {
        index.set(label, names.length);
        names.push(label);
      }
      n = index.get(label)!;
    }
    const p = simplify(r.pts, 0.75).flatMap(([x, z]) => [Math.round(x * 10) / 10, Math.round(z * 10) / 10]);
    out.push({ n, k: r.rank, w: Math.round(r.width * 10) / 10, b: r.bridge ? 1 : 0, o: r.oneway ? 1 : 0, h: r.way.tags.highway, p });
  }
  return { names, roads: out };
}

// ---------- street signs ----------
const ABBREV: [RegExp, string][] = [
  [/\bNorth\b/g, 'N'], [/\bSouth\b/g, 'S'], [/\bEast\b/g, 'E'], [/\bWest\b/g, 'W'],
  [/\bStreet\b/g, 'St'], [/\bAvenue\b/g, 'Ave'], [/\bPlace\b/g, 'Pl'], [/\bBoulevard\b/g, 'Blvd'],
  [/\bDrive\b/g, 'Dr'], [/\bCourt\b/g, 'Ct'], [/\bLane\b/g, 'Ln'], [/\bTerrace\b/g, 'Ter'],
];
export const signText = (name: string) => ABBREV.reduce((s, [re, sub]) => s.replace(re, sub), name);

export interface SignData { x: number; y: number; z: number; blades: { text: string; yaw: number }[] }

// ---------- street furniture ----------
/**
 * Posts (signs, signals, lamps, hydrants, bins) only ever stand on a sidewalk: clear of
 * every roadway, but within reach of one. Anything that fails this is moved or dropped —
 * a pole in the lane is a wall for a car at 80 mph.
 */
export function onSidewalk(index: SegmentIndex, x: number, z: number): boolean {
  const c = index.clearance(x, z, -1);
  return c > 0.6 && c < 4.5;
}

interface Junction {
  x: number;
  z: number;
  /** The two highest-ranked streets meeting here, with their direction through the node. */
  streets: { road: Road; dx: number; dz: number }[];
}

/** Nodes where two or more differently-named (or differently-ranked) streets meet. */
function findJunctions(roads: Road[], nodes: Map<number, [number, number]>): Map<number, Junction> {
  const byNode = new Map<number, { road: Road; at: number }[]>();
  for (const road of roads) {
    if (road.bridge) continue;
    road.way.nodes.forEach((id, at) => {
      const list = byNode.get(id);
      if (list) list.push({ road, at });
      else byNode.set(id, [{ road, at }]);
    });
  }
  const out = new Map<number, Junction>();
  for (const [id, uses] of byNode) {
    const distinct = new Map<string, { road: Road; at: number }>();
    for (const u of uses) {
      const key = u.road.name || `way${u.road.way.id}`;
      const prev = distinct.get(key);
      if (!prev || u.road.rank > prev.road.rank) distinct.set(key, u);
    }
    if (distinct.size < 2) continue;
    const p = nodes.get(id);
    if (!p) continue;
    const streets = [...distinct.values()]
      .sort((a, b) => b.road.rank - a.road.rank)
      .slice(0, 2)
      .map(({ road, at }) => {
        const ids = road.way.nodes;
        const a = nodes.get(ids[Math.max(0, at - 1)])!;
        const b = nodes.get(ids[Math.min(ids.length - 1, at + 1)])!;
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
        return { road, dx: (b[0] - a[0]) / len, dz: (b[1] - a[1]) / len };
      });
    out.set(id, { x: p[0], z: p[1], streets });
  }
  return out;
}

/** The four sidewalk corners of a junction, nearest-first is not implied. */
function corners(j: Junction, inset: number): [number, number][] {
  const [a, b] = j.streets;
  const offA = b.road.width / 2 + inset; // along street A, past street B's curb
  const offB = a.road.width / 2 + inset;
  const out: [number, number][] = [];
  for (const sa of [1, -1]) {
    for (const sb of [1, -1]) out.push([j.x + a.dx * offA * sa + b.dx * offB * sb, j.z + a.dz * offA * sa + b.dz * offB * sb]);
  }
  return out;
}

export interface Post { x: number; y: number; z: number; r: number }

export interface Furniture {
  signs: SignData[];
  signals: Post[];
  /** Cobra-head street lights; r points the arm out over the road. */
  lamps: Post[];
  hydrants: Post[];
  bins: Post[];
}

const LAMP_SPACING = 32;
/** The region's freeway lights stand every ~58 m; the core must not change cadence at the seam. */
const FREEWAY_LAMP_SPACING = 58;

export function placeFurniture(
  roads: Road[],
  nodes: Map<number, [number, number]>,
  nodeTags: Map<number, Tags>,
  terrain: Float32Array,
  index: SegmentIndex,
  freeways?: Set<Road>,
): Furniture {
  const junctions = findJunctions(roads, nodes);
  const near = (list: { x: number; z: number }[], x: number, z: number, r: number) => list.some((p) => Math.hypot(p.x - x, p.z - z) < r);

  // Street-name signs: one post per named intersection, on the first corner that's a sidewalk.
  const signs: SignData[] = [];
  const signed: { x: number; z: number; key: string }[] = [];
  for (const j of junctions.values()) {
    if (j.streets.some((s) => !s.road.name || s.road.rank < 1)) continue;
    const key = j.streets.map((s) => s.road.name).sort().join('|');
    // Divided streets meet at several nodes; one sign per intersection is enough.
    if (signed.some((p) => p.key === key && Math.hypot(p.x - j.x, p.z - j.z) < 40)) continue;
    const spot = corners(j, 1.6).find(([x, z]) => onSidewalk(index, x, z));
    if (!spot) continue;
    signs.push({
      x: spot[0], y: sampleGrid(terrain, spot[0], spot[1]), z: spot[1],
      blades: j.streets.map((s) => ({ text: signText(s.road.name), yaw: Math.atan2(s.dx, s.dz) })),
    });
    signed.push({ x: j.x, z: j.z, key });
  }

  // Signals: OSM tags the intersection node itself, i.e. the middle of the road. Stand mast arms
  // on two diagonal corners instead, arms reaching toward the center.
  const signals: Post[] = [];
  const signalled: { x: number; z: number }[] = [];
  for (const [id, tags] of nodeTags) {
    if (tags.highway !== 'traffic_signals') continue;
    const p = nodes.get(id);
    if (!p || near(signalled, p[0], p[1], 22)) continue;
    const j = junctions.get(id);
    if (!j) continue;
    signalled.push({ x: p[0], z: p[1] });
    const spots = corners(j, 1.0);
    for (const pair of [[0, 3], [1, 2]]) {
      const ok = pair.map((i) => spots[i]).filter(([x, z]) => onSidewalk(index, x, z));
      if (!ok.length) continue;
      for (const [x, z] of ok) signals.push({ x, y: sampleGrid(terrain, x, z), z, r: Math.atan2(-(j.z - z), j.x - x) });
      break;
    }
  }

  // Street lights: a cobra head every ~32 m, alternating sides, just behind the curb.
  const lamps: Post[] = [];
  for (const road of roads) {
    if (road.bridge || road.rank < 2 || road.sidewalk === 0) continue;
    let travelled = 0;
    let side = 1;
    for (let i = 1; i < road.pts.length; i++) {
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      const len = Math.hypot(bx - ax, bz - az) || 1;
      travelled += len;
      if (travelled < LAMP_SPACING) continue;
      travelled = 0;
      side = -side;
      const nx = -(bz - az) / len;
      const nz = (bx - ax) / len;
      const off = road.width / 2 + 0.7;
      const x = bx + nx * off * side;
      const z = bz + nz * off * side;
      if (onSidewalk(index, x, z) && !near(lamps, x, z, 14)) lamps.push({ x, y: road.heights[i], z, r: Math.atan2(-nx * side, -nz * side) });
    }
  }
  // Freeway shoulder lights: the region puts a cobra head just inside the jersey wall every
  // ~58 m; match it across the seam. A merge mouth where another roadway covers the shoulder
  // skips the lamp rather than standing a pole in a live ramp lane.
  if (freeways) {
    for (const road of roads) {
      if (!freeways.has(road) || !road.heights.length) continue;
      let travelled = 26;
      let side = 1;
      for (let i = 1; i < road.pts.length; i++) {
        const [ax, az] = road.pts[i - 1];
        const [bx, bz] = road.pts[i];
        const len = Math.hypot(bx - ax, bz - az) || 1;
        travelled += len;
        if (travelled < FREEWAY_LAMP_SPACING) continue;
        travelled = 0;
        const nx = -(bz - az) / len;
        const nz = (bx - ax) / len;
        const off = road.width / 2 - 0.35;
        const x = bx + nx * off * side;
        const z = bz + nz * off * side;
        const h = road.heights[i];
        const covered = index.overlapping(x, z, road.way.id, -0.2).some((o) => Math.abs(o.h - h) < 2.5);
        if (!covered && !near(lamps, x, z, 14)) lamps.push({ x, y: h, z, r: Math.atan2(-nx * side, -nz * side) });
        side = -side;
      }
    }
  }
  // OSM-mapped lights fill gaps, but only where they really stand on a sidewalk.
  for (const [id, tags] of nodeTags) {
    if (tags.highway !== 'street_lamp') continue;
    const p = nodes.get(id);
    if (!p || !onSidewalk(index, p[0], p[1]) || near(lamps, p[0], p[1], 12)) continue;
    lamps.push({ x: p[0], y: sampleGrid(terrain, p[0], p[1]), z: p[1], r: hash01Local(id) * Math.PI * 2 });
  }

  // Corner clutter: a hydrant and a trash can at most intersections.
  const hydrants: Post[] = [];
  const bins: Post[] = [];
  const done: { x: number; z: number }[] = [];
  for (const [id, j] of junctions) {
    if (j.streets.some((st) => st.road.rank < 2) || near(done, j.x, j.z, 30)) continue;
    done.push({ x: j.x, z: j.z });
    const spots = corners(j, 0.9).filter(([x, z]) => onSidewalk(index, x, z));
    const h = hash01Local(id);
    if (spots[0] && h < 0.7) {
      const [a] = j.streets;
      const x = spots[0][0] + a.dx * 2.2;
      const z = spots[0][1] + a.dz * 2.2;
      if (onSidewalk(index, x, z)) hydrants.push({ x, y: sampleGrid(terrain, x, z), z, r: h * 6 });
    }
    if (spots[1] && h > 0.25) bins.push({ x: spots[1][0], y: sampleGrid(terrain, spots[1][0], spots[1][1]), z: spots[1][1], r: h * 9 });
  }
  return { signs, signals, lamps, hydrants, bins };
}

const hash01Local = (n: number) => {
  let h = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

/** Park polygons, used to scatter trees and paint the ground. */
export function parkRings(ways: OsmWay[], relations: { id: number; members: { type: string; ref: number; role: string }[]; tags: Tags }[], byId: Map<number, OsmWay>, nodes: Map<number, [number, number]>): Ring[] {
  const rings: Ring[] = [];
  // Plaza parks (Westlake Park, Pioneer Square: also highway=pedestrian) and hard courts are paved, not lawn.
  const paved = (t: Tags) => t.highway === 'pedestrian' || /^(asphalt|concrete|paved|paving_stones|acrylic|tartan)/.test(t.surface ?? '');
  const isPark = (t: Tags) => !paved(t) && (
    /^(park|garden|playground|pitch|common)$/.test(t.leisure ?? '') ||
    /^(grass|recreation_ground|cemetery|forest|meadow|village_green)$/.test(t.landuse ?? '') ||
    /^(wood|scrub)$/.test(t.natural ?? ''));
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
