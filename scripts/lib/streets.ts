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

const ASPHALT_COLOR = new THREE.Color('#5a6065');
const FASCIA_COLOR = new THREE.Color('#b9b4aa');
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
  const surface = tags.surface ?? '';
  if (/^(sett|paving_stones|bricks?|cobblestone|pebblestone)$/.test(surface)) return Surface.Pavers;
  if (surface.startsWith('concrete')) return Surface.Concrete;
  if (surface) return tags.highway === 'service' ? Surface.Alley : Surface.Asphalt;
  if (tags.highway === 'pedestrian') return Surface.Pavers;
  if (tags.highway?.startsWith('motorway')) return Surface.Concrete;
  return tags.highway === 'service' ? Surface.Alley : Surface.Asphalt;
}
const SKIP_SERVICE: Record<string, true> = { driveway: true, parking_aisle: true, 'drive-through': true };

export interface Road {
  way: OsmWay;
  name: string;
  width: number;
  bridge: boolean;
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

export const isDrivable = (tags: Tags) => isRoadway(tags) && !isTunnel(tags);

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
    for (const run of centerlineRuns(way, nodes)) {
      roads.push({
        way,
        name: way.tags.name ?? '',
        width: roadWidth(way.tags),
        bridge: !!way.tags.bridge && way.tags.bridge !== 'no',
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
export function carveRoads(terrain: Float32Array, roads: Road[], locked?: Uint8Array): StreetField {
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

/**
 * End heights for runs linked end to end (bridge decks, tunnel tubes). `fixed` pins an end
 * (where a ground street meets it); an end no other run shares — a tunnel mouth, the map
 * edge — sits on the terrain; ends shared only between runs relax toward their neighbours.
 */
export function solveEnds<T extends Linked>(runs: T[], terrain: Float32Array, fixed: (key: string) => number | undefined): Map<T, [number, number]> {
  const endHeight = new Map<string, number>();
  const neighbours = new Map<string, string[]>();
  const keys = runs.map((r) => [endKey(r.pts[0][0], r.pts[0][1]), endKey(r.pts[r.pts.length - 1][0], r.pts[r.pts.length - 1][1])] as const);
  runs.forEach((r, i) => {
    const [ka, kz] = keys[i];
    for (const [k, other, p] of [[ka, kz, r.pts[0]], [kz, ka, r.pts[r.pts.length - 1]]] as const) {
      if (!neighbours.has(k)) neighbours.set(k, []);
      neighbours.get(k)!.push(other);
      if (!endHeight.has(k)) endHeight.set(k, fixed(k) ?? sampleGrid(terrain, p[0], p[1]));
    }
  });
  const free = [...neighbours].filter(([k, nbrs]) => fixed(k) === undefined && nbrs.length > 1);
  for (let iter = 0; iter < 200; iter++) {
    for (const [k, nbrs] of free) endHeight.set(k, nbrs.reduce((s, m) => s + endHeight.get(m)!, 0) / nbrs.length);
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
/** A "bridge" whose straight deck never stands this far above the ground is really a street (OSM layer=1 on a lid). */
const GROUNDED_BRIDGE = 2.5;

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
/** Steepest grade a deck takes to climb over a street: as steep as a downtown Seattle avenue. */
const OVERPASS_GRADE = 0.15;

/**
 * Bridge decks run straight between their ends (see solveEnds) and rise, eased in and out, to
 * clear any street they cross. Ground standing up into a deck (a park lid over it, a hump the
 * DEM kept) is cut down beneath it instead: the deck never slices terrain or turns into a wall.
 * Street cells are left alone.
 */
function solveBridges(roads: Road[], terrain: Float32Array, street: Uint8Array) {
  const ground = groundEnds(roads, terrain);
  const index = new SegmentIndex();
  for (const r of roads) index.add(r);
  const bridges = roads.filter((r) => r.bridge);
  const ends = solveEnds(bridges, terrain, (k) => ground.get(k));
  for (const br of bridges) {
    const [h0, h1] = ends.get(br)!;
    const last = br.pts.length - 1;
    const dirs = directions(br.pts);
    const h = br.pts.map((_, i) => THREE.MathUtils.lerp(h0, h1, i / last));
    br.pts.forEach(([x, z], j) => {
      if (j * PROFILE_STEP <= 8 || (last - j) * PROFILE_STEP <= 8 || index.clearance(x, z, br.way.id, dirs[j]) >= 0) return;
      // Clear the street below, as far as a drivable grade up from both ends allows.
      const peak = Math.min(sampleGrid(terrain, x, z) + OVERPASS_CLEARANCE, h0 + OVERPASS_GRADE * j * PROFILE_STEP, h1 + OVERPASS_GRADE * (last - j) * PROFILE_STEP);
      for (let i = 1; i < last; i++) h[i] = Math.max(h[i], peak - OVERPASS_GRADE * Math.abs(i - j) * PROFILE_STEP);
    });
    br.heights = h;

    const reach = br.width / 2 + DECK_CUT_MARGIN;
    for (let i = 1; i <= last; i++) {
      const [ax, az] = br.pts[i - 1];
      const [bx, bz] = br.pts[i];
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
          const t = THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / len2, 0, 1);
          if (Math.hypot(x - (ax + dx * t), z - (az + dz * t)) > reach) continue;
          terrain[k] = Math.min(terrain[k], THREE.MathUtils.lerp(h[i - 1], h[i], t) - DECK_CUT);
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
    const kerb = road.bridge ? 0 : THREE.MathUtils.smoothstep(index.clearance(x, z, road.way.id), 1.5, 6);
    return { x, z, nx: -dz, nz: dx, dx, dz, h: road.heights[i], kerb };
  });
}

/**
 * Road markings and bridge decks. The roadway, curbs and sidewalks themselves are drawn by
 * the terrain shader from the street field, so corners and junctions come out clean.
 */
export function buildStreetMesh(roads: Road[], markings: MeshData, decks: MeshData) {
  const index = new SegmentIndex();
  for (const road of roads) index.add(road);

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

    // Continental crosswalk where the street meets a junction, with a stop bar behind it.
    if (road.rank >= 1) {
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
      const [a0, b0, c0, d0] = sides[i - 1];
      const [a1, b1, c1, d1] = sides[i];
      decks.quad(a0, a1, c1, c0);
      decks.quad(b0, d0, d1, b1);
      decks.quad(c0, c1, d1, d0);
    }
  }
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

export function placeFurniture(
  roads: Road[],
  nodes: Map<number, [number, number]>,
  nodeTags: Map<number, Tags>,
  terrain: Float32Array,
  index: SegmentIndex,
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
