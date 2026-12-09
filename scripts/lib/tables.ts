/**
 * The street tables the game streams with each 2 km district (layout and decoding: src/tables.ts),
 * built once here over the whole map instead of in the page at every district load:
 *
 * - the street polylines and per-road attributes (every street consumer) and the street names;
 * - StreetLookup's 24 m segment grid;
 * - Traffic's junction graph: merged road ends, links (including the mid-road joins), signals,
 *   signal phases, closed ends, freeway escapes, per-point distance along each road, 40 m spawn grid;
 * - StreetLife's walking graph: foot/cycle masks, closed sidewalk stretches, road-end nodes,
 *   dead-end hops, each walked road's busyness (its footfall), 40 m spawn grid.
 *
 * The graphs are built over every road of the map, by the code the runtime classes ran over the
 * loaded roads, unchanged in its decisions: a district's tables are exactly the whole-map graph
 * restricted to it, which is what the runtime built wherever every district around was loaded.
 * A road ships with every district it passes within 60 m of (scripts/lib/districts.ts); a node
 * ships with the district holding it, numbered `district << 16 | local`, and its links name roads
 * of that district; a grid cell ships with every district it overlaps, so the district under any
 * point answers for that point's cell.
 */
import { LIFE_CELL, LIFE_SHARED, LOOKUP_CELL, PROFILE_SCALE, ROAD_SCALE, TRAFFIC_CELL } from '../../src/tables.ts';
import type { Footfall } from './footfall.ts';
import type { BinWriter } from './binpack.ts';
import type { DistrictPlan } from './districts.ts';
import type { StreetNetwork } from './streets.ts';

/** The route graph as scripts/lib/routes.ts builds it. */
export interface GraphBuild {
  /** Road surface positions: x, y, z in meters. */
  nodes: [number, number, number][];
  /** Directed hops; a two-way street adds both. */
  edges: [number, number][];
  /** Typical speed (m/s) at each node. */
  speed: number[];
}

export interface TablesInput {
  streets: StreetNetwork;
  /** OSM traffic-signal poles. */
  signals: { x: number; z: number }[];
  /** What draws people onto the streets (scripts/lib/footfall.ts). */
  footfall: Footfall[];
  /** Streets (indices into `streets.roads`) OSM marks as pedestrian-priority alleys (pedestrianPriority; exportStreets' `pp`). */
  priority: Set<number>;
  /**
   * The 2 m heightfields the map's ground is made of: the core's grid, and in a joined map each
   * lattice square. Traffic and street life tell the city from the highway region by them: a
   * point is on the city's ground when it lies inside their union, a margin in from its edge.
   */
  grids: { cols: number; rows: number; cell: number; x0: number; z0: number }[];
}

// ---------- traffic (src/traffic.ts) ----------
const NODE_CELL = 12;
const NODE_MERGE = 6;
/**
 * A road end also joins any other road whose pavement it touches, even where the export kept no
 * vertex: the centreline simplification drops junction vertices on straight runs (Boren Ave at
 * Spring St is 0.1 m off its own chord but 20 m from a kept vertex), and OSM leaves dual
 * carriageways and small loops a few metres apart. Two pavements meet within half of each
 * roadway's width; the cap keeps a car from sliding across a lot.
 */
const LINK_REACH_MIN = 6;
const LINK_REACH_MAX = 12;
/** OSM signal poles within this many metres of a junction make it signalled. */
const SIGNAL_RADIUS = 15;
/** Speed limit by road rank (m/s): service up to motorway. */
const RANK_SPEED = [0, 4, 9, 11, 13, 16, 21, 26];
/** 60 mph freeway mainline and 35 mph ramps, before each driver's pace (m/s). */
const FREEWAY_SPEED = 26.8;
const FREEWAY_RAMP_SPEED = 15.6;

// ---------- street life (src/streetlife.ts) ----------
/** A dead-end road end this close to another road's end hops over to it. */
const HOP_RADIUS = 8;
/** Sidewalk per side by OSM highway (mirrors scripts/lib/streets.ts); missing = no foot traffic. */
const SIDEWALK: Record<string, number> = {
  primary: 3.6, secondary: 3.4, tertiary: 3.2, unclassified: 2.8, residential: 2.8,
  living_street: 0, pedestrian: 0,
};
const CYCLE_ROADS: Record<string, true> = {
  primary: true, secondary: true, tertiary: true, unclassified: true, residential: true, living_street: true,
};
/**
 * Classes where nobody walks or rides: freeways, their ramps, and link slip lanes (a freeway
 * ramp may be tagged primary_link rather than motorway_link, and OSM decides).
 */
const NO_FOOT: Record<string, true> = {
  motorway: true, motorway_link: true, trunk: true, trunk_link: true,
  primary_link: true, secondary_link: true, tertiary_link: true,
};
/**
 * A road must lie this far inside the heightfield for people to use it: outside it the runtime's
 * ground clamps to the map edge, so people on the region's ramp-end streets would stand metres
 * off the road. It covers the widest sidewalk offset as well as the centerline.
 */
const CORE_MARGIN = 16;
/** Street life's agent kinds, as bits of the road mask (src/streetlife.ts `1 << Kind`). */
const PED = 1 << 0;
const SCOOTER = 1 << 1;
const CYCLIST = 1 << 2;
const ROBOT = 1 << 3;
/** Footfall counts toward a walked road within this many metres of it: its frontage across the sidewalk. */
const FOOTFALL_REACH = 35;
/** A road's busyness is its footfall per 100 m over at least this length, so a stub by a market is not a stadium. */
const FOOTFALL_MIN_LENGTH = 60;
/** OSM classes that are shared streets: no sidewalks, people anywhere across them, vehicles at a walk. */
const SHARED_ROADS: Record<string, true> = { living_street: true, pedestrian: true };
/** An alley (service road) with at least this much footfall per 100 m is a shared street too: walked, and walked anywhere. */
const SHARED_ALLEY_FOOTFALL = 40;

/**
 * OSM's pedestrian-priority alley, a shared street whatever its footfall: open on foot (`foot=yes`
 * or `designated`) and closed to motor traffic, open only for access, or held to 15 mph or less
 * (Post Alley through the Market; the alley end of Pike Street).
 */
export function pedestrianPriority(tags: Record<string, string | undefined>): boolean {
  if (tags.highway !== 'service' || (tags.service && tags.service !== 'alley') || (tags.foot !== 'yes' && tags.foot !== 'designated')) return false;
  const mv = tags.motor_vehicle ?? tags.vehicle ?? tags.access;
  if (mv === 'no' || mv === 'destination' || mv === 'delivery' || mv === 'private') return true;
  const mph = /^(\d+)\s*mph$/.exec(tags.maxspeed ?? '');
  return !!mph && Number(mph[1]) <= 15;
}

/** A road must not reach this far past a district for the district's lookup cells (scripts/lib/districts.ts ROAD_MARGIN, less a cell's diagonal). */
const LOOKUP_REACH = 60 - LOOKUP_CELL * Math.SQRT2;

/** Integers `v * scale` in `Type`, refusing any value the page would not decode to exactly `v`. */
function quantize<T extends Int32Array | Uint16Array>(Type: new (n: number) => T, values: ArrayLike<number>, scale: number, what: string): T {
  const out = new Type(values.length);
  for (let i = 0; i < values.length; i++) {
    out[i] = Math.round(values[i] * scale);
    if (out[i] / scale !== values[i]) throw new Error(`tables: ${what}[${i}] = ${values[i]} is not a multiple of 1/${scale} in ${Type.name}`);
  }
  return out;
}

/** Ids as the smallest unsigned array that holds them. */
function ids(values: ArrayLike<number>): Uint16Array | Uint32Array {
  let max = 0;
  for (let i = 0; i < values.length; i++) if (values[i] > max) max = values[i];
  return max < 0x10000 ? Uint16Array.from(values) : Uint32Array.from(values);
}

/** `count` interleaved tuples of `stride` values, one plane per component (x… then z…). */
function planar(values: ArrayLike<number>, stride: number): Int32Array {
  const count = values.length / stride;
  const out = new Int32Array(values.length);
  for (let i = 0; i < count; i++) for (let k = 0; k < stride; k++) out[k * count + i] = values[i * stride + k];
  return out;
}

const push = (cells: Map<number, number[]>, key: number, id: number) => {
  const list = cells.get(key);
  if (list) list.push(id);
  else cells.set(key, [id]);
};

/** One number per grid cell (columns and rows within ±4096 of the origin). */
function cellKey(cx: number, cz: number): number {
  return (cx + 4096) * 8192 + cz + 4096;
}

/**
 * A cell grid as the page reads it (src/tables.ts CellGrid): the bounding box of the non-empty
 * cells (first column and row, columns, rows), the item count of every cell in it row by row, and
 * the items cell after cell (insertion order kept). Returns the box's cell count and each key's cell.
 */
function writeGrid(out: BinWriter, name: string, cells: Map<number, number[]>): { size: number; index: (key: number) => number } {
  let cx0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cz1 = -Infinity;
  for (const key of cells.keys()) {
    const cx = Math.floor(key / 8192);
    const cz = key % 8192;
    cx0 = Math.min(cx0, cx);
    cx1 = Math.max(cx1, cx);
    cz0 = Math.min(cz0, cz);
    cz1 = Math.max(cz1, cz);
  }
  const cols = cells.size ? cx1 - cx0 + 1 : 0;
  const rows = cells.size ? cz1 - cz0 + 1 : 0;
  const index = (key: number) => (key % 8192 - cz0) * cols + Math.floor(key / 8192) - cx0;
  const lists: number[][] = new Array(cols * rows);
  for (const [key, list] of cells) lists[index(key)] = list;
  const count = new Uint16Array(cols * rows);
  const items: number[] = [];
  for (let c = 0; c < lists.length; c++) {
    const list = lists[c] ?? [];
    if (list.length > 0xffff) throw new Error(`tables: a ${name} cell holds ${list.length} items`);
    count[c] = list.length;
    for (const item of list) items.push(item);
  }
  out.add(`${name}.box`, Int32Array.of(cells.size ? cx0 - 4096 : 0, cells.size ? cz0 - 4096 : 0, cols, rows));
  out.addPlanes(`${name}.count`, count);
  out.add(`${name}.items`, ids(items));
  return { size: cols * rows, index };
}

const cellAt = (x: number, z: number, cell: number) => cellKey(Math.floor(x / cell), Math.floor(z / cell));

/** Traffic's whole-map junction graph (src/traffic.ts used to build it over the loaded roads). */
interface TrafficGraph {
  limit: Float32Array;
  freeway: Uint8Array;
  eligible: Uint8Array;
  endNode: Int32Array;
  closedEnd: Uint8Array;
  escape: Uint8Array;
  nodeX: number[];
  nodeZ: number[];
  signal: Uint8Array;
  ref: Float32Array;
  links: { road: number; i0: number; dir: number; s: number }[][];
}

/** An OSM signal pole within SIGNAL_RADIUS of (x, z); `poles` hashes x, z pairs on a SIGNAL_RADIUS grid. */
function signalNear(poles: Map<number, number[]>, x: number, z: number): boolean {
  const cx = Math.floor(x / SIGNAL_RADIUS);
  const cz = Math.floor(z / SIGNAL_RADIUS);
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      const list = poles.get((cx + dx + 4096) * 8192 + cz + dz + 4096);
      if (!list) continue;
      for (let k = 0; k < list.length; k += 2) {
        if ((list[k] - x) ** 2 + (list[k + 1] - z) ** 2 < SIGNAL_RADIUS * SIGNAL_RADIUS) return true;
      }
    }
  }
  return false;
}

/**
 * Whether (x, z) lies `margin` m inside the union of `grids` (each spanning `cols + extra` cells):
 * all four points `margin` away along the axes stand on some grid, so a margin applies at the
 * map's edge and not along the seam between two grids.
 */
function groundTest(grids: TablesInput['grids'], extra: number, margin: number) {
  const rects = grids.map((g) => ({ x0: g.x0, z0: g.z0, x1: g.x0 + (g.cols + extra) * g.cell, z1: g.z0 + (g.rows + extra) * g.cell }));
  const on = (x: number, z: number) => rects.some((r) => x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1);
  return (x: number, z: number) => on(x - margin, z) && on(x + margin, z) && on(x, z - margin) && on(x, z + margin);
}

/**
 * Junction nodes are road ends merged within a few meters (OSM shares coordinates at most
 * intersections, but clipping and dual carriageways leave near misses). Roads that pass
 * through a junction without ending there, or that end on another road's pavement where the
 * export kept no vertex, get a link at their nearest point, so cars can turn onto them too.
 * Signals are the OSM poles within 15 m of a node.
 */
function trafficGraph(input: TablesInput): TrafficGraph {
  const roads = input.streets.roads;
  const n = roads.length;
  const eligible = new Uint8Array(n);
  const limit = new Float32Array(n);
  const freeway = new Uint8Array(n);
  const escape = new Uint8Array(n * 2);
  const endNode = new Int32Array(n * 2).fill(-1);
  const closedEnd = new Uint8Array(n * 2);
  // The region starts where the core terrain grid stops; any motorway point outside it marks
  // the region's motorways (the city's I-5 stays a city road with its city traffic).
  const over = groundTest(input.grids, 0, 4);
  const outside = (p: number[]) => {
    for (let i = 0; i < p.length; i += 2) if (!over(p[i], p[i + 1])) return true;
    return false;
  };
  roads.forEach((road, r) => {
    if (road.k >= 2 && road.p.length >= 4) {
      eligible[r] = 1;
      limit[r] = RANK_SPEED[road.k];
    }
    if ((road.h === 'motorway' || road.h === 'motorway_link') && road.p.length >= 4 && outside(road.p)) {
      freeway[r] = 1;
      eligible[r] = 1;
      limit[r] = road.h === 'motorway' ? FREEWAY_SPEED : FREEWAY_RAMP_SPEED;
    }
  });

  const nodeX: number[] = [];
  const nodeZ: number[] = [];
  const nodeLinks: { road: number; i0: number; dir: number; dx: number; dz: number; s: number }[][] = [];
  const addLink = (node: number, road: number, i0: number, dir: number, s: number) => {
    const p = roads[road].p;
    const a = i0 * 2;
    const b = (i0 + dir) * 2;
    if (b < 0 || b >= p.length) return;
    const dx = p[b] - p[a];
    const dz = p[b + 1] - p[a + 1];
    const len = Math.hypot(dx, dz) || 1;
    nodeLinks[node].push({ road, i0, dir, dx: dx / len, dz: dz / len, s });
  };
  const cells = new Map<number, number[]>();
  const findNode = (x: number, z: number) => {
    const cx = Math.floor(x / NODE_CELL);
    const cz = Math.floor(z / NODE_CELL);
    let best = -1;
    let bestD = NODE_MERGE * NODE_MERGE;
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const list = cells.get((cx + dx + 4096) * 8192 + cz + dz + 4096);
        if (!list) continue;
        for (const id of list) {
          const d = (nodeX[id] - x) ** 2 + (nodeZ[id] - z) ** 2;
          if (d < bestD) {
            bestD = d;
            best = id;
          }
        }
      }
    }
    if (best >= 0) return best;
    const id = nodeX.push(x) - 1;
    nodeZ.push(z);
    push(cells, (cx + 4096) * 8192 + cz + 4096, id);
    return id;
  };

  for (let r = 0; r < n; r++) {
    if (!eligible[r]) continue;
    const p = roads[r].p;
    for (let e = 0; e < 2; e++) {
      const j = e === 0 ? 0 : p.length - 2;
      endNode[r * 2 + e] = findNode(p[j], p[j + 1]);
    }
  }
  const nodes = nodeX.length;
  for (let i = 0; i < nodes; i++) nodeLinks.push([]);
  for (let r = 0; r < n; r++) {
    if (!eligible[r]) continue;
    const count = roads[r].p.length / 2;
    const oneWay = roads[r].o === 1;
    for (let e = 0; e < 2; e++) {
      const i0 = e === 0 ? 0 : count - 1;
      const dir = e === 0 ? 1 : -1;
      if (oneWay && dir < 0) continue;
      addLink(endNode[r * 2 + e], r, i0, dir, 0);
    }
  }

  // Roads meeting away from their ends. The exported polyline keeps no vertex at a junction on
  // a straight run (simplification drops it), so a side street ending on a through street, or
  // on the far half of a dual carriageway, had no link at all: cars arriving refused to go on
  // and turned around, which read as whole streets being closed to traffic. Project every node
  // onto the segments of the other roads around it and link the pavement it actually touches.
  const segCells = new Map<number, number[]>();
  for (let r = 0; r < n; r++) {
    if (!eligible[r]) continue;
    const p = roads[r].p;
    for (let j = 0; j + 3 < p.length; j += 2) {
      const ax = p[j];
      const az = p[j + 1];
      const ex = p[j + 2] - ax;
      const ez = p[j + 3] - az;
      const steps = Math.max(1, Math.ceil(Math.hypot(ex, ez) / (NODE_CELL / 2)));
      const code = r * 4096 + j / 2;
      let last = -1;
      for (let t = 0; t <= steps; t++) {
        const key = cellAt(ax + (ex * t) / steps, az + (ez * t) / steps, NODE_CELL);
        if (key === last) continue;
        last = key;
        const list = segCells.get(key);
        if (list) {
          if (list[list.length - 1] !== code) list.push(code);
        } else segCells.set(key, [code]);
      }
    }
  }
  const nodeWidth = new Float32Array(nodes);
  const nodeBridge = new Uint8Array(nodes);
  for (let r = 0; r < n; r++) {
    if (!eligible[r]) continue;
    for (let e = 0; e < 2; e++) {
      const node = endNode[r * 2 + e];
      if (node < 0) continue;
      if (roads[r].w > nodeWidth[node]) nodeWidth[node] = roads[r].w;
      if (roads[r].b === 1) nodeBridge[node] = 1;
    }
  }
  const bestLink = new Map<number, { j: number; t: number; len: number; d: number }>();
  for (let node = 0; node < nodes; node++) {
    const x = nodeX[node];
    const z = nodeZ[node];
    const list = segCells.get(cellAt(x, z, NODE_CELL));
    if (!list) continue;
    const ownBridge = nodeBridge[node] === 1;
    for (const code of list) {
      const r = Math.floor(code / 4096);
      const j = code % 4096;
      if (endNode[r * 2] === node || endNode[r * 2 + 1] === node) continue;
      // A deck does not join the street it flies over; only roads at one level meet.
      if ((roads[r].b === 1) !== ownBridge) continue;
      const p = roads[r].p;
      const a = j * 2;
      const ex = p[a + 2] - p[a];
      const ez = p[a + 3] - p[a + 1];
      const len2 = ex * ex + ez * ez;
      const t = len2 > 0 ? Math.min(1, Math.max(0, ((x - p[a]) * ex + (z - p[a + 1]) * ez) / len2)) : 0;
      const d = Math.hypot(p[a] + ex * t - x, p[a + 1] + ez * t - z);
      const reach = Math.min(LINK_REACH_MAX, Math.max(LINK_REACH_MIN, (roads[r].w + nodeWidth[node]) * 0.5));
      if (d > reach) continue;
      const k = node * n + r;
      const prev = bestLink.get(k);
      if (prev && prev.d <= d) continue;
      bestLink.set(k, { j, t, len: Math.sqrt(len2), d });
    }
  }
  for (const [k, best] of bestLink) {
    const node = Math.floor(k / n);
    const r = k % n;
    const s = best.t * best.len;
    // An entry within half a metre of a vertex starts at that vertex: no near-zero segment.
    if (best.len - s < 0.5) addLink(node, r, best.j + 1, 1, 0);
    else addLink(node, r, best.j, 1, s);
    if (roads[r].o === 1) continue;
    if (s < 0.5) addLink(node, r, best.j, -1, 0);
    else addLink(node, r, best.j + 1, -1, best.len - s);
  }

  // A freeway link is only worth taking if the road it enters still has motorway at its far
  // end: exit ramps land on a ROAD CLOSED street, and the last run of a stub ends at a
  // barricade. Those ends are where a freeway car would have to turn around, so skip them.
  for (let r = 0; r < n; r++) {
    if (!freeway[r]) continue;
    for (let e = 0; e < 2; e++) {
      const node = endNode[r * 2 + e];
      if (node < 0) continue;
      for (const l of nodeLinks[node]) {
        if (l.road !== r && freeway[l.road]) {
          escape[r * 2 + e] = 1;
          break;
        }
      }
    }
  }

  // A city car arriving at an end with no link but the reverse one can only turn around. A
  // one-way end must not even try: the way back is against traffic, so it leaves the ring.
  for (let r = 0; r < n; r++) {
    if (!eligible[r] || freeway[r]) continue;
    const oneWay = roads[r].o === 1;
    for (let e = 0; e < 2; e++) {
      if (oneWay && e === 0) continue;
      const node = endNode[r * 2 + e];
      if (node < 0) continue;
      const dir = e === 0 ? -1 : 1;
      let open = false;
      for (const l of nodeLinks[node]) {
        if (freeway[l.road] === 1) continue;
        if (l.road === r && l.dir === -dir) continue;
        open = true;
        break;
      }
      if (!open) closedEnd[r * 2 + e] = 1;
    }
  }

  // Poles as the districts used to ship them: whole centimetres.
  const poles = new Map<number, number[]>();
  for (const s of input.signals) {
    const x = Math.round(s.x * 100) / 100;
    const z = Math.round(s.z * 100) / 100;
    const key = cellAt(x, z, SIGNAL_RADIUS);
    const list = poles.get(key);
    if (list) list.push(x, z);
    else poles.set(key, [x, z]);
  }
  const signal = new Uint8Array(nodes);
  const ref = new Float32Array(nodes * 2);
  for (let i = 0; i < nodes; i++) {
    const links = nodeLinks[i];
    if (links.length) {
      ref[i * 2] = links[0].dx;
      ref[i * 2 + 1] = links[0].dz;
    } else {
      ref[i * 2] = 1;
    }
    if (signalNear(poles, nodeX[i], nodeZ[i])) signal[i] = 1;
  }
  return { limit, freeway, eligible, endNode, closedEnd, escape, nodeX, nodeZ, signal, ref, links: nodeLinks };
}

/** StreetLife's whole-map walking graph (src/streetlife.ts used to build it over the loaded roads). */
interface LifeGraph {
  mask: Uint8Array;
  sidewalk: Float32Array;
  /** Per road: its segments' closed sidewalks (StreetNetwork `c`) where anyone walks it at all. */
  closed: (number[] | undefined)[];
  endNode: Int32Array;
  nodeX: number[];
  nodeZ: number[];
  /** Per node: its road ends (road * 2 + end), in road order. */
  ends: number[][];
  hop: Int32Array;
  /** Per road: footfall per 100 m (scripts/lib/footfall.ts), 0..255; 0 where nobody walks. */
  busy: Uint8Array;
}

/**
 * Who may use each road and which stretches of its sidewalks are closed (a freeway's shoulder,
 * jersey wall, deck edge or water: scripts/lib/streets.ts closeSidewalks); a street with a segment
 * closed on both sides is walked by nobody, there being no side to cross to. Shared streets
 * (LIFE_SHARED: living and pedestrian streets, pedestrian-priority alleys and alleys with a
 * shopping street's footfall) are walked anywhere across. Road ends at one point share a node; a
 * dead end within HOP_RADIUS of another node hops to it.
 */
function lifeGraph(input: TablesInput): LifeGraph {
  const roads = input.streets.roads;
  const n = roads.length;
  const mask = new Uint8Array(n);
  const sidewalk = new Float32Array(n);
  const closed: (number[] | undefined)[] = new Array(n);
  const endNode = new Int32Array(n * 2).fill(-1);
  const over = groundTest(input.grids, -1, CORE_MARGIN);
  /** The whole run must be over the heightfield: a road leaving it has no ground to read. */
  const inCore = (p: number[]) => {
    for (let i = 0; i < p.length; i += 2) if (!over(p[i], p[i + 1])) return false;
    return true;
  };
  roads.forEach((road, r) => {
    if (road.b === 1 || road.p.length < 4 || NO_FOOT[road.h] || !inCore(road.p)) return;
    const walk = SIDEWALK[road.h];
    const c = walk ? road.c : undefined;
    const walked = walk !== undefined && !c?.includes(3);
    let m = 0;
    if (walked) m |= PED;
    if (walk !== undefined || road.h === 'service') m |= SCOOTER;
    if (CYCLE_ROADS[road.h]) m |= CYCLIST;
    if (walked && walk > 0) m |= ROBOT;
    mask[r] = m;
    sidewalk[r] = walk ?? 0;
    if (walked) closed[r] = c;
  });

  // Busyness: each walked road's (and alley's) footfall within FOOTFALL_REACH, per 100 m of it.
  const busy = new Uint8Array(n);
  const spots = new Map<number, number[]>();
  input.footfall.forEach((f, i) => push(spots, cellAt(f.x, f.z, FOOTFALL_REACH), i));
  roads.forEach((road, r) => {
    if (!(mask[r] & PED) && !(mask[r] && road.h === 'service')) return;
    const p = road.p;
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, len = 0;
    for (let i = 0; i < p.length; i += 2) {
      minX = Math.min(minX, p[i]);
      maxX = Math.max(maxX, p[i]);
      minZ = Math.min(minZ, p[i + 1]);
      maxZ = Math.max(maxZ, p[i + 1]);
      if (i) len += Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
    }
    let sum = 0;
    const c0x = Math.floor((minX - FOOTFALL_REACH) / FOOTFALL_REACH), c1x = Math.floor((maxX + FOOTFALL_REACH) / FOOTFALL_REACH);
    const c0z = Math.floor((minZ - FOOTFALL_REACH) / FOOTFALL_REACH), c1z = Math.floor((maxZ + FOOTFALL_REACH) / FOOTFALL_REACH);
    for (let cz = c0z; cz <= c1z; cz++) {
      for (let cx = c0x; cx <= c1x; cx++) {
        for (const i of spots.get(cellAt((cx + 0.5) * FOOTFALL_REACH, (cz + 0.5) * FOOTFALL_REACH, FOOTFALL_REACH)) ?? []) {
          const f = input.footfall[i];
          let best = Infinity;
          for (let j = 2; j < p.length && best > FOOTFALL_REACH * FOOTFALL_REACH; j += 2) {
            const ax = p[j - 2], az = p[j - 1], dx = p[j] - ax, dz = p[j + 1] - az;
            const t = Math.max(0, Math.min(1, ((f.x - ax) * dx + (f.z - az) * dz) / (dx * dx + dz * dz || 1)));
            best = Math.min(best, (f.x - ax - dx * t) ** 2 + (f.z - az - dz * t) ** 2);
          }
          if (best <= FOOTFALL_REACH * FOOTFALL_REACH) sum += f.w;
        }
      }
    }
    busy[r] = Math.min(255, Math.round((sum * 100) / Math.max(len, FOOTFALL_MIN_LENGTH)));
    // Shared streets: OSM's living and pedestrian streets, and an alley that puts people first or is as busy as a shopping street.
    if (road.h === 'service' && (input.priority.has(r) || busy[r] >= SHARED_ALLEY_FOOTFALL)) mask[r] |= PED | LIFE_SHARED;
    else if (!(mask[r] & PED)) busy[r] = 0;
    else if (SHARED_ROADS[road.h]) mask[r] |= LIFE_SHARED;
  });

  const ids = new Map<number, number>();
  const nodeX: number[] = [];
  const nodeZ: number[] = [];
  const ends: number[][] = [];
  roads.forEach((road, r) => {
    if (!mask[r]) return;
    for (let end = 0; end < 2; end++) {
      const j = end === 0 ? 0 : road.p.length - 2;
      const x = road.p[j];
      const z = road.p[j + 1];
      // The half-metre lattice point, exact anywhere within 32 km of the origin.
      const key = (Math.round(x * 2) + 65536) * 131072 + Math.round(z * 2) + 65536;
      let id = ids.get(key);
      if (id === undefined) {
        id = nodeX.push(x) - 1;
        nodeZ.push(z);
        ids.set(key, id);
        ends.push([]);
      }
      endNode[r * 2 + end] = id;
      ends[id].push(r * 2 + end);
    }
  });
  const cells = new Map<number, number[]>();
  nodeX.forEach((x, i) => push(cells, cellAt(x, nodeZ[i], LIFE_CELL), i));
  const hop = new Int32Array(nodeX.length).fill(-1);
  nodeX.forEach((x, i) => {
    if (ends[i].length > 1) return;
    let best = HOP_RADIUS * HOP_RADIUS;
    for (let cz = -1; cz <= 1; cz++) {
      for (let cx = -1; cx <= 1; cx++) {
        for (const j of cells.get(cellAt(x + cx * LIFE_CELL, nodeZ[i] + cz * LIFE_CELL, LIFE_CELL)) ?? []) {
          const d = (nodeX[j] - x) ** 2 + (nodeZ[j] - nodeZ[i]) ** 2;
          if (j !== i && d < best) {
            best = d;
            hop[i] = j;
          }
        }
      }
    }
  });
  return { mask, sidewalk, closed, endNode, nodeX, nodeZ, ends, hop, busy };
}

/** Build node indices (-1 = none) as the ids the districts ship (see numberNodes). */
function shipped(nodes: number[], id: Int32Array): Int32Array {
  return Int32Array.from(nodes, (node) => (node < 0 ? -1 : id[node]));
}

/** Nodes numbered by the district holding them: `district << 16 | index among its nodes`. */
function numberNodes(xs: number[], zs: number[], plan: DistrictPlan, what: string): { id: Int32Array; owned: number[][] } {
  const id = new Int32Array(xs.length);
  const owned: number[][] = plan.list.map(() => []);
  for (let i = 0; i < xs.length; i++) {
    const d = plan.at(xs[i], zs[i]);
    if (d < 0) throw new Error(`tables: ${what} node ${i} at ${xs[i]}, ${zs[i]} is outside every district`);
    if (owned[d].length >= 0x10000) throw new Error(`tables: district ${plan.list[d].id} holds more than 65536 ${what} nodes`);
    id[i] = (d << 16) | owned[d].length;
    owned[d].push(i);
  }
  return { id, owned };
}

/** Whole-map tables, ready to be cut into districts. */
export interface MapTables {
  input: TablesInput;
  /** The OSM highway classes `road.kind` indexes. */
  kinds: string[];
  kind: Uint8Array;
  traffic: TrafficGraph;
  trafficId: Int32Array;
  trafficOwned: number[][];
  life: LifeGraph;
  lifeId: Int32Array;
  lifeOwned: number[][];
  summary: string;
}

export function buildTables(input: TablesInput, plan: DistrictPlan): MapTables {
  const roads = input.streets.roads;
  const kinds: string[] = [];
  const kindIndex = new Map<string, number>();
  const kind = new Uint8Array(roads.length);
  roads.forEach((road, r) => {
    if (!kindIndex.has(road.h)) kindIndex.set(road.h, kinds.push(road.h) - 1);
    kind[r] = kindIndex.get(road.h)!;
  });
  if (kinds.length > 255) throw new Error('tables: more than 255 highway classes');
  const traffic = trafficGraph(input);
  const life = lifeGraph(input);
  const t = numberNodes(traffic.nodeX, traffic.nodeZ, plan, 'junction');
  const l = numberNodes(life.nodeX, life.nodeZ, plan, 'walking');
  const links = traffic.links.reduce((sum, list) => sum + list.length, 0);
  const signals = traffic.signal.reduce((sum, v) => sum + v, 0);
  const points = roads.reduce((sum, road) => sum + road.p.length / 2, 0);
  return {
    input, kinds, kind, traffic, trafficId: t.id, trafficOwned: t.owned, life, lifeId: l.id, lifeOwned: l.owned,
    summary: `tables: ${roads.length} roads, ${points} points; traffic ${traffic.nodeX.length} junctions (${signals} signalled), ${links} links; ` +
      `street life ${life.nodeX.length} nodes`,
  };
}

/** Cells of `size` m overlapping district d's share of the plane (an edge district's runs to infinity, as the plan clamps). */
function domainOf(plan: DistrictPlan, d: number, size: number): (key: number) => boolean {
  const { i, j } = plan.list[d];
  const cols = plan.cols;
  const rows = plan.rows;
  const lo = (v: number, origin: number, last: number) => Math.min(last, Math.max(0, Math.floor((v - origin) / plan.size)));
  const hi = (v: number, origin: number, last: number) => Math.min(last, Math.max(0, Math.ceil((v - origin) / plan.size) - 1));
  return (key: number) => {
    const cx = Math.floor(key / 8192) - 4096;
    const cz = (key % 8192) - 4096;
    const x0 = cx * size;
    const z0 = cz * size;
    return lo(x0, plan.x0, cols - 1) <= i && i <= hi(x0 + size, plan.x0, cols - 1) &&
      lo(z0, plan.z0, rows - 1) <= j && j <= hi(z0 + size, plan.z0, rows - 1);
  };
}

/** Keep only the cells a district answers for. */
function within(cells: Map<number, number[]>, keep: (key: number) => boolean): Map<number, number[]> {
  for (const key of [...cells.keys()]) if (!keep(key)) cells.delete(key);
  return cells;
}

/** Write district d's street, lookup, traffic and street-life sections; `roads` are its global road ids, ascending. */
export function writeDistrictTables(out: BinWriter, tables: MapTables, plan: DistrictPlan, d: number, roads: number[]) {
  const { streets } = tables.input;
  const all = streets.roads;
  const local = new Map<number, number>(roads.map((g, r) => [g, r]));
  const localOf = (g: number, what: string) => {
    const r = local.get(g);
    if (r === undefined) throw new Error(`tables: ${what} names road ${g}, which district ${plan.list[d].id} does not carry`);
    return r;
  };
  const start = new Uint32Array(roads.length + 1);
  roads.forEach((g, r) => { start[r + 1] = start[r] + all[g].p.length / 2; });

  // Streets.
  const nameIndex = new Map<number, number>();
  const names: string[] = [];
  const name = Int16Array.from(roads, (g) => {
    const n = all[g].n;
    if (n < 0) return -1;
    if (!nameIndex.has(n)) nameIndex.set(n, names.push(streets.names[n]) - 1);
    return nameIndex.get(n)!;
  });
  if (names.length > 0x7fff) throw new Error(`tables: district ${plan.list[d].id} has more than 32767 street names`);
  const pts: number[] = [];
  roads.forEach((g) => {
    for (const v of all[g].p) pts.push(v);
  });
  out.addPacked('road.id', Uint32Array.from(roads));
  out.addPacked('road.start', start);
  out.addPacked('road.pts', planar(quantize(Int32Array, pts, ROAD_SCALE, 'road.pts'), 2));
  out.add('road.width', quantize(Uint16Array, roads.map((g) => all[g].w), ROAD_SCALE, 'road.width'));
  out.add('road.rank', Uint8Array.from(roads, (g) => all[g].k));
  out.add('road.bridge', Uint8Array.from(roads, (g) => all[g].b));
  out.add('road.oneway', Uint8Array.from(roads, (g) => all[g].o));
  out.add('road.kind', Uint8Array.from(roads, (g) => tables.kind[g]));
  out.add('road.name', name);
  // Height profiles where a road leaves the terrain grid (StreetNetwork `y`): road r's (m along, height) pairs are profile.start[r] .. profile.start[r + 1] - 1.
  const profileStart = new Uint32Array(roads.length + 1);
  roads.forEach((g, r) => { profileStart[r + 1] = profileStart[r] + (all[g].y?.length ?? 0) / 2; });
  out.addPacked('road.profile.start', profileStart);
  out.addPacked('road.profile', planar(quantize(Int32Array, roads.flatMap((g) => all[g].y ?? []), PROFILE_SCALE, 'road.profile'), 2));
  const utf8 = names.map((s) => Buffer.from(s, 'utf8'));
  const nameStart = new Uint32Array(names.length + 1);
  utf8.forEach((b, k) => { nameStart[k + 1] = nameStart[k] + b.length; });
  out.add('names.bytes', new Uint8Array(Buffer.concat(utf8)));
  out.addPacked('names.start', nameStart);

  // StreetLookup: every segment in each 24 m cell its padded box touches (half the roadway plus 4 m).
  const lookup = new Map<number, number[]>();
  roads.forEach((g, r) => {
    const road = all[g];
    const pad = road.w / 2 + 4;
    if (pad > LOOKUP_REACH) throw new Error(`tables: road ${g} is ${road.w} m wide; its lookup cells reach past the districts that carry it`);
    const p = road.p;
    for (let i = 2; i < p.length; i += 2) {
      const [x1, z1, x2, z2] = [p[i - 2], p[i - 1], p[i], p[i + 1]];
      const c0 = Math.floor((Math.min(x1, x2) - pad) / LOOKUP_CELL);
      const c1 = Math.floor((Math.max(x1, x2) + pad) / LOOKUP_CELL);
      const r0 = Math.floor((Math.min(z1, z2) - pad) / LOOKUP_CELL);
      const r1 = Math.floor((Math.max(z1, z2) + pad) / LOOKUP_CELL);
      for (let cz = r0; cz <= r1; cz++) {
        for (let cx = c0; cx <= c1; cx++) push(lookup, cellKey(cx, cz), start[r] + i / 2 - 1);
      }
    }
  });
  writeGrid(out, 'lookup', within(lookup, domainOf(plan, d, LOOKUP_CELL)));

  // Traffic: per road and road end (every copy of a road carries the same), then the junctions held here.
  const tg = tables.traffic;
  out.add('traffic.limit', Float32Array.from(roads, (g) => tg.limit[g]));
  out.add('traffic.freeway', Uint8Array.from(roads, (g) => tg.freeway[g]));
  out.addPlanes('traffic.endNode', shipped(roads.flatMap((g) => [tg.endNode[g * 2], tg.endNode[g * 2 + 1]]), tables.trafficId));
  out.add('traffic.closedEnd', Uint8Array.from(roads.flatMap((g) => [tg.closedEnd[g * 2], tg.closedEnd[g * 2 + 1]])));
  out.add('traffic.escape', Uint8Array.from(roads.flatMap((g) => [tg.escape[g * 2], tg.escape[g * 2 + 1]])));
  const owned = tables.trafficOwned[d];
  const linkFirst = new Uint32Array(owned.length + 1);
  const links = owned.flatMap((node, k) => {
    linkFirst[k + 1] = linkFirst[k] + tg.links[node].length;
    return tg.links[node];
  });
  out.add('traffic.signal', Uint8Array.from(owned, (node) => tg.signal[node]));
  // A junction's signal phase is keyed by its index in this whole-map graph, as the page always numbered it.
  out.addPacked('traffic.seed', Uint32Array.from(owned));
  out.addPacked('traffic.linkFirst', linkFirst);
  out.addPlanes('traffic.linkRoad', ids(links.map((l) => localOf(l.road, 'a junction link'))));
  out.addPlanes('traffic.linkI0', ids(links.map((l) => l.i0)));
  out.add('traffic.linkDir', Int8Array.from(links, (l) => l.dir));
  out.add('traffic.linkS', Float64Array.from(links, (l) => l.s));
  // The spawn grid: every drivable segment in each 40 m cell it crosses (sampled every half cell).
  const grid = new Map<number, number[]>();
  const freewayCells = new Set<number>();
  roads.forEach((g, r) => {
    if (!tg.eligible[g]) return;
    const p = all[g].p;
    const free = tg.freeway[g] === 1;
    for (let j = 0; j + 3 < p.length; j += 2) {
      const id = start[r] + j / 2;
      const sx = p[j];
      const sz = p[j + 1];
      const ex = p[j + 2];
      const ez = p[j + 3];
      const steps = Math.max(1, Math.ceil(Math.hypot(ex - sx, ez - sz) / (TRAFFIC_CELL / 2)));
      let last = -1;
      for (let t = 0; t <= steps; t++) {
        const key = cellAt(sx + ((ex - sx) * t) / steps, sz + ((ez - sz) * t) / steps, TRAFFIC_CELL);
        if (key === last) continue;
        last = key;
        if (free) freewayCells.add(key);
        const list = grid.get(key);
        if (!list) grid.set(key, [id]);
        else if (list[list.length - 1] !== id) list.push(id);
      }
    }
  });
  const cells = writeGrid(out, 'traffic.grid', within(grid, domainOf(plan, d, TRAFFIC_CELL)));
  const gridFreeway = new Uint8Array(cells.size);
  for (const key of freewayCells) if (grid.has(key)) gridFreeway[cells.index(key)] = 1;
  out.add('traffic.gridFreeway', gridFreeway);

  // Street life.
  const lg = tables.life;
  out.add('life.mask', Uint8Array.from(roads, (g) => lg.mask[g]));
  out.add('life.sidewalk', Float32Array.from(roads, (g) => lg.sidewalk[g]));
  out.add('life.busy', Uint8Array.from(roads, (g) => lg.busy[g]));
  // Per point: the closed sidewalks of the segment it starts (bit 1 its +n side, bit 2 its -n side).
  const walkClosed = new Uint8Array(start[roads.length]);
  roads.forEach((g, r) => {
    const c = lg.closed[g];
    if (c) walkClosed.set(c, start[r]);
  });
  out.add('life.walkClosed', walkClosed);
  out.addPlanes('life.endNode', shipped(roads.flatMap((g) => [lg.endNode[g * 2], lg.endNode[g * 2 + 1]]), tables.lifeId));
  const lifeOwned = tables.lifeOwned[d];
  const endsFirst = new Uint32Array(lifeOwned.length + 1);
  const ends = lifeOwned.flatMap((node, k) => {
    endsFirst[k + 1] = endsFirst[k] + lg.ends[node].length;
    return lg.ends[node].map((e) => localOf(e >> 1, 'a walking node') * 2 + (e & 1));
  });
  out.addPacked('life.endsFirst', endsFirst);
  out.addPlanes('life.ends', ids(ends));
  out.addPlanes('life.hop', shipped(lifeOwned.map((node) => lg.hop[node]), tables.lifeId));
  // Register segments at points every half cell so long segments land in every cell they cross.
  const lifeGrid = new Map<number, number[]>();
  roads.forEach((g, r) => {
    if (!lg.mask[g]) return;
    const p = all[g].p;
    for (let j = 0; j + 3 < p.length; j += 2) {
      const id = start[r] + j / 2;
      const len = Math.hypot(p[j + 2] - p[j], p[j + 3] - p[j + 1]);
      const steps = Math.max(1, Math.ceil(len / (LIFE_CELL / 2)));
      let last = -1;
      for (let t = 0; t <= steps; t++) {
        const key = cellAt(p[j] + ((p[j + 2] - p[j]) * t) / steps, p[j + 1] + ((p[j + 3] - p[j + 1]) * t) / steps, LIFE_CELL);
        if (key === last) continue;
        last = key;
        const list = lifeGrid.get(key);
        if (!list) lifeGrid.set(key, [id]);
        else if (list[list.length - 1] !== id) list.push(id);
      }
    }
  });
  writeGrid(out, 'life.grid', within(lifeGrid, domainOf(plan, d, LIFE_CELL)));
}
