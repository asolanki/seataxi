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
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { MeshData, X0, Z0, CELL, COLS, ROWS, LAKE_LEVEL, smoothstep, sampleGrid, project, type OsmWay, type Tags, type Ring, wayRing, pointInRing, ringBounds, regionOwnsI90, osmLength } from './mapdata.ts';
import { AREA, BUILD_CELL, REGION_RECTS } from '../area.ts';
import { OPEN_EDGES, OWNER, owns } from './lattice.ts';
import {
  auditLaneClearance, BARRIER_CONCRETE, barrierRuns, BarrierRoadIndex, BarrierSoup, JERSEY_PROFILE, removeTrianglesByKind, stationNormal, sweepWall,
  type BarrierBan, type WallSink, type WallStation,
} from './barriers.ts';

const ASPHALT_COLOR = new THREE.Color('#5a6065');
const FASCIA_COLOR = new THREE.Color('#b9b4aa');
/** Deck edge depth (m): the fascia band under the asphalt; a published vessel clearance plus this is the deck top. */
export const DECK_FASCIA = 1.3;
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
/** City streets usually carry a parking lane each side that OSM `lanes` doesn't count; freeways their shoulders. */
const CURBSIDE: Record<string, number> = {
  motorway: 3, trunk: 3,
  primary: 4.8, secondary: 4.8, tertiary: 4.8, unclassified: 4.8, residential: 4.8, living_street: 2.4,
};
/**
 * Ramps carry shoulders too, past the 1 m every lane-tagged road gets. A one-lane ramp read as
 * 4.3 m between its barriers (narrower than an untagged ramp's 7 m), and the taxi scraped both
 * walls of the I-5 to SR 520 ramps at 40 mph.
 */
const RAMP_SHOULDERS: Record<string, number> = { motorway_link: 2, trunk_link: 2 };
/** Sidewalk width per side. Alleys, pedestrian streets and freeways have none. */
const SIDEWALK: Record<string, number> = {
  motorway: 0, motorway_link: 0, trunk: 0, primary: 3.6, secondary: 3.4, tertiary: 3.2, unclassified: 2.8, residential: 2.8,
  living_street: 0, pedestrian: 0, service: 0,
};

/** Street surface kinds, read by the terrain shader (src/materials.ts). Keep in sync. */
export const enum Surface { Asphalt = 0, Pavers = 1, Concrete = 2, Alley = 3 }
/** OSM `surface` wins (Seattle has a lot of concrete streets, and brick at the Market). */
export function surfaceOf(tags: Tags): Surface {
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
  /**
   * Lattice squares' builds only (lattice.ts OWNER): the way's resampled centreline before this run,
   * cut off by the grid edge. Along-road spacing (alongStart) counts from the way's first OSM node,
   * so a cell and its neighbour place the same lamps, street trees and route nodes.
   */
  lead?: [number, number][];
  /**
   * A deck's cross slope at each station (m of height per m toward its +n side), or absent for a
   * level deck. Only a deck junction sets it: two sloped roads cross on one plane, so each rides
   * it with a crossfall instead of leaving a ledge where its ribbon overlaps the other's.
   */
  bank?: number[];
  /**
   * A deck's half width (m) on its +n and -n sides at each station, where trimDeckLaps
   * pulled an edge back off a lower deck it overlapped; absent for a full-width deck.
   */
  trim?: [number[], number[]];
  /**
   * A ground road's usable half width (m) on its +n and -n sides at each station, where a median
   * wall (openUnderpasses) stands inside its ribbon: its paint, its lane audit and its own edge
   * barriers stop there. Absent where nothing stands in it.
   */
  edge?: [number[], number[]];
  /** The median walls between this merging freeway and the rival carriageway it climbs away from. */
  median?: MedianWall[];
  /**
   * Where OSM drew the road, when splitCarriageways moved it off that line: the bare-earth DEM has
   * its roadbed there, and moveRoadbeds carries that ground across with it.
   */
  bed?: [number, number][];
  /** A street's span over a covered freeway (spanCovers): a deck even when it barely clears the trench. */
  overCover?: boolean;
  /** A deck end (start, end) that cannot land where OSM ends it and is closed by a barricade (layDecks). */
  closed?: [boolean, boolean];
  /**
   * Per station, its closed sidewalks (closeSidewalks): bit 1 the +n side, bit 2 the -n side, where
   * the walk lies on a freeway's shoulder, at a jersey wall or deck edge, or on water. Absent when none.
   */
  walkClosed?: Uint8Array;
}

/** A road's width from its tags; `shoulders: false` leaves out a ramp's shoulders (its carriageway). */
export function roadWidth(tags: Tags, shoulders = true): number {
  const tagged = osmLength(tags.width);
  if (Number.isFinite(tagged)) return THREE.MathUtils.clamp(tagged, 3.5, 24);
  const lanes = parseInt(tags.lanes ?? '', 10);
  const extra = (CURBSIDE[tags.highway] ?? 1) + (shoulders ? RAMP_SHOULDERS[tags.highway] ?? 0 : 0);
  if (Number.isFinite(lanes)) return THREE.MathUtils.clamp(lanes * 3.3 + extra, 4, 24);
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
 * A freeway OSM tags as covered (tunnel=yes, layer -1/-2: a lid, an underpass, an express-lane
 * trench) stays open at the bare-earth grade. The core's lid is a raised heightfield with no
 * drivable bore (structures.ts), so lidding it severs the corridor and puts a headwall at every
 * OSM way joint; 3DEP already has the roadway, since it strips lids. That covers I-5 under
 * Freeway Park and the Convention Center, its express lanes and ramps, and SR 520 under the
 * Montlake lid. Bores deeper than -2 (the SR 99 tunnel) stay tunnels. Keep buildTubes in step.
 */
export const isDrivableCover = (tags: Tags) =>
  /^(motorway|motorway_link)$/.test(tags.highway ?? '') && Number(tags.layer ?? 0) >= -2;
export const isDrivable = (tags: Tags) => isRoadway(tags) && (!isTunnel(tags) || isDrivableCover(tags));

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

/** How far (m) rounding a ramp's corner may move its centreline off the OSM vertex. */
const ROUND_MAX_SHIFT = 1.5;
/** Ramps get their OSM corners rounded (roundCorners); mainlines and streets keep theirs. */
const ROUNDED = /^(motorway_link|trunk_link)$/;

/**
 * OSM draws a curved ramp as a polyline with 10–20° kinks every 10–20 m (the I-405 ramps at
 * SR 520 turn 15° at two nodes 20 m apart). Every wall and lane follows those chords, so a car on
 * the curve's real line meets the inside wall's corners. Each free interior vertex becomes a
 * circular arc tangent to both of its segments, using at most half of each, and moving the line
 * no more than ROUND_MAX_SHIFT off the vertex. The ends and every `pinned` vertex (a node another
 * road shares) stay where they are, so junctions and joins are untouched.
 */
export function roundCorners(pts: [number, number][], pinned: (i: number) => boolean): [number, number][] {
  const out: [number, number][] = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const [vx, vz] = pts[i];
    const a = Math.hypot(vx - pts[i - 1][0], vz - pts[i - 1][1]);
    const b = Math.hypot(pts[i + 1][0] - vx, pts[i + 1][1] - vz);
    if (pinned(i) || a < 1e-6 || b < 1e-6) {
      out.push(pts[i]);
      continue;
    }
    const ux = (vx - pts[i - 1][0]) / a;
    const uz = (vz - pts[i - 1][1]) / a;
    const wx = (pts[i + 1][0] - vx) / b;
    const wz = (pts[i + 1][1] - vz) / b;
    const cross = ux * wz - uz * wx;
    const turn = Math.atan2(Math.abs(cross), ux * wx + uz * wz);
    if (turn < 0.01 || turn > Math.PI * 0.9) {
      out.push(pts[i]);
      continue;
    }
    // The arc's middle sits t·tan(turn/4) inside the vertex.
    const t = Math.min(a / 2, b / 2, ROUND_MAX_SHIFT / Math.tan(turn / 4));
    const r = t / Math.tan(turn / 2);
    const [nx, nz] = cross > 0 ? [-uz, ux] : [uz, -ux];
    const qx = vx - ux * t;
    const qz = vz - uz * t;
    const steps = Math.max(1, Math.ceil((r * turn) / PROFILE_STEP));
    for (let k = 0; k <= steps; k++) {
      const phi = (turn * k) / steps;
      const along = r * Math.sin(phi);
      const side = r * (1 - Math.cos(phi));
      const p: [number, number] = [qx + ux * along + nx * side, qz + uz * along + nz * side];
      // Arcs that use half of a segment each meet at its midpoint: one point, not two.
      const prev = out[out.length - 1];
      if (Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 0.01) out.push(p);
    }
  }
  out.push(pts[pts.length - 1]);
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

// Streets stop inside the terrain grid: past it there is nothing to drive on, so 4 m inside it.
// The core's sides with no highway region beyond (its west and north sides) are the exception:
// there its streets run on to AREA's own edge (its grid's less the 2 m snap), where a lattice
// square takes over (it owns the ground past the core's tiles and plans the core as covering
// AREA: cellplan.ts openEdges) or the map ends. Stopping 4 m inside left a strip no piece drew:
// Queen Anne Ave N, which runs along the west edge, dropped out of the core for 400 m (z -2171
// to -2575) and stopped at d3_3's z -2500 side with nothing going on. Where the region lies
// beyond (east, south), its runs reach into AREA and join the core's ends wherever they stop
// (highways.ts joinCore), and moving them re-solves its long decks (the SR 520 floating bridge).
const [AREA_X0, AREA_Z0] = project(AREA.west, AREA.north);
const [AREA_X1, AREA_Z1] = project(AREA.east, AREA.south);
const REGION_BOXES = REGION_RECTS.map((r) => {
  const [x0, z0] = project(r.west, r.north);
  const [x1, z1] = project(r.east, r.south);
  return { x0, z0, x1, z1 };
});
const regionAt = (x: number, z: number) => REGION_BOXES.some((b) => x >= b.x0 && x <= b.x1 && z >= b.z0 && z <= b.z1);
const GRID_X1 = X0 + (COLS - 1) * CELL;
const GRID_Z1 = Z0 + (ROWS - 1) * CELL;
const inStreetBounds = (x: number, z: number) => {
  if (BUILD_CELL) return x > X0 + 4 && x < GRID_X1 - 4 && z > Z0 + 4 && z < GRID_Z1 - 4;
  if (!(x > AREA_X0 && x < AREA_X1 && z > AREA_Z0 && z < AREA_Z1)) return false;
  return !(
    (x <= X0 + 4 && regionAt(AREA_X0 - 1, z)) ||
    (x >= GRID_X1 - 4 && regionAt(AREA_X1 + 1, z)) ||
    (z <= Z0 + 4 && regionAt(x, AREA_Z0 - 1)) ||
    (z >= GRID_Z1 - 4 && regionAt(x, AREA_Z1 + 1))
  );
};

/**
 * Overpass returns whole ways, so long streets run far past the map: keep only in-bounds runs.
 * I-90 east of its cut at the Mount Baker tunnel's west portals is the region's (REGION_I90).
 */
function clipRuns(pts: [number, number][], tags: Tags): { run: [number, number][]; start: number }[] {
  const runs: { run: [number, number][]; start: number }[] = [];
  let run: [number, number][] = [];
  pts.forEach((p, i) => {
    if (inStreetBounds(p[0], p[1]) && !regionOwnsI90(tags, p[0], p[1])) {
      run.push(p);
      return;
    }
    if (run.length) runs.push({ run, start: i - run.length });
    run = [];
  });
  if (run.length) runs.push({ run, start: pts.length - run.length });
  return runs.filter((r) => r.run.length >= 2);
}

/** A way's resampled centerline and its in-map runs with their first index in that line. */
function wayRuns(way: OsmWay, nodes: Map<number, [number, number]>, shared?: ReadonlySet<number>) {
  const ids = way.nodes.filter((id) => nodes.has(id));
  const raw = ids.map((id) => nodes.get(id)!);
  if (raw.length < 2) return { line: [], runs: [] };
  const line = resample(shared && ROUNDED.test(way.tags.highway ?? '') ? roundCorners(raw, (i) => shared.has(ids[i])) : raw);
  return { line, runs: clipRuns(line, way.tags) };
}

/**
 * A way's resampled centerline, cut into the runs that lie inside the map and are the core's.
 * Given `shared` (the nodes more than one roadway uses), a ramp's corners are rounded around them
 * (roundCorners).
 */
export function centerlineRuns(way: OsmWay, nodes: Map<number, [number, number]>, shared?: ReadonlySet<number>): [number, number][][] {
  return wayRuns(way, nodes, shared).runs.map((r) => r.run);
}

/**
 * Along-road spacing for a road: the counter value, the placements already made and the index
 * offset at the road's first point. Today's map starts every run fresh (travelled = `initial`);
 * a lattice square's build replays the way's lead first, so the answer does not depend on where this
 * build's grid cut the way.
 */
export function alongStart(road: Road, spacing: number, initial = 0): { travelled: number; placed: number; base: number } {
  if (!road.lead?.length) return { travelled: initial, placed: 0, base: 0 };
  const pts = [...road.lead, road.pts[0]];
  let travelled = initial;
  let placed = 0;
  for (let i = 1; i < pts.length; i++) {
    travelled += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) || 1;
    if (travelled < spacing) continue;
    travelled = 0;
    placed++;
  }
  return { travelled, placed, base: road.lead.length };
}

/**
 * Lattice squares' builds: the length (m) of the way before this road's first point (0 on today's map),
 * the phase of along-road patterns such as lane dashes, so they do not depend on where the grid
 * cut the way.
 */
function leadLength(road: Road): number {
  if (!road.lead?.length) return 0;
  const pts = [...road.lead, road.pts[0]];
  let length = 0;
  for (let i = 1; i < pts.length; i++) length += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return length;
}

/**
 * Lattice squares' builds: the decks of structures too long for one square's read area (the West
 * Seattle Bridge with its SR 99 and I-5 ramps, the long I-5 viaducts), solved once over the whole
 * structure by scripts/build-map.ts (a build that stops after the street layout and writes them
 * with metroDecks, CellPlan.solve) and handed to every square that sees part of one
 * (CellPlan.decks). A way's profile is keyed by distance along the
 * way from its first point (leadLength), so a build that sees a clipped run lays the same
 * heights. Such a run is never grounded, solved or moved here: the streets and decks around it
 * meet it as they would any deck. 'ground': the metro solve grounded the way (groundBridges).
 */
export type MetroDecks = Record<string, MetroDeck | 'ground'>;
interface MetroDeck {
  /** Distance (m) from the way's first point at each station, and the deck's height, bank and trim there (Road). */
  s: number[];
  h: number[];
  bank?: number[];
  trim?: [number[], number[]];
  /** Road.closed at the way's own start and end. */
  closed?: [boolean, boolean];
}
const PINNED = new Map<number, MetroDeck | 'ground'>(
  BUILD_CELL?.decks ? Object.entries(JSON.parse(readFileSync(BUILD_CELL.decks, 'utf8')) as MetroDecks).map(([id, d]) => [Number(id), d]) : [],
);

/** Lay a run of a metro-solved way: the solve's heights, bank, trim and closed ends at this build's stations. */
function layPinned(road: Road, deck: MetroDeck) {
  const lead = leadLength(road);
  const along = cumulativeLengths(road.pts);
  // Where each station falls among the solve's: the same resampled points of the way when the
  // run starts where the solve's did, so the values carry over exactly.
  const last = deck.s.length - 1;
  const below = new Int32Array(along.length);
  const frac = new Float64Array(along.length);
  let j = 0;
  along.forEach((a, i) => {
    const s = THREE.MathUtils.clamp(lead + a, deck.s[0], deck.s[last]);
    while (j < last - 1 && deck.s[j + 1] < s) j++;
    below[i] = j;
    frac[i] = (s - deck.s[j]) / (deck.s[j + 1] - deck.s[j] || 1);
  });
  const sample = (v: number[]) => Array.from(along, (_, i) => v[below[i]] + (v[below[i] + 1] - v[below[i]]) * frac[i]);
  road.heights = sample(deck.h);
  if (deck.bank) road.bank = sample(deck.bank);
  else delete road.bank;
  if (deck.trim) road.trim = [sample(deck.trim[0]), sample(deck.trim[1])];
  else delete road.trim;
  const closed: [boolean, boolean] = [lead < 0.5 && !!deck.closed?.[0], Math.abs(lead + along[along.length - 1] - deck.s[last]) < 0.5 && !!deck.closed?.[1]];
  if (closed[0] || closed[1]) road.closed = closed;
  else delete road.closed;
}

/**
 * Lay every run of a metro-solved structure this build sees (CellPlan.decks) from its solve, and
 * return them: the road-height solver holds them there (heights-roads.ts NetworkInput.held).
 */
export function pinnedDecks(roads: Road[]): Set<Road> {
  const out = new Set<Road>();
  for (const r of roads) {
    const pin = r.bridge ? PINNED.get(r.way.id) : undefined;
    if (!pin || pin === 'ground') continue;
    layPinned(r, pin);
    out.add(r);
  }
  return out;
}

/** The solved decks of `ways` (or that the solve grounded them), as CellPlan.decks carries them. */
export function metroDecks(roads: Road[], ways: ReadonlySet<number>): MetroDecks {
  const out: MetroDecks = {};
  const mm = (v: number) => Math.round(v * 1000) / 1000;
  for (const road of roads) {
    if (!ways.has(road.way.id)) continue;
    if (!road.bridge) {
      out[road.way.id] = 'ground';
      continue;
    }
    const lead = leadLength(road);
    out[road.way.id] = {
      s: Array.from(cumulativeLengths(road.pts), (a) => mm(lead + a)),
      h: road.heights.map(mm),
      ...(road.bank ? { bank: road.bank.map(mm) } : {}),
      ...(road.trim ? { trim: [road.trim[0].map(mm), road.trim[1].map(mm)] as [number[], number[]] } : {}),
      ...(road.closed ? { closed: road.closed } : {}),
    };
  }
  return out;
}

export const endKey = (x: number, z: number) => `${Math.round(x)},${Math.round(z)}`;

/** Drivable OSM ways as resampled, map-clipped centerlines. Heights come later, from carveRoads. */
export function buildRoads(ways: OsmWay[], nodes: Map<number, [number, number]>): Road[] {
  const users = new Map<number, number>();
  for (const way of ways) {
    if (!isRoadway(way.tags)) continue;
    for (const id of new Set(way.nodes)) users.set(id, (users.get(id) ?? 0) + 1);
  }
  const shared = new Set([...users].filter(([, n]) => n > 1).map(([id]) => id));
  const roads: Road[] = [];
  for (const way of ways) {
    if (!isDrivable(way.tags)) continue;
    const layer = Number.parseInt(way.tags.layer ?? '0', 10);
    const { line, runs } = wayRuns(way, nodes, shared);
    for (const { run, start } of runs) {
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
        ...(OWNER && start > 0 ? { lead: line.slice(0, start) } : {}),
        heights: [],
      });
    }
  }
  trimMergeTapers(roads);
  splitCarriageways(roads, nodes);
  return roads;
}

/** A taper may lie this far (m) inside another roadway's edge before it is trimmed away. */
const TAPER_OVERLAP = 0.5;

/**
 * OSM draws the south end of the I-5 express lanes as two one-lane "I 5 Express" connectors whose
 * centerlines run along the mainline carriageways to the merge point: 100+ m of full-width walled
 * pavement drawn on top of the mainline (I-5 at 515,1050 reads as four parallel roadways). Trim a
 * one-lane express connector back to the edge of the freeway ribbon it merges into; the mainline's
 * own surface carries the merge. Returns the number of points trimmed.
 */
function trimMergeTapers(roads: Road[]): number {
  const mains = roads.filter((r) => r.way.tags.highway === 'motorway' && !/Express/i.test(r.way.tags.ref ?? ''));
  const inside = (road: Road, x: number, z: number) => mains.some((m) => {
    if (m.layer !== road.layer || m === road) return false;
    const reach = (m.width + road.width) / 2 - TAPER_OVERLAP;
    for (let i = 1; i < m.pts.length; i++) {
      const [ax, az] = m.pts[i - 1];
      const [bx, bz] = m.pts[i];
      const dx = bx - ax;
      const dz = bz - az;
      const t = THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1), 0, 1);
      if (Math.hypot(x - (ax + dx * t), z - (az + dz * t)) < reach) return true;
    }
    return false;
  });
  let trimmed = 0;
  for (let k = roads.length - 1; k >= 0; k--) {
    const road = roads[k];
    const tags = road.way.tags;
    if (tags.highway !== 'motorway' || !/Express/i.test(tags.ref ?? '') || tags.lanes !== '1') continue;
    let a = 0;
    let b = road.pts.length - 1;
    while (a < b && inside(road, road.pts[a][0], road.pts[a][1])) a++;
    while (b > a && inside(road, road.pts[b][0], road.pts[b][1])) b--;
    if (a === 0 && b === road.pts.length - 1) continue;
    trimmed += a + road.pts.length - 1 - b;
    if (b - a < 1) roads.splice(k, 1);
    else road.pts = road.pts.slice(a, b + 1);
  }
  return trimmed;
}

// ---------- divided carriageways ----------
/** Two carriageways run side by side where their headings are within 15°. */
const DIVIDED_PARALLEL = Math.cos((15 * Math.PI) / 180);
/** Between the two ribbons: a jersey barrier's 0.62 m foot and a little shy distance (m). */
const DIVIDED_MEDIAN = 1;
/** The shift eases in and out adding no more curvature (1/m) than a gentle lane change… */
const DIVIDED_CURVATURE = 1 / 1000;
/** …over a box filter radius (m) of at least this: the ease takes four of them. */
const DIVIDED_EASE_MIN = 10;
/**
 * Lattice squares' builds: one box filter radius (m) for every line, the one the largest shift on the map
 * (4 m, I-90's carriageways west of 12th Ave S) needs. A line's own peak would make the ease depend
 * on how far the line runs past this build's read area: Aurora Ave N south of N 85th St eased over
 * 99 m in one cell and 124 m in its neighbour, and the road moved by up to 1.7 m between the two.
 */
const DIVIDED_EASE_CELL = Math.sqrt(4 / (4 * DIVIDED_CURVATURE));

/** The box filter radius a line's shifts ease over: from its largest shift (DIVIDED_EASE_CELL in a cell build). */
function easeRadius(plus: Float64Array, minus: Float64Array): number {
  if (OWNER) return DIVIDED_EASE_CELL;
  let peak = 0;
  for (let k = 0; k < plus.length; k++) peak = Math.max(peak, plus[k], minus[k]);
  return Math.max(DIVIDED_EASE_MIN, Math.sqrt(peak / (4 * DIVIDED_CURVATURE)));
}

/** Centrelines this close (m) cross rather than run beside each other: neither side is the one to push to. */
const DIVIDED_CROSS = 0.5;
/** Runs of one carriageway join only where it carries straight on, turning less than 60°. */
const DIVIDED_JOIN = 0.5;
/** Overlaps along one carriageway closer than this (m) are one place in the build log. */
const DIVIDED_PLACE_GAP = 30;

/** One carriageway: candidate runs of one road joined end to end, as one line. */
interface DividedLine {
  group: string;
  express: boolean;
  pts: [number, number][];
  s: Float64Array;
  /** Left unit normal and travel direction (either sense on the reversible express lanes) at each point. */
  n: [number, number][];
  travel: [number, number][];
  width: number[];
  /** The run points each line point is: two at a joint. */
  at: [Road, number][][];
  box: [number, number, number, number];
}

/**
 * The road a carriageway belongs to (its ref; the reversible express lanes' is their mainline's), or
 * null when it is not one. Only walled roads: a divided boulevard's overlapping ribbons are one wider
 * street, while a freeway's put its median wall or trench bank in the other carriageway's lanes.
 */
function dividedGroup(tags: Tags): { group: string; express: boolean } | null {
  if (!/^(motorway|trunk)$/.test(tags.highway ?? '') || !tags.ref) return null;
  const express = /\bExpress$/i.test(tags.ref);
  if (express ? tags.oneway !== 'reversible' : !/^(yes|1|-1)$/.test(tags.oneway ?? '')) return null;
  return { group: tags.ref.replace(/\s*Express$/i, ''), express };
}

/** Integral from s[0] to x of the piecewise-linear v(s), given its running integral at each sample. */
function integralTo(s: Float64Array, v: Float64Array, prefix: Float64Array, x: number): number {
  let lo = 0;
  let hi = s.length - 1;
  if (x <= s[0]) return 0;
  if (x >= s[hi]) return prefix[hi];
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (s[mid] <= x) lo = mid;
    else hi = mid;
  }
  const vx = v[lo] + ((v[hi] - v[lo]) * (x - s[lo])) / (s[hi] - s[lo] || 1);
  return prefix[lo] + ((x - s[lo]) * (v[lo] + vx)) / 2;
}

/** v(s) averaged over [s - r, s + r] (clipped to the line), exactly for a piecewise-linear v. */
function boxAverage(s: Float64Array, v: Float64Array, r: number): Float64Array {
  const n = s.length;
  const prefix = new Float64Array(n);
  for (let k = 1; k < n; k++) prefix[k] = prefix[k - 1] + ((s[k] - s[k - 1]) * (v[k] + v[k - 1])) / 2;
  const out = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const a = Math.max(s[0], s[k] - r);
    const b = Math.min(s[n - 1], s[k] + r);
    out[k] = b > a ? (integralTo(s, v, prefix, b) - integralTo(s, v, prefix, a)) / (b - a) : v[k];
  }
  return out;
}

/**
 * A shift profile at least `need` everywhere that eases from 0 to its height h over 4r with
 * curvature at most h / (2r)²: a max filter over 2r, then two box filters over r (a triangle kernel).
 */
function easedShift(s: Float64Array, need: Float64Array, r: number): Float64Array {
  const n = s.length;
  const wide = new Float64Array(n);
  for (let k = 0, lo = 0, hi = 0; k < n; k++) {
    while (s[k] - s[lo] > 2 * r) lo++;
    while (hi + 1 < n && s[hi + 1] - s[k] <= 2 * r) hi++;
    let m = 0;
    for (let j = lo; j <= hi; j++) m = Math.max(m, need[j]);
    wide[k] = m;
  }
  return boxAverage(s, boxAverage(s, wide, r), r);
}

/**
 * OSM sometimes draws the two one-way carriageways of a divided road closer than their ribbons are
 * wide: west of 12th Ave S, I-90's centrelines are 4.25-4.6 m apart for 9.6 m and 12.9 m ribbons,
 * so the median wall stood in eastbound's left lane; south of Madison St the I-5 express lanes'
 * trench bank cut into northbound's left lanes. Wherever two carriageways of one road (same ref,
 * travelling opposite ways, or the reversible express lanes beside their mainline) run within 15°
 * of each other with ribbons closer than DIVIDED_MEDIAN, each centreline moves away from the other
 * by half the shortfall, eased in and out within DIVIDED_CURVATURE. The express lanes beside a
 * covered mainline (the Convention Center, Freeway Park) are left as OSM draws them. A deck running
 * alongside on the side a carriageway moves to is pushed along with it. A road meeting a moved OSM
 * node moves with it and eases back to its own line by its next junction, and the node itself moves
 * (`nodes`), so the route graph and everything else keyed on OSM nodes agree. Runs before any
 * height is solved: decks, merges and median walls all see the corrected lines.
 */
function splitCarriageways(roads: Road[], nodes: Map<number, [number, number]>) {
  const pkey = (x: number, z: number) => `${x.toFixed(3)},${z.toFixed(3)}`;
  const candidates = new Map<Road, { group: string; express: boolean }>();
  for (const r of roads) {
    const g = dividedGroup(r.way.tags);
    if (g) candidates.set(r, g);
  }
  // A carriageway's runs join end to end where exactly two of them meet (a fork ends it).
  const ends = new Map<string, Road[]>();
  for (const r of candidates.keys()) {
    for (const p of [r.pts[0], r.pts[r.pts.length - 1]]) {
      const k = pkey(p[0], p[1]);
      const list = ends.get(k);
      if (list) list.push(r);
      else ends.set(k, [r]);
    }
  }
  // The sense a run is walked in, against its travel: one-ways join only in their direction of travel.
  const walked = (r: Road, flip: boolean) => (r.way.tags.oneway === '-1' ? -1 : 1) * (flip ? -1 : 1);
  /** The run walked on from `r`'s walked end (or back from its start), if one carries the carriageway straight on. */
  const other = (r: Road, flip: boolean, back: boolean) => {
    const m = r.pts.length;
    const p = back !== flip ? r.pts[0] : r.pts[m - 1];
    const k = pkey(p[0], p[1]);
    const list = ends.get(k)!;
    if (list.length !== 2 || list[0] === list[1]) return null;
    const o = list[0] === r ? list[1] : list[0];
    const g = candidates.get(r)!;
    if (g.group !== candidates.get(o)!.group || g.express !== candidates.get(o)!.express) return null;
    const oStart = pkey(o.pts[0][0], o.pts[0][1]) === k;
    const oFlip = back ? oStart : !oStart;
    // One-ways join only in their direction of travel…
    if (!g.express && walked(o, oFlip) !== walked(r, flip)) return null;
    // …and a carriageway goes straight on: NB's end meeting SB's start where a divided road ends is a U-turn.
    const n = o.pts.length;
    const [ra, rb] = back !== flip ? [r.pts[1], r.pts[0]] : [r.pts[m - 2], r.pts[m - 1]];
    const [oa, ob] = oStart ? [o.pts[0], o.pts[1]] : [o.pts[n - 1], o.pts[n - 2]];
    const ux = (rb[0] - ra[0]) * (back ? -1 : 1);
    const uz = (rb[1] - ra[1]) * (back ? -1 : 1);
    const vx = (ob[0] - oa[0]) * (back ? -1 : 1);
    const vz = (ob[1] - oa[1]) * (back ? -1 : 1);
    if (ux * vx + uz * vz < DIVIDED_JOIN * Math.hypot(ux, uz) * Math.hypot(vx, vz)) return null;
    return { road: o, flip: oFlip };
  };
  const lines: DividedLine[] = [];
  const lineOf = new Map<Road, DividedLine>();
  for (const [first, g] of candidates) {
    if (lineOf.has(first)) continue;
    let head = first;
    let headFlip = false;
    for (const seen = new Set([first]); ;) {
      const o = other(head, headFlip, true);
      if (!o || seen.has(o.road) || lineOf.has(o.road)) break;
      seen.add(o.road);
      head = o.road;
      headFlip = o.flip;
    }
    const line: DividedLine = { group: g.group, express: g.express, pts: [], s: new Float64Array(0), n: [], travel: [], width: [], at: [], box: [Infinity, Infinity, -Infinity, -Infinity] };
    const senses: number[] = [];
    for (let cur = head, flip = headFlip; ;) {
      lineOf.set(cur, line);
      const m = cur.pts.length;
      for (let j = 0; j < m; j++) {
        const i = flip ? m - 1 - j : j;
        if (j === 0 && line.pts.length) {
          line.at[line.at.length - 1].push([cur, i]);
          continue;
        }
        line.pts.push(cur.pts[i]);
        line.at.push([[cur, i]]);
        line.width.push(cur.width);
        senses.push(walked(cur, flip));
      }
      const o = other(cur, flip, false);
      if (!o || lineOf.has(o.road)) break;
      cur = o.road;
      flip = o.flip;
    }
    const n = line.pts.length;
    line.s = new Float64Array(n);
    for (let k = 1; k < n; k++) line.s[k] = line.s[k - 1] + Math.hypot(line.pts[k][0] - line.pts[k - 1][0], line.pts[k][1] - line.pts[k - 1][1]);
    for (let k = 0; k < n; k++) {
      const a = line.pts[Math.max(0, k - 1)];
      const b = line.pts[Math.min(n - 1, k + 1)];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      const tx = (b[0] - a[0]) / len;
      const tz = (b[1] - a[1]) / len;
      line.n.push([-tz, tx]);
      line.travel.push([tx * senses[k], tz * senses[k]]);
      const [x, z] = line.pts[k];
      line.box = [Math.min(line.box[0], x), Math.min(line.box[1], z), Math.max(line.box[2], x), Math.max(line.box[3], z)];
    }
    lines.push(line);
  }

  // How far each line must move to its left (+n) and right (-n), and which line it overlaps most there.
  let reach = 0;
  for (const r of candidates.keys()) reach = Math.max(reach, r.width + DIVIDED_MEDIAN);
  const needs = new Map<DividedLine, { plus: Float64Array; minus: Float64Array; over: Float64Array; from: (DividedLine | null)[] }>();
  /** Express-lane overlaps left alone because the mainline there is covered: per express line point, the overlap and the mainline way (logged). */
  const covered = new Map<DividedLine, { over: Float64Array; way: Float64Array }>();
  for (const a of lines) {
    const n = a.pts.length;
    const need = { plus: new Float64Array(n), minus: new Float64Array(n), over: new Float64Array(n), from: new Array<DividedLine | null>(n).fill(null) };
    for (const b of lines) {
      if (b === a || b.group !== a.group || (a.express && b.express)) continue;
      if (b.box[0] > a.box[2] + reach || b.box[2] < a.box[0] - reach || b.box[1] > a.box[3] + reach || b.box[3] < a.box[1] - reach) continue;
      for (let k = 0; k < n; k++) {
        const [x, z] = a.pts[k];
        if (x < b.box[0] - reach || x > b.box[2] + reach || z < b.box[1] - reach || z > b.box[3] + reach) continue;
        let best = Infinity;
        let foot = -1;
        let ft = 0;
        for (let j = 1; j < b.pts.length; j++) {
          const [ax, az] = b.pts[j - 1];
          const dx = b.pts[j][0] - ax;
          const dz = b.pts[j][1] - az;
          const t = THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1), 0, 1);
          const d = Math.hypot(x - ax - dx * t, z - az - dz * t);
          if (d < best) {
            best = d;
            foot = j;
            ft = t;
          }
        }
        if (best < DIVIDED_CROSS || best > reach) continue;
        const [ax, az] = b.pts[foot - 1];
        const dx = b.pts[foot][0] - ax;
        const dz = b.pts[foot][1] - az;
        if (Math.abs(dx * a.travel[k][0] + dz * a.travel[k][1]) < DIVIDED_PARALLEL * Math.hypot(dx, dz)) continue;
        const tb = b.travel[foot];
        if (a.express === b.express) {
          // Two mainline carriageways are the road's two directions only when they travel opposite ways.
          if (tb[0] * a.travel[k][0] + tb[1] * a.travel[k][1] > 0) continue;
        } else {
          // The express lanes run beside their mainline or a storey under it (the Colonnade, the Ship
          // Canal Bridge's lower deck): under it where the mainline is a deck at a higher layer, or
          // where either centreline runs inside the other's ribbon.
          const ra = a.at[k][0][0];
          const rb = b.at[foot][0][0];
          if ((ra.bridge && ra.layer > rb.layer) || (rb.bridge && rb.layer > ra.layer) || best < Math.max(a.width[k], b.width[foot]) / 2) continue;
        }
        const over = (a.width[k] + b.width[foot]) / 2 + DIVIDED_MEDIAN - best;
        if (over <= 0) continue;
        // Under the Convention Center and Freeway Park the mainline is covered (tunnel, covered or
        // below grade) and packed with its express lanes among ramps, lids and the streets on the
        // cover: moving them there moves all of those, so they are left as OSM draws them.
        const main = a.express ? b.at[foot][0][0] : a.at[k][0][0];
        if (a.express !== b.express && (main.layer < 0 || isTunnel(main.way.tags) || (!!main.way.tags.covered && main.way.tags.covered !== 'no'))) {
          if (!a.express) continue;
          let left = covered.get(a);
          if (!left) covered.set(a, (left = { over: new Float64Array(n), way: new Float64Array(n) }));
          if (over > left.over[k]) {
            left.over[k] = over;
            left.way[k] = main.way.id;
          }
          continue;
        }
        const away = (x - ax - dx * ft) * a.n[k][0] + (z - az - dz * ft) * a.n[k][1] >= 0 ? need.plus : need.minus;
        away[k] = Math.max(away[k], over / 2);
        if (over > need.over[k]) {
          need.over[k] = over;
          need.from[k] = b;
        }
      }
    }
    if (need.over.some((v) => v > 0)) needs.set(a, need);
  }
  if (!needs.size) {
    console.log('divided carriageways: none closer than their ribbons');
    return;
  }

  // Where a divided road becomes one (the Aurora Bridge, at the split of its two carriageways) or
  // its two carriageways meet, they converge on one node: the overlap there is the convergence, and
  // the shift eases out to nothing at that node.
  const endsAt = new Map<string, Road[]>();
  for (const r of roads) {
    for (const p of [r.pts[0], r.pts[r.pts.length - 1]]) {
      const k = pkey(p[0], p[1]);
      const list = endsAt.get(k);
      if (list) list.push(r);
      else endsAt.set(k, [r]);
    }
  }
  const converges = (a: DividedLine, k: number) =>
    (endsAt.get(pkey(a.pts[k][0], a.pts[k][1])) ?? []).some((r) => {
      if (lineOf.get(r) === a || (r.way.tags.ref ?? '').replace(/\s*Express$/i, '') !== a.group) return false;
      if (!candidates.has(r)) return !r.oneway;
      const atStart = pkey(r.pts[0][0], r.pts[0][1]) === pkey(a.pts[k][0], a.pts[k][1]);
      const m = r.pts.length;
      const [p, q] = atStart ? [r.pts[0], r.pts[1]] : [r.pts[m - 2], r.pts[m - 1]];
      const sense = r.way.tags.oneway === '-1' ? -1 : 1;
      return ((q[0] - p[0]) * a.travel[k][0] + (q[1] - p[1]) * a.travel[k][1]) * sense < 0;
    });

  // Each line's eased shift, as a displacement of every run point it moves. What is left alone under
  // cover stays where OSM draws it: the shift eases out to nothing before it.
  const coveredWays = new Set<number>();
  for (const left of covered.values()) for (const id of left.way) if (id) coveredWays.add(id);
  const base = new Map<Road, Float64Array>();
  const shift = new Map<DividedLine, { off: Float64Array; r: number }>();
  for (const [a, need] of needs) {
    const n = a.pts.length;
    const r = easeRadius(need.plus, need.minus);
    const plus = easedShift(a.s, need.plus, r);
    const minus = easedShift(a.s, need.minus, r);
    const left = covered.get(a);
    const held = [0, n - 1].filter((k) => converges(a, k)).map((k) => a.s[k]);
    for (let k = 0; k < n; k++) if (left?.way[k] || a.at[k].some(([run]) => coveredWays.has(run.way.id))) held.push(a.s[k]);
    const off = plus.map((v, k) => held.reduce((w, s) => w * smoothstep(0, 4 * r, Math.abs(a.s[k] - s)), v - minus[k]));
    shift.set(a, { off, r });
    for (let k = 0; k < n; k++) {
      if (off[k] === 0) continue;
      for (const [run, i] of a.at[k]) {
        let b = base.get(run);
        if (!b) base.set(run, (b = new Float64Array(run.pts.length * 2)));
        b[i * 2] = a.n[k][0] * off[k];
        b[i * 2 + 1] = a.n[k][1] * off[k];
      }
    }
  }

  // Each run point that is an OSM node of its way, and how many run points (and run ends) stand on each node.
  const idsOf = new Map<Road, (number | undefined)[]>();
  const users = new Map<number, number>();
  const endUsers = new Map<number, number>();
  for (const road of roads) {
    const byKey = new Map<string, number>();
    for (const id of road.way.nodes) {
      const p = nodes.get(id);
      if (p) byKey.set(pkey(p[0], p[1]), id);
    }
    const ids = road.pts.map(([x, z]) => byKey.get(pkey(x, z)));
    idsOf.set(road, ids);
    ids.forEach((id, i) => {
      if (id === undefined) return;
      users.set(id, (users.get(id) ?? 0) + 1);
      if (i === 0 || i === ids.length - 1) endUsers.set(id, (endUsers.get(id) ?? 0) + 1);
    });
  }
  // A node moves by the mean of the displacements of the carriageway runs through it.
  const sums = new Map<number, [number, number, number]>();
  for (const run of lineOf.keys()) {
    const b = base.get(run);
    idsOf.get(run)!.forEach((id, i) => {
      if (id === undefined) return;
      const sum = sums.get(id) ?? [0, 0, 0];
      sums.set(id, [sum[0] + (b?.[i * 2] ?? 0), sum[1] + (b?.[i * 2 + 1] ?? 0), sum[2] + 1]);
    });
  }
  const moved = new Map<number, [number, number]>();
  for (const [id, [dx, dz, c]] of sums) {
    if (dx === 0 && dz === 0) continue;
    const p = nodes.get(id)!;
    moved.set(id, [p[0] + dx / c, p[1] + dz / c]);
  }
  // Where a road ends on a node only one other road ends on, the two are one road drawn as two ways
  // (`open`: also where that node moves).
  const joint = (r: Road, i: number, open: boolean) => {
    const id = idsOf.get(r)![i];
    if (id === undefined || (!open && moved.has(id)) || users.get(id) !== 2 || endUsers.get(id) !== 2) return null;
    const o = endsAt.get(pkey(r.pts[i][0], r.pts[i][1]))!.find((q) => q !== r);
    return o && !lineOf.has(o) ? { road: o, atStart: pkey(o.pts[0][0], o.pts[0][1]) === pkey(r.pts[i][0], r.pts[i][1]) } : null;
  };
  /** `seed` and the roads `next` joins to it end to end, as one line: each point's run points (two at a joint) and whether each run is walked backwards. */
  const walk = (seed: Road, next: (r: Road, i: number) => { road: Road; atStart: boolean } | null) => {
    let head = seed;
    let headFlip = false;
    for (const seen = new Set([seed]); ; ) {
      const o = next(head, headFlip ? head.pts.length - 1 : 0);
      if (!o || seen.has(o.road)) break;
      seen.add(o.road);
      head = o.road;
      headFlip = o.atStart;
    }
    const at: [Road, number][][] = [];
    const pts: [number, number][] = [];
    const flips = new Map<Road, boolean>();
    for (let cur = head, flip = headFlip; ; ) {
      flips.set(cur, flip);
      const m = cur.pts.length;
      for (let j = 0; j < m; j++) {
        const i = flip ? m - 1 - j : j;
        if (j === 0 && at.length) at[at.length - 1].push([cur, i]);
        else {
          at.push([[cur, i]]);
          pts.push(cur.pts[i]);
        }
      }
      const o = next(cur, flip ? 0 : m - 1);
      if (!o || flips.has(o.road)) break;
      cur = o.road;
      flip = !o.atStart;
    }
    return { at, pts, flips };
  };

  // A deck alongside a moved carriageway on the side it moves to (a ramp before it merges, the
  // collector beside it) moves along with it, by as much as the shift would push their edges
  // further into each other: otherwise the deck's edge would stand in the carriageway's lanes (I-90
  // westbound into ramp 4712862's deck). A ground road alongside shares one street surface with it
  // and stays; so does a deck on another storey (at a higher layer than the other). The push eases
  // in and out like the split, and out to nothing at each end the carriageways do not move.
  const pushes = new Map<Road, { plus: Float64Array; minus: Float64Array }>();
  const nearest = (line: [number, number][], x: number, z: number) => {
    let best = Infinity;
    let foot = 0;
    let fx = 0;
    let fz = 0;
    for (let j = 1; j < line.length; j++) {
      const [ax, az] = line[j - 1];
      const dx = line[j][0] - ax;
      const dz = line[j][1] - az;
      const t = THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1), 0, 1);
      const d = Math.hypot(x - ax - dx * t, z - az - dz * t);
      if (d < best) [best, foot, fx, fz] = [d, j, ax + dx * t, az + dz * t];
    }
    return { d: best, foot, fx, fz };
  };
  for (const [a, { off }] of shift) {
    const now = a.pts.map(([x, z], k): [number, number] => [x + a.n[k][0] * off[k], z + a.n[k][1] * off[k]]);
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    for (let k = 0; k < a.pts.length; k++) {
      if (off[k] === 0) continue;
      for (const [x, z] of [a.pts[k], now[k]]) {
        box[0] = Math.min(box[0], x - 2 * reach);
        box[1] = Math.min(box[1], z - 2 * reach);
        box[2] = Math.max(box[2], x + 2 * reach);
        box[3] = Math.max(box[3], z + 2 * reach);
      }
    }
    for (const r of roads) {
      if (lineOf.has(r) || !r.bridge) continue;
      const m = r.pts.length;
      for (let j = 0; j < m; j++) {
        const [x, z] = r.pts[j];
        if (x < box[0] || x > box[2] || z < box[1] || z > box[3]) continue;
        const was = nearest(a.pts, x, z);
        const k = was.foot;
        const ra = a.at[k][0][0];
        // Their outer edges (shoulder pads, sidewalks): what the carriageway's walls, banks and cut reach.
        const sep = outerOf(ra) + outerOf(r);
        // A road on the carriageway's own lanes is merging into it: its end moves with it.
        if (was.d > sep || was.d < a.width[k] / 2) continue;
        if ((ra.bridge && ra.layer > r.layer) || (r.bridge && r.layer > ra.layer)) continue;
        const p = r.pts[Math.max(0, j - 1)];
        const q = r.pts[Math.min(m - 1, j + 1)];
        const tx = q[0] - p[0];
        const tz = q[1] - p[1];
        if (Math.abs(tx * a.travel[k][0] + tz * a.travel[k][1]) < DIVIDED_PARALLEL * (Math.hypot(tx, tz) || 1)) continue;
        const is = nearest(now, x, z);
        const more = sep - is.d - Math.max(0, sep - was.d);
        if (more <= 0) continue;
        let push = pushes.get(r);
        if (!push) pushes.set(r, (push = { plus: new Float64Array(m), minus: new Float64Array(m) }));
        // Away from the carriageway's new line: along the road's left normal (-tz, tx), or against it.
        const away = (x - is.fx) * -tz + (z - is.fz) * tx >= 0 ? push.plus : push.minus;
        away[j] = Math.max(away[j], more);
      }
    }
  }
  for (const seed of pushes.keys()) {
    if (base.has(seed)) continue;
    const { at, pts, flips } = walk(seed, (r, i) => joint(r, i, true));
    const n = pts.length;
    const s = cumulativeLengths(pts);
    const plus = new Float64Array(n);
    const minus = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      for (const [run, i] of at[k]) {
        const push = pushes.get(run);
        if (!push) continue;
        // A run walked backwards has its left normal on the line's right.
        const [l, rt] = flips.get(run) ? [push.minus, push.plus] : [push.plus, push.minus];
        plus[k] = Math.max(plus[k], l[i]);
        minus[k] = Math.max(minus[k], rt[i]);
      }
    }
    const ease = easeRadius(plus, minus);
    const up = easedShift(s, plus, ease);
    const down = easedShift(s, minus, ease);
    // Its junctions move with it (the roads there ease back to their own lines). An end the map cut,
    // one on a carriageway (which keeps its own line) and one no other road meets (a dead end, or a
    // passage into a tunnel this pass does not move) holds.
    const held = [0, n - 1].filter((k) => {
      const [run, i] = at[k][0];
      const id = idsOf.get(run)![i];
      return id === undefined || sums.has(id) || users.get(id)! < 2;
    });
    for (let k = 0; k < n; k++) {
      const off = held.reduce((w, e) => w * smoothstep(0, 4 * ease, Math.abs(s[k] - s[e])), up[k] - down[k]);
      const p = pts[Math.max(0, k - 1)];
      const q = pts[Math.min(n - 1, k + 1)];
      const tl = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      for (const [run, i] of at[k]) {
        let b = base.get(run);
        if (!b) base.set(run, (b = new Float64Array(run.pts.length * 2)));
        b[i * 2] = (-(q[1] - p[1]) / tl) * off;
        b[i * 2 + 1] = ((q[0] - p[0]) / tl) * off;
      }
    }
  }
  // A pushed road's junctions move with it, and the roads crossing it there ease back to their own lines.
  const pushedSums = new Map<number, [number, number, number]>();
  for (const [r, b] of base) {
    if (lineOf.has(r)) continue;
    idsOf.get(r)!.forEach((id, j) => {
      if (id === undefined || sums.has(id) || moved.has(id) || (b[j * 2] === 0 && b[j * 2 + 1] === 0)) return;
      const sum = pushedSums.get(id) ?? [0, 0, 0];
      pushedSums.set(id, [sum[0] + b[j * 2], sum[1] + b[j * 2 + 1], sum[2] + 1]);
    });
  }
  for (const [id, [dx, dz, c]] of pushedSums) {
    const p = nodes.get(id)!;
    moved.set(id, [p[0] + dx / c, p[1] + dz / c]);
  }

  // Every moved road, and every other road through a moved node joined end to end with the ways
  // that carry it on: its own displacement, corrected to agree at each of its junctions (moved or
  // not) and at its ends, the correction eased between them.
  const done = new Set<Road>();
  const tied = new Set<Road>();
  for (const seed of roads) {
    if (done.has(seed)) continue;
    const own = lineOf.has(seed);
    if (!base.has(seed) && !seed.way.nodes.some((id) => moved.has(id))) continue;
    const { at, pts, flips } = walk(seed, (r, i) => (own ? null : joint(r, i, false)));
    for (const run of flips.keys()) done.add(run);
    const n = pts.length;
    const s = cumulativeLengths(pts);
    const b = (k: number, c: 0 | 1) => {
      const [run, i] = at[k][0];
      return base.get(run)?.[i * 2 + c] ?? 0;
    };
    const nodeAt = (k: number) => {
      const [run, i] = at[k][0];
      return idsOf.get(run)![i];
    };
    const anchors: { k: number; cx: number; cz: number }[] = [];
    for (let k = 0; k < n; k++) {
      const id = nodeAt(k);
      const node = id === undefined ? undefined : moved.get(id);
      if (!node && k > 0 && k < n - 1 && (id === undefined || users.get(id)! < 2 || at[k].length > 1)) continue;
      anchors.push({ k, cx: (node ? node[0] - pts[k][0] : 0) - b(k, 0), cz: (node ? node[1] - pts[k][1] : 0) - b(k, 1) });
    }
    if (![...flips.keys()].some((run) => base.has(run)) && anchors.every((a) => a.cx === 0 && a.cz === 0)) continue;
    for (let q = 1; q < anchors.length; q++) {
      const a0 = anchors[q - 1];
      const a1 = anchors[q];
      for (let k = a0.k; k < a1.k || (q === anchors.length - 1 && k === a1.k); k++) {
        const w = smoothstep(s[a0.k], s[a1.k], s[k]);
        const id = nodeAt(k);
        const node = id === undefined ? undefined : moved.get(id);
        const x = node ? node[0] : pts[k][0] + b(k, 0) + a0.cx + (a1.cx - a0.cx) * w;
        const z = node ? node[1] : pts[k][1] + b(k, 1) + a0.cz + (a1.cz - a0.cz) * w;
        for (const [run, i] of at[k]) {
          run.bed ??= run.pts.slice();
          run.pts[i] = [x, z];
          if (!own) tied.add(run);
          const v = idsOf.get(run)![i];
          if (v !== undefined) nodes.set(v, [x, z]);
        }
      }
    }
  }

  // One line per place: a stretch where a carriageway overlaps the other, with what moved there.
  const index = new Map(lines.map((l, i) => [l, i]));
  const waysAt = (l: DividedLine, k0: number, k1: number) => [...new Set(l.at.slice(k0, k1 + 1).flatMap((at) => at.map(([r]) => r.way.id)))].join(',');
  const shifted = (l: DividedLine, k0: number, k1: number) => {
    const sh = shift.get(l)!;
    let m = 0;
    for (let k = 0; k < l.pts.length; k++) if (l.s[k] > l.s[k0] - 4 * sh.r && l.s[k] < l.s[k1] + 4 * sh.r) m = Math.max(m, Math.abs(sh.off[k]));
    return m;
  };
  let places = 0;
  for (const [a, need] of needs) {
    for (let k = 0; k < a.pts.length; k++) {
      const b = need.from[k];
      if (!b || index.get(b)! < index.get(a)!) continue;
      let k1 = k;
      let over = 0;
      for (let j = k; j < a.pts.length && a.s[j] - a.s[k1] < DIVIDED_PLACE_GAP; j++) {
        if (need.from[j] !== b) continue;
        k1 = j;
        over = Math.max(over, need.over[j]);
      }
      // The other side's stretch facing this one.
      const nb = needs.get(b);
      let j0 = -1;
      let j1 = -1;
      for (let j = 0; nb && j < b.pts.length; j++) {
        if (nb.from[j] !== a) continue;
        const [x, z] = b.pts[j];
        let near = false;
        for (let q = k; q <= k1 && !near; q++) near = Math.hypot(a.pts[q][0] - x, a.pts[q][1] - z) < reach;
        if (!near) continue;
        if (j0 < 0) j0 = j;
        j1 = j;
      }
      const fmt = (p: [number, number]) => `(${Math.round(p[0])},${Math.round(p[1])})`;
      console.log(
        `divided carriageways: ${a.group}${a.express ? ' express' : ''} ways ${waysAt(a, k, k1)} | ${b.express ? 'express ' : ''}ways ${j0 < 0 ? '?' : waysAt(b, j0, j1)}, ` +
          `${fmt(a.pts[k])}→${fmt(a.pts[k1])} ${Math.round(a.s[k1] - a.s[k])} m, ribbons overlap up to ${over.toFixed(2)} m; ` +
          `shifted up to ${shifted(a, k, k1).toFixed(2)} m | ${j0 < 0 ? '0' : shifted(b, j0, j1).toFixed(2)} m, eased over ${Math.round(4 * shift.get(a)!.r)} m`,
      );
      places++;
      k = k1;
    }
  }
  // …and one per place left alone, where the express lanes overlap a covered mainline.
  let alone = 0;
  for (const [a, left] of covered) {
    for (let k = 0; k < a.pts.length; k++) {
      if (!left.way[k]) continue;
      let k1 = k;
      let over = 0;
      const mains = new Set<number>();
      for (let j = k; j < a.pts.length && a.s[j] - a.s[k1] < DIVIDED_PLACE_GAP; j++) {
        if (!left.way[j]) continue;
        k1 = j;
        over = Math.max(over, left.over[j]);
        mains.add(left.way[j]);
      }
      const fmt = (p: [number, number]) => `(${Math.round(p[0])},${Math.round(p[1])})`;
      console.log(
        `divided carriageways: left alone, mainline covered: ${a.group} express ways ${waysAt(a, k, k1)} | ways ${[...mains].join(',')}, ` +
          `${fmt(a.pts[k])}→${fmt(a.pts[k1])} ${Math.round(a.s[k1] - a.s[k])} m, ribbons overlap up to ${over.toFixed(2)} m`,
      );
      alone++;
      k = k1;
    }
  }
  const runs = [...base.keys()].filter((r) => lineOf.has(r)).length;
  console.log(
    `divided carriageways: ${places} places, ${alone} left alone under cover, ${runs} carriageway runs shifted, ` +
      `${base.size - runs} roads alongside pushed along, ${tied.size} roads eased onto ${moved.size} moved nodes`,
  );
}

/**
 * The bare-earth DEM has a freeway's roadbed where OSM drew it: a carriageway splitCarriageways
 * moved sideways would otherwise climb the bank of its own cut (I-5 northbound south of Madison
 * rose 3 m onto First Hill's slope). Every cell that a moved road owns (no road's ribbon edge is
 * nearer) takes the ground from where that part of the road was, and so does the ground beside it,
 * fading out over SHOULDER past its edge. Run on the DEM before anything is carved. Returns the
 * moved roads and the cells resampled.
 */
export function moveRoadbeds(terrain: Float32Array, roads: Road[]): { roads: number; cells: number } {
  const moved = roads.filter((r) => r.bed);
  const owner = new Map<number, { d: number; road: Road; i: number; t: number }>();
  let widest = 0;
  for (const r of roads) widest = Math.max(widest, r.width / 2 + r.sidewalk + flatPad(r));
  // Every cell within reach of a road: its nearest ribbon edge, and where on that road it lies.
  const claim = (road: Road, add: boolean) => {
    const edge = road.width / 2 + road.sidewalk + flatPad(road);
    const reach = edge + SHOULDER;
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
          const k = r * COLS + c;
          const held = owner.get(k);
          if (!held && !add) continue;
          const t = THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / len2, 0, 1);
          const d = Math.hypot(x - ax - dx * t, z - az - dz * t) - edge;
          if (d <= SHOULDER && (!held || d < held.d)) owner.set(k, { d, road, i, t });
        }
      }
    }
  };
  for (const road of moved) claim(road, true);
  // Every other ground road keeps the ground nearest it (a deck's ground is whatever lies under it).
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const road of moved) {
    for (const [x, z] of road.pts) {
      box[0] = Math.min(box[0], x);
      box[1] = Math.min(box[1], z);
      box[2] = Math.max(box[2], x);
      box[3] = Math.max(box[3], z);
    }
  }
  const far = 2 * (widest + SHOULDER);
  for (const road of roads) {
    if (road.bed || road.bridge || !road.pts.some(([x, z]) => x > box[0] - far && x < box[2] + far && z > box[1] - far && z < box[3] + far)) continue;
    claim(road, false);
  }
  const natural = terrain.slice();
  let cells = 0;
  for (const [k, { d, road, i, t }] of owner) {
    const bed = road.bed;
    if (!bed) continue;
    const w = 1 - smoothstep(0, SHOULDER, d);
    const [ax, az] = road.pts[i - 1];
    const [bx, bz] = road.pts[i];
    const [px, pz] = bed[i - 1];
    const [qx, qz] = bed[i];
    const dx = (ax + (bx - ax) * t - (px + (qx - px) * t)) * w;
    const dz = (az + (bz - az) * t - (pz + (qz - pz) * t)) * w;
    if (dx === 0 && dz === 0) continue;
    terrain[k] = sampleGrid(natural, X0 + (k % COLS) * CELL - dx, Z0 + Math.floor(k / COLS) * CELL - dz);
    cells++;
  }
  return { roads: moved.length, cells };
}

/** Beyond a covered run's open end, the ground the freeway rides is sampled this far out (m). */
const COVER_END_PROBE = [0, 10, 20];
/** The covered freeway's ground is cut this far (m) past each edge of its ribbon. */
const COVER_CUT_SHOULDER = 1.5;

/** North limit (game z, m) of the covered I-5 that sinkCoveredFreeway lowers: just north of Denny Way. */
const DOWNTOWN_COVER_NORTH_Z = -900;

/**
 * A covered freeway's grade comes from its open ends, not from the DEM over it. Under a lid the
 * lidar has stripped (Freeway Park) the bare earth is the trench; under a building it never saw
 * through (the Convention Center over I-5 at Pike St) it is the street level around the building,
 * so I-5 climbed 9 m out of its trench to meet Pike St at grade. Each chain of covered motorway
 * ways is profiled between the open freeway at its ends (path-distance weighted), and the ground
 * along its ribbon is cut down to that profile, never raised. Streets over the cut become decks
 * (spanCovers). Run on the final terrain, before spanCovers.
 */
export function sinkCoveredFreeway(roads: Road[], terrain: Float32Array): { chains: number; cells: number; maxCut: number; at: string; cut: Float32Array } {
  // Downtown I-5 only (Freeway Park, the Convention Center, the 6th Ave and James St ramps, all
  // south of Denny): SR 520's Montlake lid already reads right, and the Eastlake express ramps
  // drove clean before this; decking their crossings stood ground and ledges into live lanes.
  const isI5 = (r: Road) => r.pts.every(([, z]) => z > DOWNTOWN_COVER_NORTH_Z) && (/^I ?5\b/.test(r.way.tags.ref ?? '') || /^I ?5\b/.test(r.way.tags['destination:ref'] ?? '') || (r.way.tags.highway === 'motorway_link' && !/520|90/.test(`${r.way.tags.ref ?? ''} ${r.way.tags['destination:ref'] ?? ''}`)));
  const covers = roads.filter((r) => isTunnel(r.way.tags) && isDrivableCover(r.way.tags) && r.pts.length >= 2 && isI5(r));
  const stats = { chains: 0, cells: 0, maxCut: 0, at: '', cut: new Float32Array(terrain.length) };
  if (!covers.length) return stats;
  const keyOf = (p: [number, number]) => endKey(p[0], p[1]);
  const lengths = covers.map((r) => r.pts.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - r.pts[i][0], p[1] - r.pts[i][1]), 0));
  const ends = new Map<string, number[]>(); // node -> cover indices touching it
  covers.forEach((r, i) => {
    for (const p of [r.pts[0], r.pts[r.pts.length - 1]]) {
      const k = keyOf(p);
      const list = ends.get(k);
      if (list) list.push(i);
      else ends.set(k, [i]);
    }
  });
  // Outer ends: a node only one covered way touches is where the freeway comes out into the open.
  const outer = new Map<string, number>();
  for (const [k, list] of ends) {
    if (list.length !== 1) continue;
    const r = covers[list[0]];
    const atStart = keyOf(r.pts[0]) === k;
    const [x, z] = atStart ? r.pts[0] : r.pts[r.pts.length - 1];
    const [ix, iz] = atStart ? r.pts[1] : r.pts[r.pts.length - 2];
    const len = Math.hypot(x - ix, z - iz) || 1;
    const ox = (x - ix) / len;
    const oz = (z - iz) / len;
    outer.set(k, Math.min(...COVER_END_PROBE.map((d) => sampleGrid(terrain, x + ox * d, z + oz * d))));
  }
  // Path distance from every outer end to every node (Dijkstra over the few covered ways).
  const dist = new Map<string, Map<string, number>>();
  for (const src of outer.keys()) {
    const d = new Map<string, number>([[src, 0]]);
    const queue = [src];
    while (queue.length) {
      queue.sort((a, b) => d.get(a)! - d.get(b)!);
      const u = queue.shift()!;
      for (const i of ends.get(u) ?? []) {
        const r = covers[i];
        const a = keyOf(r.pts[0]);
        const b = keyOf(r.pts[r.pts.length - 1]);
        const v = u === a ? b : a;
        const nd = d.get(u)! + lengths[i];
        if (nd < (d.get(v) ?? Infinity)) {
          d.set(v, nd);
          queue.push(v);
        }
      }
    }
    dist.set(src, d);
  }
  const chains = new Set<string>();
  covers.forEach((r, i) => {
    const a = keyOf(r.pts[0]);
    const b = keyOf(r.pts[r.pts.length - 1]);
    // The two nearest open ends by path, either through this way's start or its end.
    const profile = (s: number): number | null => {
      const found: { d: number; h: number }[] = [];
      for (const [src, h] of outer) {
        const d = dist.get(src)!;
        const via = Math.min((d.get(a) ?? Infinity) + s, (d.get(b) ?? Infinity) + lengths[i] - s);
        if (Number.isFinite(via)) found.push({ d: via, h });
      }
      if (found.length < 2) return null;
      found.sort((p, q) => p.d - q.d);
      const [p, q] = found;
      return (p.h * q.d + q.h * p.d) / (p.d + q.d || 1);
    };
    if (profile(0) === null) return;
    chains.add([...outer.keys()].filter((k) => Number.isFinite(dist.get(k)!.get(a) ?? Infinity)).sort().join('|'));
    const half = r.width / 2 + COVER_CUT_SHOULDER;
    let along = 0;
    for (let j = 1; j < r.pts.length; j++) {
      const [ax, az] = r.pts[j - 1];
      const [bx, bz] = r.pts[j];
      const dx = bx - ax;
      const dz = bz - az;
      const seg = Math.hypot(dx, dz) || 1;
      const h0 = profile(along)!;
      const h1 = profile(along + seg)!;
      const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - half - X0) / CELL));
      const c1 = Math.min(COLS - 1, Math.ceil((Math.max(ax, bx) + half - X0) / CELL));
      const r0 = Math.max(0, Math.floor((Math.min(az, bz) - half - Z0) / CELL));
      const r1 = Math.min(ROWS - 1, Math.ceil((Math.max(az, bz) + half - Z0) / CELL));
      for (let row = r0; row <= r1; row++) {
        for (let col = c0; col <= c1; col++) {
          const x = X0 + col * CELL;
          const z = Z0 + row * CELL;
          const t = THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / (seg * seg), 0, 1);
          if (Math.hypot(x - (ax + dx * t), z - (az + dz * t)) > half) continue;
          const target = h0 + (h1 - h0) * t;
          const k = row * COLS + col;
          if (terrain[k] <= target) continue;
          if (terrain[k] - target > stats.maxCut) stats.at = `${Math.round(x)},${Math.round(z)} (${r.name || r.way.tags.ref || r.way.tags.highway} ${r.way.id})`;
          stats.maxCut = Math.max(stats.maxCut, terrain[k] - target);
          stats.cut[k] += terrain[k] - target;
          terrain[k] = target;
          stats.cells++;
        }
      }
      along += seg;
    }
  });
  stats.chains = chains.size;
  return stats;
}

/** Deck margin (m) past a covered freeway's edge on each side of a street's crossing. */
const COVER_SPAN_MARGIN = 4;
/** A ground stub shorter than this (m) at a street's end, or between two spans, joins the span. */
const COVER_SPAN_MIN_STUB = 8;
/**
 * Ground removed by sinkCoveredFreeway (m) anywhere under a street's ribbon that makes that
 * stretch a deck. Over a real tunnel nothing is removed and the street stays a street.
 */
const COVER_SPAN_CUT = 1;

/**
 * Streets over a covered freeway are decks. OSM tags I-5 under the Convention Center and Freeway
 * Park as tunnel=yes, layer -1, and the streets above as plain ground ways. Each stretch of a
 * street whose ribbon lies over a covered freeway's, plus a margin, is split off as a bridge run.
 * With `cut` (sinkCoveredFreeway's, m per terrain cell) only stretches over ground that cut removed
 * are: over a real tunnel nothing is removed and the street stays a street, and the deck solve
 * carries the rest over the trench at street level. Without it (the road-height solver) every
 * stretch is, and the solve keeps each deck's clearance over the freeway under it. Run before
 * groundBridges and carving. Returns the spans made.
 */
export function spanCovers(roads: Road[], cut?: Float32Array): number {
  const covers = roads.filter((r) => isTunnel(r.way.tags) && isDrivableCover(r.way.tags));
  if (!covers.length) return 0;
  const box = (pts: [number, number][], pad: number) => {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const [x, z] of pts) {
      x0 = Math.min(x0, x); z0 = Math.min(z0, z); x1 = Math.max(x1, x); z1 = Math.max(z1, z);
    }
    return [x0 - pad, z0 - pad, x1 + pad, z1 + pad];
  };
  const coverBoxes = covers.map((c) => box(c.pts, c.width));
  let split = 0;
  for (let k = roads.length - 1; k >= 0; k--) {
    const road = roads[k];
    const tags = road.way.tags;
    if (road.bridge || road.layer < 0 || isTunnel(tags) || /^(motorway|trunk)/.test(tags.highway ?? '')) continue;
    const rb = box(road.pts, 0);
    const along = [0];
    for (let i = 1; i < road.pts.length; i++) {
      along.push(along[i - 1] + Math.hypot(road.pts[i][0] - road.pts[i - 1][0], road.pts[i][1] - road.pts[i - 1][1]));
    }
    const total = along[along.length - 1];
    const spans: [number, number][] = [];
    // Every stretch of the street whose own ribbon overlaps a covered freeway's cut (its ribbon
    // plus the cut shoulder), not just where the two centerlines cross: a junction on the cut's
    // edge (Pike at Hubbell and Terry) must not dip into the trench either.
    covers.forEach((c, ci) => {
      const cb = coverBoxes[ci];
      if (cb[0] > rb[2] + road.width || cb[2] < rb[0] - road.width || cb[1] > rb[3] + road.width || cb[3] < rb[1] - road.width) return;
      const reach = c.width / 2 + COVER_CUT_SHOULDER + road.width / 2;
      for (let i = 1; i < road.pts.length; i++) {
        const [ax, az] = road.pts[i - 1];
        const [bx, bz] = road.pts[i];
        const steps = Math.max(1, Math.ceil((along[i] - along[i - 1]) / 2));
        for (let q = 0; q <= steps; q++) {
          const f = q / steps;
          const x = ax + (bx - ax) * f;
          const z = az + (bz - az) * f;
          let near = Infinity;
          for (let j = 1; j < c.pts.length && near > reach; j++) {
            const [cx, cz] = c.pts[j - 1];
            const sx = c.pts[j][0] - cx, sz = c.pts[j][1] - cz;
            const t = THREE.MathUtils.clamp(((x - cx) * sx + (z - cz) * sz) / (sx * sx + sz * sz || 1), 0, 1);
            near = Math.min(near, Math.hypot(x - (cx + sx * t), z - (cz + sz * t)));
          }
          if (near > reach) continue;
          const s = along[i - 1] + f * (along[i] - along[i - 1]);
          spans.push([Math.max(0, s - COVER_SPAN_MARGIN), Math.min(total, s + COVER_SPAN_MARGIN)]);
        }
      }
    });
    if (!spans.length) continue;
    const merged = mergeGaps(spans);
    for (const m of merged) {
      if (m[0] < COVER_SPAN_MIN_STUB) m[0] = 0;
      if (total - m[1] < COVER_SPAN_MIN_STUB) m[1] = total;
    }
    for (let i = merged.length - 1; i > 0; i--) {
      if (merged[i][0] - merged[i - 1][1] >= COVER_SPAN_MIN_STUB) continue;
      merged[i - 1][1] = Math.max(merged[i - 1][1], merged[i][1]);
      merged.splice(i, 1);
    }
    // Cut the centerline at every span boundary, inserting the boundary point both pieces share.
    const at = (s: number): [number, number] => {
      let i = 1;
      while (i < along.length - 1 && along[i] < s) i++;
      const f = (s - along[i - 1]) / (along[i] - along[i - 1] || 1);
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      return [ax + (bx - ax) * f, az + (bz - az) * f];
    };
    const piece = (s0: number, s1: number): [number, number][] => {
      const pts: [number, number][] = [at(s0)];
      for (let i = 0; i < road.pts.length; i++) if (along[i] > s0 + 0.5 && along[i] < s1 - 0.5) pts.push(road.pts[i]);
      pts.push(at(s1));
      return pts;
    };
    // With the sink's cut, only stretches over ground it removed are decks.
    const runs = mergeGaps(merged).filter(([s0, s1]) => {
      if (!cut) return true;
      for (let s = s0; s <= s1; s += 1) {
        const [x, z] = at(s);
        const [x2, z2] = at(Math.min(s1, s + 0.5));
        const [x1, z1] = at(Math.max(s0, s - 0.5));
        const len = Math.hypot(x2 - x1, z2 - z1) || 1;
        const nx = -(z2 - z1) / len;
        const nz = (x2 - x1) / len;
        for (const o of [-road.width / 2, -road.width / 4, 0, road.width / 4, road.width / 2]) {
          if (sampleGrid(cut, x + nx * o, z + nz * o) >= COVER_SPAN_CUT) return true;
        }
      }
      return false;
    });
    if (!runs.length) continue;
    const pieces: Road[] = [];
    let from = 0;
    for (const [s0, s1] of runs) {
      if (s0 - from > 0.5) pieces.push({ ...road, pts: piece(from, s0), heights: [] });
      pieces.push({ ...road, pts: piece(s0, s1), heights: [], bridge: true, overCover: true });
      from = s1;
    }
    if (total - from > 0.5) pieces.push({ ...road, pts: piece(from, total), heights: [] });
    roads.splice(k, 1, ...pieces);
    split++;
  }
  return split;
}

const SHOULDER = 5;
/**
 * The car drives on the 2 m terrain grid, which is flat only between cells that are both street:
 * a road's last metre slopes up the cell beyond its edge. Freeways and ramps have their barriers
 * at the roadway edge and no sidewalk to absorb that, so a 6.3 m ramp cut into a hillside was
 * flat for ~4.5 m and climbed 0.2–0.8 m to its walls (SR 520 to I-5 at Roanoke). Their flat
 * street surface runs this much past the roadway, out under the barriers (carveRoads, and the
 * underpass cuts and lifts that reshape it).
 */
const WALLED_PAD = CELL;
const WALLED = /^(motorway|trunk)(_link)?$/;
export const flatPad = (road: Road) => (road.sidewalk === 0 && WALLED.test(road.way.tags.highway ?? '') ? WALLED_PAD : 0);
/** A pad cell carries its neighbours within this (m) of the one nearest its own road's level. */
const PAD_LEVEL = 1;
/** No street is below the tide line: the bare-earth DEM calls the seawall and piers water. */
export const QUAY_LEVEL = 2.6;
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

/**
 * The road-height solver (heights-roads.ts), when carveRoads runs with it: given the terrain, the
 * roads and the street cells, it sets every road's heights (decks final) and returns the street
 * surface at every street cell (a copy of the terrain elsewhere).
 */
export type RoadSolver = (terrain: Float32Array, roads: Road[], cells: readonly number[]) => Float32Array;

/**
 * `locked` cells (freeway lids, see structures.ts) keep their height: shoulders never ramp them down.
 * With `solver`, the street surface and the decks come from it instead of the blur and the deck passes.
 */
export function carveRoads(terrain: Float32Array, roads: Road[], locked?: Uint8Array, tunnels?: TunnelLine[], solver?: RoadSolver): StreetField {
  const N = terrain.length;
  const edge = new Float32Array(N).fill(Infinity); // meters beyond the nearest street's outer (sidewalk) edge
  const flat = new Float32Array(N).fill(Infinity); // meters beyond the flattened surface: `edge`, less a walled road's pad
  const roadD = new Float32Array(N).fill(Infinity); // meters beyond the nearest roadway edge (<0: on the road)
  const dirX = new Float32Array(N);
  const dirZ = new Float32Array(N);
  const kind = new Uint8Array(N);
  for (const road of roads) {
    if (road.bridge) continue;
    const half = road.width / 2;
    const outer = half + road.sidewalk;
    const pad = flatPad(road);
    const reach = outer + pad + SHOULDER;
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
          if (dist - outer - pad < flat[k]) flat[k] = dist - outer - pad;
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
    } else if (flat[k] <= SHOULDER) shoulder.push(k);
  }

  // Masked blur of the street surface, or the solved roads'.
  let a: Float32Array = solver ? solver(terrain, roads, cells) : terrain.slice();
  if (!solver) for (const k of cells) a[k] = Math.max(a[k], QUAY_LEVEL);
  let b: Float32Array = a.slice();
  for (let pass = 0; pass < (solver ? 0 : SMOOTH_PASSES); pass++) {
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

  // Carry the street height outward into the shoulder, then blend back to natural ground. A
  // walled road's pad (flat <= 0) keeps the carried height whole: the street surface runs on
  // under its barriers without joining the blur, which would pull its own grade. The pad is
  // carried first, ring by ring from the street cells only, so a higher road's shoulder beside
  // it cannot lift it. With the solver, a pad cell carries only the neighbours at its own road's
  // level: the express lanes' reversible ramp leaves the Eastlake Ave lid 6.5 m under the street,
  // and a pad cell between the two took their mean, a slope standing in the ramp's lanes.
  const ext = new Float32Array(N).fill(NaN);
  for (const k of cells) ext[k] = a[k];
  const padLevel = new Map<number, number>();
  if (solver) {
    for (const road of roads) {
      const pad = flatPad(road);
      if (road.bridge || !pad || road.heights.length !== road.pts.length) continue;
      const outer = road.width / 2 + road.sidewalk;
      const reach = outer + pad;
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
          for (let c = c0; c <= c1; c++) {
            const k = r * COLS + c;
            if (street[k] || flat[k] > 0) continue;
            const t = THREE.MathUtils.clamp(((X0 + c * CELL - ax) * dx + (Z0 + r * CELL - az) * dz) / len2, 0, 1);
            const dist = Math.hypot(X0 + c * CELL - (ax + dx * t), Z0 + r * CELL - (az + dz * t));
            // The pad of the road nearest it (as `flat` has it).
            if (Math.abs(dist - reach - flat[k]) < 1e-3) padLevel.set(k, road.heights[i - 1] + (road.heights[i] - road.heights[i - 1]) * t);
          }
        }
      }
    }
  }
  const carry = (from: number[], jacobi: boolean) => {
    const next: [number, number][] = [];
    for (const k of from) {
      if (!Number.isNaN(ext[k])) continue;
      const around = [k - 1, k + 1, k - COLS, k + COLS].filter((nk) => nk >= 0 && nk < N && !Number.isNaN(ext[nk]));
      const level = padLevel.get(k);
      let ref = NaN;
      if (level !== undefined) for (const nk of around) if (Number.isNaN(ref) || Math.abs(ext[nk] - level) < Math.abs(ref - level)) ref = ext[nk];
      let sum = 0;
      let n = 0;
      for (const nk of around) {
        if (!Number.isNaN(ref) && Math.abs(ext[nk] - ref) > PAD_LEVEL) continue;
        sum += ext[nk];
        n++;
      }
      if (!n) continue;
      if (jacobi) next.push([k, sum / n]);
      else ext[k] = sum / n;
    }
    for (const [k, v] of next) ext[k] = v;
  };
  const pad = shoulder.filter((k) => flat[k] <= 0);
  for (let pass = 0; pass < Math.ceil(WALLED_PAD / CELL) + 1; pass++) carry(pad, true);
  for (let pass = 0; pass < Math.ceil(SHOULDER / CELL) + 1; pass++) carry(shoulder, false);
  for (const k of cells) terrain[k] = a[k];
  for (const k of shoulder) {
    if (locked?.[k]) continue;
    if (!Number.isNaN(ext[k])) terrain[k] = THREE.MathUtils.lerp(ext[k], terrain[k], smoothstep(0, SHOULDER, flat[k]));
  }

  for (const road of roads) if (!road.bridge) road.heights = road.pts.map(([x, z]) => sampleGrid(terrain, x, z));
  // The mouths blendTunnelMouths eases a landing deck into (the same open, non-lid tubes).
  const mouths = new Set((tunnels ?? []).filter((t) => !t.lid && t.pts.length >= 3).flatMap((t) => [t.pts[0], t.pts[t.pts.length - 1]].map(([x, z]) => endKey(x, z))));
  if (solver) cutUnderDecks(roads.filter((r) => r.bridge), terrain, street);
  else solveBridges(roads, terrain, street, mouths);
  if (tunnels?.length) blendTunnelMouths(terrain, roads, street, tunnels);
  if (!solver) {
    // The ground roads as the decks were solved against them, before the underpasses regrade them.
    const asSolved = new Map(roads.filter((r) => !r.bridge).map((r) => [r, r.heights]));
    openUnderpasses(roads, terrain, locked);
    landOnStreets(roads, terrain, street);
    const alongside = alignAlongside(roads, terrain, street, asSolved);
    console.log(`freeway decks alongside: ${alongside.decks} decks laid on their neighbours' asphalt where the ribbons overlap (${alongside.ground} on the freeway they merge into), largest move ${alongside.moved.toFixed(2)} m${alongside.at ? ` @ ${alongside.at}` : ''}`);
    // Last, once every deck height is final: lay crossing decks on one plane per junction (the
    // solver lays them before the street cells, which meet their planes).
    const junctions = fitDeckJunctions(roads);
    if (junctions.touched.length) cutUnderDecks(junctions.touched, terrain, street);
    console.log(junctions.summary);
  }
  const trimmed = trimDeckLaps(roads, !!solver);
  console.log(`deck laps: ${trimmed.decks} decks trimmed back off a lower deck beside them (${trimmed.stations} stations)`);
  const ledges = auditDeckLedges(roads);
  console.log(ledges.summary);
  if (process.env.BRIDGE_AUDIT) for (const line of ledges.details) console.log(`deck ledge: ${line}`);

  const audit = auditBridges(roads, terrain);
  for (const line of audit.lines) console.log(line);
  console.log(audit.summary);
  if (process.env.BRIDGE_AUDIT) for (const line of audit.details) console.log(`bridge detail: ${line}`);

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
 * edge — sits on the ground (`ground`: the core terrain grid, or a sampler for another grid);
 * ends shared only between runs interpolate up the runs that meet there, weighted by their
 * lengths, so a long ladder of OSM ways still reads as one grade.
 */
export function solveEnds<T extends Linked>(runs: T[], ground: Float32Array | ((x: number, z: number) => number), fixed: (key: string) => number | undefined): Map<T, [number, number]> {
  const groundAt = typeof ground === 'function' ? ground : (x: number, z: number) => sampleGrid(ground, x, z);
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
      if (!endHeight.has(k)) endHeight.set(k, fixed(k) ?? groundAt(p[0], p[1]));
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
/** Street cells standing up through a deck by more than POKE_MIN (m) and less than POKE_MAX (m, above that it is another level) are cut to its surface, the cut easing in over POKE_END_CLEAR (m) from each deck end. */
const POKE_MIN = 0.15;
const POKE_MAX = 2.5;
const POKE_END_CLEAR = 4;
/** Profile relaxation passes: enough for a 200 m deck's curvature to spread out end to end. */
const DECK_SMOOTH_PASSES = 6000;
/** A tunnel mouth draws the deck's grade this far into the passage before natural ground. */
const MOUTH_BLEND = 30;
const MOUTH_SIDE = 4;
const MOUTH_MARGIN = 0.6;
/** A deck ending at a mouth clears the lower roads it crosses this close (m) to that end. */
const MOUTH_CLEAR_REACH = 40;
/** …when the ground there leaves it this much (m) short of the clearance; less is tolerated. */
const MOUTH_CLEAR_SLACK = 0.5;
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
 * like one. A lattice square's build grounds only a bridge standing alone: one that
 * meets another bridge is a piece of a structure (a ramp leaving a viaduct), and a grounded
 * piece is a street the structure's deck lands on, which pulled the Spokane Street Viaduct down
 * to SoDo's streets at every ramp. With `stackOnLower` (the road-height solver), a bridge whose
 * roadway lies over a deck of a lower OSM layer stays a deck: OSM stacks it on that structure
 * (I-90's layer-2 ramp over the layer-1 one at the I-5 interchange), and as a street it would sit
 * under the deck it is drawn over. Returns how many.
 */
export function groundBridges(roads: Road[], terrain: Float32Array, stackOnLower = false): number {
  const ground = groundEnds(roads, terrain);
  const index = new SegmentIndex();
  for (const r of roads) index.add(r);
  const bridges = roads.filter((r) => r.bridge);
  const ends = solveEnds(bridges, terrain, (k) => ground.get(k));
  const endRuns = new Map<string, number>();
  for (const br of bridges) for (const atStart of [true, false]) endRuns.set(deckKey(br, atStart), (endRuns.get(deckKey(br, atStart)) ?? 0) + 1);
  const layerOf = (r: Road) => parseInt(r.way.tags.layer ?? '0', 10) || 0;
  const boxes = new Map(bridges.map((r) => {
    const xs = r.pts.map(([x]) => x);
    const zs = r.pts.map(([, z]) => z);
    const pad = r.width / 2;
    return [r, [Math.min(...xs) - pad, Math.min(...zs) - pad, Math.max(...xs) + pad, Math.max(...zs) + pad]] as const;
  }));
  /** Does station i of `br`, away from its ends, lie on the roadway of a deck of a lower OSM layer? */
  const stacked = (br: Road) => {
    const [ax0, az0, ax1, az1] = boxes.get(br)!;
    const last = br.pts.length - 1;
    return bridges.some((o) => {
      if (o === br || o.way.id === br.way.id || layerOf(o) >= layerOf(br)) return false;
      const [bx0, bz0, bx1, bz1] = boxes.get(o)!;
      if (bx0 > ax1 || bx1 < ax0 || bz0 > az1 || bz1 < az0) return false;
      return br.pts.some(([x, z], i) => {
        if (i * PROFILE_STEP <= 8 || (last - i) * PROFILE_STEP <= 8) return false;
        for (let j = 1; j < o.pts.length; j++) {
          const [px, pz] = o.pts[j - 1];
          const vx = o.pts[j][0] - px;
          const vz = o.pts[j][1] - pz;
          const t = THREE.MathUtils.clamp(((x - px) * vx + (z - pz) * vz) / (vx * vx + vz * vz || 1), 0, 1);
          if (Math.hypot(x - px - vx * t, z - pz - vz * t) <= o.width / 2) return true;
        }
        return false;
      });
    });
  };
  let n = 0;
  for (const br of bridges) {
    // A structure solved metro-wide was grounded, or not, by that solve.
    const pin = PINNED.get(br.way.id);
    if (pin) {
      if (pin === 'ground') {
        br.bridge = false;
        n++;
      }
      continue;
    }
    if (br.overCover) continue;
    if (OWNER && (endRuns.get(deckKey(br, true))! > 1 || endRuns.get(deckKey(br, false))! > 1)) continue;
    const [h0, h1] = ends.get(br)!;
    const last = br.pts.length - 1;
    let lift = 0;
    let over = false;
    const dirs = directions(br.pts);
    br.pts.forEach(([x, z], i) => {
      const base = THREE.MathUtils.lerp(h0, h1, i / last);
      lift = Math.max(lift, base - sampleGrid(terrain, x, z));
      // Clear of the streets the deck lands on, does it cross another one with room to pass
      // under? A street 1–2 m beneath is not an overpass; demoting it to a street crosses the
      // two at grade instead of leaving a deck through a live lane. In a lattice square's build a
      // road OSM layers below the deck is passed over too: on the tideflats the bare-earth DEM
      // is flat under a viaduct (SR 99 and the Spokane Street Viaduct over SoDo) and the streets'
      // heights are not laid yet, so the height test alone grounded them.
      if (i * PROFILE_STEP > 8 && (last - i) * PROFILE_STEP > 8) {
        for (const c of index.underpasses(x, z, br.way.id, dirs[i], 0.5)) {
          if (Number.isFinite(c.h) && c.h < base - 0.5 && base - c.h >= OVERPASS_CLEARANCE) over = true;
          if (OWNER && c.layer < br.layer) over = true;
        }
      }
    });
    if (lift < GROUNDED_BRIDGE && !over && !(stackOnLower && stacked(br))) {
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
/** The steepest climb a deck makes to meet a ramp that overlaps it (m per m): a freeway's, not an avenue's. */
const OVERLAP_GRADE = 0.1;
/**
 * Water has no street under a deck to set its headroom, so a deck crossing it gets a floor.
 * Where the real bridge's height is documented, that floor is its published deck top; otherwise
 * it is a boat's clearance under a low girder (the water gap the DEM cannot carry).
 *
 * Published deck-top clearances over the water (m above LAKE_LEVEL, or above mean high water for
 * a tidal crossing):
 *  - Aurora Bridge 167 ft (50.9 m) above the water:
 *    https://en.wikipedia.org/wiki/George_Washington_Memorial_Bridge
 *  - Ship Canal Bridge 182 ft (55.5 m) above the canal:
 *    https://en.wikipedia.org/wiki/Ship_Canal_Bridge
 *  - Fremont 30 ft (9.1 m), University 42.5 ft (13.0 m), Montlake 46 ft (14.0 m), Ballard 44 ft
 *    (13.4 m) vessel clearance under the closed span, so the deck top is one fascia above it:
 *    https://seattle.gov/transportation/projects-and-programs/programs/bridges-stairs-and-other-structures/bridges
 *  - Portage Bay Bridge: 38.62 ft (11.77 m) minimum vertical clearance to the girder, normal high
 *    water 18.72 ft, top of roadway 57.34 ft NAVD88 (USCG Public Notice 2-23, new bridge):
 *    https://navcen.uscg.gov/sites/default/files/pdf/bridges/publicNotices/D13_PN02-23_PortageBayBridgeSR520Bridge_PortageBay_WA.pdf
 *  - SR 520 floating deck 20 ft (6.1 m) above the lake (WSDOT SR 520 program).
 *  - West Seattle Bridge: 140 ft (42.67 m) navigational clearance over the Duwamish West Waterway
 *    under the middle 250 ft of its 590 ft main span, where the box girder is 12 ft (3.66 m)
 *    deep (https://en.wikipedia.org/wiki/West_Seattle_Bridge, https://blog.bridge.watch/west-seattle-bridge).
 *    The structure runs on over Harbor Island, the East Waterway and SoDo, so the height holds
 *    over that one channel only (`span`).
 */
interface PublishedDeck {
  match: RegExp;
  /** Deck top (m) above `level`. */
  above: number;
  /** The water the clearance counts from: Lake Union's surface unless the crossing is tidal. */
  level?: number;
  /** A crossing whose clearance holds over one channel: the deck top applies within `half` m of this point and falls at SPAN_FALL beyond. */
  span?: { lon: number; lat: number; half: number };
}
/**
 * Seattle's mean high water (m NAVD88), the datum of tidal clearances: NOAA station 9447130 puts
 * MHW at 5.618 m and NAVD88 at 3.134 m on its station datum.
 * https://tidesandcurrents.noaa.gov/datums.html?id=9447130
 */
const MEAN_HIGH_WATER = 2.484;
/** Past a published span's crest the deck top it guarantees falls at this grade: a vertical curve, not a ledge. */
const SPAN_FALL = 0.02;
const DECK_OVER_WATER: PublishedDeck[] = [
  { match: /^Aurora Bridge/, above: 50.9 },
  { match: /^Ship Canal Bridge/, above: 55.5 },
  { match: /Fremont Bridge/, above: 9.1 + DECK_FASCIA },
  { match: /University Bridge/, above: 12.95 + DECK_FASCIA },
  { match: /Montlake Bridge/, above: 14.0 + DECK_FASCIA },
  { match: /Ballard Bridge/, above: 13.4 + DECK_FASCIA },
  { match: /Portage Bay Viaduct/, above: 11.77 },
  { match: /Evergreen Point Floating Bridge/, above: 6.1 },
  // The West Waterway's channel centre under the high-level span (the DEM's water there runs
  // 170 m across), with the 250 ft of span at full clearance either side of it.
  { match: /^West Seattle Bridge/, above: 42.67 + 3.66, level: MEAN_HIGH_WATER, span: { lon: -122.35327, lat: 47.57103, half: 38 } },
];
const WATER_DECK_CLEARANCE = 2.4;
const HIGH_DECK_CLEARANCE = 50;
const SHIP_CANAL_STACK = 8;
/** A deck OSM marks as one of the two high crossings. */
const isHighDeck = (road: Road) =>
  (road.name.includes('Ship Canal Bridge') && road.layer >= 3) || road.way.tags['bridge:name'] === 'Aurora Bridge';
/** The Ship Canal Bridge's express lanes ride one structure below the mainline. */
const isShipCanalLower = (road: Road) => road.name.includes('Ship Canal Bridge') && road.layer < 3;
/**
 * A structure's published deck-top height (m, absolute), or null when it is not documented.
 * `at` places the question on the deck: a span published over one channel gives its height
 * there and less away from it; without `at` (the audit) it gives the crest.
 */
function publishedDeck(label: string, at?: readonly [number, number]): number | null {
  const hit = DECK_OVER_WATER.find((d) => d.match.test(label));
  if (!hit) return null;
  const top = (hit.level ?? LAKE_LEVEL) + hit.above;
  if (!hit.span || !at) return top;
  const [x, z] = project(hit.span.lon, hit.span.lat);
  return top - SPAN_FALL * Math.max(0, Math.hypot(at[0] - x, at[1] - z) - hit.span.half);
}
/**
 * A deck published over one channel only (`span`: the West Seattle Bridge). Its height is a
 * clearance over that water, so the tideflat fill it crosses for kilometres either side is not
 * water to it (overWater), and it hands no floor on to the ramps and highways that meet it: SR 99
 * and the bridge's own ramps, inheriting the crest through joint after joint on SoDo and Harbor
 * Island fill, were held flat at 48.7 m and dropped 30-40 m to the street at their ends.
 */
const channelOnly = (road: Road) => DECK_OVER_WATER.some((d) => d.span && d.match.test(deckLabel(road)));
/**
 * OSM tags the bridge's name on some ways of a structure only: the University Bridge's approach
 * over the water east of its bascule is plain "Eastlake Avenue East". Left at the generic floor
 * those ways pinned the joint 24 m past the bascule 12 m lower, a 45% ski jump. A way that
 * continues a published span over water takes the span's height. Reset each layout.
 */
const inheritedFloor = new Map<Road, number>();

const deckLabel = (road: Road) => `${road.way.tags['bridge:name'] ?? ''} ${road.name}`.trim();

/**
 * The deck top a documented crossing keeps over water (published, continued from a published span,
 * or a high deck's), or null. `at` places the question on the deck, for a span published over one
 * channel (publishedDeck); the generic floor still holds where such a span falls away from it.
 */
function documentedFloor(road: Road, at?: readonly [number, number]): number | null {
  const high = isHighDeck(road) ? LAKE_LEVEL + HIGH_DECK_CLEARANCE : null;
  const published = publishedDeck(deckLabel(road), at);
  return inheritedFloor.get(road) ?? (published === null ? high : Math.max(published, high ?? LAKE_LEVEL + WATER_DECK_CLEARANCE));
}

/** The deck top a run must keep over water at `at`: its documented height, or the generic floor. */
function deckOverWater(road: Road, at: readonly [number, number]): number {
  const floor = documentedFloor(road, at) ?? LAKE_LEVEL + WATER_DECK_CLEARANCE;
  return isShipCanalLower(road) ? floor - SHIP_CANAL_STACK : floor;
}

/**
 * Lake and sea beds read at least this far below the lake surface: the lakes and cuts are dropped
 * to SEABED and Elliott Bay lies near sea level. Ground a little under LAKE_LEVEL is not water on
 * its own: SoDo's filled tideflats stand at 4.7-6.2 m, as low as a cut's hydro-flattened edge.
 */
const WATER_BED = LAKE_LEVEL - 3;
/**
 * Ground below the lake surface this close (m) to a water bed is its shore or a cut's flattened
 * edge (OSM splits a span at the shoreline, where the DEM is a few metres above the lake).
 */
const WATER_REACH = 60;

/**
 * Is the point water (or its low shore) for this deck: ground under the lake surface that is a
 * documented crossing's (the Montlake Cut is hydro-flattened at 5 m with no bed dropped under
 * it; not a channelOnly span's) or has a water bed near it?
 */
function overWater(terrain: Float32Array, road: Road, x: number, z: number): boolean {
  if (sampleGrid(terrain, x, z) >= LAKE_LEVEL - 0.5) return false;
  return (documentedFloor(road) !== null && !channelOnly(road)) || nearWaterBed(terrain, x, z);
}

function nearWaterBed(terrain: Float32Array, x: number, z: number): boolean {
  if (sampleGrid(terrain, x, z) < WATER_BED) return true;
  for (let d = 10; d <= WATER_REACH; d += 10) {
    for (let a = 0; a < 12; a++) {
      if (sampleGrid(terrain, x + Math.cos((a * Math.PI) / 6) * d, z + Math.sin((a * Math.PI) / 6) * d) < WATER_BED) return true;
    }
  }
  return false;
}

/** Hand each published span's height to the unnamed ways that continue it over the water. */
function inheritFloors(at: Map<string, { road: Road; atStart: boolean }[]>, terrain: Float32Array) {
  inheritedFloor.clear();
  for (let changed = true; changed; ) {
    changed = false;
    for (const list of at.values()) {
      if (list.length < 2 || list.some((e) => isShipCanalLower(e.road) || e.road.name.includes('Ship Canal Bridge'))) continue;
      const e0 = list[0];
      const [x, z] = e0.atStart ? e0.road.pts[0] : e0.road.pts[e0.road.pts.length - 1];
      if (sampleGrid(terrain, x, z) >= LAKE_LEVEL + 3) continue;
      const published = (r: Road) => publishedDeck(deckLabel(r), [x, z]);
      let h = -Infinity;
      for (const e of list) h = Math.max(h, inheritedFloor.get(e.road) ?? (channelOnly(e.road) ? null : published(e.road)) ?? -Infinity);
      if (!Number.isFinite(h)) continue;
      for (const e of list) {
        if (published(e.road) !== null || inheritedFloor.has(e.road)) continue;
        inheritedFloor.set(e.road, h);
        changed = true;
      }
    }
  }
}
/**
 * A high span lifts off its abutments at no more than a steep arterial's grade, not a stair at
 * the shore: the Aurora Bridge has to reach its 50 m clearance from a low Fremont abutment.
 */
/** …and every other span takes its published clearance at a gentle bridge approach, not a step. */
const WATER_EDGE_GRADE = 0.1;
const HIGH_BRIDGE_GRADE = 0.08;

/**
 * For the road-height solver (heights-roads.ts): each deck's lowest top at each station (its
 * water floor, -Infinity where it is over land) and the steepest grade it climbs at: a water
 * crossing's approach grade, else OVERPASS_GRADE.
 */
export function deckFloors(roads: Road[], terrain: Float32Array): Map<Road, { floor: Float64Array; grade: number }> {
  const bridges = roads.filter((r) => r.bridge && r.pts.length >= 2);
  const at = new Map<string, { road: Road; atStart: boolean }[]>();
  for (const road of bridges) {
    for (const atStart of [true, false]) {
      const k = deckKey(road, atStart);
      const list = at.get(k);
      if (list) list.push({ road, atStart });
      else at.set(k, [{ road, atStart }]);
    }
  }
  inheritFloors(at, terrain);
  return new Map(
    bridges.map((road) => {
      const floor = Float64Array.from(road.pts, ([x, z]) => (overWater(terrain, road, x, z) ? deckOverWater(road, [x, z]) : -Infinity));
      const wet = floor.some((f) => f > -Infinity);
      return [road, { floor, grade: isHighDeck(road) ? HIGH_BRIDGE_GRADE : wet ? WATER_EDGE_GRADE : OVERPASS_GRADE }];
    }),
  );
}
/**
 * The express deck tracks the mainline while the two are this close in plan. Wider than the 8 m
 * OSM offset but not so wide that it reaches across the approaches, where the decks diverge and
 * the express lanes must be free to descend to their own landing.
 */
const SHIP_CANAL_REACH = 16;
/** Past that reach the stack bound relaxes at this slope (m of height per m of plan distance) over this far, not in one step. */
const SHIP_CANAL_FALLOFF = 0.25;
const SHIP_CANAL_FALLOFF_REACH = 32;
/** The express lanes leave their landings no steeper than this (m per m). */
const SHIP_CANAL_LANDING_GRADE = 0.12;
/**
 * In a lattice square's build a chain carries on past a branch joint only along a run this nearly straight
 * on (cosine of the turn, ~40°): a ramp that peels away is the ramp, not the mainline.
 */
const THROUGH_ALIGN = 0.75;
/** A freeway ramp climbs from the street it lands on to its viaduct at no more than this (m per m). */
const RAMP_GRADE = 0.07;
/** …and the viaduct rises away from that ramp's joint at no more than this, a vertical curve. */
const RAMP_RISE = 0.04;
/** A branch is followed this far (m) through plain joints to the street it lands on. */
const RAMP_WALK = 1500;
/** Relaxation passes a lattice square's build gives every deck after leveling: a step spreads over ~50 m. */
const DECK_KINK_PASSES = 64;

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
 * grade with a local hump that has to dive back to the abutment. `caps` (in a lattice square's build, its
 * viaduct, rampCaps) hold it down where its ramps must reach the streets; clearance wins over a cap.
 */
function deckProfile(s: Float64Array, h0: number, h1: number, bounds: Float64Array, pins: ReadonlyMap<number, number> = new Map(), caps?: Float64Array): Float64Array {
  const n = s.length;
  const h = new Float64Array(n);
  const total = s[n - 1] || 1;
  // Start from straight pieces between the pinned stations: a chain can land on a street at an
  // interior joint (an approach road that ends at the deck), not only at its two ends.
  const stops = [...pins].sort((a, b) => a[0] - b[0]);
  if (!stops.length) {
    for (let i = 0; i < n; i++) h[i] = h0 + (h1 - h0) * (s[i] / total);
  } else {
    if (stops[0][0] !== 0) stops.unshift([0, h0]);
    if (stops[stops.length - 1][0] !== n - 1) stops.push([n - 1, h1]);
    for (let k = 1; k < stops.length; k++) {
      const [i0, v0] = stops[k - 1];
      const [i1, v1] = stops[k];
      const span = Math.max(1e-3, s[i1] - s[i0]);
      for (let i = i0; i <= i1; i++) h[i] = v0 + (v1 - v0) * ((s[i] - s[i0]) / span);
    }
  }
  if (caps) for (let i = 1; i < n - 1; i++) h[i] = Math.min(h[i], caps[i]);
  if (n < 3) {
    h[0] = h0;
    h[n - 1] = h1;
    return h;
  }
  const next = new Float64Array(n);
  for (let iter = 0; iter < DECK_SMOOTH_PASSES; iter++) {
    next[0] = h0;
    next[n - 1] = h1;
    for (let i = 1; i < n - 1; i++) next[i] = Math.max(bounds[i], Math.min(caps ? caps[i] : Infinity, (h[i - 1] + 2 * h[i] + h[i + 1]) * 0.25));
    for (const [i, v] of pins) next[i] = v;
    h.set(next);
  }
  for (let i = 1; i < n - 1; i++) h[i] = Math.max(caps ? Math.min(h[i], caps[i]) : h[i], bounds[i]);
  for (const [i, v] of pins) h[i] = v;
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
function deckBounds(index: SegmentIndex, terrain: Float32Array, pts: [number, number][], s: Float64Array, dirs: [number, number][], h0: number, h1: number, roadAt: Road[], pins: ReadonlyMap<number, number>): Float64Array {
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
    // deck must ride on that surface, or the ground stands up through its edge. Test the deck's
    // whole width: a street covering only the outer lane is otherwise missed at the centre line
    // and a strip of it stands up through the deck. A stacked roadway metres below is left alone.
    const [ddx, ddz] = dirs[i];
    for (let k = -2; k <= 2; k++) {
      const o = (k * roadAt[i].width) / 4;
      for (const hit of index.overlapping(pts[i][0] - ddz * o, pts[i][1] + ddx * o, roadAt[i].way.id, 0.5)) {
        if (!Number.isFinite(hit.h) || hit.h < base - 2 || hit.h > base + 3) continue;
        // A ramp beside the deck that stands higher than the deck's landing is met by a climb no
        // steeper than OVERLAP_GRADE from either landing, not a 20% hump at the abutment.
        const reach = Math.min(h0 + OVERLAP_GRADE * s[i], h1 + OVERLAP_GRADE * (total - s[i]));
        bounds[i] = Math.max(bounds[i], Math.min(hit.h + 0.05, reach));
      }
    }
    // Water is handled below, once every station's distance to the lake is known.
  }
  // Water: a boat needs headroom, and a high-level crossing has a real deck height. The test is
  // the lake surface, not just the dropped bed: 3DEP hydro-flattens the cuts to ~5 m, so the
  // Fremont Cut's bed reads as land at 0.2 m (a lattice square's build has the water itself: overWater).
  // The required height is the span's clearance over the water falling away at the approach grade
  // on either side of it, and no higher than the approach grade allows from the nearest landing,
  // so the lower bound is one continuous curve. A bound that stopped dead at the shoreline made the
  // relaxed deck kink there (1.4 m second difference on the Ship Canal Bridge).
  const wet = new Int8Array(n);
  for (let i = 0; i < n; i++) if (overWater(terrain, roadAt[i], pts[i][0], pts[i][1])) wet[i] = 1;
  const reach = new Float64Array(n).fill(Infinity);
  const nearest = new Int32Array(n).fill(-1);
  for (const [from, to, step] of [[0, n, 1], [n - 1, -1, -1]] as const) {
    let last = -1;
    for (let i = from; i !== to; i += step) {
      if (wet[i]) last = i;
      if (last < 0) continue;
      const d = Math.abs(s[i] - s[last]);
      if (d < reach[i]) {
        reach[i] = d;
        nearest[i] = last;
      }
    }
  }
  for (let i = 1; i < n - 1; i++) {
    if (nearest[i] < 0) continue;
    const rise = isHighDeck(roadAt[i]) ? HIGH_BRIDGE_GRADE : WATER_EDGE_GRADE;
    let cap = Infinity;
    for (const [pi, ph] of pins) cap = Math.min(cap, ph + rise * Math.abs(s[i] - s[pi]));
    const want = deckOverWater(roadAt[nearest[i]], pts[nearest[i]]) - rise * reach[i];
    bounds[i] = Math.max(bounds[i], Math.min(want, cap));
  }
  return bounds;
}

/**
 * A bridge that lands on a tunnel mouth (no ground street at that end) carries its grade into
 * the passage. The lid beside a portal is often a couple of metres above the tunnel floor;
 * stepping off the deck onto it drops the car through the air. Ease the deck's end slope into
 * the natural passage floor over MOUTH_BLEND metres inside the tube's width, with a short bank
 * at the sides. Only mouths a bridge actually lands on are touched: not one closed off above a
 * lower road there (Road.closed).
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
      if (br.closed?.[end === 0 ? 0 : 1]) continue;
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
/** The cut fades out over at least this distance from a bridge landing: the landing height is pinned… */
const UNDERPASS_LANDING = 4;
/** …and over further where it is deeper, climbing out to the landing no steeper than this (m per m). */
const UNDERPASS_LANDING_GRADE = 0.08;
/** Only freeways and their ramps are cut: a city street under a low bridge stays as the DEM has it. */
const UNDERPASS_CLASS = /^(motorway|trunk)(_link)?$/;
/** A freeway under a deck's landing rides up onto the deck over this much road (m) each side. */
const RIDE_BLEND = 40;
/** …and stops this far under the deck's top, so the two surfaces do not fight. */
const RIDE_SINK = 0.02;
/**
 * Onto a ramp merging where a dug freeway runs on through, the freeway climbs out of its cut no
 * steeper than this (m per m), over at most RIDE_REACH (m): east of 12th Ave S, I-90 eastbound
 * climbed 6 m in 26 m onto the ramp from I-5 and left the ground at the top.
 */
const RIDE_GRADE = 0.08;
const RIDE_REACH = 100;

/**
 * Ground freeway runs (UNDERPASS_CLASS) joined end to end where no third such run meets them: one
 * carriageway drawn as several OSM ways. Maps each run to its carriageway's id.
 */
function carriageways(roads: Road[]): Map<Road, number> {
  const runs = roads.filter((r) => !r.bridge && r.pts.length >= 2 && UNDERPASS_CLASS.test(r.way.tags.highway ?? ''));
  const parent = runs.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const at = new Map<string, number[]>();
  runs.forEach((r, i) => {
    for (const [x, z] of [r.pts[0], r.pts[r.pts.length - 1]]) {
      const list = at.get(endKey(x, z));
      if (list) list.push(i);
      else at.set(endKey(x, z), [i]);
    }
  });
  for (const list of at.values()) if (list.length === 2) parent[find(list[0])] = find(list[1]);
  return new Map(runs.map((r, i) => [r, find(i)]));
}

// ---------- median walls ----------
/**
 * Where a merge climb (openUnderpasses) stands its carriageway more than this (m) over a rival
 * carriageway's lanes, the two are split by a median wall on the line between them: a retaining
 * face down to the low side with a concrete barrier on top, the high side driving on a slab beside it.
 */
const MEDIAN_STEP = 0.5;
/** …and it carries on, retaining the step, until the step is down to this (m). */
const MEDIAN_FADED = 0.05;
/** A median wall's end flares away from the traffic that meets it: this many metres along per metre across. */
const MEDIAN_FLARE = 12;
/** The high side's slab beside a median wall has a vertex at least this often (m) across. */
const MEDIAN_SLAB_STEP = 1.25;
/** The low ground at a retaining face is read this far (m) out from it, and the face goes this deep under it. */
const MEDIAN_FOOT_OUT = 0.6;
const MEDIAN_FOOT_DEPTH = 1;
/** The barrier on top is the freeways' jersey: half its foot's width and its height (m). */
const MEDIAN_HALF = JERSEY_PROFILE[0][1];
const MEDIAN_TOP = JERSEY_PROFILE[JERSEY_PROFILE.length - 1][0];
/** A flared end turns down into the ground over this length (m). */
const MEDIAN_TURNDOWN = 10;
/** The barrier beside a deck's lanes keeps its face at least this far (m) off them: past the lane audit's reach. */
const MEDIAN_LANE_CLEAR = 0.7;
/** …cantilevered out over the retaining face, its centre at most this far (m) past the line. */
const MEDIAN_CANTILEVER = 1;

/** One station of a median wall. */
export interface MedianStation {
  /** A point of the line between the two carriageways, and the unit normal from it toward the low one. */
  x: number;
  z: number;
  mx: number;
  mz: number;
  /** The barrier's centre stands this far (m) along the normal: its low-side face on the line, out over the face, or out on a flare. */
  shift: number;
  /** The ground under the barrier: the high carriageway's surface where the two step. */
  base: number;
  /**
   * Where the two step: the low ground the retaining face goes down into, the face's offset (m)
   * along the normal (0, on the line, unless the barrier is cantilevered past it: the slab reaches
   * out under the barrier's far face), and the high carriageway's surface on the slab it drives on
   * beside the wall, evenly spaced from the line across `width` (m) into the high side.
   */
  step: { foot: number; out: number; width: number; slab: number[] } | null;
}

export interface MedianWall {
  stations: MedianStation[];
}

/** A median wall's line before the terrain under it is final (planMedians). */
interface MedianPlan {
  /** The climbing road, which carries the wall, and the two carriageways' ids. */
  road: Road;
  lane: number;
  rival: number;
  stations: { x: number; z: number; mx: number; mz: number; delta: number; step: boolean; width: number }[];
}

const outerOf = (r: Road) => r.width / 2 + r.sidewalk + flatPad(r);

/** The nearest point of any of `runs`' centrelines to (x, z): distance, run, point and the run's direction there. */
function nearestRun(runs: readonly Road[], x: number, z: number) {
  let best = { d: Infinity, run: runs[0], qx: x, qz: z, tx: 0, tz: 0 };
  for (const run of runs) {
    for (let i = 1; i < run.pts.length; i++) {
      const [ax, az] = run.pts[i - 1];
      const vx = run.pts[i][0] - ax;
      const vz = run.pts[i][1] - az;
      const len2 = vx * vx + vz * vz || 1;
      const t = THREE.MathUtils.clamp(((x - ax) * vx + (z - az) * vz) / len2, 0, 1);
      const qx = ax + vx * t;
      const qz = az + vz * t;
      const d = Math.hypot(x - qx, z - qz);
      if (d >= best.d) continue;
      const len = Math.sqrt(len2);
      best = { d, run, qx, qz, tx: vx / len, tz: vz / len };
    }
  }
  return best;
}

/**
 * `road`'s centreline carried on through the runs of its carriageway (`own`) joined at its ends, up
 * to `reach` m past each end, with the run each point lies on: a climb's sweep runs past its road's ends.
 */
function carriagewayLine(road: Road, own: readonly Road[], reach: number): { x: number; z: number; run: Road }[] {
  const line = road.pts.map(([x, z]) => ({ x, z, run: road }));
  const seen = new Set([road]);
  for (const forward of [true, false]) {
    let at = forward ? line[line.length - 1] : line[0];
    let length = 0;
    while (length < reach) {
      const key = endKey(at.x, at.z);
      const next = own.find((r) => !seen.has(r) && (endKey(...r.pts[0]) === key || endKey(...r.pts[r.pts.length - 1]) === key));
      if (!next) break;
      seen.add(next);
      const pts = endKey(...next.pts[0]) === key ? next.pts.slice(1) : [...next.pts].reverse().slice(1);
      for (const [x, z] of pts) {
        length += Math.hypot(x - at.x, z - at.z);
        at = { x, z, run: next };
        if (forward) line.push(at);
        else line.unshift(at);
        if (length >= reach) break;
      }
    }
  }
  return line;
}

/** How far across (m) a terrain triangle can reach along the unit direction (mx, mz). */
const cellReach = (mx: number, mz: number) => CELL * (Math.abs(mx) + Math.abs(mz)) + 0.1;

/**
 * The median walls a merge climb needs (see MEDIAN_STEP). Each runs on the line between the climbing
 * carriageway and a rival one (equally far from both centrelines) wherever both cover it and the
 * climb would stand more than MEDIAN_STEP over it, plus a station each end. An end the traffic of
 * one oneway carriageway meets flares away from it, 1:MEDIAN_FLARE, until its near foot is at that
 * carriageway's ribbon edge, so a car on its lanes glances off the flare's face, never its end, and
 * the flare stops short of the other carriageway's lanes it overlaps. Returns the walls' lines and
 * the cells the climb must leave at the low side's level:
 * every cell a terrain triangle reaching the low side of the line takes its height from, so the
 * retaining face stands on clean low ground and the slab covers the high side's slope.
 */
function planMedians(
  climbs: readonly { road: Road; would: ReadonlyMap<number, number> }[],
  lanes: ReadonlyMap<Road, number>,
  rivalsOf: (road: Road) => Road[],
  rival: (road: Road, k: number) => boolean,
): { plans: MedianPlan[]; margin: Set<number> } {
  const plans: MedianPlan[] = [];
  const margin = new Set<number>();
  const byLane = new Map<number, Road[]>();
  for (const [r, id] of lanes) {
    const list = byLane.get(id);
    if (list) list.push(r);
    else byLane.set(id, [r]);
  }
  for (const { road, would } of climbs) {
    const lane = lanes.get(road)!;
    const own = byLane.get(lane)!;
    const line = carriagewayLine(road, own, RIDE_REACH);
    /** The climb's lift at a point, bilinear over its cells. */
    const risen = (x: number, z: number) => {
      const fx = (x - X0) / CELL;
      const fz = (z - Z0) / CELL;
      const c = Math.floor(fx);
      const r = Math.floor(fz);
      const tx = fx - c;
      const tz = fz - r;
      const v = (dc: number, dr: number) => would.get((r + dr) * COLS + c + dc) ?? 0;
      return (v(0, 0) * (1 - tx) + v(1, 0) * tx) * (1 - tz) + (v(0, 1) * (1 - tx) + v(1, 1) * tx) * tz;
    };
    for (const other of new Set(rivalsOf(road).map((r) => lanes.get(r)!))) {
      const theirs = byLane.get(other)!;
      const at = line.map((p, i) => {
        const a = line[Math.max(0, i - 1)];
        const b = line[Math.min(line.length - 1, i + 1)];
        const len = Math.hypot(b.x - a.x, b.z - a.z) || 1;
        const nx = -(b.z - a.z) / len;
        const nz = (b.x - a.x) / len;
        const q = nearestRun(theirs, p.x, p.z);
        if (q.d > outerOf(p.run) + outerOf(q.run)) return null;
        const side = Math.sign(nx * (q.qx - p.x) + nz * (q.qz - p.z)) || 1;
        const mx = nx * side;
        const mz = nz * side;
        const gap = (o: number) => nearestRun(own, p.x + mx * o, p.z + mz * o).d - nearestRun(theirs, p.x + mx * o, p.z + mz * o).d;
        let lo = 0;
        let hi = 2 * q.d;
        if (gap(hi) < 0) return null;
        for (let k = 0; k < 24; k++) {
          const mid = (lo + hi) / 2;
          if (gap(mid) < 0) lo = mid;
          else hi = mid;
        }
        const o = (lo + hi) / 2;
        const x = p.x + mx * o;
        const z = p.z + mz * o;
        const them = nearestRun(theirs, x, z);
        if (o > outerOf(p.run) || them.d > outerOf(them.run)) return null;
        return { x, z, mx, mz, o, run: p.run, them, rise: risen(x, z) };
      });
      for (let i0 = 0; i0 < at.length; i0++) {
        if (!at[i0] || at[i0]!.rise <= MEDIAN_STEP) continue;
        // The step runs on, retained, until it has faded to nothing: a cap across the high side's
        // lanes where it starts would be a kerb as high as the step.
        let s0 = i0;
        while (s0 > 0 && at[s0 - 1] && at[s0 - 1]!.rise > MEDIAN_FADED) s0--;
        let i1 = i0;
        while (i1 + 1 < at.length && at[i1 + 1] && at[i1 + 1]!.rise > MEDIAN_FADED) i1++;
        const zone = at.slice(s0, i1 + 1) as NonNullable<(typeof at)[number]>[];
        const first = at[s0 - 1] ? s0 - 1 : s0;
        const last = at[i1 + 1] ? i1 + 1 : i1;
        i0 = i1;
        if (zone.length < 2) continue;
        const stations: MedianPlan['stations'] = [];
        for (let i = first; i <= last; i++) {
          const a = at[i]!;
          // The slab spans every high-side triangle that reaches below the high surface, and no
          // further than the high carriageway's far edge.
          const width = Math.min(2 * cellReach(a.mx, a.mz) + 0.2, a.o + a.run.width / 2);
          stations.push({ x: a.x, z: a.z, mx: a.mx, mz: a.mz, delta: 0, step: true, width });
        }
        // Which way each carriageway's traffic meets the wall: the climbing one along its stations.
        const mid = zone[zone.length >> 1];
        const [tx, tz] = [zone[zone.length - 1].x - zone[0].x, zone[zone.length - 1].z - zone[0].z];
        const opposed = mid.them.tx * tx + mid.them.tz * tz < 0;
        const meets = (start: boolean) => [
          ...(!road.oneway || start ? ['own' as const] : []),
          ...(!mid.them.run.oneway || opposed !== start ? ['theirs' as const] : []),
        ];
        const flare = (from: number, dir: -1 | 1) => {
          const who = meets(dir < 0);
          if (who.length !== 1 || (who[0] === 'own' ? !road.oneway : !mid.them.run.oneway)) return [];
          const out: MedianPlan['stations'] = [];
          let u = 0;
          for (let i = from + dir; at[i] && at[i - dir]; i += dir) {
            const a = at[i]!;
            u += Math.hypot(a.x - at[i - dir]!.x, a.z - at[i - dir]!.z);
            // How far the barrier's near face must move off the line to clear the meeting carriageway.
            const need = who[0] === 'own' ? a.run.width / 2 + 2 * MEDIAN_HALF - a.o : a.them.run.width / 2 - a.them.d;
            if (need <= 0) break;
            const delta = Math.min(need, u / MEDIAN_FLARE);
            out.push({ x: a.x, z: a.z, mx: a.mx, mz: a.mz, delta: who[0] === 'own' ? delta : -delta, step: false, width: 0 });
            if (delta >= need) break;
          }
          return out;
        };
        plans.push({ road, lane, rival: other, stations: [...flare(first, -1).reverse(), ...stations, ...flare(last, 1)] });
        // The cells the climb leaves to the low side: on the low side of the line, or near enough
        // that a triangle from them reaches it.
        for (const k of would.keys()) {
          if (rival(road, k)) continue;
          const x = X0 + (k % COLS) * CELL;
          const z = Z0 + Math.floor(k / COLS) * CELL;
          for (let j = 1; j < zone.length; j++) {
            const a = zone[j - 1];
            const b = zone[j];
            const vx = b.x - a.x;
            const vz = b.z - a.z;
            const t = ((x - a.x) * vx + (z - a.z) * vz) / (vx * vx + vz * vz || 1);
            if (t < -0.05 || t > 1.05) continue;
            const mx = a.mx + (b.mx - a.mx) * t;
            const mz = a.mz + (b.mz - a.mz) * t;
            const ml = Math.hypot(mx, mz) || 1;
            const s = ((x - a.x - vx * t) * mx + (z - a.z - vz * t) * mz) / ml;
            if (s > -cellReach(mx / ml, mz / ml) && s < 4 * CELL) {
              margin.add(k);
              break;
            }
          }
        }
      }
    }
  }
  return { plans, margin };
}

/** sampleGrid over `grid` with some cells' heights replaced by `over`. */
function sampleOver(grid: Float32Array, over: ReadonlyMap<number, number>, x: number, z: number): number {
  const fx = THREE.MathUtils.clamp((x - X0) / CELL, 0, COLS - 1.001);
  const fz = THREE.MathUtils.clamp((z - Z0) / CELL, 0, ROWS - 1.001);
  const c = Math.floor(fx);
  const r = Math.floor(fz);
  const tx = fx - c;
  const tz = fz - r;
  const i = r * COLS + c;
  const h = (k: number) => over.get(k) ?? grid[k];
  return (h(i) * (1 - tx) + h(i + 1) * tx) * (1 - tz) + (h(i + COLS) * (1 - tx) + h(i + COLS + 1) * tx) * tz;
}

/**
 * The planned median walls stood on the final terrain (`high`: per carriageway with a wall, its
 * surface where the climb left cells to the rival or the wall), each carried by its climbing road,
 * and every road abreast of one given its `edge` there. Beside a deck lying on the high side
 * (`decks`: every deck's ribbon) the barrier moves out over the retaining face until it stands
 * MEDIAN_LANE_CLEAR off the deck's lanes (the lane audit's box), cantilevered out to at most
 * MEDIAN_CANTILEVER past the line: ramp 4910875's lanes come within 1.8 m of the line as it merges
 * into I-90 eastbound.
 */
function raiseMedians(plans: readonly MedianPlan[], lanes: ReadonlyMap<Road, number>, high: ReadonlyMap<number, ReadonlyMap<number, number>>, terrain: Float32Array, decks: BarrierRoadIndex) {
  const lines: string[] = [];
  let stepped = 0;
  let flared = 0;
  for (const plan of plans) {
    const over = high.get(plan.lane)!;
    // A flared end is turned down into the ground over its last MEDIAN_TURNDOWN: a car the flare
    // has pushed aside slides off its end instead of catching an end cap.
    const along = cumulativeLengths(plan.stations.map((s): [number, number] => [s.x, s.z]));
    const total = along[along.length - 1];
    const sunk = (i: number) => {
      const from = [plan.stations[0].step ? Infinity : along[i], plan.stations[plan.stations.length - 1].step ? Infinity : total - along[i]];
      return MEDIAN_TOP * Math.max(0, 1 - Math.min(...from) / MEDIAN_TURNDOWN);
    };
    const needs = plan.stations.map((s) => {
      const shift = s.delta - MEDIAN_HALF;
      if (!s.step) return shift;
      const level = sampleOver(terrain, over, s.x, s.z);
      const crowded = (o: number) => decks.near(s.x + s.mx * o, s.z + s.mz * o, -1, 12)
        .some((d) => d.h < level + UNDERPASS_HEADROOM && d.distance - MEDIAN_HALF < d.half - 1.4 + MEDIAN_LANE_CLEAR);
      // Where no such move clears them, the deck's lanes cross the line and the barrier opens (layMedians).
      for (let o = shift; o <= MEDIAN_CANTILEVER; o += 0.05) if (!crowded(o)) return o;
      return shift;
    });
    // Moved out, the barrier eases there and back at the flare's rate: a jog is a face across traffic.
    const shifts = needs.map((_, i) => Math.max(...needs.map((v, j) => v - Math.abs(along[i] - along[j]) / MEDIAN_FLARE)));
    const stations = plan.stations.map((s, i): MedianStation => {
      const shift = shifts[i];
      const cx = s.x + s.mx * shift;
      const cz = s.z + s.mz * shift;
      if (!s.step) return { x: s.x, z: s.z, mx: s.mx, mz: s.mz, shift, base: sampleGrid(terrain, cx, cz) - sunk(i), step: null };
      const n = Math.max(1, Math.ceil(s.width / MEDIAN_SLAB_STEP));
      const slab = Array.from({ length: n + 1 }, (_, k) => sampleOver(terrain, over, s.x - (s.mx * s.width * k) / n, s.z - (s.mz * s.width * k) / n) + 0.01);
      const out = Math.max(0, shift + MEDIAN_HALF);
      const foot = sampleGrid(terrain, s.x + s.mx * (out + MEDIAN_FOOT_OUT), s.z + s.mz * (out + MEDIAN_FOOT_OUT)) - MEDIAN_FOOT_DEPTH;
      return { x: s.x, z: s.z, mx: s.mx, mz: s.mz, shift, base: sampleOver(terrain, over, cx, cz) + 0.01, step: { foot, out, width: s.width, slab } };
    });
    (plan.road.median ??= []).push({ stations });
    let worst = 0;
    for (let i = 1; i < stations.length; i++) {
      const length = Math.hypot(stations[i].x - stations[i - 1].x, stations[i].z - stations[i - 1].z);
      if (stations[i].step && stations[i - 1].step) stepped += length;
      else flared += length;
      const st = stations[i].step;
      if (st) worst = Math.max(worst, st.slab[0] - st.foot - MEDIAN_FOOT_DEPTH);
    }
    const mid = stations[stations.length >> 1];
    const rival = nearestRun([...lanes].filter(([, id]) => id === plan.rival).map(([r]) => r), mid.x, mid.z).run;
    lines.push(`${plan.road.way.id} | ${rival.way.id} @ ${Math.round(mid.x)},${Math.round(mid.z)}, ${Math.round(stations[0].x)},${Math.round(stations[0].z)} to ${Math.round(stations[stations.length - 1].x)},${Math.round(stations[stations.length - 1].z)}, step ≤ ${worst.toFixed(1)} m`);

    // Every road of the two carriageways abreast of the wall stops at its barrier: a station's edge on
    // that side is the distance to the barrier's centre, as a barrier stands just past a road's edge.
    for (const road of [...lanes].filter(([, id]) => id === plan.lane || id === plan.rival).map(([r]) => r)) {
      const half = road.width / 2;
      road.pts.forEach(([px, pz], i) => {
        const [ax, az] = road.pts[Math.max(0, i - 1)];
        const [bx, bz] = road.pts[Math.min(road.pts.length - 1, i + 1)];
        const len = Math.hypot(bx - ax, bz - az) || 1;
        const nx = -(bz - az) / len;
        const nz = (bx - ax) / len;
        for (let j = 1; j < stations.length; j++) {
          const a = stations[j - 1];
          const b = stations[j];
          const ax2 = a.x + a.mx * a.shift;
          const az2 = a.z + a.mz * a.shift;
          const vx = b.x + b.mx * b.shift - ax2;
          const vz = b.z + b.mz * b.shift - az2;
          const t = ((px - ax2) * vx + (pz - az2) * vz) / (vx * vx + vz * vz || 1);
          if (t < 0 || t > 1) continue;
          const wx = ax2 + vx * t - px;
          const wz = az2 + vz * t - pz;
          const d = Math.hypot(wx, wz);
          const across = nx * wx + nz * wz;
          if (d - 0.05 >= half || Math.abs(across) < 0.9 * d) continue;
          const edge = (road.edge ??= [road.pts.map(() => half), road.pts.map(() => half)]);
          const k = across > 0 ? 0 : 1;
          edge[k][i] = Math.min(edge[k][i], d - 0.05);
        }
      });
    }
  }
  if (plans.length) console.log(`median walls: ${plans.length} between carriageways a merge climb splits, ${stepped.toFixed(0)} m stepped, ${flared.toFixed(0)} m flared — ${lines.join('; ')}`);
}

/** One deck segment, enough to ask what stands over a point of roadway. */
interface DeckRibbon {
  x1: number;
  z1: number;
  x2: number;
  z2: number;
  h1: number;
  h2: number;
  half: number;
  /** Within UNDERPASS_END of its deck's end: a landing, too low to cut a freeway under. */
  landing: boolean;
  /** The node (endKey) of each deck end it is that near. */
  lands: string[];
  /** The nodes (endKey) of both ends of its deck run. */
  ends: string[];
}

/**
 * A deck that cannot clear the freeway under it — the freeway is too close to the deck's low
 * end for the bridge's grade cap — would put its fascia through a car. Rather than steepen the
 * bridge, the freeway is cut down under it, as a freeway in a trench. The cut eases back to the
 * road's own grade over UNDERPASS_BLEND each way, and the ground is lowered with it, so the
 * surface the car drives on is the one its markings are drawn from.
 *
 * A deck's landing cannot be cleared that way: Denny Way lands on Capitol Hill 4 m past the
 * I-5 on-ramp it crosses, and stood 0.6–1.2 m over the ramp's lanes, a kerb up onto the deck
 * and a drop off it. Where a landing covers a freeway's carriageway that little above it, the
 * freeway rides up onto the deck instead: its ground is lifted to the deck's top, easing back
 * to its own grade over RIDE_BLEND each way.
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
    const ends = [r.pts[0], r.pts[r.pts.length - 1]].map(([x, z]) => endKey(x, z));
    for (let i = 1; i < r.pts.length; i++) {
      const lands = [lengths[i - 1] < UNDERPASS_END ? ends[0] : '', along - lengths[i] < UNDERPASS_END ? ends[1] : ''].filter((key) => key !== '');
      decks.push({
        x1: r.pts[i - 1][0],
        z1: r.pts[i - 1][1],
        x2: r.pts[i][0],
        z2: r.pts[i][1],
        h1: r.heights[i - 1],
        h2: r.heights[i],
        half: r.width / 2,
        landing: lands.length > 0,
        lands,
        ends,
      });
    }
  }
  if (!decks.length) return;

  // A deck end that lands on a ground street is pinned to the ground there: the cut has to fade
  // out before it, or the street steps down off its own bridge onto the lowered freeway. A deep
  // cut fades out over more road, as a grade and not a step: where I-90 westbound goes onto its
  // bridge to 4th Ave S, a 4 m fade left a 2 m step. A ramp landing where a dug freeway runs on
  // through on the ground (a merge or a diverge) is not pinned: it goes down with the cut
  // (landOnStreets lowers its end), as the pin would stand the freeway's lanes on a spike of
  // uncut ground — 5 m high where I-90's eastbound ramp merges west of 12th Ave S.
  const bridgeEnds = new Set<string>();
  for (const r of roads) if (r.bridge) for (const p of [r.pts[0], r.pts[r.pts.length - 1]]) bridgeEnds.add(endKey(p[0], p[1]));
  const LANDING_CELL = 48;
  const landingCells = new Map<string, { x: number; z: number; key: string }[]>();
  for (const r of roads) {
    if (r.bridge) continue;
    for (const p of [r.pts[0], r.pts[r.pts.length - 1]]) {
      if (!bridgeEnds.has(endKey(p[0], p[1]))) continue;
      const key = `${Math.floor(p[0] / LANDING_CELL)},${Math.floor(p[1] / LANDING_CELL)}`;
      const landing = { x: p[0], z: p[1], key: endKey(p[0], p[1]) };
      const list = landingCells.get(key);
      if (list) list.push(landing);
      else landingCells.set(key, [landing]);
    }
  }
  /**
   * The share of a cut `depth` deep kept this near a pinned bridge landing (one not in
   * `released`): 0 at the landing, 1 beyond UNDERPASS_LANDING — or, for a landing at one of the
   * dug freeway's `own` ends, its bridge going on from there, beyond the UNDERPASS_LANDING_GRADE
   * climb-out (a smoothstep over L is steepest at 1.5/L) if that is longer.
   */
  const landingFade = (x: number, z: number, depth: number, released: ReadonlySet<string>, own: ReadonlySet<string>) => {
    const climb = THREE.MathUtils.clamp((1.5 * depth) / UNDERPASS_LANDING_GRADE, UNDERPASS_LANDING, LANDING_CELL);
    let share = 1;
    const c = Math.floor(x / LANDING_CELL);
    const r = Math.floor(z / LANDING_CELL);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const l of landingCells.get(`${c + dx},${r + dz}`) ?? []) {
          if (released.has(l.key)) continue;
          share = Math.min(share, smoothstep(0, own.has(l.key) ? climb : UNDERPASS_LANDING, Math.hypot(x - l.x, z - l.z)));
        }
      }
    }
    return share;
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
  /** Lowest deck top over the point and its ribbon (id -1: no deck covers it); landings only when asked. */
  const lowest = (x: number, z: number, margin: number, landings = false) => {
    let low = Infinity;
    let at = -1;
    const c = Math.floor(x / DECK_CELL);
    const r = Math.floor(z / DECK_CELL);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const id of hash.get(`${c + dx},${r + dz}`) ?? []) {
          const d = decks[id];
          if (d.landing && !landings) continue;
          const vx = d.x2 - d.x1;
          const vz = d.z2 - d.z1;
          const len2 = vx * vx + vz * vz || 1;
          const t = ((x - d.x1) * vx + (z - d.z1) * vz) / len2;
          // A ribbon, not a capsule: a point past the segment's end belongs to the next one.
          if (t < 0 || t > 1) continue;
          if (Math.hypot(x - (d.x1 + vx * t), z - (d.z1 + vz * t)) - d.half > margin) continue;
          const h = d.h1 + (d.h2 - d.h1) * t;
          if (h < low) {
            low = h;
            at = id;
          }
        }
      }
    }
    return { h: low, id: at };
  };

  /**
   * Every unlocked terrain cell near a ground road's ribbon, carried `carry` m past each run end
   * along its tangent (the next OSM run of the same freeway is a separate road here, and a dip
   * must not stop at the split): `visit` gets the distance along the road and a weight that is
   * 1 across the flat surface and eases to 0 over the shoulder.
   */
  const sweep = (road: Road, s: Float64Array, carry: number, visit: (k: number, x: number, z: number, along: number, side: number) => void) => {
    const n = road.pts.length;
    const outer = road.width / 2 + road.sidewalk + flatPad(road);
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
          visit(k, x, z, s0 + (s1 - s0) * t, d <= outer ? 1 : 1 - smoothstep(0, SHOULDER, d - outer));
        }
      }
    };
    for (let i = 1; i < n; i++) lay(road.pts[i - 1][0], road.pts[i - 1][1], road.pts[i][0], road.pts[i][1], s[i - 1], s[i]);
    for (const end of [0, n - 1] as const) {
      const [ex, ez] = road.pts[end];
      const [ix, iz] = road.pts[end === 0 ? 1 : n - 2];
      const len = Math.hypot(ex - ix, ez - iz) || 1;
      const ux = (ex - ix) / len;
      const uz = (ez - iz) / len;
      const outward = end === 0 ? -1 : 1;
      lay(ex, ez, ex + ux * carry, ez + uz * carry, s[end], s[end] + outward * carry);
    }
  };

  // Two carriageways OSM draws over each other's lanes (I-90's eastbound and westbound mainlines
  // west of 12th Ave S run 4.5 m apart with 9.6 m and 12.9 m ribbons) share terrain cells, and a
  // lift one of them needs takes the other with it: eastbound's long climb onto the ramp from I-5
  // raised westbound 4.5 m and launched it down the far side. Each cell such a pair shares belongs
  // to the one whose centreline is nearer, and a merge climb reaches only its own road's cells.
  // Cuts and the short rides onto landings are still shared (the deepest cut, the highest lift
  // wins): a deck over one of them stands over the other's lanes too. Runs of one carriageway,
  // and a ramp and the road it leaves or joins, are not rivals, so a split or a gore cannot step.
  const lanes = carriageways(roads);
  const runs = [...lanes.keys()];
  const runOf = new Map(runs.map((r, i) => [r, i]));
  const owner = new Int32Array(terrain.length).fill(-1);
  const ownerD = new Float32Array(terrain.length).fill(Infinity);
  /** Whether the owner's own roadway covers the cell (not just its pad). */
  const ownerIn = new Uint8Array(terrain.length);
  const cover = (road: Road, visit: (k: number, d: number) => void) => {
    const outer = road.width / 2 + road.sidewalk + flatPad(road);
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
        for (let c = c0; c <= c1; c++) {
          const x = X0 + c * CELL;
          const z = Z0 + r * CELL;
          const t = THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / len2, 0, 1);
          const d = Math.hypot(x - (ax + dx * t), z - (az + dz * t));
          if (d <= outer) visit(r * COLS + c, d);
        }
      }
    }
  };
  runs.forEach((road, i) => {
    cover(road, (k, d) => {
      if (d >= ownerD[k]) return;
      owner[k] = i;
      ownerD[k] = d;
      ownerIn[k] = d <= road.width / 2 ? 1 : 0;
    });
  });
  const vertices = runs.map((r) => new Set(r.pts.map(([x, z]) => endKey(x, z))));
  const touch = (a: number, b: number) => [runs[a].pts[0], runs[a].pts[runs[a].pts.length - 1]].some(([x, z]) => vertices[b].has(endKey(x, z)));
  const rivals = new Set<number>();
  runs.forEach((road, a) => {
    cover(road, (k, d) => {
      const b = owner[k];
      if (b < 0 || b === a || !ownerIn[k] || d > road.width / 2 || lanes.get(road) === lanes.get(runs[b]) || touch(a, b) || touch(b, a)) return;
      rivals.add(a * runs.length + b);
      rivals.add(b * runs.length + a);
    });
  });
  /** A cell of another carriageway drawn over this road's lanes, which this road must leave alone. */
  const rival = (road: Road, k: number) => owner[k] >= 0 && rivals.has(runOf.get(road)! * runs.length + owner[k]);

  // Every required cut (and lift) becomes a smooth field in world space, so a run boundary in
  // the middle of an underpass cannot leave a step: both sides of the split are cut alike, and
  // the depth eases to zero over UNDERPASS_BLEND.
  const cuts = new Float32Array(terrain.length);
  /** Stations of each freeway whose carriageway a deck's landing covers, with that deck's top at five points across. */
  const landed: { road: Road; s: Float64Array; stations: { i: number; tops: { id: number; h: number }[] }[] }[] = [];
  /** Each freeway to dig, with the depth it needs at its stations. */
  const dug: { road: Road; s: Float64Array; need: Float64Array }[] = [];
  /** Every node of each ref'd road (I 90: both carriageways), and of each carriageway, for which one a deck joins. */
  const siblings = new Map<string, Set<string>>();
  for (const r of roads) {
    const ref = r.way.tags.ref;
    if (!ref) continue;
    let set = siblings.get(ref);
    if (!set) siblings.set(ref, (set = new Set()));
    for (const [x, z] of r.pts) set.add(endKey(x, z));
  }
  const lineOf = carriageways(roads);
  const lineNodes = new Map<number, Set<string>>();
  for (const [r, id] of lineOf) {
    let set = lineNodes.get(id);
    if (!set) lineNodes.set(id, (set = new Set()));
    for (const [x, z] of r.pts) set.add(endKey(x, z));
  }
  for (const road of roads) {
    if (road.bridge || !UNDERPASS_CLASS.test(road.way.tags.highway) || road.pts.length < 3) continue;
    const n = road.pts.length;
    // Coverage is sampled across the carriageway: a ramp's shoulders running out from under a
    // deck that spans its lanes (SR 520 westbound under Delmar Dr E) must not make it a junction.
    const carriage = roadWidth(road.way.tags, false);
    const s = cumulativeLengths(road.pts);
    const need = new Float64Array(n);
    let any = false;
    const stations: { i: number; tops: { id: number; h: number }[] }[] = [];
    // A deck that ends on this carriageway joins it (a merge, a junction). One that ends on the other
    // carriageway of the same road only crosses this one (a ramp flying over to it).
    const own = lineNodes.get(lineOf.get(road)!)!;
    const sibling = siblings.get(road.way.tags.ref ?? '');
    for (let i = 1; i < n - 1; i++) {
      const [x, z] = road.pts[i];
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i + 1];
      const len = Math.hypot(bx - ax, bz - az) || 1;
      const nx = -(bz - az) / len;
      const nz = (bx - ax) / len;
      // A deck crossing over part of the carriageway without joining it (a ramp flying over to the
      // other carriageway) still keeps its headroom over the lanes it covers.
      let crossing = Infinity;
      for (let k = 0; k <= 4; k++) {
        const o = -carriage / 2 + (k * carriage) / 4;
        const hit = lowest(x + nx * o, z + nz * o, 0.8);
        if (hit.id < 0 || !sibling || decks[hit.id].ends.some((key) => own.has(key)) || !decks[hit.id].ends.some((key) => sibling.has(key)) || hit.h - road.heights[i] < 0.5) continue;
        crossing = Math.min(crossing, hit.h);
      }
      if (Number.isFinite(crossing)) {
        const depth = road.heights[i] + UNDERPASS_HEADROOM - crossing;
        if (depth > 0.05) {
          need[i] = depth;
          any = true;
          continue;
        }
      }
      const under = lowest(x, z, 0.5).h;
      if (Number.isFinite(under)) {
        // Only a deck really over the roadway, and meaningfully above it, is an underpass.
        if (under - road.heights[i] < 0.5) continue;
        // The binding point is the deck's lowest corner over the carriageway, not its centre line.
        let low = Infinity;
        let covered = 0;
        for (let k = 0; k <= 4; k++) {
          const o = -carriage / 2 + (k * carriage) / 4;
          const h = lowest(x + nx * o, z + nz * o, 0.8).h;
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
        continue;
      }
      const tops: { id: number; h: number }[] = [];
      for (let k = 0; k <= 4; k++) {
        const o = -carriage / 2 + (k * carriage) / 4;
        const hit = lowest(x + nx * o, z + nz * o, 0.8, true);
        if (hit.id < 0) break;
        tops.push(hit);
      }
      if (tops.length === 5) stations.push({ i, tops });
    }
    if (any) dug.push({ road, s, need });
    if (stations.length) landed.push({ road, s, stations });
  }
  // Nodes where a dug freeway runs on through on the ground: two ground freeway runs end there.
  const freewayEnds = new Map<string, number>();
  for (const r of roads) {
    if (r.bridge || !UNDERPASS_CLASS.test(r.way.tags.highway)) continue;
    for (const [x, z] of [r.pts[0], r.pts[r.pts.length - 1]]) freewayEnds.set(endKey(x, z), (freewayEnds.get(endKey(x, z)) ?? 0) + 1);
  }
  const through = new Set(dug.flatMap(({ road }) => [road.pts[0], road.pts[road.pts.length - 1]].map(([x, z]) => endKey(x, z))).filter((key) => (freewayEnds.get(key) ?? 0) >= 2));
  for (const { road, s, need } of dug) {
    const depthAt = (d: number) => {
      let m = 0;
      for (let i = 0; i < need.length; i++) {
        if (need[i] === 0) continue;
        const v = need[i] * (1 - smoothstep(0, UNDERPASS_BLEND, Math.abs(d - s[i])));
        if (v > m) m = v;
      }
      return m;
    };
    const own = new Set([road.pts[0], road.pts[road.pts.length - 1]].map(([x, z]) => endKey(x, z)));
    sweep(road, s, UNDERPASS_BLEND, (k, x, z, along, side) => {
      const depth = depthAt(along);
      const v = depth * side * landingFade(x, z, depth, through, own);
      if (v > cuts[k]) cuts[k] = v;
    });
  }
  if (!cuts.some((v) => v > 0) && !landed.length) return;
  for (let k = 0; k < terrain.length; k++) terrain[k] -= cuts[k];
  // A landing a kerb's height over the carriageway is ridden. The test and the lift read the
  // ground as cut: a freeway dug under a deck nearby is no longer at the landing's level, and
  // I-5's trench under Denny Way reaches the ramp beside it, which a lift laid on the uncut
  // ground came out that much short of the deck.
  const lifts = new Float32Array(terrain.length);
  /** Each merge climb's lift at every cell it reaches, its rival's included: laid once the median walls are planned. */
  const climbs: { road: Road; would: Map<number, number> }[] = [];
  for (const { road, s, stations } of landed) {
    const ridden = new Set<number>();
    for (const { i, tops } of stations) {
      const h = sampleGrid(terrain, road.pts[i][0], road.pts[i][1]);
      if (tops.every((top) => top.h - h > 0.05 && top.h - h <= OVERLAP_OPEN_LEVEL)) for (const top of tops) ridden.add(top.id);
    }
    if (!ridden.size) continue;
    // A ramp merging into this freeway where it runs on through (its landing released from the
    // cut) lies over the freeway's lanes from well back: the freeway climbs out of its cut onto it
    // no steeper than RIDE_GRADE, as far back as RIDE_REACH, and only on its own cells (`rival`).
    const own = [road.pts[0], road.pts[road.pts.length - 1]].map(([x, z]) => endKey(x, z));
    const merging = [...ridden].some((id) => decks[id].lands.some((key) => through.has(key) && own.includes(key)));
    const would = merging ? new Map<number, number>() : null;
    sweep(road, s, merging ? RIDE_REACH : RIDE_BLEND, (k, x, z, _along, side) => {
      // The ridden deck nearest the cell: its top there, and how far the cell is off its edge.
      let off = Infinity;
      let top = 0;
      for (const id of ridden) {
        const d = decks[id];
        const vx = d.x2 - d.x1;
        const vz = d.z2 - d.z1;
        const t = THREE.MathUtils.clamp(((x - d.x1) * vx + (z - d.z1) * vz) / (vx * vx + vz * vz || 1), 0, 1);
        const edge = Math.max(0, Math.hypot(x - (d.x1 + vx * t), z - (d.z1 + vz * t)) - d.half);
        if (edge < off) {
          off = edge;
          top = d.h1 + (d.h2 - d.h1) * t;
        }
      }
      const lift = top - RIDE_SINK - terrain[k];
      // A smoothstep over L is steepest at 1.5/L.
      const blend = merging ? THREE.MathUtils.clamp((1.5 * lift) / RIDE_GRADE, RIDE_BLEND, RIDE_REACH) : RIDE_BLEND;
      if (off >= blend) return;
      const v = lift * (1 - smoothstep(0, blend, off)) * side;
      if (would) {
        if (v > (would.get(k) ?? 0)) would.set(k, v);
      } else if (v > lifts[k]) lifts[k] = v;
    });
    if (would) climbs.push({ road, would });
  }
  // A climb that stands its carriageway over a rival's lanes leaves the cells by the line between
  // them at the low side's level, and a median wall stands on the line (planMedians). The high
  // side's surface over those cells (`high`, per carriageway) is what its roads and slab are read from.
  const medians = planMedians(climbs, lanes, (road) => runs.filter((_, b) => rivals.has(runOf.get(road)! * runs.length + b)), rival);
  const high = new Map<number, Map<number, number>>();
  for (const { road, would } of climbs) {
    const lane = lanes.get(road)!;
    const surface = medians.plans.some((p) => p.road === road) ? (high.get(lane) ?? new Map<number, number>()) : null;
    if (surface) high.set(lane, surface);
    for (const [k, v] of would) {
      if (rival(road, k) || medians.margin.has(k)) {
        if (surface) surface.set(k, Math.max(surface.get(k) ?? -Infinity, terrain[k] + v));
      } else if (v > lifts[k]) lifts[k] = v;
    }
  }
  for (let k = 0; k < terrain.length; k++) terrain[k] += lifts[k];
  for (const surface of high.values()) for (const [k, h] of surface) surface.set(k, Math.max(h, terrain[k]));
  // The cut moved the ground the ground roads are sampled from: re-read every one of them, so
  // the paint and the collider agree with the surface the car drives on.
  for (const r of roads) {
    if (r.bridge) continue;
    const surface = high.get(lanes.get(r) ?? -1);
    r.heights = r.pts.map(([x, z]) => (surface ? sampleOver(terrain, surface, x, z) : sampleGrid(terrain, x, z)));
  }
  const deckIndex = new BarrierRoadIndex();
  roads.forEach((r, i) => {
    if (r.bridge) deckIndex.add(r, i);
  });
  raiseMedians(medians.plans, lanes, high, terrain, deckIndex);
}

/**
 * Bridge decks: a chain of OSM ways sharing interior nodes is one structure, so its ends are
 * solved together and its profile is one smooth curve between the streets/tunnel floors it
 * lands on. A deck rises over a street beneath it only as much as the clearance requires.
 * Ground standing up into a deck is cut down beneath it, easing to natural ground beside it, so
 * a park lid meets the deck edge instead of leaving a stair-stepped trench.
 */
/**
 * Two carriageways of one structure are one deck. OSM draws them as separate ways — often with
 * different layer tags — so each is solved as its own chain and they can part by metres at a
 * merge, leaving one deck's fascia through the other's lane. Where their ribbons overlap at
 * nearly one level, bring both to one grade, leaving the landing pins alone.
 */
function levelParallelDecks(decks: Road[], pins: Map<Road, Set<number>>) {
  const CELL = 12;
  const keyOf = (x: number, z: number) => `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
  const labelOf = (r: Road) => (r.way.tags['bridge:name'] ?? '').trim() || r.name.trim();
  const station = new Map<string, { d: number; i: number }[]>();
  const endKeys = decks.map((r) => new Set([endKey(...r.pts[0]), endKey(...r.pts[r.pts.length - 1])]));
  decks.forEach((road, d) => {
    if (road.heights.length !== road.pts.length) return;
    for (let i = 0; i < road.pts.length; i++) {
      const k = keyOf(road.pts[i][0], road.pts[i][1]);
      const list = station.get(k);
      if (list) list.push({ d, i });
      else station.set(k, [{ d, i }]);
    }
  });
  const links: { a: number; ai: number; b: number; bi: number }[] = [];
  decks.forEach((a, ai) => {
    const label = labelOf(a);
    if (!label || a.heights.length !== a.pts.length) return;
    for (let i = 0; i < a.pts.length; i++) {
      const [x, z] = a.pts[i];
      const c = Math.floor(x / CELL);
      const r = Math.floor(z / CELL);
      let best: { d: number; i: number } | null = null;
      let bestDist = Infinity;
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          for (const e of station.get(`${c + dx},${r + dz}`) ?? []) {
            if (e.d === ai) continue;
            const b = decks[e.d];
            if (b.heights.length !== b.pts.length || labelOf(b) !== label) continue;
            // The express deck is its own structure a full storey under the mainline.
            if (isShipCanalLower(a) !== isShipCanalLower(b)) continue;
            // Consecutive runs of one chain share a node and are already one profile.
            if ([...endKeys[ai]].some((k) => endKeys[e.d].has(k))) continue;
            const dist = Math.hypot(b.pts[e.i][0] - x, b.pts[e.i][1] - z);
            // A real overlap, not the corner of a carriageway 16 m across touching a neighbour.
            if (dist > a.width / 2 + b.width / 2 - 1 || dist >= bestDist) continue;
            if (Math.abs(a.heights[i] - b.heights[e.i]) > 3.5) continue;
            bestDist = dist;
            best = e;
          }
        }
      }
      if (best) links.push({ a: ai, ai: i, b: best.d, bi: best.i });
    }
  });
  if (!links.length) return;
  // Keep only links that run with a neighbour: one station touching the other deck is a spike in
  // the profile, not a merge. Each kept link needs a partner within two stations on both decks.
  const linked = new Set(links.map((l) => `${l.a}:${l.ai}`));
  const keep = links.filter((l) => {
    const a = [l.ai - 2, l.ai - 1, l.ai + 1, l.ai + 2].filter((i) => linked.has(`${l.a}:${i}`)).length;
    const b = [l.bi - 2, l.bi - 1, l.bi + 1, l.bi + 2].filter((i) => linked.has(`${l.b}:${i}`)).length;
    return a > 0 && b > 0;
  });
  if (!keep.length) return;
  links.length = 0;
  links.push(...keep);
  const pinned = (d: number, i: number) => pins.get(decks[d])?.has(i) ?? false;
  for (let iter = 0; iter < 40; iter++) {
    for (const l of links) {
      const ha = decks[l.a].heights[l.ai];
      const hb = decks[l.b].heights[l.bi];
      const mean = (ha + hb) / 2;
      if (!pinned(l.a, l.ai)) decks[l.a].heights[l.ai] = ha + (mean - ha) * 0.3;
      if (!pinned(l.b, l.bi)) decks[l.b].heights[l.bi] = hb + (mean - hb) * 0.3;
    }
  }
  // Ease the moved stretch into its neighbours, so the merge does not end in a step where the
  // two ribbons stop overlapping.
  const touched = new Map<number, Set<number>>();
  for (const l of links) {
    for (const [d, i] of [[l.a, l.ai], [l.b, l.bi]] as const) {
      let set = touched.get(d);
      if (!set) touched.set(d, (set = new Set()));
      set.add(i);
    }
  }
  for (const [d, set] of touched) {
    const road = decks[d];
    const n = road.pts.length;
    for (let pass = 0; pass < 3; pass++) {
      const moves = [...set].map((i) => {
        let sum = 0;
        let num = 0;
        for (let k = Math.max(1, i - 2); k <= Math.min(n - 2, i + 2); k++) {
          sum += road.heights[k];
          num++;
        }
        return [i, sum / Math.max(1, num)] as const;
      });
      for (const [i, v] of moves) if (!pinned(d, i)) road.heights[i] = road.heights[i] * 0.75 + v * 0.25;
    }
  }
}

/** A deck end this close (m) to another deck's centre-line vertex lands on its side. */
const LANDING_REACH = 1.5;
/** A deck end this near (m) a street's end lands on that street, at its height… */
const END_SNAP = 4;
/** …if the terrain under the deck end is within this far (m) of the street's height. */
const END_SNAP_LEVEL = 1.5;
/** A street ending within this far of a deck's edge, at the deck's own level, joins it. */
const JOIN_REACH = 2;
/** …and a street this far from the deck's level passes under it instead, or is not joined to it. */
const JOIN_LEVEL = 0.5;
/** A deck end with a street ending this near is landed on that street, not on a deck. */
const STREET_NEAR = 6;
/** A deck end more than this far from the deck it meets is a separate level, not a landing. */
const LANDING_LEVEL = 15;

/** What lands on a deck's side, rather than at its ends. */
interface DeckJoins {
  /** Streets ending at a deck's side at its level: the deck station and the street's end height. */
  streets: { host: Road; i: number; h: number; x: number; z: number; other: Road }[];
  /** Deck ends resting on another deck's side: the end's key and the host station. */
  decks: { key: string; host: Road; i: number; road: Road; atStart: boolean; x: number; z: number }[];
}

/**
 * Roads that meet a deck away from its ends. OSM splits a deck at the nodes where its own
 * on- and off-ramps leave, but a ramp that starts mid-deck, or a street that runs into the
 * deck's side, is mapped as an end at one of the deck's interior nodes. The solver sees ends
 * only, so left alone such a ramp took its own height (a water clearance over the bay, the
 * terrain far below) while the deck it leaves stood 11 m above.
 * `streetEnd` gives the height of a ground street's end; decks must already have heights.
 */
function deckJoins(roads: Road[], streetEnd: (road: Road, atStart: boolean) => number): DeckJoins {
  const CELL = 8;
  const bridges = roads.filter((r) => r.bridge && r.heights.length === r.pts.length);
  const grid = new Map<string, { road: Road; i: number }[]>();
  for (const road of bridges) {
    for (let i = 1; i < road.pts.length - 1; i++) {
      const k = `${Math.floor(road.pts[i][0] / CELL)},${Math.floor(road.pts[i][1] / CELL)}`;
      const list = grid.get(k);
      if (list) list.push({ road, i });
      else grid.set(k, [{ road, i }]);
    }
  }
  const nearby = (x: number, z: number, reach: number) => {
    const out: { road: Road; i: number; d: number }[] = [];
    for (let c = Math.floor((x - reach) / CELL); c <= Math.floor((x + reach) / CELL); c++) {
      for (let r = Math.floor((z - reach) / CELL); r <= Math.floor((z + reach) / CELL); r++) {
        for (const e of grid.get(`${c},${r}`) ?? []) {
          const d = Math.hypot(e.road.pts[e.i][0] - x, e.road.pts[e.i][1] - z);
          if (d <= reach) out.push({ ...e, d });
        }
      }
    }
    return out.sort((a, b) => a.d - b.d);
  };
  const out: DeckJoins = { streets: [], decks: [] };

  // Bridge ends no other bridge shares, that sit on another deck's centre line with no street
  // ending near them (a deck that lands on a street has already been pinned to it).
  const endCount = new Map<string, number>();
  for (const road of bridges) for (const atStart of [true, false]) endCount.set(deckKey(road, atStart), (endCount.get(deckKey(road, atStart)) ?? 0) + 1);
  const streetEnds: [number, number][] = [];
  for (const road of roads) {
    if (road.bridge) continue;
    streetEnds.push(road.pts[0], road.pts[road.pts.length - 1]);
  }
  for (const road of bridges) {
    for (const atStart of [true, false]) {
      const key = deckKey(road, atStart);
      if (endCount.get(key) !== 1) continue;
      const [x, z] = atStart ? road.pts[0] : road.pts[road.pts.length - 1];
      if (streetEnds.some(([sx, sz]) => Math.hypot(sx - x, sz - z) < STREET_NEAR)) continue;
      const hit = nearby(x, z, LANDING_REACH).find((e) => e.road !== road && e.road.way.id !== road.way.id);
      if (!hit) continue;
      if (Math.abs(hit.road.heights[hit.i] - road.heights[atStart ? 0 : road.heights.length - 1]) > LANDING_LEVEL) continue;
      out.decks.push({ key, host: hit.road, i: hit.i, road, atStart, x, z });
    }
  }

  // Streets ending beside a deck at its level.
  const best = new Map<string, DeckJoins['streets'][number]>();
  for (const road of roads) {
    if (road.bridge) continue;
    for (const atStart of [true, false]) {
      const [x, z] = atStart ? road.pts[0] : road.pts[road.pts.length - 1];
      const h = streetEnd(road, atStart);
      for (const e of nearby(x, z, 12)) {
        const host = e.road;
        // Stay clear of the deck's own landings: the end solve already pins them.
        if (e.i < 3 || e.i > host.pts.length - 4 || host.way.id === road.way.id) continue;
        let lateral = Infinity;
        for (const j of [e.i - 1, e.i]) {
          const [ax, az] = host.pts[j];
          const [bx, bz] = host.pts[j + 1];
          const len2 = (bx - ax) ** 2 + (bz - az) ** 2 || 1;
          const t = THREE.MathUtils.clamp(((x - ax) * (bx - ax) + (z - az) * (bz - az)) / len2, 0, 1);
          lateral = Math.min(lateral, Math.hypot(x - (ax + (bx - ax) * t), z - (az + (bz - az) * t)));
        }
        if (lateral > host.width / 2 + JOIN_REACH) continue;
        if (Math.abs(host.heights[e.i] - h) > JOIN_LEVEL) continue;
        const key = `${host.way.id}:${e.i}`;
        const prev = best.get(key);
        if (!prev || Math.abs(host.heights[e.i] - h) < Math.abs(host.heights[e.i] - prev.h)) best.set(key, { host, i: e.i, h, x, z, other: road });
        break;
      }
    }
  }
  out.streets.push(...best.values());
  return out;
}

function findLandings(roads: Road[], ground: Map<string, number>): Map<string, number> {
  const joins = deckJoins(roads, (road, atStart) => ground.get(deckKey(road, atStart)) ?? NaN);
  return new Map(joins.decks.map((j) => [j.key, j.host.heights[j.i]]));
}

/** A street's end blends into the deck it joins over this far (m) along the deck either side. */
const JOIN_BLEND = 15;

/**
 * Streets that end at a deck's side must meet it flush. The deck was solved from its own ends,
 * so lower or raise it where such a street joins by the difference, spread over JOIN_BLEND of
 * deck either side so one metre of difference is a gentle swell and not a notch in the grade.
 * Stations the deck is pinned to (its landings and joints) stay put.
 */
function blendStreetJoins(roads: Road[], ground: Map<string, number>, pinned: Map<Road, Set<number>>) {
  const joins = deckJoins(roads, (road, atStart) => ground.get(deckKey(road, atStart)) ?? NaN);
  // Windows of neighbouring joins overlap, so each pass leaves the others a little off: three
  // passes settle them.
  for (let pass = 0; pass < 3; pass++) {
    for (const j of joins.streets) {
      if (!Number.isFinite(j.h)) continue;
      const delta = j.h - j.host.heights[j.i];
      const along = cumulativeLengths(j.host.pts);
      for (let k = 0; k < j.host.pts.length; k++) {
        const d = Math.abs(along[k] - along[j.i]);
        if (d >= JOIN_BLEND || pinned.get(j.host)?.has(k)) continue;
        j.host.heights[k] += delta * 0.5 * (1 + Math.cos((Math.PI * d) / JOIN_BLEND));
      }
    }
  }
}

/**
 * A deck whose ribbon lies on a ground street within OVERLAP_OPEN_LEVEL of its own level is a
 * second carriageway of that street, not an overpass (an overpass needs 6 m of headroom). Lower
 * it onto the street there, eased in and out over a few stations: a deck standing a metre over
 * the lanes beside it is a kerb the wheels cannot climb (NE 45th's east end).
 */
function levelOverStreets(bridges: Road[], index: SegmentIndex, pinned: Map<Road, Set<number>>) {
  for (const road of bridges) {
    const n = road.pts.length;
    const pins = pinned.get(road);
    const drop = new Float64Array(n);
    let any = false;
    for (let i = 1; i < n - 1; i++) {
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i + 1];
      const len = Math.hypot(bx - ax, bz - az) || 1;
      const ux = (bx - ax) / len;
      const uz = (bz - az) / len;
      for (const k of [-1, 0, 1]) {
        const o = (k * road.width) / 4;
        for (const hit of index.overlapping(road.pts[i][0] - uz * o, road.pts[i][1] + ux * o, road.way.id, -0.5)) {
          const delta = road.heights[i] - hit.h;
          if (Number.isFinite(hit.h) && delta > 0.05 && delta <= OVERLAP_OPEN_LEVEL) {
            drop[i] = Math.max(drop[i], delta - 0.02);
            any = true;
          }
        }
      }
    }
    if (!any) continue;
    for (let pass = 0; pass < 6; pass++) {
      const next = drop.slice();
      for (let i = 1; i < n - 1; i++) next[i] = (drop[i - 1] + 2 * drop[i] + drop[i + 1]) / 4;
      drop.set(next);
    }
    for (let i = 1; i < n - 1; i++) if (!pins?.has(i)) road.heights[i] -= drop[i];
  }
}

/**
 * Two runs that meet at an OSM node each keep a copy of the joint's height. Anything that
 * moves the stations of one run (the carriageway leveling, a street's blend) leaves the copies
 * apart, which is a step in the deck at the joint. Bring them back together: to the pinned
 * copy if there is one, otherwise to their mean.
 */
function syncJoints(decks: Road[], pinned: Map<Road, Set<number>>) {
  const joint = new Map<string, { road: Road; i: number }[]>();
  for (const road of decks) {
    if (road.heights.length !== road.pts.length) continue;
    for (const i of [0, road.pts.length - 1]) {
      const key = endKey(road.pts[i][0], road.pts[i][1]);
      const list = joint.get(key);
      if (list) list.push({ road, i });
      else joint.set(key, [{ road, i }]);
    }
  }
  for (const list of joint.values()) {
    if (list.length < 2) continue;
    const fixed = list.find((e) => pinned.get(e.road)?.has(e.i));
    const h = fixed ? fixed.road.heights[fixed.i] : list.reduce((sum, e) => sum + e.road.heights[e.i], 0) / list.length;
    for (const e of list) e.road.heights[e.i] = h;
  }
}

function solveBridges(roads: Road[], terrain: Float32Array, street: Uint8Array, mouths: ReadonlySet<string>) {
  const landed = layDecks(roads, terrain, null, mouths);
  if (landed.size) layDecks(roads, terrain, landed, mouths);
  cutUnderDecks(roads.filter((r) => r.bridge), terrain, street);
}

/** A deck end this close (m) to a street's end is landed on it. */
const LAND_REACH = 1.5;
/** A street that moved further than this since the deck was solved is not the street it landed on… */
const LAND_MAX = 2;
/**
 * …unless the deck ends on the street's own end node: a ramp merging where openUnderpasses dug the
 * freeway goes down with it. That move spreads along the deck no steeper than this (m per m), as
 * far as half the deck.
 */
const LAND_GRADE = 0.06;

/**
 * openUnderpasses digs ground streets below the decks that cross them, after the decks are
 * solved, and that can lower the very end of a street a deck lands on (the deck's own end was
 * pinned to the street's height before the dig). Bring each deck end back to the street's final
 * height, spreading the change along the deck so it is a gentle grade and not a step, and cut
 * the ground from under the moved decks again.
 */
function landOnStreets(roads: Road[], terrain: Float32Array, street: Uint8Array) {
  const ends: { x: number; z: number; h: number; key: string }[] = [];
  for (const r of roads) {
    if (r.bridge || r.heights.length !== r.pts.length) continue;
    for (const i of [0, r.pts.length - 1]) ends.push({ x: r.pts[i][0], z: r.pts[i][1], h: r.heights[i], key: endKey(r.pts[i][0], r.pts[i][1]) });
  }
  const moved = new Set<Road>();
  for (const deck of roads) {
    if (!deck.bridge || deck.heights.length !== deck.pts.length || PINNED.has(deck.way.id)) continue;
    const last = deck.pts.length - 1;
    const along = cumulativeLengths(deck.pts);
    for (const i of [0, last]) {
      const [x, z] = deck.pts[i];
      const key = endKey(x, z);
      let best: { h: number; d: number; node: boolean } | null = null;
      for (const e of ends) {
        const d = Math.hypot(e.x - x, e.z - z);
        if (d <= LAND_REACH && (!best || d < best.d)) best = { h: e.h, d, node: e.key === key };
      }
      if (!best) continue;
      const delta = best.h - deck.heights[i];
      if (Math.abs(delta) < 0.01 || (Math.abs(delta) > LAND_MAX && !best.node)) continue;
      // A half-cosine of height Δ over `reach` is steepest at (π/2)·Δ/reach.
      const reach = Math.min(Math.abs(delta) > LAND_MAX ? (Math.PI / 2) * Math.abs(delta) / LAND_GRADE : JOIN_BLEND, along[last] / 2);
      for (let k = 0; k <= last; k++) {
        const d = Math.abs(along[k] - along[i]);
        if (d < reach) deck.heights[k] += delta * 0.5 * (1 + Math.cos((Math.PI * d) / reach));
      }
      moved.add(deck);
    }
  }
  if (moved.size) cutUnderDecks([...moved], terrain, street);
}

// ---------- freeway decks alongside ----------
/**
 * OSM draws a freeway's side-by-side structures closer together than their lanes are wide: west of
 * the stadiums I-90's westbound collector, the reversible express ramp and the eastbound mainline
 * run 4 m apart with 9.6 m and 6.3 m ribbons. Each deck's own profile stood one ribbon's edge up
 * to 1.3 m over its neighbour's lanes, a wall the car hit. Where two freeway decks run alongside
 * with their asphalt overlapping at one level (within OVERLAP_OPEN_LEVEL, as city decks are), every
 * deck of the group follows their common height while they overlap and eases back to its own
 * profile past the overlap. Further apart, one ramp is climbing past the other to a storey of its own.
 *
 * A ramp deck merging into a ground freeway that openUnderpasses regraded after the deck was solved
 * does the same over the lanes of the carriageway it joins (`asSolved`: each ground road's heights
 * as the decks were solved against them): west of 12th Ave S, ramp 4910875 stood up to 2.4 m over
 * I-90 eastbound's dug lanes for 50 m before its end. There the freeway's surface is fixed (the
 * terrain), so the deck lies on it, RIDE_SINK over it as a ridden landing, and holds the rest of
 * its group there.
 */
/** Ribbons sharing less asphalt across than this (m) only touch at their edges. */
const ALONGSIDE_SHARE = 0.5;
/** The hand-back to a deck's own profile climbs no steeper than this (m per m)… */
const ALONGSIDE_GRADE = 0.025;
/** …and takes at least this long (m). */
const ALONGSIDE_BLEND = 20;
/** Averaging passes: enough for a group of three ribbons to settle on one height. */
const ALONGSIDE_PASSES = 80;
/**
 * A merging deck lies on its freeway only where openUnderpasses moved the freeway's surface more
 * than this (m) after the deck was solved against it.
 */
const MERGE_REGRADE = 0.1;
/**
 * There it lies on the lanes within OVERLAP_OPEN_LEVEL of them, and at any height below a car's
 * headroom once its edge comes this close (m) to the freeway's centreline: ramp 4910875's edge
 * stood 1.5–2.4 m up a metre off I-90 eastbound's centreline, then a kerb across its lane.
 */
const MERGE_PATH = 1.5;

const isFreewayDeck = (r: Road) =>
  r.bridge && r.heights.length === r.pts.length && r.pts.length >= 2 && /^(motorway|trunk)/.test(r.way.tags.highway ?? '');

interface AlongsidePartner {
  road: Road;
  /** The partner's segment (stations i-1 to i) and the fraction along it. */
  i: number;
  t: number;
}

function alignAlongside(roads: Road[], terrain: Float32Array, street: Uint8Array, asSolved: ReadonlyMap<Road, number[]>): { decks: number; ground: number; moved: number; at: string } {
  const decks = roads.filter(isFreewayDeck);
  const lanes = carriageways(roads);
  /** The carriageways each node is an end of. */
  const joining = new Map<string, Set<number>>();
  for (const [r, id] of lanes) {
    for (const [x, z] of [r.pts[0], r.pts[r.pts.length - 1]]) {
      const set = joining.get(endKey(x, z));
      if (set) set.add(id);
      else joining.set(endKey(x, z), new Set([id]));
    }
  }
  /** Per merging deck, the ground freeway surface under each station it lies on (NaN: none). */
  const grounds = new Map<Road, Float64Array>();
  for (const a of decks) {
    const last = a.pts.length - 1;
    const into = new Set([0, last].flatMap((i) => [...(joining.get(endKey(a.pts[i][0], a.pts[i][1])) ?? [])]));
    if (!into.size) continue;
    const below = [...lanes].filter(([, id]) => into.has(id)).map(([r]) => r);
    const dirs = directions(a.pts);
    const ground = Float64Array.from(a.pts, ([x, z], i) => {
      let best = Infinity;
      let target = NaN;
      for (const g of below) {
        for (let j = 1; j < g.pts.length; j++) {
          const [bx, bz] = g.pts[j - 1];
          const vx = g.pts[j][0] - bx;
          const vz = g.pts[j][1] - bz;
          const len2 = vx * vx + vz * vz || 1;
          const t = ((x - bx) * vx + (z - bz) * vz) / len2;
          if (t < 0 || t > 1) continue;
          const d = Math.hypot(x - bx - vx * t, z - bz - vz * t);
          if (d >= best || d > (a.width + g.width) / 2 - ALONGSIDE_SHARE) continue;
          if (Math.abs(dirs[i][0] * vx + dirs[i][1] * vz) / Math.sqrt(len2) < ALONGSIDE) continue;
          const h = g.heights[j - 1] + (g.heights[j] - g.heights[j - 1]) * t;
          const was = asSolved.get(g)!;
          if (Math.abs(h - (was[j - 1] + (was[j] - was[j - 1]) * t)) <= MERGE_REGRADE) continue;
          // Over the lanes at another level, a deck is a storey of its own, unless its edge reaches
          // the path cars take down the freeway's centreline below a car's headroom.
          if (Math.abs(h - a.heights[i]) > OVERLAP_OPEN_LEVEL && (d - a.width / 2 > MERGE_PATH || a.heights[i] - h >= UNDERPASS_HEADROOM)) continue;
          best = d;
          target = h + RIDE_SINK;
        }
      }
      return target;
    });
    // The end on the freeway's node already stands on it (landOnStreets): it stays put, and a deck
    // that lies on the freeway nowhere else is no merge taper.
    if (!ground.some((h, i) => i > 0 && i < last && !Number.isNaN(h))) continue;
    for (const i of [0, last]) if (!Number.isNaN(ground[i]) && joining.has(endKey(a.pts[i][0], a.pts[i][1]))) ground[i] = a.heights[i];
    grounds.set(a, ground);
  }
  const cellOf = (x: number, z: number) => (Math.floor(x / 16) + 4096) * 8192 + Math.floor(z / 16) + 4096;
  const cells = new Map<number, { road: Road; i: number }[]>();
  let widest = 0;
  for (const road of decks) widest = Math.max(widest, road.width);
  for (const road of decks) {
    const reach = (road.width + widest) / 2;
    for (let i = 1; i < road.pts.length; i++) {
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      for (let cx = Math.floor((Math.min(ax, bx) - reach) / 16); cx <= Math.floor((Math.max(ax, bx) + reach) / 16); cx++) {
        for (let cz = Math.floor((Math.min(az, bz) - reach) / 16); cz <= Math.floor((Math.max(az, bz) + reach) / 16); cz++) {
          const k = (cx + 4096) * 8192 + cz + 4096;
          const list = cells.get(k);
          if (list) list.push({ road, i });
          else cells.set(k, [{ road, i }]);
        }
      }
    }
  }
  // Every station's partners: the other decks whose ribbons overlap it alongside, at its level.
  const partners = new Map<Road, AlongsidePartner[][]>();
  for (const a of decks) {
    const dirs = directions(a.pts);
    let any = false;
    const list = a.pts.map(([x, z], i) => {
      const best = new Map<Road, AlongsidePartner & { d: number }>();
      for (const { road: b, i: j } of cells.get(cellOf(x, z)) ?? []) {
        // The Ship Canal Bridge's express deck is drawn beside the mainline it runs under (stackWant).
        if (b === a || b.way.id === a.way.id || a.name.includes('Ship Canal Bridge') || b.name.includes('Ship Canal Bridge')) continue;
        const [bx, bz] = b.pts[j - 1];
        const vx = b.pts[j][0] - bx;
        const vz = b.pts[j][1] - bz;
        const len2 = vx * vx + vz * vz || 1;
        const t = ((x - bx) * vx + (z - bz) * vz) / len2;
        if (t < 0 || t > 1) continue;
        if (Math.abs(dirs[i][0] * vx + dirs[i][1] * vz) / Math.sqrt(len2) < ALONGSIDE) continue;
        const d = Math.hypot(x - bx - vx * t, z - bz - vz * t);
        if (d > (a.width + b.width) / 2 - ALONGSIDE_SHARE) continue;
        const h = b.heights[j - 1] + (b.heights[j] - b.heights[j - 1]) * t;
        if (Math.abs(h - a.heights[i]) > OVERLAP_OPEN_LEVEL) continue;
        const seen = best.get(b);
        if (!seen || d < seen.d) best.set(b, { road: b, i: j, t, d });
      }
      if (best.size) any = true;
      return [...best.values()];
    });
    if (any || grounds.has(a)) partners.set(a, list);
  }
  if (!partners.size) return { decks: 0, ground: 0, moved: 0, at: '' };

  // Each overlapping station takes the mean of its own and its partners' heights, repeated until
  // a group of ribbons agrees on one surface.
  let cur = new Map<Road, Float64Array>(decks.map((r) => [r, Float64Array.from(r.heights)]));
  const at = (h: Float64Array, p: AlongsidePartner) => h[p.i - 1] + (h[p.i] - h[p.i - 1]) * p.t;
  for (let pass = 0; pass < ALONGSIDE_PASSES; pass++) {
    const next = new Map(cur);
    for (const [a, list] of partners) {
      const h = cur.get(a)!;
      const out = Float64Array.from(h);
      list.forEach((ps, i) => {
        const pin = grounds.get(a)?.[i];
        if (pin !== undefined && !Number.isNaN(pin)) {
          out[i] = pin;
          return;
        }
        if (!ps.length) return;
        let sum = h[i];
        for (const p of ps) sum += at(cur.get(p.road)!, p);
        out[i] = sum / (ps.length + 1);
      });
      next.set(a, out);
    }
    cur = next;
  }

  // Past the overlap the change eases out over the deck. An abutment (an end no other deck
  // shares: it lands on a street or another deck's side) keeps its height, and so does a station
  // where a street or ramp joins the deck's side; a merging deck's end on the freeway it lies on
  // goes with the freeway.
  const shared = new Map<string, number>();
  for (const r of roads) {
    if (!r.bridge) continue;
    for (const atStart of [true, false]) shared.set(deckKey(r, atStart), (shared.get(deckKey(r, atStart)) ?? 0) + 1);
  }
  const joins = deckJoins(roads, (r, atStart) => r.heights[atStart ? 0 : r.heights.length - 1]);
  const held = new Map<Road, number[]>();
  for (const j of [...joins.streets, ...joins.decks]) held.set(j.host, [...(held.get(j.host) ?? []), j.i]);
  const moved = new Set<Road>();
  let worst = 0;
  let where = '';
  for (const [a, list] of partners) {
    const n = a.pts.length;
    const s = cumulativeLengths(a.pts);
    const solved = cur.get(a)!;
    const pins = grounds.get(a);
    const inside = list.map((ps, i) => ps.length > 0 || (pins !== undefined && !Number.isNaN(pins[i])));
    const off = Float64Array.from(solved, (h, i) => (inside[i] ? h - a.heights[i] : 0));
    const blendOf = (o: number) => Math.max(ALONGSIDE_BLEND, Math.abs(o) / ALONGSIDE_GRADE);
    const left = new Int32Array(n).fill(-1);
    const right = new Int32Array(n).fill(-1);
    for (let i = 0, last = -1; i < n; i++) {
      if (inside[i]) last = i;
      left[i] = last;
    }
    for (let i = n - 1, last = -1; i >= 0; i--) {
      if (inside[i]) last = i;
      right[i] = last;
    }
    const result = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      if (inside[i]) {
        result[i] = off[i];
        continue;
      }
      const l = left[i];
      const r = right[i];
      const wl = l >= 0 ? 1 - smoothstep(0, blendOf(off[l]), s[i] - s[l]) : 0;
      const wr = r >= 0 ? 1 - smoothstep(0, blendOf(off[r]), s[r] - s[i]) : 0;
      result[i] = ((l >= 0 ? wl * off[l] : 0) + (r >= 0 ? wr * off[r] : 0)) / Math.max(1, wl + wr);
    }
    const fixed = [...(held.get(a) ?? [])];
    for (const [e, i] of [[true, 0], [false, n - 1]] as const) if ((shared.get(deckKey(a, e)) ?? 0) <= 1) fixed.push(i);
    for (const i of fixed) {
      if (pins && (i === 0 || i === n - 1) && joining.has(endKey(a.pts[i][0], a.pts[i][1]))) continue;
      for (let k = 0; k < n; k++) result[k] *= smoothstep(0, ALONGSIDE_BLEND, Math.abs(s[k] - s[i]));
    }
    let change = 0;
    for (let i = 0; i < n; i++) {
      a.heights[i] += result[i];
      if (Math.abs(result[i]) > change) change = Math.abs(result[i]);
    }
    if (change < 0.01) continue;
    moved.add(a);
    if (change > worst) {
      worst = change;
      const k = result.findIndex((v) => Math.abs(v) === change);
      where = `${Math.round(a.pts[k][0])},${Math.round(a.pts[k][1])} (${a.name || a.way.tags.highway} ${a.way.id})`;
    }
  }

  // Decks that share a node must still meet there: each joint takes its unmoved runs' height (or
  // the mean of the moved ones), spread over JOIN_BLEND of each run that missed it.
  const joints = new Map<string, { road: Road; i: number }[]>();
  for (const r of roads) {
    if (!r.bridge || r.heights.length !== r.pts.length) continue;
    for (const i of [0, r.pts.length - 1]) {
      const k = endKey(r.pts[i][0], r.pts[i][1]);
      const list = joints.get(k);
      if (list) list.push({ road: r, i });
      else joints.set(k, [{ road: r, i }]);
    }
  }
  for (const list of joints.values()) {
    if (list.length < 2 || !list.some((e) => moved.has(e.road))) continue;
    const still = list.filter((e) => !moved.has(e.road));
    const from = still.length ? still : list;
    const target = from.reduce((sum, e) => sum + e.road.heights[e.i], 0) / from.length;
    for (const { road, i } of list) {
      const delta = target - road.heights[i];
      if (Math.abs(delta) < 1e-3) continue;
      const along = cumulativeLengths(road.pts);
      const reach = Math.min(JOIN_BLEND, along[along.length - 1] / 2);
      for (let k = 0; k < road.pts.length; k++) {
        const d = Math.abs(along[k] - along[i]);
        if (d < reach) road.heights[k] += delta * 0.5 * (1 + Math.cos((Math.PI * d) / reach));
      }
      road.heights[i] = target;
      moved.add(road);
    }
  }
  if (moved.size) cutUnderDecks([...moved], terrain, street);
  return { decks: moved.size, ground: [...grounds.keys()].filter((a) => moved.has(a)).length, moved: worst, at: where };
}

// ---------- deck junctions ----------
/**
 * Where two city decks meet at one level (Pine St crossing Boren Ave on their I-5 bridges, a ramp
 * that joins a deck, a street that ends on a bridge) every OSM way is its own ribbon with its own
 * grade and no crossfall. On a hillside both roads climb 8-9%, so where their ribbons overlap one
 * stands up to 2 m over the other: a ledge across the intersection, a parapet with no edge to
 * stand on, and a car that leaves the ground. A ground junction has no ledge because the street
 * surface is one heightfield. A deck junction gets the same: one plane through the node, fitted
 * to the profile of every arm, with each arm lying on it across its whole width (a crossfall)
 * for as far as the ribbons overlap, then easing back to its own profile.
 */
/** Deck ends (and a deck end on another deck's centreline) this near (m) are one junction node. */
const JUNCTION_NODE = 2.5;
/** The arms of one junction are at one level: a deck further than this (m) from the median is another storey. */
const JUNCTION_LEVEL = 1.2;
/** Two arms closer than this to collinear (|sin| of the angle between them) are one road, not a junction. */
const JUNCTION_ANGLE = 0.25;
/** The plane holds this far (m) past the corner where the ribbons stop overlapping… */
const JUNCTION_MARGIN = 2;
/** …and the leftover mismatch eases out over this much deck (m). */
const JUNCTION_BLEND = 16;
/** A far end that lands on a street keeps its own level surface: the plane fades out over this much deck before it. */
const JUNCTION_END_FADE = 8;
/** Ribbons that overlap this far (m) from the node are merging along a road, not crossing it: one plane cannot hold them. */
const JUNCTION_MAX_ZONE = 24;
/**
 * Where every arm is a span over a covered freeway, the junction sits on one lid: streets that
 * meet there at a shallow angle (Pike, Hubbell and Terry over I-5; Eastlake, Lakeview and Roy)
 * are laid on one plane this far out, not refused as a merge.
 */
const JUNCTION_MAX_ZONE_COVER = 50;
/** The plane is fitted to each arm's profile out to the zone plus this much (m). */
const JUNCTION_FIT_MARGIN = 4;
/**
 * A plane further than this (m) from a deck station inside the zone is not that road's surface:
 * the junction is left alone. Olive Way over Minor Ave needs 0.93 m once the I-5 ramps under it
 * carry their shoulders, against a 1.2 m ledge left unlaid.
 */
const JUNCTION_RESIDUAL = 1.0;
/**
 * On a lid junction (every arm over a covered freeway) the decks were solved one by one over the
 * same ground and disagree by up to ~1.5 m where they overlap; the plane is the fix, not a misfit.
 */
const JUNCTION_RESIDUAL_COVER = 1.6;
/** No street climbs more than this (m per m); a steeper plane is a bad fit. */
const JUNCTION_GRADE = 0.3;

interface JunctionArm {
  road: Road;
  /** The deck station at the node; the arm runs from it toward `step` (+1: the road's end). */
  i: number;
  step: 1 | -1;
}

/** One deck junction: its node, the plane every arm lies on inside `zone`, and what that changed. */
export interface DeckJunction {
  x: number;
  z: number;
  h: number;
  arms: JunctionArm[];
  /** Radius (m) of the ribbons' overlap, where every arm lies on the plane. */
  zone: number;
  /** The plane's slope along x and z (m per m). */
  gx: number;
  gz: number;
  /** The largest height change (m) and steepest crossfall (m per m) the plane gave a station. */
  moved: number;
  crossfall: number;
  /** Why the plane was refused, or null when it was laid. */
  skipped: string | null;
}

/** A deck the junction pass works on: a city street, not a freeway (those have their own merge rules). */
const isCityDeck = (r: Road) =>
  r.bridge && r.heights.length === r.pts.length && r.pts.length >= 2 && !/^(motorway|trunk)/.test(r.way.tags.highway ?? '');

/** Distance from the node to the far corner where two strips (half widths wa, wb) cross at it. */
function crossingReach(a: [number, number], wa: number, b: [number, number], wb: number): number {
  const det = a[0] * b[1] - a[1] * b[0];
  if (Math.abs(det) < JUNCTION_ANGLE) return 0;
  let reach = 0;
  for (const sa of [-1, 1]) {
    for (const sb of [-1, 1]) {
      // Solve n_a . p = sa wa and n_b . p = sb wb, with n = (-dz, dx): Cramer's rule.
      const px = (sa * wa * b[0] - a[0] * sb * wb) / det;
      const pz = (sa * wa * b[1] - a[1] * sb * wb) / det;
      reach = Math.max(reach, Math.hypot(px, pz));
    }
  }
  return reach;
}

/**
 * Find every deck junction among the city decks, fit its plane and lay every arm on it. Returns
 * the junctions (laid or refused) and the decks whose heights or crossfall changed, which the
 * caller cuts the ground from under again.
 *
 * With `ontoGround` (the road-height solver, whose street cells are laid from the ground roads'
 * heights after this), an arm whose deck lands inside the junction carries on along the street it
 * lands on, which is fitted and laid on the plane too: Madison St's deck east of 7th Ave ends 7 m
 * from the node, inside 7th Ave's ribbon, and the plane fitted to the deck alone stood 7th Ave's
 * edge 0.3 m over Madison's lanes beyond it.
 */
export function fitDeckJunctions(roads: Road[], ontoGround = false): { junctions: DeckJunction[]; touched: Road[]; summary: string } {
  const decks = roads.filter((r) => isCityDeck(r) && !PINNED.has(r.way.id));
  type End = { road: Road; i: number; step: 1 | -1 };
  const ends: End[] = [];
  for (const road of decks) ends.push({ road, i: 0, step: 1 }, { road, i: road.pts.length - 1, step: -1 });
  /** The ground streets' ends by point, for `ontoGround`. */
  const landingStreets = new Map<string, End[]>();
  if (ontoGround) {
    for (const road of roads) {
      if (road.bridge || road.pts.length < 2 || road.heights.length !== road.pts.length) continue;
      for (const e of [{ road, i: 0, step: 1 }, { road, i: road.pts.length - 1, step: -1 }] as End[]) {
        const key = endKey(...road.pts[e.i]);
        const list = landingStreets.get(key);
        if (list) list.push(e);
        else landingStreets.set(key, [e]);
      }
    }
  }
  const cell = (v: number) => Math.floor(v / 8);
  const endGrid = new Map<string, number[]>();
  ends.forEach((e, k) => {
    const [x, z] = e.road.pts[e.i];
    const key = `${cell(x)},${cell(z)}`;
    const list = endGrid.get(key);
    if (list) list.push(k);
    else endGrid.set(key, [k]);
  });
  const endsNear = (x: number, z: number, reach: number) => {
    const out: number[] = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (const k of endGrid.get(`${cell(x) + dx},${cell(z) + dz}`) ?? []) {
          const [ex, ez] = ends[k].road.pts[ends[k].i];
          if (Math.hypot(ex - x, ez - z) <= reach) out.push(k);
        }
      }
    }
    return out;
  };
  const parent = ends.map((_, k) => k);
  const find = (k: number): number => (parent[k] === k ? k : (parent[k] = find(parent[k])));
  ends.forEach((e, k) => {
    const [x, z] = e.road.pts[e.i];
    for (const o of endsNear(x, z, JUNCTION_NODE)) parent[find(o)] = find(k);
  });
  const clusters = new Map<number, number[]>();
  ends.forEach((_, k) => {
    const list = clusters.get(find(k));
    if (list) list.push(k);
    else clusters.set(find(k), [k]);
  });
  const stationGrid = new Map<string, { road: Road; i: number }[]>();
  for (const road of decks) {
    for (let i = 1; i < road.pts.length - 1; i++) {
      const key = `${cell(road.pts[i][0])},${cell(road.pts[i][1])}`;
      const list = stationGrid.get(key);
      if (list) list.push({ road, i });
      else stationGrid.set(key, [{ road, i }]);
    }
  }

  const junctions: DeckJunction[] = [];
  /** Deck ends that belong to a junction node: a walk along a road stops there. */
  const nodeEnds = new Map<Road, Set<number>>();
  for (const members of clusters.values()) {
    const x = members.reduce((s, k) => s + ends[k].road.pts[ends[k].i][0], 0) / members.length;
    const z = members.reduce((s, k) => s + ends[k].road.pts[ends[k].i][1], 0) / members.length;
    const arms: JunctionArm[] = members.map((k) => ({ road: ends[k].road, i: ends[k].i, step: ends[k].step }));
    // A deck that passes through the node (the street another deck ends on) contributes both ways.
    const own = new Set(arms.map((a) => a.road));
    const host = new Map<Road, { i: number; d: number }>();
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (const s of stationGrid.get(`${cell(x) + dx},${cell(z) + dz}`) ?? []) {
          if (own.has(s.road)) continue;
          const d = Math.hypot(s.road.pts[s.i][0] - x, s.road.pts[s.i][1] - z);
          if (d <= JUNCTION_NODE && d < (host.get(s.road)?.d ?? Infinity)) host.set(s.road, { i: s.i, d });
        }
      }
    }
    for (const [road, h] of host) arms.push({ road, i: h.i, step: 1 }, { road, i: h.i, step: -1 });
    if (arms.length < 3) continue;
    // One level: the arms that are not on the median surface are crossing over or under it.
    const sorted = arms.map((a) => a.road.heights[a.i]).sort((p, q) => p - q);
    const median = sorted[Math.floor(sorted.length / 2)];
    const level = arms.filter((a) => Math.abs(a.road.heights[a.i] - median) <= JUNCTION_LEVEL);
    if (level.length < 3 || new Set(level.map((a) => a.road)).size < 2) continue;
    const h = level.reduce((s, a) => s + a.road.heights[a.i], 0) / level.length;
    const dirs = level.map((a) => {
      let j = a.i;
      while (j + a.step >= 0 && j + a.step < a.road.pts.length && Math.hypot(a.road.pts[j][0] - x, a.road.pts[j][1] - z) < 5) j += a.step;
      const ux = a.road.pts[j][0] - x;
      const uz = a.road.pts[j][1] - z;
      const len = Math.hypot(ux, uz) || 1;
      return [ux / len, uz / len] as [number, number];
    });
    let reach = 0;
    for (let p = 0; p < level.length; p++) {
      for (let q = p + 1; q < level.length; q++) {
        reach = Math.max(reach, crossingReach(dirs[p], level[p].road.width / 2, dirs[q], level[q].road.width / 2));
      }
    }
    // Every arm is one road: nothing crosses, so there is no overlap to resolve.
    if (reach === 0) continue;
    const zone = reach + JUNCTION_MARGIN;
    junctions.push({
      x, z, h, arms: level, zone, gx: 0, gz: 0, moved: 0, crossfall: 0,
      skipped: zone > (level.every((a) => a.road.overCover) ? JUNCTION_MAX_ZONE_COVER : JUNCTION_MAX_ZONE) ? `ribbons overlap ${zone.toFixed(0)} m out: a merge, not a crossing` : null,
    });
    for (const a of level) {
      if (a.road.pts[a.i] && (a.i === 0 || a.i === a.road.pts.length - 1)) {
        const set = nodeEnds.get(a.road);
        if (set) set.add(a.i);
        else nodeEnds.set(a.road, new Set([a.i]));
      }
    }
  }

  /** The stations along an arm out to `limit` metres, across the plain two-way joints of its road (with `onto`, onto the street it lands on). */
  const walk = (arm: JunctionArm, limit: number, onto: boolean) => {
    const stations: { road: Road; i: number; s: number }[] = [];
    let { road, i, step } = arm;
    let s = 0;
    stations.push({ road, i, s });
    for (let guard = 0; guard < 600; guard++) {
      const j = i + step;
      if (j < 0 || j >= road.pts.length) {
        // The road's own end: carry on into the next way when this is a plain joint, stop at a
        // junction node of its own, and fade out at a landing (with `ontoGround`, carry on along
        // the street it lands on: its own way's ground run, or the only street there).
        if (nodeEnds.get(road)?.has(i)) return { stations, ended: null as number | null };
        const [x, z] = road.pts[i];
        const others = endsNear(x, z, 0.6).filter((k) => ends[k].road !== road);
        if (others.length === 0) {
          const streets = onto ? (landingStreets.get(endKey(x, z)) ?? []).filter((e) => e.road !== road) : [];
          const next = streets.find((e) => e.road.way.id === road.way.id) ?? (streets.length === 1 ? streets[0] : undefined);
          if (!next) return { stations, ended: s as number | null };
          ({ road, i, step } = next);
          stations.push({ road, i, s });
          continue;
        }
        if (others.length > 1 || nodeEnds.get(ends[others[0]].road)?.has(ends[others[0]].i)) return { stations, ended: null as number | null };
        ({ road, i, step } = ends[others[0]]);
        stations.push({ road, i, s });
        continue;
      }
      s += Math.hypot(road.pts[j][0] - road.pts[i][0], road.pts[j][1] - road.pts[i][1]);
      i = j;
      stations.push({ road, i, s });
      if (s >= limit) return { stations, ended: null as number | null };
    }
    return { stations, ended: null as number | null };
  };

  const touched = new Set<Road>();
  for (const j of junctions) {
    if (j.skipped) continue;
    // The plane through the node, by weighted least squares over every arm's own profile. A
    // ridge term keeps a road with no cross road to pin it level across its width. With
    // `ontoGround`, first with the streets the arms land on; a plane they hold too far off (a
    // landing street falling away down a hill within the zone) is fitted to the decks alone.
    let onto = false;
    for (const tryOnto of ontoGround ? [true, false] : [false]) {
      onto = tryOnto;
      j.skipped = null;
      let sxx = 0;
      let sxz = 0;
      let szz = 0;
      let sxh = 0;
      let szh = 0;
      let sw = 0;
      for (const arm of j.arms) {
        for (const { road, i, s } of walk(arm, j.zone + JUNCTION_FIT_MARGIN, onto).stations) {
          if (s < 1) continue;
          const dx = road.pts[i][0] - j.x;
          const dz = road.pts[i][1] - j.z;
          const dh = road.heights[i] - j.h;
          const w = 1 / (1 + (s / 15) ** 2);
          sxx += w * dx * dx;
          sxz += w * dx * dz;
          szz += w * dz * dz;
          sxh += w * dx * dh;
          szh += w * dz * dh;
          sw += w;
        }
      }
      const ridge = 0.05 * sw;
      const det = (sxx + ridge) * (szz + ridge) - sxz * sxz;
      if (!(det > 1e-9)) {
        j.skipped = 'no profile to fit';
        continue;
      }
      j.gx = ((szz + ridge) * sxh - sxz * szh) / det;
      j.gz = ((sxx + ridge) * szh - sxz * sxh) / det;
      if (Math.hypot(j.gx, j.gz) > JUNCTION_GRADE) {
        j.skipped = `plane too steep (${(Math.hypot(j.gx, j.gz) * 100).toFixed(0)}%)`;
        continue;
      }
      let off = 0;
      for (const arm of j.arms) {
        for (const { road, i, s } of walk(arm, j.zone, onto).stations) {
          if (s <= j.zone) off = Math.max(off, Math.abs(j.h + j.gx * (road.pts[i][0] - j.x) + j.gz * (road.pts[i][1] - j.z) - road.heights[i]));
        }
      }
      if (off > (j.arms.every((a) => a.road.overCover) ? JUNCTION_RESIDUAL_COVER : JUNCTION_RESIDUAL)) {
        j.skipped = `plane ${off.toFixed(2)} m off a deck`;
        continue;
      }
      break;
    }
    if (j.skipped) continue;
    const planeAt = (x: number, z: number) => j.h + j.gx * (x - j.x) + j.gz * (z - j.z);
    for (const arm of j.arms) {
      const { stations, ended } = walk(arm, j.zone + JUNCTION_BLEND, onto);
      // Where the zone ends the plane may stand off the deck's own profile; that leftover eases
      // out over the blend, so the correction is bounded by the plane's misfit at the zone's edge.
      let edge = 0;
      for (let k = 1; k < stations.length; k++) {
        const p = stations[k - 1];
        const q = stations[k];
        if (p.s > j.zone || q.s <= j.zone) continue;
        const t = (j.zone - p.s) / (q.s - p.s);
        const x = p.road.pts[p.i][0] + (q.road.pts[q.i][0] - p.road.pts[p.i][0]) * t;
        const z = p.road.pts[p.i][1] + (q.road.pts[q.i][1] - p.road.pts[p.i][1]) * t;
        edge = planeAt(x, z) - (p.road.heights[p.i] + (q.road.heights[q.i] - p.road.heights[p.i]) * t);
        break;
      }
      for (const { road, i, s } of stations) {
        const inside = s <= j.zone;
        const follow = inside ? 1 : 1 - smoothstep(j.zone, j.zone + JUNCTION_BLEND, s);
        const w = follow * (ended === null ? 1 : smoothstep(0, JUNCTION_END_FADE, ended - s));
        if (w <= 0) continue;
        const [x, z] = road.pts[i];
        const a = road.pts[Math.max(0, i - 1)];
        const b = road.pts[Math.min(road.pts.length - 1, i + 1)];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
        const crossfall = (j.gx * -(b[1] - a[1]) + j.gz * (b[0] - a[0])) / len;
        const was = road.heights[i];
        road.heights[i] = inside ? was + w * (planeAt(x, z) - was) : was + w * edge;
        j.moved = Math.max(j.moved, Math.abs(road.heights[i] - was));
        // A street carried on to (`ontoGround`) takes the plane's height along its centreline; the
        // junction's decks lay the cells across it.
        if (!road.bridge) continue;
        const bank = road.bank ?? (road.bank = new Array<number>(road.pts.length).fill(0));
        bank[i] = bank[i] * (1 - w) + w * crossfall;
        j.crossfall = Math.max(j.crossfall, Math.abs(bank[i]));
        touched.add(road);
      }
    }
  }
  const laid = junctions.filter((j) => !j.skipped);
  const summary =
    `deck junctions: ${junctions.length} found, ${laid.length} laid on a plane (worst crossfall ${(Math.max(0, ...laid.map((j) => j.crossfall)) * 100).toFixed(1)}%, ` +
    `largest height change ${Math.max(0, ...laid.map((j) => j.moved)).toFixed(2)} m)` +
    `${junctions.length > laid.length ? `; refused: ${junctions.filter((j) => j.skipped).map((j) => `${Math.round(j.x)},${Math.round(j.z)} ${j.skipped}`).join('; ')}` : ''}`;
  return { junctions, touched: [...touched], summary };
}

function layDecks(roads: Road[], terrain: Float32Array, landed: Map<string, number> | null, mouths: ReadonlySet<string>): Map<string, number> {
  // Structures solved metro-wide (CellPlan.decks) take their profile before anything reads a deck.
  pinnedDecks(roads);
  const ground = groundEnds(roads, terrain);
  const index = new SegmentIndex();
  for (const r of roads) index.add(r);
  const bridges = roads.filter((r) => r.bridge);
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
  // A deck end a metre or two off the end of the street it lands on (OSM draws the two ways
  // meeting at different nodes) missed that street's pin, took the terrain height instead and
  // left a step. Snap such an end to the street's height.
  const streetEnds: { x: number; z: number; h: number }[] = [];
  for (const r of roads) {
    if (r.bridge) continue;
    for (const [x, z] of [r.pts[0], r.pts[r.pts.length - 1]]) streetEnds.push({ x, z, h: sampleGrid(terrain, x, z) });
  }
  for (const [k, list] of at) {
    if (ground.has(k) || list.length !== 1) continue;
    const road = list[0].road;
    const [x, z] = list[0].atStart ? road.pts[0] : road.pts[road.pts.length - 1];
    const own = sampleGrid(terrain, x, z);
    let best: { h: number; d: number } | null = null;
    for (const e of streetEnds) {
      const d = Math.hypot(e.x - x, e.z - z);
      if (d <= END_SNAP && Math.abs(e.h - own) <= END_SNAP_LEVEL && (!best || d < best.d)) best = { h: e.h, d };
    }
    if (best) ground.set(k, best.h);
  }
  // A deck end over water (or its low shore) has no street to land on. Sampling the ground there
  // dove the deck into the lake bed at the map edge (SR 520's seam) and at the ends of the bay
  // crossings; a deck that runs out over water keeps its published clearance instead. A joint
  // over water is pinned too, so both runs meet at the clearance line rather than dipping at the
  // shared node. Low ground counts: OSM splits a span at the shoreline, where the DEM is a few
  // metres above the lake but still far below the deck.
  const SHORE = LAKE_LEVEL + 3;
  /** A dry shore end with the floor within this far (m) above it lands on the ground. */
  const SHORE_LEDGE = 3;
  inheritFloors(at, terrain);
  for (const [k, list] of at) {
    if (ground.has(k)) continue;
    const road = list[0].road;
    const i = list[0].atStart ? 0 : road.pts.length - 1;
    const [x, z] = road.pts[i];
    const here = sampleGrid(terrain, x, z);
    if (here >= SHORE) continue;
    let floor = -Infinity;
    let documented = false;
    for (const e of list) {
      floor = Math.max(floor, deckOverWater(e.road, [x, z]));
      if (documentedFloor(e.road) !== null) documented = true;
    }
    // A low generic floor 1 m over dry shore is a ledge the car must climb (NE 45th's east end
    // stood 1 m over the street it lands on): dry ground within a few metres of the floor is
    // the landing, not water. Published high decks (floor far above the shore) still pin.
    if (here >= LAKE_LEVEL + 0.5 && floor - here <= SHORE_LEDGE) continue;
    // Low ground with no water near is dry land, however low: the generic floor pinned every
    // joint of the I-90 collector decks over SoDo's tideflats to 8.5 m, dropping them 4-7 m.
    if (!documented && !nearWaterBed(terrain, x, z)) continue;
    ground.set(k, floor);
  }
  // A deck that ends at a tunnel mouth with no street there took the ground's height. 8th Avenue
  // crosses I-5 SB and enters its Convention Center passage right at the freeway's edge, where
  // the ground is the freeway trench: the deck dove across the lanes with 1–1.6 m of headroom.
  // Such an end stands high enough to clear every lower-layer road the deck crosses near it, at
  // the steepest overpass grade. The passage floor beyond is those roads' own surface, so the
  // deck cannot land there: the end is closed (a barricade, buildEdgeBarricades), not a drop.
  for (const [k, list] of at) {
    if (ground.has(k) || list.length !== 1 || !mouths.has(k)) continue;
    const { road, atStart } = list[0];
    const last = road.pts.length - 1;
    const s = cumulativeLengths(road.pts);
    const dirs = directions(road.pts);
    let need = -Infinity;
    for (let i = 0; i <= last; i++) {
      const d = atStart ? s[i] : s[last] - s[i];
      if (d > MOUTH_CLEAR_REACH) continue;
      for (const c of index.underpasses(road.pts[i][0], road.pts[i][1], road.way.id, dirs[i], 0.5)) {
        if (Number.isFinite(c.h) && c.layer < road.layer) need = Math.max(need, c.h + OVERPASS_CLEARANCE - OVERPASS_GRADE * d);
      }
    }
    const [x, z] = road.pts[atStart ? 0 : last];
    if (need < sampleGrid(terrain, x, z) + MOUTH_CLEAR_SLACK) continue;
    ground.set(k, need);
    road.closed ??= [false, false];
    road.closed[atStart ? 0 : 1] = true;
  }
  // Where the first pass found a deck landing on another deck's side (or a street ending beside
  // a deck), hold to those heights.
  if (landed) for (const [k, h] of landed) ground.set(k, h);
  // A run solved metro-wide is held whole: a chain stops at it, every station of it is pinned, and
  // a run that meets its end lands on it.
  for (const [k, list] of at) {
    const held = list.find((e) => PINNED.has(e.road.way.id));
    if (held && list.some((e) => !PINNED.has(e.road.way.id))) ground.set(k, held.road.heights[held.atStart ? 0 : held.road.pts.length - 1]);
  }
  const ends = solveEnds(bridges, terrain, (k) => ground.get(k));
  /** Stations a chain must hold exactly: its landings, water ends and interior deck joints. */
  const pinsByRoad = new Map<Road, Set<number>>();
  const addPin = (road: Road, i: number) => {
    const set = pinsByRoad.get(road);
    if (set) set.add(i);
    else pinsByRoad.set(road, new Set([i]));
  };

  const solved = new Set<Road>();
  for (const road of bridges) {
    if (!PINNED.has(road.way.id)) continue;
    solved.add(road);
    pinsByRoad.set(road, new Set(road.pts.keys()));
  }
  // Higher decks first: the Ship Canal Bridge's express lanes read the mainline's solved profile
  // to ride one structure below it, so the mainline has to be laid before them.
  const shipMain = bridges.filter((r) => r.name.includes('Ship Canal Bridge') && r.layer >= 3);
  // The Ship Canal Bridge's express lanes are drawn beside the mainline in OSM, not under it
  // (layers 1–2 vs the mainline's 3, at nearly the same plan position). Where an express span
  // runs under the mainline, hold it a full structure below the mainline's solved profile. Both
  // ends stay pinned to the ground the OSM ways land on, so the decks converge at the
  // abutments and the approaches climb in one continuous curve.
  const stackWant = (x: number, z: number) => {
    let want = -Infinity;
    for (const main of shipMain) {
      if (main.heights.length !== main.pts.length) continue;
      for (let j = 0; j < main.pts.length; j++) {
        const d = Math.hypot(main.pts[j][0] - x, main.pts[j][1] - z);
        if (d > SHIP_CANAL_REACH + SHIP_CANAL_FALLOFF_REACH) continue;
        want = Math.max(want, main.heights[j] - SHIP_CANAL_STACK - SHIP_CANAL_FALLOFF * Math.max(0, d - SHIP_CANAL_REACH));
      }
    }
    return want;
  };
  /**
   * A run's end height. A joint inside the structure that meets no street takes the express
   * lanes' floor too, or the profile dives to an averaged joint height and climbs straight back
   * out. The floor depends on the joint's position alone, so every run meeting there agrees.
   */
  const endHeight = (road: Road, atStart: boolean) => {
    const k = deckKey(road, atStart);
    // A branch joint a mainline was laid through since (`through`) holds the mainline's height.
    const h = ground.get(k) ?? ends.get(road)![atStart ? 0 : 1];
    if (ground.has(k) || !at.get(k)!.some((e) => isShipCanalLower(e.road))) return h;
    const [x, z] = atStart ? road.pts[0] : road.pts[road.pts.length - 1];
    return Math.max(h, stackWant(x, z));
  };
  /** Unit direction from a run's end at a joint into the run. */
  const into = (road: Road, atStart: boolean): [number, number] => {
    const last = road.pts.length - 1;
    const [ax, az] = road.pts[atStart ? 0 : last];
    const [bx, bz] = road.pts[atStart ? Math.min(2, last) : Math.max(0, last - 2)];
    const len = Math.hypot(bx - ax, bz - az) || 1;
    return [(bx - ax) / len, (bz - az) / len];
  };
  /**
   * The run a chain carries on along past joint `k`, coming from `from`'s end there, or null at a
   * boundary. Today's map stops at every joint where ramps branch off (three or more runs), and the
   * joint takes a height interpolated from where the runs land. A lattice square's build carries the
   * chain on along the run that continues it most nearly straight on, of its own class first (the
   * mainline), so a viaduct is one profile across its interchange; the ramps are laid after it and
   * land on it at the joint (`ground`). Over the flat tideflats the interpolated joints pulled
   * SR 99 and the Spokane Street Viaduct to the ground at every ramp.
   */
  const through = (k: string, from: { road: Road; atStart: boolean }) => {
    const list = at.get(k)!;
    if (ground.has(k) || list.some((e) => PINNED.has(e.road.way.id))) return null;
    if (list.length === 2) return list.find((e) => !(e.road === from.road && e.atStart === from.atStart))!;
    if (!OWNER || list.length < 3) return null;
    const [ox, oz] = into(from.road, from.atStart);
    let best: { road: Road; atStart: boolean } | null = null;
    let bestScore = -Infinity;
    for (const e of list) {
      if (e.road === from.road || solved.has(e.road)) continue;
      const [ax, az] = into(e.road, e.atStart);
      const straight = -(ox * ax + oz * az);
      if (straight < THROUGH_ALIGN) continue;
      const score = straight + (e.road.way.tags.highway === from.road.way.tags.highway ? 1 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = e;
      }
    }
    return best;
  };
  // Mainlines first in a lattice square's build, so ramps land on laid decks: by class, then layer,
  // then length. Today's map takes higher layers first.
  const lengths = new Map(bridges.map((r) => [r, cumulativeLengths(r.pts)[r.pts.length - 1]]));
  const order = OWNER
    ? (a: Road, b: Road) => b.rank - a.rank || b.layer - a.layer || lengths.get(b)! - lengths.get(a)!
    : (a: Road, b: Road) => b.layer - a.layer;
  for (const seed of [...bridges].sort(order)) {
    if (solved.has(seed)) continue;
    const chain: DeckStep[] = [deckStep(seed, deckKey(seed, true))!];
    let simple = true;
    // Walk back to the chain's start.
    for (;;) {
      const step = chain[0];
      const other = through(step.startKey, { road: step.road, atStart: !step.reverse });
      if (!other) break;
      const prev = deckStep(other.road, deckKey(other.road, !other.atStart));
      if (!prev || chain.some((x) => x.road === prev.road)) {
        // In a lattice square's build, a chain that comes back on itself (ramps looping round to the
        // mainline) ends at that joint; today's map solves the seed run alone.
        if (!OWNER || !prev) simple = false;
        break;
      }
      chain.unshift(prev);
    }
    // …and forward to its end.
    if (simple) {
      for (;;) {
        const step = chain[chain.length - 1];
        const other = through(step.endKey, { road: step.road, atStart: step.reverse });
        if (!other) break;
        const next = deckStep(other.road, step.endKey);
        if (!next || chain.some((x) => x.road === next.road)) {
          if (!OWNER || !next) simple = false;
          break;
        }
        chain.push(next);
      }
    }

    if (!simple) {
      // A branch or a loop: solve this run on its own rather than inventing a joint grade.
      solved.add(seed);
      const h0 = endHeight(seed, true);
      const h1 = endHeight(seed, false);
      const s = cumulativeLengths(seed.pts);
      const dirs = directions(seed.pts);
      const pins = new Map<number, number>([[0, h0], [seed.pts.length - 1, h1]]);
      addPin(seed, 0);
      addPin(seed, seed.pts.length - 1);
      const bounds = deckBounds(index, terrain, seed.pts, s, dirs, h0, h1, seed.pts.map(() => seed), pins);
      seed.heights = [...deckProfile(s, h0, h1, bounds, pins)];
      continue;
    }

    // Lay the chain's runs head to tail, keeping a map back to each run's own point order.
    const pts: [number, number][] = [];
    const stationRoad: Road[] = [];
    const assign: { road: Road; index: number; station: number }[] = [];
    const pins = new Map<number, number>();
    /** Branch joints the chain runs through (`through`): the ramps there land on its height. */
    const branches: [string, number][] = [];
    for (const step of chain) {
      solved.add(step.road);
      const src = step.reverse ? step.road.pts.slice().reverse() : step.road.pts;
      let base = pts.length;
      let first = 0;
      const lastPoint = pts[pts.length - 1];
      if (lastPoint && endKey(lastPoint[0], lastPoint[1]) === endKey(src[0][0], src[0][1])) {
        first = 1;
        base = pts.length - 1;
        if (at.get(endKey(src[0][0], src[0][1]))!.length >= 3) branches.push([endKey(src[0][0], src[0][1]), base]);
        // A joint that lands on a street or over water is a real constraint: the chain must pass
        // through the pinned height, not relax past it. A plain OSM way split is not — its
        // interpolated height is a guess, and pinning it bends the deck into a step.
        if (ground.has(endKey(src[0][0], src[0][1]))) pins.set(base, ends.get(step.road)![step.reverse ? 1 : 0]);
      }
      for (let j = first; j < src.length; j++) {
        pts.push(src[j]);
        stationRoad.push(step.road);
      }
      for (let j = 0; j < src.length; j++) assign.push({ road: step.road, index: step.reverse ? step.road.pts.length - 1 - j : j, station: base + j });
    }

    const firstStep = chain[0];
    const lastStep = chain[chain.length - 1];
    const last = pts.length - 1;
    const h0 = endHeight(firstStep.road, !firstStep.reverse);
    const h1 = endHeight(lastStep.road, lastStep.reverse);
    pins.set(0, h0);
    pins.set(last, h1);
    const s = cumulativeLengths(pts);
    const dirs = directions(pts);
    const bounds = deckBounds(index, terrain, pts, s, dirs, h0, h1, stationRoad, pins);
    // Where an express span runs under the mainline, hold it a full structure below — but no
    // higher than a steep approach grade allows from a landing, so the span does not stand a
    // metre above the street it lands on and drop back at the last station.
    for (let i = 1; i < last; i++) {
      if (!isShipCanalLower(stationRoad[i])) continue;
      let cap = Infinity;
      for (const [pi, ph] of pins) cap = Math.min(cap, ph + SHIP_CANAL_LANDING_GRADE * Math.abs(s[i] - s[pi]));
      bounds[i] = Math.max(bounds[i], Math.min(stackWant(pts[i][0], pts[i][1]), cap));
    }
    // A ramp that leaves the chain at a branch joint and lands on a street (or on a deck laid
    // before) climbs to the joint at no more than RAMP_GRADE, so the chain stands no higher there
    // than that reach, and rises away from the joint at no more than RAMP_RISE (a ramp chain at its
    // own RAMP_GRADE): a viaduct over flat ground comes down to where its ramps meet the streets,
    // not 40 m over SoDo with 23% ramps. A cap never holds the deck lower than it can descend from
    // a pinned station at RAMP_GRADE, or the cap would stand a step beside the pin.
    let caps: Float64Array | undefined;
    const inChain = new Set(chain.map((c) => c.road));
    const rise = chain.every((c) => c.road.way.tags.highway?.endsWith('_link')) ? RAMP_GRADE : RAMP_RISE;
    for (const [k, i] of branches) {
      // The nearest landing along the branches, in metres of ramp, through any joints (ramps that
      // fork or merge on their way down).
      let reach = Infinity;
      const dist = new Map<string, number>([[k, 0]]);
      const queue: [string, number][] = [[k, 0]];
      while (queue.length) {
        queue.sort((a, b) => b[1] - a[1]);
        const [key, d] = queue.pop()!;
        if (d > dist.get(key)!) continue;
        if (key !== k && ground.has(key)) {
          reach = Math.min(reach, ground.get(key)! + RAMP_GRADE * d);
          continue;
        }
        for (const e of at.get(key) ?? []) {
          if (inChain.has(e.road)) continue;
          const far = deckKey(e.road, !e.atStart);
          const next = d + lengths.get(e.road)!;
          if (next > RAMP_WALK || next >= (dist.get(far) ?? Infinity)) continue;
          dist.set(far, next);
          queue.push([far, next]);
        }
      }
      if (!Number.isFinite(reach)) continue;
      caps ??= new Float64Array(pts.length).fill(Infinity);
      for (let j = 0; j < pts.length; j++) caps[j] = Math.min(caps[j], reach + rise * Math.abs(s[j] - s[i]));
    }
    if (caps) for (const [i, v] of pins) for (let j = 0; j < pts.length; j++) caps[j] = Math.max(caps[j], v - RAMP_GRADE * Math.abs(s[j] - s[i]));
    const h = deckProfile(s, h0, h1, bounds, pins, caps);
    for (const a of assign) a.road.heights[a.index] = h[a.station];
    for (const [i] of pins) {
      for (const a of assign) if (a.station === i) addPin(a.road, a.index);
    }
    for (const [k, i] of branches) {
      ground.set(k, h[i]);
      for (const a of assign) if (a.station === i) addPin(a.road, a.index);
    }
  }
  levelParallelDecks(bridges, pinsByRoad);
  syncJoints(bridges, pinsByRoad);
  levelOverStreets(bridges, index, pinsByRoad);
  // In a lattice square's build, viaducts are laid chain by chain under caps and bounds, then leveled
  // against their other carriageway where the two ride together: where one stretch was leveled
  // and the next was not, the deck kept a 1–3 m step mid-span (the Spokane Street Viaduct beside
  // its ramps). Relax every free station toward its neighbours, keeping landings and joints, and
  // let openUnderpasses dig any street a relaxed span now clears by less.
  if (OWNER) {
    for (const road of bridges) {
      const n = road.pts.length;
      if (road.heights.length !== n || n < 3) continue;
      const pins = pinsByRoad.get(road);
      const h = Float64Array.from(road.heights);
      for (let pass = 0; pass < DECK_KINK_PASSES; pass++) {
        const prev = h.slice();
        for (let i = 1; i < n - 1; i++) if (!pins?.has(i)) h[i] = (prev[i - 1] + 2 * prev[i] + prev[i + 1]) / 4;
      }
      road.heights = [...h];
    }
    syncJoints(bridges, pinsByRoad);
  }
  // The final layout blends the streets that end at a deck's side into its profile.
  const found = landed ? new Map<string, number>() : findLandings(roads, ground);
  if (landed || !found.size) {
    blendStreetJoins(roads, ground, pinsByRoad);
    syncJoints(bridges, pinsByRoad);
  }
  return found;
}

/** Cut the ground out from under every deck, easing up to natural ground beside it. */
function cutUnderDecks(bridges: Road[], terrain: Float32Array, street: Uint8Array) {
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
          const x = X0 + c * CELL;
          const z = Z0 + r * CELL;
          const raw = ((x - ax) * dx + (z - az) * dz) / len2;
          const t = THREE.MathUtils.clamp(raw, 0, 1);
          const d = Math.hypot(x - (ax + dx * t), z - (az + dz * t));
          if (d > reach) continue;
          // A banked deck slopes across its ribbon: cut to the surface over the cell, not to the centreline.
          const bank = br.bank ? THREE.MathUtils.lerp(br.bank[i - 1], br.bank[i], t) : 0;
          const lateral = bank ? ((x - (ax + dx * t)) * -dz + (z - (az + dz * t)) * dx) / Math.sqrt(len2) : 0;
          const deckY = THREE.MathUtils.lerp(br.heights[i - 1], br.heights[i], t) + bank * THREE.MathUtils.clamp(lateral, -half, half) - cut;
          if (street[k]) {
            // The shoulder or sidewalk of a parallel street can stand up through the deck's own
            // lanes. Cut such real pokes down to the deck's surface, easing the cut in over
            // POKE_END_CLEAR from each abutment, where the street's own height is the one the deck
            // lands on: a street cell past a segment's end is not beside the deck at all (the end
            // cap under the deck's last metres), and cutting it to the surface 6 m back dug the dip
            // the deck then landed in.
            const surface = deckY + cut;
            const sCell = along[i - 1] + raw * (along[i] - along[i - 1]);
            const ease = smoothstep(0, POKE_END_CLEAR, Math.min(sCell, along[last] - sCell));
            // Freeway decks stack over their own ramps and express lanes: a street cell above the
            // deck there is the other level, not a poke.
            const freewayDeck = /^(motorway|trunk)/.test(br.way.tags.highway ?? '');
            if (!freewayDeck && ease > 0 && raw >= 0 && raw <= 1 && d <= half - 0.5 && terrain[k] > surface + POKE_MIN && terrain[k] - surface <= POKE_MAX) {
              terrain[k] = THREE.MathUtils.lerp(terrain[k], surface - 0.05, ease);
            }
            continue;
          }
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

// ---------- bridge audit ----------
/**
 * Every build's bridge audit, from the round brief: for each named structure one line with the
 * deck height against the real bridge, the worst drivable step at its ends and at the roads that
 * join it, and counts of holes and trenches; then one city-wide crevice tally. A crevice is a
 * 10 cm step in the drive surface, a lane that falls more than half a metre to the ground, or
 * ground more than 2 m below a deck end within 6 m. The numbers come from the solved heights and
 * the carved terrain, so a regression in the solver shows up on the next `pnpm map:build`.
 */
const AUDIT_STEP = 0.1;
const AUDIT_HOLE = 0.5;
/** …plus this slope (m per m): the steepest street a deck can land on (Seattle's worst are ~25%). */
const AUDIT_STEEP = 0.25;
const AUDIT_TRENCH = 2;
const AUDIT_TRENCH_REACH = 6;
/** A second difference of deck heights over 3 m stations this large is a visible bump (m). */
const AUDIT_KINK = 0.5;
/** A ground road point this far (edge to point) from a query is the surface there. */
const AUDIT_SURFACE = 2.5;
interface AuditLine {
  label: string;
  ways: number[];
  length: number;
  mid: number;
  real: number | null;
  endStep: number;
  jointStep: number;
  junctionStep: number;
  holes: number;
  pokes: number;
  trenches: number;
  water: number;
  where: string;
  kinks: number;
}

export interface BridgeAudit {
  lines: string[];
  summary: string;
  /** Every offending measurement, logged by carveRoads when BRIDGE_AUDIT is set. */
  details: string[];
  counts: { endSteps: number; junctionSteps: number; holes: number; trenches: number; pokes: number; kinks: number };
}

/** Surface height of the ground road a query belongs to, interpolated along its polyline. */
function groundSurface(road: Road, i: number, x: number, z: number): number {
  let best = road.heights[i];
  let bestD = Infinity;
  for (const j of [i - 1, i]) {
    if (j < 0 || j + 1 >= road.pts.length) continue;
    const [ax, az] = road.pts[j];
    const [bx, bz] = road.pts[j + 1];
    const len2 = (bx - ax) ** 2 + (bz - az) ** 2 || 1;
    const t = THREE.MathUtils.clamp(((x - ax) * (bx - ax) + (z - az) * (bz - az)) / len2, 0, 1);
    const d = Math.hypot(x - (ax + (bx - ax) * t), z - (az + (bz - az) * t));
    if (d < bestD) {
      bestD = d;
      best = road.heights[j] + (road.heights[j + 1] - road.heights[j]) * t;
    }
  }
  return best;
}

export function auditBridges(roads: Road[], terrain: Float32Array): BridgeAudit {
  // A 8 m hash of every ground-road point, so a deck end can ask what street it lands on.
  const CELL_A = 8;
  const keyOf = (c: number, r: number) => (c + 4096) * 16384 + (r + 4096);
  const ground = new Map<number, { x: number; z: number; half: number; road: Road; i: number }[]>();
  for (const road of roads) {
    if (road.bridge || road.heights.length !== road.pts.length) continue;
    for (let i = 0; i < road.pts.length; i++) {
      const [x, z] = road.pts[i];
      const k = keyOf(Math.floor(x / CELL_A), Math.floor(z / CELL_A));
      const p = { x, z, half: road.width / 2, road, i };
      const list = ground.get(k);
      if (list) list.push(p);
      else ground.set(k, [p]);
    }
  }
  type GroundPoint = { x: number; z: number; half: number; road: Road; i: number };
  /**
   * The ground road a point belongs to, within `limit` of its roadway's edge: of roadways covering
   * the point, the one whose centreline is nearest (overlapping carriageways split their shared
   * cells that way, see openUnderpasses), else the one whose edge is nearest.
   */
  const nearest = (x: number, z: number, reach: number, limit: number) => {
    let best: GroundPoint | null = null;
    let bestD = Infinity;
    let inside: GroundPoint | null = null;
    let insideD = Infinity;
    const c0 = Math.floor((x - reach) / CELL_A);
    const c1 = Math.floor((x + reach) / CELL_A);
    const r0 = Math.floor((z - reach) / CELL_A);
    const r1 = Math.floor((z + reach) / CELL_A);
    for (let c = c0; c <= c1; c++) {
      for (let r = r0; r <= r1; r++) {
        for (const p of ground.get(keyOf(c, r)) ?? []) {
          const centre = Math.hypot(p.x - x, p.z - z);
          if (centre - p.half < bestD) {
            bestD = centre - p.half;
            best = p;
          }
          if (centre <= p.half && centre < insideD) {
            insideD = centre;
            inside = p;
          }
        }
      }
    }
    if (inside) return { p: inside, d: insideD - inside.half };
    return best && bestD <= limit ? { p: best, d: bestD } : null;
  };
  /** Drivable surface (ground street or terrain) at a point, preferring a street's own profile. */
  const surface = (x: number, z: number, reach: number) => {
    const hit = nearest(x, z, reach, AUDIT_SURFACE);
    return hit ? groundSurface(hit.p.road, hit.p.i, x, z) : sampleGrid(terrain, x, z);
  };
  // A deck that ends at the terrain's edge is the seam with the highway region (or the world
  // edge), not a crevice: the region's own build pins its side to the same height.
  const EDGE = 14;
  const atMapEdge = (x: number, z: number) =>
    x < X0 + EDGE || x > X0 + (COLS - 1) * CELL - EDGE || z < Z0 + EDGE || z > Z0 + (ROWS - 1) * CELL - EDGE;

  const endAt = new Map<string, { road: Road; h: number }[]>();
  for (const road of roads) {
    if (!road.bridge) continue;
    for (const atStart of [true, false]) {
      const [x, z] = atStart ? road.pts[0] : road.pts[road.pts.length - 1];
      const k = endKey(x, z);
      const list = endAt.get(k);
      const e = { road, h: road.heights[atStart ? 0 : road.heights.length - 1] };
      if (list) list.push(e);
      else endAt.set(k, [e]);
    }
  }

  const groups = new Map<string, { label: string; roads: Road[] }>();
  for (const road of roads) {
    if (!road.bridge) continue;
    const label = (road.way.tags['bridge:name'] ?? '').trim() || road.name.trim();
    // The Ship Canal Bridge's express deck is a structure of its own one level down.
    const key = label + (label === 'Ship Canal Bridge' ? (road.layer >= 3 ? '/upper' : '/lower') : '');
    const g = groups.get(key);
    if (g) g.roads.push(road);
    else groups.set(key, { label: key, roads: [road] });
  }

  // Streets and decks that join a deck away from its ends, with the step each leaves.
  const joins = deckJoins(roads, (r, atStart) => r.heights[atStart ? 0 : r.heights.length - 1]);
  const joinsOf = new Map<Road, { step: number; x: number; z: number; who: string }[]>();
  const addJoin = (road: Road, step: number, x: number, z: number, who: string) => {
    const list = joinsOf.get(road);
    if (list) list.push({ step, x, z, who });
    else joinsOf.set(road, [{ step, x, z, who }]);
  };
  for (const j of joins.streets) {
    const who = `${j.other.name || j.other.way.tags.highway} way ${j.other.way.id} end ${j.h.toFixed(2)} deck ${j.host.heights[j.i].toFixed(2)}`;
    addJoin(j.host, Math.abs(j.host.heights[j.i] - j.h), j.x, j.z, who);
  }
  const landedEnds = new Set<string>();
  for (const j of joins.decks) {
    landedEnds.add(`${j.road.way.id}:${j.atStart}`);
    const own = j.road.heights[j.atStart ? 0 : j.road.heights.length - 1];
    addJoin(j.road, Math.abs(own - j.host.heights[j.i]), j.x, j.z, `ramp end ${own.toFixed(2)} on way ${j.host.way.id} deck ${j.host.heights[j.i].toFixed(2)}`);
  }
  const lines: string[] = [];
  const details: string[] = [];
  const named: AuditLine[] = [];
  const counts = { endSteps: 0, junctionSteps: 0, holes: 0, trenches: 0, pokes: 0, kinks: 0 };
  let worstStep = 0;
  let worstWhere = '';
  for (const [key, group] of groups) {
    const out: AuditLine = {
      label: key, ways: [], length: 0, mid: 0, real: null, endStep: 0, jointStep: 0, junctionStep: 0,
      holes: 0, trenches: 0, pokes: 0, water: Infinity, where: '', kinks: 0,
    };
    const published = publishedDeck(out.label.replace(/\/(?:upper|lower)$/, ''));
    if (published !== null) out.real = published - (key.endsWith('/lower') ? SHIP_CANAL_STACK : 0);
    const waterHeights: number[] = [];
    let longest = 0;
    for (const road of group.roads) {
      if (!out.ways.includes(road.way.id)) out.ways.push(road.way.id);
      const half = road.width / 2;
      const n = road.pts.length;
      let along = 0;
      for (let i = 1; i < n; i++) along += Math.hypot(road.pts[i][0] - road.pts[i - 1][0], road.pts[i][1] - road.pts[i - 1][1]);
      out.length += along;
      // Pokes: ground standing up through the deck's own lanes (the cap of a street that ends at
      // the deck, an unlowered bank). The deck cut lowers terrain under it; ground above the
      // surface is a ramp for the wheels.
      const cum = cumulativeLengths(road.pts);
      for (let i = 0; i < n; i++) {
        if (cum[i] < DECK_CUT_FADE + 1 || along - cum[i] < DECK_CUT_FADE + 1) continue;
        const a = road.pts[Math.max(0, i - 1)];
        const b = road.pts[Math.min(n - 1, i + 1)];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
        const ux = (b[0] - a[0]) / len;
        const uz = (b[1] - a[1]) / len;
        let high = 0;
        for (const f of [-0.8, 0, 0.8]) {
          const t = sampleGrid(terrain, road.pts[i][0] - uz * f * half, road.pts[i][1] + ux * f * half);
          high = Math.max(high, t - (road.heights[i] + (road.bank?.[i] ?? 0) * f * half));
        }
        if (high > AUDIT_STEP) {
          out.pokes++;
          if (out.pokes % 8 === 1) details.push(`poke ${out.label} ${high.toFixed(2)} m @ ${Math.round(road.pts[i][0])},${Math.round(road.pts[i][1])} way ${road.way.id}`);
        }
      }
      if (along > longest) {
        longest = along;
        out.mid = road.heights[Math.floor(n / 2)] ?? 0;
      }
      // Deck kinks: a vertical step in the solved profile (a clipped end diving to the bed, a
      // joint that did not meet). The relaxation lays a smooth curve; a second difference past
      // AUDIT_KINK over the 3 m stations is a step, not curvature.
      for (let i = 1; i < n - 1; i++) {
        const kink = Math.abs(road.heights[i - 1] - 2 * road.heights[i] + road.heights[i + 1]);
        if (kink > out.kinks) out.kinks = kink;
        if (kink > AUDIT_KINK) {
          details.push(`kink ${out.label} ${kink.toFixed(2)} m @ ${Math.round(road.pts[i][0])},${Math.round(road.pts[i][1])} h ${road.heights[i - 1].toFixed(2)}/${road.heights[i].toFixed(2)}/${road.heights[i + 1].toFixed(2)} way ${road.way.id}`);
        }
      }
      for (let i = 0; i < n; i++) {
        const [x, z] = road.pts[i];
        if (overWater(terrain, road, x, z)) waterHeights.push(road.heights[i] - LAKE_LEVEL);
      }
      // Junction steps: a street that ends at the deck's side, or another deck's ramp that
      // starts there. Each must meet the deck flush, as deckOpenings' own opening assumes.
      for (const e of joinsOf.get(road) ?? []) {
        if (e.step > out.junctionStep) {
          out.junctionStep = e.step;
          if (e.step > AUDIT_STEP) out.where = `${Math.round(e.x)},${Math.round(e.z)} (${e.who})`;
        }
        if (e.step > AUDIT_STEP) details.push(`junction ${out.label} ${e.step.toFixed(2)} m @ ${Math.round(e.x)},${Math.round(e.z)} ${e.who}`);
      }
      // Ends: a joint with another deck (a shared OSM node) or an abutment on the ground.
      for (const atStart of [true, false]) {
        const i = atStart ? 0 : n - 1;
        const j = atStart ? Math.min(1, n - 1) : Math.max(0, n - 2);
        const [x, z] = road.pts[i];
        const bkey = endKey(x, z);
        const shared = endAt.get(bkey)!.length > 1;
        // A ramp that starts on another deck's side was audited with the junctions.
        if (landedEnds.has(`${road.way.id}:${atStart}`)) continue;
        const h = road.heights[i];
        if (!shared && atMapEdge(x, z)) continue;
        if (shared) {
          const spread = Math.max(...endAt.get(bkey)!.map((e) => e.h)) - Math.min(...endAt.get(bkey)!.map((e) => e.h));
          out.jointStep = Math.max(out.jointStep, spread);
          continue;
        }
        const len = Math.hypot(x - road.pts[j][0], z - road.pts[j][1]) || 1;
        const ux = (x - road.pts[j][0]) / len;
        const uz = (z - road.pts[j][1]) / len;
        const step = Math.abs(h - surface(x, z, half + 4));
        if (step > out.endStep) {
          out.endStep = step;
          if (step > AUDIT_STEP) out.where = `${Math.round(x)},${Math.round(z)}`;
        }
        if (step > AUDIT_STEP) {
          counts.endSteps++;
          details.push(`end ${out.label} ${step.toFixed(2)} m @ ${Math.round(x)},${Math.round(z)} deck ${h.toFixed(2)} surface ${surface(x, z, half + 4).toFixed(2)} way ${road.way.id}`);
        }
        // Holes: the lane past the end falls away from the deck faster than any street climbs.
        let hole = false;
        for (const lat of [-half / 2, 0, half / 2]) {
          for (const d of [0.5, 1.5, 3]) {
            const qx = x + ux * d - uz * lat;
            const qz = z + uz * d + ux * lat;
            if (surface(qx, qz, 2) < h - AUDIT_HOLE - AUDIT_STEEP * d) hole = true;
          }
        }
        if (hole) {
          out.holes++;
          details.push(`hole ${out.label} @ ${Math.round(x)},${Math.round(z)} deck ${h.toFixed(2)} way ${road.way.id}`);
        }
        // Trenches: a pit or notch in the deck end's own footprint (or just past it). Ground
        // farther out is the natural bank; the deck cut keeps its footprint within 0.3 m, so a
        // 2 m dip inside it is an artifact. The shore beside an abutment is not a trench.
        let trench = false;
        for (let o = -AUDIT_TRENCH_REACH; o <= AUDIT_TRENCH_REACH && !trench; o += 1) {
          for (const side of [1, -1] as const) {
            for (let lat = half + 0.5; lat <= half + 4 && !trench; lat += 1) {
              const qx = x + ux * o - uz * side * lat;
              const qz = z + uz * o + ux * side * lat;
              const t = sampleGrid(terrain, qx, qz);
              if (t < LAKE_LEVEL - 0.5 || h - t <= AUDIT_TRENCH) continue;
              // A bank that keeps falling is the natural shore or hillside. A notch has ground
              // that comes back up within 3 m out from the deck.
              const beyond = sampleGrid(terrain, qx - uz * side * 3, qz + ux * side * 3);
              if (beyond < h - AUDIT_TRENCH) continue;
              // A depression that opens into water 2 m away is the shoreline, not a pit.
              let shore = false;
              for (const [ax, az] of [[2, 0], [-2, 0], [0, 2], [0, -2]]) {
                if (sampleGrid(terrain, qx + ax, qz + az) < LAKE_LEVEL - 0.5) shore = true;
              }
              if (shore) continue;
              trench = true;
              details.push(`trench ${out.label} ${(h - t).toFixed(2)} m below @ ${Math.round(qx)},${Math.round(qz)} deck ${h.toFixed(2)} ground ${t.toFixed(2)}`);
            }
          }
        }
        if (trench) out.trenches++;
      }
    }
    if (waterHeights.length >= 5) {
      const sorted = waterHeights.slice().sort((a, b) => a - b);
      out.mid = LAKE_LEVEL + sorted[Math.floor(sorted.length / 2)];
      out.water = sorted[0];
    } else out.water = -1;
    if (out.junctionStep > AUDIT_STEP) counts.junctionSteps++;
    if (out.kinks > AUDIT_KINK) counts.kinks++;
    counts.holes += out.holes;
    counts.trenches += out.trenches;
    if (out.pokes > 0) counts.pokes++;
    if (out.endStep > worstStep) {
      worstStep = out.endStep;
      worstWhere = `${out.label} @ ${out.where}`;
    }
    if (out.label) named.push(out);
  }
  named.sort((a, b) => b.length - a.length);
  for (const out of named) {
    const real = out.real === null ? '-' : `${out.real.toFixed(1)} (${out.mid - out.real >= 0 ? '+' : ''}${(out.mid - out.real).toFixed(1)})`;
    lines.push(
      `bridge audit: ${out.label} [${out.ways.length} way${out.ways.length === 1 ? '' : 's'}] ${Math.round(out.length)} m, deck ${out.mid.toFixed(1)} real ${real}, ` +
        `ends ${out.endStep.toFixed(2)}, joints ${out.jointStep.toFixed(2)}, junctions ${out.junctionStep.toFixed(2)}, ` +
        `holes ${out.holes}, trenches ${out.trenches}, pokes ${out.pokes}, kinks ${out.kinks.toFixed(2)}` +
        `${out.water >= 0 ? `, water clearance ${out.water.toFixed(1)}` : ''}${out.endStep > AUDIT_STEP || out.junctionStep > AUDIT_STEP ? ` — ${out.where}` : ''}`,
    );
  }
  const summary =
    `bridge crevices city-wide: ${counts.endSteps} stepped ends, ${counts.junctionSteps} decks with a stepped junction, ` +
    `${counts.holes} hole ends, ${counts.trenches} trench ends, ${counts.pokes} decks with ground through the lanes, ${counts.kinks} deck kinks across ` +
    `${[...groups.values()].reduce((n, g) => n + g.roads.length, 0)} deck runs` +
    `${worstStep > AUDIT_STEP ? ` (worst end step ${worstStep.toFixed(2)} m @ ${worstWhere})` : ''}`;
  return { lines, summary, details, counts };
}

/** |cos| of the angle above which another road runs alongside rather than across. */
const ALONGSIDE = 0.8;

/**
 * Road segments by grid cell: distances to the nearest other road (junction detection, posts),
 * roads crossing or covering a point. Ground roads only, or with `bridges` the decks alone.
 */
export class SegmentIndex {
  private readonly cellSize = 16;
  private readonly cells = new Map<string, number[]>();
  private readonly segs: { x1: number; z1: number; x2: number; z2: number; half: number; way: number; h1: number; h2: number; layer: number }[] = [];

  constructor(private readonly bridges = false) {}

  add(road: Road) {
    if (road.bridge !== this.bridges) return;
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
   * The nearest road that isn't `way` (-1: any road): how far the point clears its roadway edge
   * (m, negative: on it) and its surface height there. d is Infinity with no road within 32 m.
   */
  nearest(x: number, z: number, way: number): { d: number; h: number } {
    let best = Infinity;
    let h = NaN;
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        for (const id of this.cells.get(`${cx + dx},${cz + dz}`) ?? []) {
          const s = this.segs[id];
          if (s.way === way) continue;
          const vx = s.x2 - s.x1;
          const vz = s.z2 - s.z1;
          const t = THREE.MathUtils.clamp(((x - s.x1) * vx + (z - s.z1) * vz) / (vx * vx + vz * vz || 1), 0, 1);
          const d = Math.hypot(x - (s.x1 + vx * t), z - (s.z1 + vz * t)) - s.half;
          if (d < best) {
            best = d;
            h = s.h1 + (s.h2 - s.h1) * t;
          }
        }
      }
    }
    return { d: best, h };
  }

  /**
   * How far (m) the point clears the edge of the nearest road that isn't `way` (-1: any road).
   * With `across` (a unit direction), only roads that cross it count, not ones running alongside;
   * with `level`, only roads whose surface there is within `level.reach` of `level.y`.
   */
  clearance(x: number, z: number, way: number, across?: [number, number], level?: { y: number; reach: number }): number {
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
          if (level && !(Math.abs(s.h1 + (s.h2 - s.h1) * t - level.y) <= level.reach)) continue;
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
/** SDOT's brick crosswalks (Pioneer Square, the Market) and its rainbow ones (Capitol Hill). */
const CROSSWALK_BRICK = new THREE.Color('#8e4c3a');
const RAINBOW = ['#d8342c', '#ee8a2a', '#f0cf34', '#3f9a4a', '#2f62b5', '#7a3f9a'].map((c) => new THREE.Color(c));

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
  /** Deck cross slope (m per m toward +n): the surface at lateral offset o is h + bank * o. */
  bank: number;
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
    return { x, z, nx: -dz, nz: dx, dx, dz, h: road.heights[i], bank: road.bank?.[i] ?? 0, kerb };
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

/** A road joins a deck at its level when its surface is within this far (m) of the deck's. */
const OPENING_LEVEL = 0.35;

/** Overlapping roadways within this far (m) of one level share their lanes: the parapet between them opens. */
const OVERLAP_OPEN_LEVEL = 1.5;

/** A deck's edges and centre line are sampled this often (m) for where another deck lies over them. */
const COVER_STEP = 0.25;
/** A point this close (m) beyond a ribbon's end still counts as on it: ways that meet end to end leave no seam. */
const COVER_SEAM = 0.1;

/** Merge overlapping or touching intervals into a sorted, disjoint list. */
function mergeGaps(gaps: [number, number][]): [number, number][] {
  const merged: [number, number][] = [];
  for (const gap of gaps.slice().sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && gap[0] <= last[1] + 0.01) last[1] = Math.max(last[1], gap[1]);
    else merged.push([...gap]);
  }
  return merged;
}

/** The parts of [a, b] that no interval of `open` (sorted, disjoint) covers. */
function closedRuns(open: [number, number][], a: number, b: number): [number, number][] {
  const runs: [number, number][] = [];
  let from = a;
  for (const [o0, o1] of open) {
    if (o1 <= from) continue;
    if (o0 >= b) break;
    if (o0 > from) runs.push([from, o0]);
    from = Math.max(from, o1);
  }
  if (b - from > 1e-6) runs.push([from, b]);
  return runs;
}

/** The station a fraction t of the way from a to b. */
function lerpStation(a: Station, b: Station, t: number): Station {
  if (t <= 0) return a;
  if (t >= 1) return b;
  const mix = (p: number, q: number) => p + (q - p) * t;
  return { x: mix(a.x, b.x), z: mix(a.z, b.z), nx: mix(a.nx, b.nx), nz: mix(a.nz, b.nz), dx: mix(a.dx, b.dx), dz: mix(a.dz, b.dz), h: mix(a.h, b.h), bank: mix(a.bank, b.bank), kerb: mix(a.kerb, b.kerb) };
}

/**
 * Is lateral offset `lateral` (+n positive) on a deck's surface, a fraction t from station i-1 to
 * i? Its own width, or the strip trimDeckLaps left it.
 */
function onDeck(road: Road, i: number, t: number, lateral: number): boolean {
  if (!road.trim) return Math.abs(lateral) <= road.width / 2;
  const [plus, minus] = road.trim;
  return lateral <= plus[i - 1] + (plus[i] - plus[i - 1]) * t && -lateral <= minus[i - 1] + (minus[i] - minus[i - 1]) * t;
}

/** Where (x, z) projects onto a road's segment i (pts[i-1] to pts[i]): 0 at its start, 1 at its end. */
function alongSegment(road: Road, i: number, x: number, z: number): number {
  const [ax, az] = road.pts[i - 1];
  const [bx, bz] = road.pts[i];
  const vx = bx - ax;
  const vz = bz - az;
  return ((x - ax) * vx + (z - az) * vz) / (vx * vx + vz * vz || 1);
}

/** A deck this far (m) or more above a deck it overlaps at one level stands a ledge in that deck's lanes. */
const LAP_TRIM_STEP = 0.15;
/** Lateral sampling (m) for where a deck's edge starts to lie over a lower deck. */
const LAP_TRIM_PITCH = 0.25;
/** A side trim that would leave less deck than this (m) wide is a crossing, not a side overlap. */
const LAP_TRIM_KEEP = 3;

/**
 * Two city decks whose ribbons overlap at one level and still disagree after the junction plane
 * (a street leaving the junction at a sharp angle and climbing away: Terry Ave beside Hubbell Pl
 * at Pike, its landing on the hillside inside the plane's zone) stood the higher deck's edge over
 * the lower deck's lanes, a 1.15 m ledge across Hubbell. The higher deck's side is trimmed back
 * to the lower deck's edge, so they meet at a drop beside the lanes, as two streets at different
 * levels do. A station with both edges over the lower deck crosses it, and is left whole for the
 * junction plane; so is one the trim would leave under LAP_TRIM_KEEP wide.
 *
 * Freeway decks the same, against a lower freeway deck that leaves or joins them at a shared
 * node (a gore) and runs alongside too low for a car to pass under (within UNDERPASS_HEADROOM):
 * past the gore of exit 163B (6th Ave S, Forest St), I-5 southbound's 19.5 m ribbon climbs away
 * over the first half of the off-ramp diverging beneath it, and a car on the ramp rode up onto
 * the mainline's edge and off it. Freeway decks stacked over lanes that do not branch off them
 * there (I-5's express lanes) keep their width.
 *
 * With `outsideBends` (the road-height solver), a point past a segment's joint counts only on the
 * outside of the bend; the old deck chain keeps the wider test its decks were laid against.
 */
export function trimDeckLaps(roads: Road[], outsideBends = false): { decks: number; stations: number } {
  const city = trimLaps(roads.filter(isCityDeck), OVERLAP_OPEN_LEVEL, false, outsideBends);
  const freeway = trimLaps(roads.filter(isFreewayDeck), UNDERPASS_HEADROOM, true, outsideBends);
  return { decks: city.decks + freeway.decks, stations: city.stations + freeway.stations };
}

/** trimDeckLaps over one set of decks, against lower decks of the set within `level` (m) — with `gore`, only those sharing an end node. */
function trimLaps(decks: Road[], level: number, gore: boolean, outsideBends: boolean): { decks: number; stations: number } {
  const cover = new DeckCover(decks);
  const atEnd = new Map<string, Road[]>();
  for (const r of decks) {
    for (const [x, z] of [r.pts[0], r.pts[r.pts.length - 1]]) {
      const key = endKey(x, z);
      const list = atEnd.get(key);
      if (list) list.push(r);
      else atEnd.set(key, [r]);
    }
  }
  let trimmed = 0;
  let stations = 0;
  for (const road of decks) {
    // A deck solved metro-wide keeps that solve's trim (layPinned).
    if (PINNED.has(road.way.id)) continue;
    const half = road.width / 2;
    const n = road.pts.length;
    const plus = new Array<number>(n).fill(half);
    const minus = new Array<number>(n).fill(half);
    const branches = new Set([road.pts[0], road.pts[n - 1]].flatMap(([x, z]) => atEnd.get(endKey(x, z)) ?? []));
    let any = false;
    for (let i = 0; i < n; i++) {
      const a = road.pts[Math.max(0, i - 1)];
      const b = road.pts[Math.min(n - 1, i + 1)];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      const nx = -(b[1] - a[1]) / len;
      const nz = (b[0] - a[0]) / len;
      const [x, z] = road.pts[i];
      const bank = road.bank?.[i] ?? 0;
      const overLower = (o: number) =>
        cover.lapping(x + nx * o, z + nz * o, road.heights[i] + bank * o, road, outsideBends ? 'outside' : 'joint', level).some((hit) => hit.rise <= -LAP_TRIM_STEP && (!gore || branches.has(hit.road)));
      // Both edges over the lower deck: this deck crosses it, which is the junction plane's to settle.
      const lapPlus = overLower(half);
      const lapMinus = overLower(-half);
      if (lapPlus === lapMinus) continue;
      // Keep the deck from its clear edge across to where the lower deck begins, which may be past
      // the centre line (a half width below zero: the kept strip lies all on the other side).
      const side = lapPlus ? 1 : -1;
      let edge = half;
      for (let o = -half; o <= half + 1e-6; o += LAP_TRIM_PITCH) {
        if (!overLower(side * o)) continue;
        edge = o - LAP_TRIM_PITCH;
        break;
      }
      if (edge + half < LAP_TRIM_KEEP) continue;
      (side > 0 ? plus : minus)[i] = edge;
      any = true;
      stations++;
    }
    if (!any) continue;
    road.trim = [plus, minus];
    trimmed++;
  }
  return { decks: trimmed, stations };
}

/**
 * Where a city deck's edges and centre line lie on another deck's ribbon at its own level: the
 * edge a crossing street's lanes run across, the centre line it paints over. Those stretches get
 * no parapet, no fascia and no paint; everywhere else the deck keeps them, so a parapet only
 * ever stands at the edge of the drivable surface. It is exact geometry (the other ribbon's own
 * width and heading), not a radius around the node.
 */
class DeckCover {
  private readonly cells = new Map<number, { road: Road; i: number }[]>();
  private readonly continuing = new Map<Road, Set<Road>>();

  constructor(decks: Road[]) {
    for (const road of decks) {
      if (road.heights.length !== road.pts.length) continue;
      const reach = road.width / 2;
      for (let i = 1; i < road.pts.length; i++) {
        const [ax, az] = road.pts[i - 1];
        const [bx, bz] = road.pts[i];
        for (let cx = Math.floor((Math.min(ax, bx) - reach) / 16); cx <= Math.floor((Math.max(ax, bx) + reach) / 16); cx++) {
          for (let cz = Math.floor((Math.min(az, bz) - reach) / 16); cz <= Math.floor((Math.max(az, bz) + reach) / 16); cz++) {
            const list = this.cells.get((cx + 4096) * 8192 + cz + 4096);
            if (list) list.push({ road, i });
            else this.cells.set((cx + 4096) * 8192 + cz + 4096, [{ road, i }]);
          }
        }
      }
    }
  }

  /** The ways that carry this one straight on from one of its ends: the same road, not a cross street. */
  private continuations(self: Road): Set<Road> {
    const found = this.continuing.get(self);
    if (found) return found;
    const set = new Set<Road>();
    this.continuing.set(self, set);
    const n = self.pts.length;
    for (const [i, j] of [[0, 1], [n - 1, n - 2]]) {
      const [x, z] = self.pts[i];
      const ox = self.pts[j][0] - x;
      const oz = self.pts[j][1] - z;
      const olen = Math.hypot(ox, oz) || 1;
      for (const { road } of this.cells.get((Math.floor(x / 16) + 4096) * 8192 + Math.floor(z / 16) + 4096) ?? []) {
        if (road === self) continue;
        const m = road.pts.length;
        for (const [k, l] of [[0, 1], [m - 1, m - 2]]) {
          if (Math.hypot(road.pts[k][0] - x, road.pts[k][1] - z) > 0.6) continue;
          const bx = road.pts[l][0] - x;
          const bz = road.pts[l][1] - z;
          if ((ox * bx + oz * bz) / (olen * (Math.hypot(bx, bz) || 1)) < -0.9) set.add(road);
        }
      }
    }
    return set;
  }

  /**
   * Whether another way is this deck split at a joint: one of the same name, except a divided
   * street's carriageways side by side, two decks whose parapets stood in each other's lanes: two
   * street spans over a covered freeway (Montlake Blvd over SR 520), and two oneway ways of the
   * name heading opposite ways (15th Ave W's carriageways converging onto the Ballard Bridge).
   */
  private sameDeck(self: Road, road: Road): boolean {
    if (self.name === '' || road.name !== self.name || (self.overCover && road.overCover)) return false;
    if (!self.oneway || !road.oneway) return true;
    const ux = self.pts[self.pts.length - 1][0] - self.pts[0][0];
    const uz = self.pts[self.pts.length - 1][1] - self.pts[0][1];
    const vx = road.pts[road.pts.length - 1][0] - road.pts[0][0];
    const vz = road.pts[road.pts.length - 1][1] - road.pts[0][1];
    return ux * vx + uz * vz > -0.5 * Math.hypot(ux, uz) * Math.hypot(vx, vz);
  }

  /** True when the point (x, z) at height h lies on another deck's ribbon within OVERLAP_OPEN_LEVEL of it. */
  covers(x: number, z: number, h: number, self: Road): boolean {
    const same = this.continuations(self);
    for (const { road, i } of this.cells.get((Math.floor(x / 16) + 4096) * 8192 + Math.floor(z / 16) + 4096) ?? []) {
      if (road === self || road.way.id === self.way.id || same.has(road) || this.sameDeck(self, road)) continue;
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      const vx = bx - ax;
      const vz = bz - az;
      const len2 = vx * vx + vz * vz || 1;
      const len = Math.sqrt(len2);
      const t = ((x - ax) * vx + (z - az) * vz) / len2;
      // A ribbon ends square at its last station; the seam where two ways meet must not read as a gap.
      if (t < -COVER_SEAM / len || t > 1 + COVER_SEAM / len) continue;
      const tc = Math.min(1, Math.max(0, t));
      const lateral = ((x - ax - vx * t) * -vz + (z - az - vz * t) * vx) / len;
      if (!onDeck(road, i, tc, lateral)) continue;
      const surface = road.heights[i - 1] + (road.heights[i] - road.heights[i - 1]) * tc
        + (road.bank ? (road.bank[i - 1] + (road.bank[i] - road.bank[i - 1]) * tc) * lateral : 0);
      if (Math.abs(surface - h) <= OVERLAP_OPEN_LEVEL) return true;
    }
    return false;
  }

  /**
   * Every other deck's ribbon the point lies on within `level` (m) of height h, with how far its
   * surface stands off h (`rise`: above h is positive). `bends` also counts the outside of a
   * ribbon's bends, which a point sampled square off one segment never reaches: 'joint' any point
   * past a segment's joint, 'outside' only one beyond both segments there.
   */
  lapping(x: number, z: number, h: number, self: Road, bends: false | 'joint' | 'outside' = false, level = OVERLAP_OPEN_LEVEL): { road: Road; diff: number; rise: number }[] {
    const same = this.continuations(self);
    const out: { road: Road; diff: number; rise: number }[] = [];
    for (const { road, i } of this.cells.get((Math.floor(x / 16) + 4096) * 8192 + Math.floor(z / 16) + 4096) ?? []) {
      if (road === self || road.way.id === self.way.id || same.has(road) || this.sameDeck(self, road)) continue;
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      const vx = bx - ax;
      const vz = bz - az;
      const len2 = vx * vx + vz * vz || 1;
      const len = Math.sqrt(len2);
      const t = ((x - ax) * vx + (z - az) * vz) / len2;
      // With `bends`, past a segment's end too where it bends into the next one: the ribbon turns
      // round the joint, and a point outside the bend lies beyond both segments. With 'outside', a
      // point past the joint but alongside the next segment is that segment's to judge (read at
      // this one's end height it was a ledge that is not there, trimming Pike St's deck where
      // Hubbell Pl meets it). A way's own first and last stations end it square.
      const first = i === 1 || (bends === 'outside' && alongSegment(road, i - 1, x, z) <= 1);
      const last = i === road.pts.length - 1 || (bends === 'outside' && alongSegment(road, i + 1, x, z) >= 0);
      if (bends ? (t < 0 && first) || (t > 1 && last) : t < 0 || t > 1) continue;
      const tc = Math.min(1, Math.max(0, t));
      const ox = x - ax - vx * tc;
      const oz = z - az - vz * tc;
      const across = (ox * -vz + oz * vx) / len;
      const lateral = tc === t ? across : Math.sign(across) * Math.hypot(ox, oz);
      if (!onDeck(road, i, tc, lateral)) continue;
      const surface = road.heights[i - 1] + (road.heights[i] - road.heights[i - 1]) * tc
        + (road.bank ? (road.bank[i - 1] + (road.bank[i] - road.bank[i - 1]) * tc) * lateral : 0);
      if (Math.abs(surface - h) <= level) out.push({ road, diff: Math.abs(surface - h), rise: surface - h });
    }
    return out;
  }

  /** Along-deck intervals (m) where the left edge, the right edge and the centre line are covered. */
  coverage(road: Road, st: Station[], along: Float64Array, half: number) {
    const left: [number, number][] = [];
    const right: [number, number][] = [];
    const centre: [number, number][] = [];
    const edge = half - PARAPET_THICK / 2;
    const mark = (list: [number, number][], from: number, to: number) => {
      const last = list[list.length - 1];
      if (last && from <= last[1] + 1e-6) last[1] = to;
      else list.push([from, to]);
    };
    for (let i = 1; i < st.length; i++) {
      const len = along[i] - along[i - 1];
      const steps = Math.max(1, Math.ceil(len / COVER_STEP));
      for (let k = 0; k < steps; k++) {
        const s = lerpStation(st[i - 1], st[i], (k + 0.5) / steps);
        const from = along[i - 1] + (len * k) / steps;
        const to = along[i - 1] + (len * (k + 1)) / steps;
        for (const [list, o] of [[left, edge], [right, -edge], [centre, 0]] as const) {
          if (this.covers(s.x + s.nx * o, s.z + s.nz * o, s.h + s.bank * o, road)) mark(list, from, to);
        }
      }
    }
    return { left, right, centre };
  }
}

/**
 * Audit: wherever two city decks of different roads overlap at one level, how far apart are their
 * two surfaces? A crossing that is not laid on one plane leaves a ledge the car climbs or drops
 * off (Pine over Boren stood up to 1.9 m off before the junction planes).
 */
export function auditDeckLedges(roads: Road[]): { summary: string; details: string[]; ledges: number; pairs: number } {
  const decks = roads.filter(isCityDeck);
  const cover = new DeckCover(decks);
  const worst = new Map<string, { a: Road; b: Road; diff: number; x: number; z: number }>();
  const id = new Map(decks.map((r, k) => [r, k]));
  for (const road of decks) {
    const half = road.width / 2;
    for (let i = 0; i < road.pts.length; i++) {
      const a = road.pts[Math.max(0, i - 1)];
      const b = road.pts[Math.min(road.pts.length - 1, i + 1)];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      const nx = -(b[1] - a[1]) / len;
      const nz = (b[0] - a[0]) / len;
      for (const f of [-1, -0.5, 0, 0.5, 1]) {
        // A side trimDeckLaps pulled in is sampled at its own edge.
        const o = f * (road.trim ? road.trim[f >= 0 ? 0 : 1][i] : half);
        const x = road.pts[i][0] + nx * o;
        const z = road.pts[i][1] + nz * o;
        for (const hit of cover.lapping(x, z, road.heights[i] + (road.bank?.[i] ?? 0) * o, road)) {
          const p = id.get(road)!;
          const q = id.get(hit.road)!;
          const key = p < q ? `${p}:${q}` : `${q}:${p}`;
          const seen = worst.get(key);
          if (!seen || hit.diff > seen.diff) worst.set(key, { a: road, b: hit.road, diff: hit.diff, x, z });
        }
      }
    }
  }
  const pairs = [...worst.values()];
  const ledges = pairs.filter((p) => p.diff > AUDIT_STEP);
  const label = (r: Road) => `${r.name || r.way.tags.highway} ${r.way.id}`;
  const details = ledges.sort((p, q) => q.diff - p.diff).map((p) => `ledge ${p.diff.toFixed(2)} m @ ${Math.round(p.x)},${Math.round(p.z)} ${label(p.a)} x ${label(p.b)}`);
  return {
    summary: `deck overlaps: ${pairs.length} pairs of decks share ground at one level, ${ledges.length} with a ledge over ${AUDIT_STEP.toFixed(2)} m` +
      `${ledges.length ? ` (worst ${ledges[0].diff.toFixed(2)} m @ ${Math.round(ledges[0].x)},${Math.round(ledges[0].z)} ${label(ledges[0].a)} x ${label(ledges[0].b)})` : ''}`,
    details,
    ledges: ledges.length,
    pairs: pairs.length,
  };
}

/**
 * Openings in a deck's edge where another road joins or crosses it at deck level. The gap is the
 * other road's half-width plus sidewalk, projected along the deck. A road passing underneath a
 * viaduct is not a junction and leaves the parapet and fascia closed. Returns merged intervals
 * along the deck (m), so a four-way deck crossing counts once per deck run.
 */
function deckOpenings(road: Road, spans: RoadSpan[], along: Float64Array, city: boolean): [number, number][] {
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
    // A city deck meets another deck exactly (DeckCover): only ground streets are tested here.
    if (city && other.bridge) continue;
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
    // A road whose ribbon overlaps this deck's shares its lanes (the two carriageways of one
    // street mapped as a deck and a ground road, a ramp that runs on the mainline): a parapet
    // between them would stand in the lanes. Open the edge along the whole overlap.
    const overlap = (road.width + other.width) / 2 - 0.5;
    for (let i = 0; i < road.pts.length; i++) {
      let near = Infinity;
      let nj = 0;
      for (let j = 0; j < other.pts.length; j++) {
        const d2 = (road.pts[i][0] - other.pts[j][0]) ** 2 + (road.pts[i][1] - other.pts[j][1]) ** 2;
        if (d2 < near) {
          near = d2;
          nj = j;
        }
      }
      if (near < overlap * overlap && Math.abs(road.heights[i] - other.heights[nj]) <= OVERLAP_OPEN_LEVEL) {
        gaps.push([Math.max(0, along[i] - 2), Math.min(total, along[i] + 2)]);
      }
    }
    const hb = road.heights[bi];
    const ho = other.heights[oi];
    // A street below (or a deck above) is not a junction; only a shared deck level breaks the
    // edge. A ramp running alongside a metre lower is a drop the parapet must keep closed.
    if (!Number.isFinite(hb) || !Number.isFinite(ho) || Math.abs(hb - ho) > OPENING_LEVEL) continue;
    const [bx, bz] = dirAt(road, bi);
    const [ox, oz] = dirAt(other, oi);
    const sin = Math.abs(bx * oz - bz * ox);
    const gap = Math.min(30, (other.width / 2 + other.sidewalk + 1) / Math.max(0.5, sin));
    gaps.push([Math.max(0, along[bi] - gap), Math.min(total, along[bi] + gap)]);
  }
  return mergeGaps(gaps);
}

/** Two decks meeting end to end within this angle (cosine) run on as one road: their joint is mitred. */
const JOINT_MITRE_COS = Math.cos((40 * Math.PI) / 180);

/**
 * Each deck end that runs straight on into another deck (the best-aligned pair at a shared node),
 * with the joint's tangent: the mean of the two ways' headings there, in this deck's direction.
 * Each ribbon ends square to its own last segment, so at a bend the two ends left a wedge open on
 * the outside of it, as wide as the half width times the bend's tangent: half a metre where an
 * I-90 ramp turns 9° at a joint, a gap a wheel ray fell through to the ground 15 m below.
 */
function deckJoints(decks: Road[]): Map<Road, [[number, number] | null, [number, number] | null]> {
  /** A deck end: where it is and the unit heading from there into the deck. */
  type End = { road: Road; start: boolean; x: number; z: number; h: number; ux: number; uz: number };
  const at = new Map<string, End[]>();
  for (const road of decks) {
    const n = road.pts.length;
    if (n < 2) continue;
    for (const start of [true, false]) {
      const [x, z] = road.pts[start ? 0 : n - 1];
      const [bx, bz] = road.pts[start ? 1 : n - 2];
      const len = Math.hypot(bx - x, bz - z) || 1;
      const key = endKey(x, z);
      const end = { road, start, x, z, h: road.heights[start ? 0 : n - 1], ux: (bx - x) / len, uz: (bz - z) / len };
      const list = at.get(key);
      if (list) list.push(end);
      else at.set(key, [end]);
    }
  }
  const out = new Map<Road, [[number, number] | null, [number, number] | null]>();
  for (const ends of at.values()) {
    // Ends heading apart (u·u' near -1) carry one road straight through the node.
    const best = (e: End) => {
      let pick: End | null = null;
      let cos = JOINT_MITRE_COS;
      for (const o of ends) {
        if (o === e || o.road === e.road || Math.hypot(o.x - e.x, o.z - e.z) > 0.05 || !(Math.abs(o.h - e.h) <= OPENING_LEVEL)) continue;
        const c = -(e.ux * o.ux + e.uz * o.uz);
        if (c > cos) {
          cos = c;
          pick = o;
        }
      }
      return pick;
    };
    for (const e of ends) {
      const o = best(e);
      if (!o || best(o) !== e) continue;
      // The through heading, leaving the node into e's deck; along e's travel it flips at its end.
      let tx = e.ux - o.ux, tz = e.uz - o.uz;
      const len = Math.hypot(tx, tz) || 1;
      tx /= len;
      tz /= len;
      const pair = out.get(e.road) ?? [null, null];
      pair[e.start ? 0 : 1] = e.start ? [tx, tz] : [-tx, -tz];
      out.set(e.road, pair);
    }
  }
  return out;
}

/**
 * Road markings and bridge decks. The roadway, curbs and sidewalks themselves are drawn by
 * the terrain shader from the street field, so corners and junctions come out clean.
 */
export function buildStreetMesh(
  roads: Road[], markings: MeshData, decks: MeshData, freeways?: Set<Road>,
  /** Each crosswalk painted, at its centre (for the fidelity log). */
  painted?: { x: number; z: number; kind: string }[],
  /** The marking a crosswalk centred here gets (scripts/lib/streetscape.ts); every approach is a ladder without it. */
  crosswalkStyle?: (x: number, z: number) => 'ladder' | 'parallel' | 'brick' | 'rainbow' | 'none',
): { openings: number; runs: number } {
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
    const lead = leadLength(road);

    /** Paint a strip between lateral offsets o0..o1 (+n = right of travel), skipping junctions. */
    const paint = (o0: number, o1: number, color: THREE.Color, dash?: { on: number; period: number }) => {
      let along = lead;
      for (let i = 1; i < st.length; i++) {
        const a = st[i - 1];
        const b = st[i];
        const t0 = along;
        along += Math.hypot(b.x - a.x, b.z - a.z);
        if (a.kerb < 0.95 || b.kerb < 0.95) continue;
        // A median wall standing inside the ribbon is the road's edge: no paint past it.
        const edge = road.edge;
        if (edge && (Math.max(o0, o1) > Math.min(edge[0][i - 1], edge[0][i]) || -Math.min(o0, o1) > Math.min(edge[1][i - 1], edge[1][i]))) continue;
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
      const quad = (cx: number, cz: number, y: number, s: Station, halfAlong: number, o0: number, o1: number, color = WHITE) =>
        markings.quad(
          markings.vert(cx + s.nx * o0 - s.dx * halfAlong, y, cz + s.nz * o0 - s.dz * halfAlong, color),
          markings.vert(cx + s.nx * o0 + s.dx * halfAlong, y, cz + s.nz * o0 + s.dz * halfAlong, color),
          markings.vert(cx + s.nx * o1 + s.dx * halfAlong, y, cz + s.nz * o1 + s.dz * halfAlong, color),
          markings.vert(cx + s.nx * o1 - s.dx * halfAlong, y, cz + s.nz * o1 - s.dz * halfAlong, color),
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
        const style = crosswalkStyle?.(base.x, base.z) ?? 'ladder';
        if (style === 'none') continue;
        painted?.push({ x: base.x, z: base.z, kind: style });
        const span: [number, number] = [-road.width / 2 + 0.3, road.width / 2 - 0.3];
        if (style === 'parallel') {
          // Two transverse lines, the crossing between them.
          for (const along of [-1, 1]) quad(base.x + base.dx * along * (CROSSWALK_LENGTH / 2), base.z + base.dz * along * (CROSSWALK_LENGTH / 2), y, base, 0.15, span[0], span[1]);
        } else if (style === 'brick') {
          quad(base.x, base.z, y, base, CROSSWALK_LENGTH / 2, span[0], span[1], CROSSWALK_BRICK);
          for (const along of [-1, 1]) quad(base.x + base.dx * along * (CROSSWALK_LENGTH / 2), base.z + base.dz * along * (CROSSWALK_LENGTH / 2), y + 0.002, base, 0.1, span[0], span[1]);
        } else {
          const bars = Math.max(2, Math.floor((road.width - 0.6) / CROSSWALK_PITCH));
          for (let k = 0; k < bars; k++) {
            const o = -road.width / 2 + 0.3 + (k + 0.5) * ((road.width - 0.6) / bars);
            quad(base.x, base.z, y, base, CROSSWALK_LENGTH / 2, o - CROSSWALK_BAR / 2, o + CROSSWALK_BAR / 2, style === 'rainbow' ? RAINBOW[k % RAINBOW.length] : WHITE);
          }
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
  const cover = new DeckCover(roads.filter((r) => r.bridge));
  const joints = deckJoints(roads.filter((r) => r.bridge));
  for (const road of roads) {
    if (!road.bridge) continue;
    const half = road.width / 2;
    const st = stations(road, index);
    // Where the deck runs on into the next way at a bend, both end on the joint's mitre line.
    for (const [i, t] of [[0, joints.get(road)?.[0]], [st.length - 1, joints.get(road)?.[1]]] as const) {
      if (!t) continue;
      const s = st[i];
      const cos = t[0] * s.dx + t[1] * s.dz;
      s.nx = -t[1] / cos;
      s.nz = t[0] / cos;
    }
    const along = cumulativeLengths(road.pts);
    const lead = leadLength(road);
    const freeway = !!freeways?.has(road);
    // A city deck opens its edges and drops its paint exactly where another deck's ribbon lies
    // over them; freeway decks and the Ship Canal Bridge keep their per-junction openings.
    const city = !freeway && !/^(motorway|trunk)/.test(road.way.tags.highway ?? '');
    const gaps = deckOpenings(road, spans, along, city);
    const lap = city ? cover.coverage(road, st, along, half) : null;
    const openLeft = mergeGaps([...gaps, ...(lap?.left ?? [])]);
    const openRight = mergeGaps([...gaps, ...(lap?.right ?? [])]);
    openings += gaps.length + (lap ? lap.left.length + lap.right.length : 0);
    if (openLeft.length || openRight.length) runs++;
    /** The station at along-distance d inside segment i, for a run that starts or ends mid-segment. */
    const at = (i: number, d: number) => lerpStation(st[i - 1], st[i], (d - along[i - 1]) / (along[i] - along[i - 1] || 1));
    /** Deck surface at lateral offset o of a station. */
    const surface = (s: Station, o: number) => s.h + s.bank * o;
    // Half widths per station on the +n and -n sides: trimDeckLaps may have pulled a side in.
    const reach = road.trim ?? [st.map(() => half), st.map(() => half)];
    /** Is the side (+1: +n) trimmed at either end of segment i? There the edge is a drop onto a lower deck. */
    const trimmedAt = (i: number, side: number) => reach[side > 0 ? 0 : 1][i - 1] < half - 1e-6 || reach[side > 0 ? 0 : 1][i] < half - 1e-6;
    for (let i = 1; i < st.length; i++) {
      const a = st[i - 1];
      const b = st[i];
      const [ap, bp, am, bm] = [reach[0][i - 1], reach[0][i], reach[1][i - 1], reach[1][i]];
      const aLeft = decks.vert(a.x + a.nx * ap, surface(a, ap), a.z + a.nz * ap, ASPHALT_COLOR);
      const bLeft = decks.vert(b.x + b.nx * bp, surface(b, bp), b.z + b.nz * bp, ASPHALT_COLOR);
      const bRight = decks.vert(b.x - b.nx * bm, surface(b, -bm), b.z - b.nz * bm, ASPHALT_COLOR);
      const aRight = decks.vert(a.x - a.nx * am, surface(a, -am), a.z - a.nz * am, ASPHALT_COLOR);
      if (Math.abs(a.bank) > 1e-4 || Math.abs(b.bank) > 1e-4) {
        // A banked ribbon twists between stations: one quad would put its diagonal over the centre
        // line and bury the paint. Two halves meeting on the centre line keep it on the surface.
        const aMid = decks.vert(a.x, a.h, a.z, ASPHALT_COLOR);
        const bMid = decks.vert(b.x, b.h, b.z, ASPHALT_COLOR);
        decks.quad(aLeft, bLeft, bMid, aMid);
        decks.quad(aMid, bMid, bRight, aRight);
      } else decks.quad(aLeft, bLeft, bRight, aRight);
      // The fascia under each edge, except where a road joins the deck there; a trimmed edge is
      // a drop onto the lower deck beside it and always gets its face.
      for (const [side, open] of [[1, openLeft], [-1, openRight]] as const) {
        const [ra, rb] = side > 0 ? [ap, bp] : [am, bm];
        const runs: [number, number][] = trimmedAt(i, side) ? [[along[i - 1], along[i]]] : closedRuns(open, along[i - 1], along[i]);
        for (const [r0, r1] of runs) {
          const p = at(i, r0);
          const q = at(i, r1);
          const op = side * (ra + ((rb - ra) * (r0 - along[i - 1])) / (along[i] - along[i - 1] || 1));
          const oq = side * (ra + ((rb - ra) * (r1 - along[i - 1])) / (along[i] - along[i - 1] || 1));
          const top = (s: Station, o: number) => decks.vert(s.x + s.nx * o, surface(s, o), s.z + s.nz * o, FASCIA_COLOR);
          const foot = (s: Station, o: number) => decks.vert(s.x + s.nx * o, surface(s, o) - DECK_FASCIA, s.z + s.nz * o, FASCIA_COLOR);
          if (side > 0) decks.quad(top(p, op), top(q, oq), foot(q, oq), foot(p, op));
          else decks.quad(top(p, op), foot(p, op), foot(q, oq), top(q, oq));
        }
      }
      const foot = (s: Station, o: number) => decks.vert(s.x + s.nx * o, surface(s, o) - DECK_FASCIA, s.z + s.nz * o, FASCIA_COLOR);
      decks.quad(foot(a, ap), foot(b, bp), foot(b, -bm), foot(a, -am));
    }
    // Low parapets: they keep the car on the deck and read as a bridge edge from the park.
    // A freeway deck gets the swept jersey wall laid after this mesh instead; a second wall at
    // the same edge would z-fight and read as two barriers.
    if (!freeway) {
      for (const [side, open] of [[1, openLeft], [-1, openRight]] as const) {
        const inner = side * (half - PARAPET_THICK);
        const outer = side * half;
        for (let i = 1; i < st.length; i++) {
          // A trimmed edge stands back off another deck's lanes: no parapet in the air over them.
          if (trimmedAt(i, side)) continue;
          for (const [r0, r1] of closedRuns(open, along[i - 1], along[i])) {
            const a = at(i, r0);
            const b = at(i, r1);
            const post = (s: Station, o: number, lift: number, color: THREE.Color) => decks.vert(s.x + s.nx * o, surface(s, o) + lift, s.z + s.nz * o, color);
            decks.quad(
              post(a, inner, 0, PARAPET_COLOR), post(b, inner, 0, PARAPET_COLOR),
              post(b, inner, PARAPET_HEIGHT, PARAPET_COLOR), post(a, inner, PARAPET_HEIGHT, PARAPET_COLOR),
            );
            decks.quad(
              post(a, outer, 0, PARAPET_COLOR), post(a, outer, PARAPET_HEIGHT, PARAPET_COLOR),
              post(b, outer, PARAPET_HEIGHT, PARAPET_COLOR), post(b, outer, 0, PARAPET_COLOR),
            );
            decks.quad(
              post(a, inner, PARAPET_HEIGHT, PARAPET_TOP), post(b, inner, PARAPET_HEIGHT, PARAPET_TOP),
              post(b, outer, PARAPET_HEIGHT, PARAPET_TOP), post(a, outer, PARAPET_HEIGHT, PARAPET_TOP),
            );
          }
        }
      }
    }
    // The street paint continues over the deck: a blank grey slab reads as a car park.
    const line = (o0: number, o1: number, color: THREE.Color, open: [number, number][] = []) => {
      for (let i = 1; i < st.length; i++) {
        if (Math.abs(o0) > 1 && trimmedAt(i, o0)) continue;
        for (const [r0, r1] of closedRuns(open, along[i - 1], along[i])) {
          const a = at(i, r0);
          const b = at(i, r1);
          markings.quad(
            markings.vert(a.x + a.nx * o0, surface(a, o0) + MARK_LIFT, a.z + a.nz * o0, color),
            markings.vert(b.x + b.nx * o0, surface(b, o0) + MARK_LIFT, b.z + b.nz * o0, color),
            markings.vert(b.x + b.nx * o1, surface(b, o1) + MARK_LIFT, b.z + b.nz * o1, color),
            markings.vert(a.x + a.nx * o1, surface(a, o1) + MARK_LIFT, a.z + a.nz * o1, color),
          );
        }
      }
    };
    const dashLine = (o: number, color: THREE.Color) => {
      for (let i = 1; i < st.length; i++) {
        if ((lead + (along[i - 1] + along[i]) / 2) % 12 >= 3) continue;
        const a = st[i - 1];
        const b = st[i];
        markings.quad(
          markings.vert(a.x + a.nx * (o - 0.07), surface(a, o - 0.07) + MARK_LIFT, a.z + a.nz * (o - 0.07), color),
          markings.vert(b.x + b.nx * (o - 0.07), surface(b, o - 0.07) + MARK_LIFT, b.z + b.nz * (o - 0.07), color),
          markings.vert(b.x + b.nx * (o + 0.07), surface(b, o + 0.07) + MARK_LIFT, b.z + b.nz * (o + 0.07), color),
          markings.vert(a.x + a.nx * (o + 0.07), surface(a, o + 0.07) + MARK_LIFT, a.z + a.nz * (o + 0.07), color),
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
        line(-0.22, -0.1, YELLOW, lap?.centre);
        line(0.1, 0.22, YELLOW, lap?.centre);
      }
      if (road.width >= 7) {
        line(-half + PARAPET_THICK + 0.17, -half + PARAPET_THICK + 0.3, WHITE, lap ? openRight : []);
        line(half - PARAPET_THICK - 0.3, half - PARAPET_THICK - 0.17, WHITE, lap ? openLeft : []);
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
 *
 * The flood reaches as far as the ramps do, so a lattice square's build reads the way ids from
 * CellPlan.freeways, the same flood run once over the whole metro extract: the I-5 express
 * lanes' reversible ramps meet the freeway only beyond a Green Lake cell's read area, and would
 * lose their walls and lamps in that cell but keep them in its neighbour.
 */
export function freewayRoads(roads: Road[]): Set<Road> {
  const ids = BUILD_CELL ? new Set(JSON.parse(readFileSync(BUILD_CELL.freeways, 'utf8')) as number[]) : freewayWays([...new Set(roads.map((r) => r.way))]);
  return new Set(roads.filter((r) => ids.has(r.way.id)));
}

/** freewayRoads' flood over OSM ways: the ids of the I-5/I-90 carriageways and every link reached from them. */
export function freewayWays(ways: OsmWay[]): Set<number> {
  const byNode = new Map<number, OsmWay[]>();
  for (const way of ways) {
    for (const node of new Set(way.nodes)) {
      const list = byNode.get(node);
      if (list) list.push(way);
      else byNode.set(node, [way]);
    }
  }
  const selected = new Set<number>();
  const queue: OsmWay[] = [];
  for (const way of ways) {
    const tags = way.tags;
    if (!/^(motorway|trunk)$/.test(tags.highway ?? '')) continue;
    const refs = (tags.ref ?? '').toUpperCase().replace(/-/g, ' ').split(';');
    if (!refs.some((r) => FREEWAY_REF.test(r.trim()))) continue;
    selected.add(way.id);
    queue.push(way);
  }
  while (queue.length) {
    const way = queue.pop()!;
    for (const node of way.nodes) {
      for (const other of byNode.get(node) ?? []) {
        if (selected.has(other.id) || !/^(motorway_link|trunk_link)$/.test(other.tags.highway ?? '')) continue;
        selected.add(other.id);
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
export const EDGE_REACH = 12;
/** A barricade at a cell's open side stands this far (m) inside the line at its nearest corner. */
const EDGE_INSET = 1;
/** A run crossing an open side more obliquely than this (cosine to the side's normal, ~72°) runs along the edge, not off it: no barricade. */
const EDGE_CROSS_COS = 0.3;
const BARRICADE_ORANGE = new THREE.Color('#f26a1b');
const BARRICADE_WHITE = new THREE.Color('#f2f0ea');
const BARRICADE_LEG = new THREE.Color('#5c5a55');
/** Rails of a Type III barricade: [bottom, top] above the road (m). Solid boxes, not panels. */
const BARRICADE_RAILS: [number, number][] = [[0.45, 0.75], [0.85, 1.15], [1.25, 1.55]];
const BARRICADE_DEPTH = 0.25;
/** Width (m) of each orange or white stripe across a rail. */
const BARRICADE_STRIPE = 0.9;

/**
 * Grid sides with nothing drivable beyond them: no rectangle of the highway region extends past
 * AREA there, so a road cut by the map edge would run off the end of the world into the far
 * field (which has no colliders).
 */
function openSides() {
  const beyond = (past: (r: (typeof REGION_RECTS)[number]) => boolean, alongLon: boolean) =>
    REGION_RECTS.some((r) => past(r) && (alongLon ? r.west < AREA.east && r.east > AREA.west : r.south < AREA.north && r.north > AREA.south));
  return {
    north: !beyond((r) => r.north > AREA.north, true),
    south: !beyond((r) => r.south < AREA.south, true),
    west: !beyond((r) => r.west < AREA.west, false),
    east: !beyond((r) => r.east > AREA.east, false),
  };
}

/**
 * A striped ROAD CLOSED barricade across every road run the map edge cuts on an open side, and
 * across every deck end that cannot land (Road.closed), in the collidable deck layer: the city
 * ends at a closed road, not a drop. In a lattice square's build the grid edge is halo it does not emit; its
 * map edge is where a run crosses one of the cell's sides with no map beyond (OPEN_EDGES), and the
 * barricade stands there, square across the run and wholly on the cell's side of the line.
 */
export function buildEdgeBarricades(roads: Road[], decks: MeshData): { ends: number; sides: number } {
  const open = openSides();
  const x1 = X0 + (COLS - 1) * CELL;
  const z1 = Z0 + (ROWS - 1) * CELL;
  const atOpenEdge = (x: number, z: number) =>
    (open.west && x - X0 < EDGE_REACH) || (open.east && x1 - x < EDGE_REACH)
    || (open.north && z - Z0 < EDGE_REACH) || (open.south && z1 - z < EDGE_REACH);
  /** A barricade across a road `width` wide at (x, z), height h; (dx, dz) along the road. */
  const barricade = (x: number, z: number, dx: number, dz: number, h: number, width: number) => {
    const nx = -dz; // across the road
    const nz = dx;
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
    const half = width / 2 + 0.3;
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
  };
  let ends = 0;
  let sides = 0;
  for (const road of roads) {
    if (road.pts.length < 2 || road.heights.length !== road.pts.length) continue;
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : road.pts.length - 1;
      const [x, z] = road.pts[i];
      if (!atOpenEdge(x, z) && !road.closed?.[e]) continue;
      const [ox, oz] = road.pts[e === 0 ? 1 : road.pts.length - 2];
      const len = Math.hypot(x - ox, z - oz) || 1;
      barricade(x, z, (x - ox) / len, (z - oz) / len, road.heights[i], road.width);
      ends++;
    }
    if (!OPEN_EDGES.length) continue;
    const cum = cumulativeLengths(road.pts);
    for (let i = 1; i < road.pts.length; i++) {
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      for (const [ex0, ez0, ex1, ez1] of OPEN_EDGES) {
        // The sides are axis-aligned: where does this step cross the line, and inside the stretch?
        const vertical = ex0 === ex1;
        const [a, b, line] = vertical ? [ax, bx, ex0] : [az, bz, ez0];
        if ((a - line) * (b - line) >= 0) continue;
        const t = (line - a) / (b - a);
        const along = vertical ? az + (bz - az) * t : ax + (bx - ax) * t;
        if (along < Math.min(vertical ? ez0 : ex0, vertical ? ez1 : ex1) || along > Math.max(vertical ? ez0 : ex0, vertical ? ez1 : ex1)) continue;
        const seg = cum[i] - cum[i - 1];
        // Back into the cell far enough that the whole board, square across the run, clears the line.
        const inward = owns(ax, az) ? -1 : 1;
        const ux = (bx - ax) / seg;
        const uz = (bz - az) / seg;
        const cos = Math.abs(vertical ? ux : uz);
        if (cos < EDGE_CROSS_COS) continue;
        const half = road.width / 2 + 0.3;
        const back = (EDGE_INSET + BARRICADE_DEPTH / 2 + half * Math.sqrt(1 - cos * cos)) / cos;
        const s = THREE.MathUtils.clamp(cum[i - 1] + seg * t + inward * back, 0, cum[cum.length - 1]);
        let k = 1;
        while (k < cum.length - 1 && cum[k] < s) k++;
        const f = (s - cum[k - 1]) / ((cum[k] - cum[k - 1]) || 1);
        const [px, pz] = road.pts[k - 1];
        const [qx, qz] = road.pts[k];
        const len = Math.hypot(qx - px, qz - pz) || 1;
        barricade(px + (qx - px) * f, pz + (qz - pz) * f, (qx - px) / len, (qz - pz) / len, road.heights[k - 1] + (road.heights[k] - road.heights[k - 1]) * f, road.width);
        sides++;
      }
    }
  }
  return { ends, sides };
}

/**
 * The median walls openUnderpasses planned (Road.median). A concrete barrier stands on the line
 * between the two carriageways, except where a deck lying on the high side covers it (the lanes go
 * on onto the deck); where they step, a retaining face goes from the line down into the low ground,
 * the high side drives on a slab beside it (the terrain under it is the low side's: see
 * planMedians), and caps close the fill at the ends. The barrier and the face go in the audited
 * soup as kind 'median'; the slab and caps, under the lanes, straight into the decks.
 */
function layMedians(roads: Road[], soup: BarrierSoup, decks: MeshData) {
  const covers = new BarrierRoadIndex();
  roads.forEach((road, i) => {
    if (road.bridge) covers.add(road, i);
  });
  /** One quad, wound to face `out`. */
  const quad = (mesh: WallSink, v: [number, number, number][], color: THREE.Color, out: [number, number, number]) => {
    const ux = v[1][0] - v[0][0], uy = v[1][1] - v[0][1], uz = v[1][2] - v[0][2];
    const wx = v[2][0] - v[0][0], wy = v[2][1] - v[0][1], wz = v[2][2] - v[0][2];
    const q = v.map(([x, y, z]) => mesh.vert(x, y, z, color));
    if ((uy * wz - uz * wy) * out[0] + (uz * wx - ux * wz) * out[1] + (ux * wy - uy * wx) * out[2] >= 0) mesh.quad(q[0], q[1], q[2], q[3]);
    else mesh.quad(q[3], q[2], q[1], q[0]);
  };
  /** A slab's height at fraction f of its width. */
  const slabAt = (slab: number[], f: number) => {
    const p = f * (slab.length - 1);
    const k = Math.min(slab.length - 2, Math.floor(p));
    return slab[k] + (slab[k + 1] - slab[k]) * (p - k);
  };
  soup.kind = 'median';
  soup.road = -1;
  for (const road of roads) {
    for (const { stations } of road.median ?? []) {
      const barrier = stations.map((s) => ({ x: s.x + s.mx * s.shift, z: s.z + s.mz * s.shift, h: s.base, nx: s.mx, nz: s.mz }));
      // Open where it still stands within MEDIAN_LANE_CLEAR of a deck's lanes (the lane audit's box)
      // at its level: a ramp merging onto the high side across the line.
      const open = barrier.map((j) => covers.near(j.x, j.z, -1, 12).some((o) => o.distance - MEDIAN_HALF < o.half - 1.4 + MEDIAN_LANE_CLEAR && o.h > j.h - 0.3 && o.h < j.h + MEDIAN_TOP + 0.1));
      // Beside an opening the barrier turns down into the ground, like a flared end: a car brushing
      // along either face slides past instead of meeting an end cap.
      const along = cumulativeLengths(barrier.map((j): [number, number] => [j.x, j.z]));
      const gap = barrier.map((_, i) => Math.min(...barrier.map((__, k) => (open[k] ? Math.abs(along[i] - along[k]) : Infinity))));
      let run: WallStation[] = [];
      barrier.forEach((j, i) => {
        if (!open[i]) run.push({ ...j, h: j.h - MEDIAN_TOP * Math.max(0, 1 - gap[i] / MEDIAN_TURNDOWN) });
        if (open[i] || i === barrier.length - 1) {
          sweepWall(soup, run, 0);
          run = [];
        }
      });
      /** A point `o` along a station's normal, at height y. */
      const at = (s: MedianStation, o: number, y: number): [number, number, number] => [s.x + s.mx * o, y, s.z + s.mz * o];
      // Under a deck lying on the high side across the face, the face stops under the deck, which
      // carries the lanes on over the drop: far enough under it to stay below the deck's lanes
      // (the lane audit's box starts 0.15 m over a segment's lower end) where the deck climbs.
      const faceTop = stations.map((s) => {
        if (!s.step) return 0;
        const decksOver = covers.hits(s.x + s.mx * s.step.out, s.z + s.mz * s.step.out, -1).map((hit) => hit.h).filter((h) => Math.abs(h - s.step!.slab[0]) < OVERLAP_OPEN_LEVEL);
        return Math.min(s.step.slab[0], ...decksOver.map((h) => h - 0.3));
      });
      for (let i = 1; i < stations.length; i++) {
        const a = stations[i - 1];
        const b = stations[i];
        if (!a.step || !b.step) continue;
        const out: [number, number, number] = [a.mx + b.mx, 0, a.mz + b.mz];
        quad(soup, [at(a, a.step.out, a.step.foot), at(b, b.step.out, b.step.foot), at(b, b.step.out, faceTop[i]), at(a, a.step.out, faceTop[i - 1])], BARRIER_CONCRETE, out);
        // The slab: out to the face under a cantilevered barrier, then across the high side.
        if (a.step.out > 0 || b.step.out > 0) quad(decks, [at(a, a.step.out, a.step.slab[0]), at(b, b.step.out, b.step.slab[0]), at(b, 0, b.step.slab[0]), at(a, 0, a.step.slab[0])], ASPHALT_COLOR, [0, 1, 0]);
        const strips = Math.max(a.step.slab.length, b.step.slab.length) - 1;
        for (let k = 0; k < strips; k++) {
          const corner = (s: MedianStation, f: number) => at(s, -s.step!.width * f, slabAt(s.step!.slab, f));
          quad(decks, [corner(a, k / strips), corner(b, k / strips), corner(b, (k + 1) / strips), corner(a, (k + 1) / strips)], ASPHALT_COLOR, [0, 1, 0]);
        }
      }
      // Caps across the fill where the step begins and ends.
      stations.forEach((s, i) => {
        if (!s.step) return;
        const before = stations[i - 1]?.step;
        const after = stations[i + 1]?.step;
        if (before && after) return;
        // Facing out of the run, away from its neighbour.
        const o = stations[before ? i - 1 : i + 1] ?? s;
        const w = s.step.width;
        quad(decks, [at(s, s.step.out, s.step.foot), at(s, -w, s.step.foot), at(s, -w, s.step.slab[s.step.slab.length - 1]), at(s, s.step.out, s.step.slab[0])], BARRIER_CONCRETE, [s.x - o.x, 0, s.z - o.z]);
      });
    }
  }
}

/**
 * Jersey walls along both edges of every core freeway and ramp, with the region's lane sweep as
 * the acceptance gate. A span the sweep finds inside a live lane is banned and the wall is laid
 * again around the opening, so a ramp merge can never carry a wall across its own lane. A median
 * wall (layMedians) is a road's edge where it stands inside the ribbon: no edge wall there.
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
  layMedians(roads, soup, decks);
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
  const bans = new Map<number, BarrierBan[]>();
  roads.forEach((road, i) => {
    if (!road.edge) return;
    const list = ([1, -1] as const).map((side) => ({ side, stations: Uint8Array.from(road.edge![side > 0 ? 0 : 1], (e) => (e < road.width / 2 - 0.01 ? 1 : 0)) }));
    bans.set(i, list);
  });
  lay(bans);
  let audit = auditLaneClearance(roads, soup);
  let passes = 0;
  let reopened = 0;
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

// ---------- closed sidewalks ----------
/** Streets people walk (scripts/lib/tables.ts SIDEWALK): the classes whose sides closeSidewalks judges. */
const FOOT_STREET = /^(primary|secondary|tertiary|unclassified|residential)$/;
/** The motorway network, besides the I-5/I-90 set (freewayRoads): SR 520, the SR 99 approaches. */
const MOTORWAY = /^motorway(_link)?$/;
/** A walker this close (m) past a freeway's or deck's roadway edge is on its shoulder, at its jersey wall or parapet. */
const WALK_REACH = 1.5;
/** Ground within this (m) of the freeway surface beside the walk is that freeway's shoulder or pad. */
const WALK_LEVEL = 1.5;
/** Ground beside a freeway this far (m) below the walker's own street: the trench or cut it drops into. */
const WALK_DROP = 1;
/** A deck this high (m) over the walk is overhead: people walk under it (I-5's colonnade, the viaduct's streets). */
const WALK_HEADROOM = 4;
/** The lines a walker keeps (src/streetlife.ts WALK_EDGE_MIN past the curb; the back of the walk less this). */
const WALK_INNER = 1.7;
const WALK_BACK = 0.3;
/** Unwalkable runs shorter than this (m) stay open, unless they reach the road's end (its corner): a sample grazing a ramp's flare. */
const CLOSED_RUN = 6;
/** A road shorter than this (m) is a stub (a junction to a bridge's abutment): one blocked station closes its side. */
const CLOSED_STUB = 12;
const BLOCKER_CELL = 16;
/** Ends of two freeways or decks this close (m) join; an end joining none lands on a street (a terminal). */
const TERMINAL_JOIN = 3;
/** A walk within the street's own half width and sidewalk plus this (m) of a terminal is its mouth, crossed at grade. */
const TERMINAL_CLEAR = 4;

type WalkBlock = 'freeway' | 'deck' | 'water';

export interface ClosedSidewalks {
  /** Sides judged (two per walked street with heights), sides with a closed stretch, by what closed most of it, and their closed length (m). */
  sides: number;
  closed: number;
  by: Record<WalkBlock, number>;
  length: number;
  /** Closed stretches, longest first: "name (x, z) +n freeway 62 m". */
  where: string[];
}

/**
 * Where each walked street really has a sidewalk. A walk that runs on a freeway's shoulder or
 * pad, against its jersey wall or over the cut it drops into, at the edge of (or under a low)
 * deck, or on water is not one: that stretch of that side is closed (Road.walkClosed) and nobody
 * walks it (src/streetlife.ts). OSM draws the frontage streets along I-5 a few metres off its
 * ribbon, so the walk on their freeway side lay on the freeway. Needs the final terrain (where a
 * walker stands is its height) and every road's final heights. `water(x, z, h)`: ground of
 * height h at (x, z) is under water.
 */
export function closeSidewalks(roads: Road[], terrain: Float32Array, freeways: Set<Road>, water: (x: number, z: number, h: number) => boolean): ClosedSidewalks {
  interface Seg { x1: number; z1: number; x2: number; z2: number; h1: number; h2: number; half: number; deck: boolean; freeway: boolean; road: Road }
  const segs: Seg[] = [];
  const cells = new Map<number, number[]>();
  const key = (cx: number, cz: number) => (cx + 32768) * 65536 + cz + 32768;
  const blockers = roads.filter((road) => (road.bridge || freeways.has(road) || MOTORWAY.test(road.way.tags.highway ?? '')) && road.heights.length === road.pts.length);
  // A blocker's terminals: ends that land on a street rather than on another freeway or deck (a
  // ramp's foot, a bridge's abutment at a junction). Their mouths are crossed at grade.
  const ends = blockers.flatMap((road) => [road.pts[0], road.pts[road.pts.length - 1]].map((p) => ({ p, road })));
  const terminals = new Map<Road, [number, number][]>();
  for (const e of ends) {
    if (ends.some((o) => o.road !== e.road && Math.hypot(o.p[0] - e.p[0], o.p[1] - e.p[1]) < TERMINAL_JOIN)) continue;
    const list = terminals.get(e.road);
    if (list) list.push(e.p);
    else terminals.set(e.road, [e.p]);
  }
  for (const road of blockers) {
    const freeway = freeways.has(road) || MOTORWAY.test(road.way.tags.highway ?? '');
    const half = road.width / 2;
    const reach = half + WALK_REACH;
    for (let i = 1; i < road.pts.length; i++) {
      const [x1, z1] = road.pts[i - 1];
      const [x2, z2] = road.pts[i];
      const id = segs.push({ x1, z1, x2, z2, h1: road.heights[i - 1], h2: road.heights[i], half, deck: road.bridge, freeway, road }) - 1;
      for (let cz = Math.floor((Math.min(z1, z2) - reach) / BLOCKER_CELL); cz <= Math.floor((Math.max(z1, z2) + reach) / BLOCKER_CELL); cz++) {
        for (let cx = Math.floor((Math.min(x1, x2) - reach) / BLOCKER_CELL); cx <= Math.floor((Math.max(x1, x2) + reach) / BLOCKER_CELL); cx++) {
          const list = cells.get(key(cx, cz));
          if (list) list.push(id);
          else cells.set(key(cx, cz), [id]);
        }
      }
    }
  }

  /**
   * What makes the walk at (x, z), ground height hp, on street `self` (height hs, heading dx, dz)
   * unwalkable. Alongside a freeway: its level, or the cut beside it; alongside a deck: its edge or
   * a deck low over the walk. Across one, away from its mouth: standing on it.
   */
  const blocked = (self: Road, x: number, z: number, hp: number, hs: number, dx: number, dz: number): WalkBlock | null => {
    if (water(x, z, hp)) return 'water';
    const mouth = self.width / 2 + self.sidewalk + TERMINAL_CLEAR;
    for (const id of cells.get(key(Math.floor(x / BLOCKER_CELL), Math.floor(z / BLOCKER_CELL))) ?? []) {
      const s = segs[id];
      // The street's own deck where it becomes a bridge is not beside it.
      if (s.road === self || (self.name && s.road.name === self.name)) continue;
      const vx = s.x2 - s.x1;
      const vz = s.z2 - s.z1;
      const len2 = vx * vx + vz * vz || 1;
      const t = THREE.MathUtils.clamp(((x - s.x1) * vx + (z - s.z1) * vz) / len2, 0, 1);
      if (Math.hypot(x - s.x1 - vx * t, z - s.z1 - vz * t) - s.half > WALK_REACH) continue;
      const h = s.h1 + (s.h2 - s.h1) * t;
      const alongside = Math.abs(vx * dx + vz * dz) >= ALONGSIDE * Math.sqrt(len2);
      let shut: boolean;
      if (alongside) shut = s.deck ? h - hp < WALK_HEADROOM && h - hp > -WALK_LEVEL : Math.abs(hp - h) < WALK_LEVEL || hp < hs - WALK_DROP;
      // A ramp meeting the street at a junction crosses its walk, as real ones do.
      else shut = Math.abs(hp - h) < WALK_LEVEL && !(terminals.get(s.road) ?? []).some(([ex, ez]) => Math.hypot(ex - x, ez - z) < mouth);
      if (shut) return s.freeway ? 'freeway' : 'deck';
    }
    return null;
  };

  const out: ClosedSidewalks = { sides: 0, closed: 0, by: { freeway: 0, deck: 0, water: 0 }, length: 0, where: [] };
  const found: { run: number; line: string }[] = [];
  for (const road of roads) {
    if (road.bridge || road.sidewalk <= 0 || !FOOT_STREET.test(road.way.tags.highway ?? '') || road.heights.length !== road.pts.length || road.pts.length < 2) continue;
    const half = road.width / 2;
    const offsets = [half + Math.min(WALK_INNER, road.sidewalk), half + road.sidewalk - WALK_BACK];
    const n = road.pts.length;
    // Each station stands for half of each segment beside it.
    const weight = road.pts.map(([x, z], i) => ((i > 0 ? Math.hypot(x - road.pts[i - 1][0], z - road.pts[i - 1][1]) : 0) + (i < n - 1 ? Math.hypot(road.pts[i + 1][0] - x, road.pts[i + 1][1] - z) : 0)) / 2);
    const closed = new Uint8Array(n);
    for (const [bit, side] of [[1, 1], [2, -1]] as const) {
      out.sides++;
      const why: (WalkBlock | null)[] = road.pts.map(([x, z], i) => {
        const [nx, nz] = stationNormal(road, i);
        for (const off of offsets) {
          const px = x + nx * side * off;
          const pz = z + nz * side * off;
          const block = blocked(road, px, pz, sampleGrid(terrain, px, pz), road.heights[i], nz, -nx);
          if (block) return block;
        }
        return null;
      });
      const by: Record<WalkBlock, number> = { freeway: 0, deck: 0, water: 0 };
      let shut = 0;
      let best = 0;
      let bestAt = 0;
      // A stub (a junction to a bridge's abutment) closes whole where any of it is blocked.
      const stub = weight.reduce((a, b) => a + b, 0) < CLOSED_STUB;
      for (let i = 0; i < n; ) {
        if (!why[i] && !(stub && why.some((w) => w))) { i++; continue; }
        let j = i;
        while (j < n && (why[j] || stub)) j++;
        // A run at the road's end is its corner, however short: it closes the end segment.
        const from = i === 0 || j < n ? i : Math.max(0, i - 1);
        const to = j === n || i > 0 ? j : Math.min(n, j + 1);
        let run = 0;
        for (let k = from; k < to; k++) run += weight[k];
        if (run >= CLOSED_RUN || from === 0 || to === n) {
          for (let k = from; k < to; k++) {
            closed[k] |= bit;
            const w = why[k] ?? why.find((v) => v)!;
            by[w] += weight[k];
          }
          shut += run;
          if (run > best) {
            best = run;
            bestAt = (from + to) >> 1;
          }
        }
        i = j;
      }
      if (!shut) continue;
      out.closed++;
      out.length += shut;
      const reason = (Object.keys(by) as WalkBlock[]).reduce((a, b) => (by[b] > by[a] ? b : a));
      out.by[reason]++;
      const [x, z] = road.pts[bestAt];
      found.push({ run: best, line: `${road.name || `way ${road.way.id}`} (${Math.round(x)}, ${Math.round(z)}) ${side > 0 ? '+n' : '-n'} ${reason} ${Math.round(best)} m` });
    }
    if (closed.some((c) => c)) road.walkClosed = closed;
  }
  out.where = found.sort((a, b) => b.run - a.run).map((f) => f.line);
  return out;
}

// ---------- street network export (HUD street names, minimap, routing) ----------
/** Douglas-Peucker: the indices of the points that stay more than `tol` meters off the simplified line. */
function simplify(pts: [number, number][], tol: number): number[] {
  if (pts.length < 3) return pts.map((_, i) => i);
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
  return pts.flatMap((_, i) => (keep[i] ? [i] : []));
}

/** A road ships its height profile (StreetNetwork `y`) where its solved surface stands this far (m) off the terrain grid at a station, on its centre line or its lanes… */
const PROFILE_OFF = 0.25;
/** …kept within this (m) of the solved heights. */
const PROFILE_TOL = 0.05;

/**
 * A road's surface by distance along its shipped line `p` (flat x, z), as flat (m along, height)
 * pairs in centimetres, or undefined where the terrain grid (`ground`) already holds it: at every
 * station the solved height is within PROFILE_OFF of the grid under its centre line and a quarter
 * of its roadway either side, where Traffic lays its lanes. A deck, a bore, a covered freeway and a
 * stretch the solve lifts over a lower road beside it (heights-roads.ts liftOverLower) are not the
 * grid, whose cells there are the ground or the lower road. `keep` are the stations `p` kept.
 */
function heightProfile(r: Road, keep: number[], p: number[], ground: (x: number, z: number) => number): number[] | undefined {
  const { pts, heights: h } = r;
  const n = pts.length;
  if (n < 2 || h.length !== n || !h.every(Number.isFinite)) return undefined;
  const lane = r.width / 4;
  let off = false;
  for (let i = 0; i < n && !off; i++) {
    const [ax, az] = pts[Math.max(0, i - 1)];
    const [bx, bz] = pts[Math.min(n - 1, i + 1)];
    const len = Math.hypot(bx - ax, bz - az) || 1;
    const nx = -(bz - az) / len, nz = (bx - ax) / len;
    for (const o of [0, lane, -lane]) off ||= Math.abs(h[i] - ground(pts[i][0] + nx * o, pts[i][1] + nz * o)) > PROFILE_OFF;
  }
  if (!off) return undefined;
  // Each station's distance along the shipped line: its share of the way between the kept stations either side.
  const s = new Float64Array(n);
  for (let i = 1; i < n; i++) s[i] = s[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  const u = new Float64Array(n);
  let along = 0;
  for (let j = 1; j < keep.length; j++) {
    const a = keep[j - 1], b = keep[j];
    const len = Math.hypot(p[j * 2] - p[j * 2 - 2], p[j * 2 + 1] - p[j * 2 - 1]);
    for (let i = a; i <= b; i++) u[i] = along + (len * (s[i] - s[a])) / (s[b] - s[a] || 1);
    along += len;
  }
  // The stations the heights need, within PROFILE_TOL of the line between their kept neighbours.
  const need = new Uint8Array(n);
  need[0] = need[n - 1] = 1;
  const stack: [number, number][] = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let worst = PROFILE_TOL;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs(h[i] - h[a] - ((h[b] - h[a]) * (u[i] - u[a])) / (u[b] - u[a] || 1));
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (at < 0) continue;
    need[at] = 1;
    stack.push([a, at], [at, b]);
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (need[i]) out.push(Math.round(u[i] * 100) / 100, Math.round(h[i] * 100) / 100);
  return out;
}

export interface StreetNetwork {
  names: string[];
  /**
   * n: name index (-1 unnamed), k: rank, w: roadway width, b: bridge, o: one-way, h: highway class, p: flat x,z list (0.1 m),
   * c: closed sidewalks per segment of p (Road.walkClosed; bit 1 its +n side, (-dz, dx) from p's direction, bit 2 its -n side),
   * absent when none; pp: 1 on a pedestrian-priority alley (exportStreets' `priority`), absent otherwise; y: the road's
   * surface where it is not the terrain grid (heightProfile: flat m along p, height pairs, 0.01 m), absent otherwise.
   * All ride through join.ts cutStreets and a joined map's pieces.
   */
  roads: { n: number; k: number; w: number; b: number; o: number; h: string; p: number[]; c?: number[]; pp?: 1; y?: number[] }[];
}

/** The streets as the page's tables take them; with `ground` (the terrain grid as shipped), each road's height profile where it leaves the grid. */
export function exportStreets(roads: Road[], priority?: (road: Road) => boolean, ground?: (x: number, z: number) => number): StreetNetwork {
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
    const keep = simplify(r.pts, 0.75);
    const p = keep.flatMap((i) => [Math.round(r.pts[i][0] * 10) / 10, Math.round(r.pts[i][1] * 10) / 10]);
    // A kept segment's side is closed where any station-to-station stretch of it is closed at both ends.
    const wc = r.walkClosed;
    const c = wc && keep.slice(1).map((b, j) => {
      let bits = 0;
      for (let i = keep[j]; i < b; i++) bits |= wc[i] & wc[i + 1];
      return bits;
    });
    const y = ground && heightProfile(r, keep, p, ground);
    out.push({
      n, k: r.rank, w: Math.round(r.width * 10) / 10, b: r.bridge ? 1 : 0, o: r.oneway ? 1 : 0, h: r.way.tags.highway, p,
      ...(c?.some((v) => v) ? { c } : {}), ...(priority?.(r) ? { pp: 1 as const } : {}), ...(y ? { y } : {}),
    });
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
 * a pole in the lane is a wall for a car at 80 mph. With `decks` (an index of the decks) and the
 * post's height, a deck whose roadway is at the post's level is a roadway too: a street span laid
 * over a freeway lid, a ramp stretch lifted beside the freeway, a bridge's end on the street.
 */
export function onSidewalk(index: SegmentIndex, x: number, z: number, decks?: SegmentIndex, y = 0): boolean {
  const c = index.clearance(x, z, -1);
  return c > CURB_CLEAR && c < 4.5 && !(decks && decks.clearance(x, z, -1, undefined, { y, reach: POST_LEVEL }) <= CURB_CLEAR);
}
/** A post stands at least this far (m) outside a roadway's edge… */
const CURB_CLEAR = 0.6;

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
/** Post tops (m, src/scenerykit.ts and src/signs.ts): the cobra head's luminaire, the signal mast, the name blades, a hydrant or a bin. */
const LAMP_TOP = 8.9;
const SIGNAL_TOP = 5.3;
const SIGN_TOP = 3.6;
const LOW_TOP = 1.1;
/** How far a post reaches out from its foot (m): the cobra head's arm leans 2 m over the road. */
const LAMP_ARM = 2.3;
const POST_REACH = 0.5;
/** A road surface over a post sits this far above its own underside (m): I-5's decks are 1.3 m thick. */
const DECK_DEPTH = 1.5;
/** A post's foot within this (m) of the nearest roadway's surface stands at that street's level. */
const POST_LEVEL = 1.5;
/** A roadway under something (tunnel, covered): lit from its ceiling, never by a cobra head. */
const underCover = (tags: Tags) => isTunnel(tags) || (!!tags.covered && tags.covered !== 'no');

export function placeFurniture(
  roads: Road[],
  nodes: Map<number, [number, number]>,
  nodeTags: Map<number, Tags>,
  terrain: Float32Array,
  index: SegmentIndex,
  freeways?: Set<Road>,
  /**
   * The City's streetlight and litter-can inventories place those (scripts/lib/streetscape.ts):
   * skip the street-light spacing, the OSM lamp fill and the corner cans here.
   */
  surveyed = false,
): Furniture {
  const junctions = findJunctions(roads, nodes);
  const near = (list: { x: number; z: number }[], x: number, z: number, r: number) => list.some((p) => Math.hypot(p.x - x, p.z - z) < r);
  // `index` holds ground roads only; a post must see the decks too.
  const decks = new SegmentIndex(true);
  for (const road of roads) decks.add(road);
  /**
   * Nothing overhead: no road surface over the post's reach between its foot and its top plus a
   * deck's structure (a freeway light under the street spanning it pokes up through that deck).
   */
  const openAbove = (x: number, z: number, y: number, top: number, reach: number, way = -1) => [index, decks].every((ix) =>
    ix.overlapping(x, z, way, reach).every((o) => !(o.h > y + POST_LEVEL && o.h < y + top + DECK_DEPTH)));
  /**
   * A post at ground height on a corner or a sidewalk: at the level of the roadway nearest it (not in
   * the trench beside a deck or under it) and clear overhead.
   */
  const standsClear = (x: number, z: number, y: number, top: number, reach = POST_REACH) => {
    const a = index.nearest(x, z, -1);
    const b = decks.nearest(x, z, -1);
    const level = (a.d <= b.d ? a : b).h;
    return !(Math.abs(level - y) > POST_LEVEL) && openAbove(x, z, y, top, reach);
  };
  /** On a sidewalk, out of any deck's lanes at its level, at the nearest roadway's level and clear overhead. */
  const stands = (x: number, z: number, top: number, y = sampleGrid(terrain, x, z), reach = POST_REACH) =>
    onSidewalk(index, x, z, decks, y) && standsClear(x, z, y, top, reach);

  // Street-name signs: one post per named intersection, on the first corner that's a sidewalk.
  const signs: SignData[] = [];
  const signed: { x: number; z: number; key: string }[] = [];
  for (const j of junctions.values()) {
    if (j.streets.some((s) => !s.road.name || s.road.rank < 1)) continue;
    const key = j.streets.map((s) => s.road.name).sort().join('|');
    // Divided streets meet at several nodes; one sign per intersection is enough.
    if (signed.some((p) => p.key === key && Math.hypot(p.x - j.x, p.z - j.z) < 40)) continue;
    const spot = corners(j, 1.6).find(([x, z]) => stands(x, z, SIGN_TOP));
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
      const ok = pair.map((i) => spots[i]).filter(([x, z]) => stands(x, z, SIGNAL_TOP));
      if (!ok.length) continue;
      for (const [x, z] of ok) signals.push({ x, y: sampleGrid(terrain, x, z), z, r: Math.atan2(-(j.z - z), j.x - x) });
      break;
    }
  }

  // Street lights: a cobra head every ~32 m, alternating sides, just behind the curb, where the sky
  // is open over it.
  const lamps: Post[] = [];
  for (const road of surveyed ? [] : roads) {
    if (road.bridge || road.rank < 2 || road.sidewalk === 0 || underCover(road.way.tags)) continue;
    const at = alongStart(road, LAMP_SPACING);
    let travelled = at.travelled;
    let side = at.placed % 2 ? -1 : 1;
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
      const y = road.heights[i];
      if (stands(x, z, LAMP_TOP, y, LAMP_ARM) && !near(lamps, x, z, 14)) lamps.push({ x, y, z, r: Math.atan2(-nx * side, -nz * side) });
    }
  }
  // Freeway shoulder lights: the region puts a cobra head just inside the jersey wall every
  // ~58 m; match it across the seam. A merge mouth where another roadway covers the shoulder
  // skips the lamp rather than standing a pole in a live ramp lane, and a covered stretch (a
  // tunnel, the deck of a street spanning the freeway) gets none.
  if (freeways) {
    for (const road of roads) {
      if (!freeways.has(road) || !road.heights.length || underCover(road.way.tags)) continue;
      const at = alongStart(road, FREEWAY_LAMP_SPACING, 26);
      let travelled = at.travelled;
      let side = at.placed % 2 ? -1 : 1;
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
        const merge = index.overlapping(x, z, road.way.id, -0.2).some((o) => Math.abs(o.h - h) < 2.5);
        if (!merge && !near(lamps, x, z, 14) && openAbove(x, z, h, LAMP_TOP, LAMP_ARM, road.way.id)) lamps.push({ x, y: h, z, r: Math.atan2(-nx * side, -nz * side) });
        side = -side;
      }
    }
  }
  // OSM-mapped lights fill gaps, but only where they really stand on a sidewalk.
  for (const [id, tags] of surveyed ? [] : nodeTags) {
    if (tags.highway !== 'street_lamp') continue;
    const p = nodes.get(id);
    if (!p || near(lamps, p[0], p[1], 12)) continue;
    const y = sampleGrid(terrain, p[0], p[1]);
    if (stands(p[0], p[1], LAMP_TOP, y, LAMP_ARM)) lamps.push({ x: p[0], y, z: p[1], r: hash01Local(id) * Math.PI * 2 });
  }

  // Corner clutter: a hydrant and a trash can at most intersections.
  const hydrants: Post[] = [];
  const bins: Post[] = [];
  const done: { x: number; z: number }[] = [];
  for (const [id, j] of junctions) {
    if (j.streets.some((st) => st.road.rank < 2) || near(done, j.x, j.z, 30)) continue;
    done.push({ x: j.x, z: j.z });
    const spots = corners(j, 0.9).filter(([x, z]) => stands(x, z, LOW_TOP));
    const h = hash01Local(id);
    if (spots[0] && h < 0.7) {
      const [a] = j.streets;
      const x = spots[0][0] + a.dx * 2.2;
      const z = spots[0][1] + a.dz * 2.2;
      if (stands(x, z, LOW_TOP)) hydrants.push({ x, y: sampleGrid(terrain, x, z), z, r: h * 6 });
    }
    if (!surveyed && spots[1] && h > 0.25) bins.push({ x: spots[1][0], y: sampleGrid(terrain, spots[1][0], spots[1][1]), z: spots[1][1], r: h * 9 });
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
