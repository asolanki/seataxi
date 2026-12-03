/**
 * The game's static lookup tables, built once here instead of in every page load, and written to
 * public/map/tables.bin (layout and decoding: src/tables.ts). The page used to parse them out of
 * map.json and rebuild its indices at load:
 *
 * - the route graph as CSR adjacency (Router, navigation, the daily shift);
 * - the street polylines and per-road attributes (every street consumer);
 * - StreetLookup's 24 m segment grid;
 * - Traffic's junction graph: merged road ends, links (including the mid-road joins), signals,
 *   closed ends, freeway escapes, per-point distance along each road, and its 40 m spawn grid;
 * - StreetLife's walking graph: foot/cycle masks, road-end nodes, dead-end hops, 40 m spawn grid;
 * - the street props (trees, lamps, signals, hydrants, bins) and Surroundings' 8 m prop grid.
 *
 * Each builder below is the code the runtime class ran in its constructor, moved here unchanged in
 * its decisions, so the page's routes, spawns and lookups are the same as before.
 */
import {
  cellKey, LIFE_CELL, LOOKUP_CELL, POS_SCALE, PROP_CELL, ROAD_SCALE, SPEED_SCALE, TRAFFIC_CELL, TREE_SIZE_SCALE,
  type TablesMeta,
} from '../../src/tables.ts';
import type { Place } from '../../src/routing.ts';
import { packDeltas, type BinWriter } from './binpack.ts';
import type { StreetNetwork, Post } from './streets.ts';
import type { Tree } from './city.ts';

/** The route graph as the build makes it (scripts/lib/routes.ts). */
export interface GraphBuild {
  /** Road surface positions: x, y, z in meters. */
  nodes: [number, number, number][];
  /** Directed hops; a two-way street adds both. */
  edges: [number, number][];
  /** Typical speed (m/s) at each node. */
  speed: number[];
}

export interface TablesInput {
  graph: GraphBuild;
  places: { name: string; node: number }[];
  streets: StreetNetwork;
  trees: Tree[];
  signals: Post[];
  lamps: Post[];
  hydrants: Post[];
  bins: Post[];
  /** The core's 2 m grid: traffic and street life tell the core from the region by it. */
  terrain: { cols: number; rows: number; cell: number; x0: number; z0: number };
}

/** What map.json carries about the tables besides the section table: strings, bounds, top speed. */
export interface TablesBuild {
  meta: Omit<TablesMeta, 'bytes' | 'sections'>;
  places: Place[];
}

// ---------- route graph ----------
/** Speed of a node the builder left unlabelled (src/routing.ts costs hops the same way). */
const DEFAULT_SPEED = 10;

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
 * A road must lie this far inside the core heightfield for people to use it: outside it the
 * runtime's ground clamps to the map edge, so people on the region's ramp-end streets would
 * stand metres off the road. It covers the widest sidewalk offset as well as the centerline.
 */
const CORE_MARGIN = 16;
/** Street life's agent kinds, as bits of the road mask (src/streetlife.ts `1 << Kind`). */
const PED = 1 << 0;
const SCOOTER = 1 << 1;
const CYCLIST = 1 << 2;
const ROBOT = 1 << 3;

/** Integers `v * scale` in `Type`, refusing any value the page would not decode to exactly `v`. */
function quantize<T extends Int32Array | Uint16Array>(Type: new (n: number) => T, values: ArrayLike<number>, scale: number, what: string): T {
  const out = new Type(values.length);
  for (let i = 0; i < values.length; i++) {
    const q = Math.round(values[i] * scale);
    out[i] = q;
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

/**
 * Write integers as byte planes of cumulative deltas (the BufferView `packed` form the page
 * already decodes): offsets, sorted keys and positions along a polyline differ little from
 * their neighbours, so gzip all but drops their high bytes.
 */
function packed(out: BinWriter, name: string, values: Int32Array | Uint32Array) {
  const deltas = packDeltas(values);
  out.add(name, deltas.data, deltas.packed);
}

/** `count` interleaved tuples of `stride` values, one plane per component (x… then y… then z…). */
function planar(values: ArrayLike<number>, stride: number): Int32Array {
  const count = values.length / stride;
  const out = new Int32Array(values.length);
  for (let i = 0; i < count; i++) for (let k = 0; k < stride; k++) out[k * count + i] = values[i * stride + k];
  return out;
}

/** A sparse cell grid as sorted keys, each with its run of items (insertion order kept). */
function writeGrid(out: BinWriter, name: string, cells: Map<number, number[]>): number[] {
  const keys = [...cells.keys()].sort((a, b) => a - b);
  const start = new Uint32Array(keys.length + 1);
  const items: number[] = [];
  keys.forEach((key, i) => {
    items.push(...cells.get(key)!);
    start[i + 1] = items.length;
  });
  packed(out, `${name}.keys`, Uint32Array.from(keys));
  packed(out, `${name}.start`, start);
  out.add(`${name}.items`, ids(items));
  return keys;
}

const push = (cells: Map<number, number[]>, key: number, id: number) => {
  const list = cells.get(key);
  if (list) list.push(id);
  else cells.set(key, [id]);
};

/**
 * Out-neighbours in the build's edge order (the router's tie-breaks follow it): each node's
 * out-degree, and each hop's target relative to its source, which is small along a street.
 */
function routeGraph(graph: GraphBuild, out: BinWriter): number {
  const degree = new Uint8Array(graph.nodes.length);
  for (const [a] of graph.edges) {
    if (degree[a] === 255) throw new Error(`tables: node ${a} has more than 255 hops`);
    degree[a]++;
  }
  const order = graph.edges.map((_, i) => i).sort((i, j) => graph.edges[i][0] - graph.edges[j][0] || i - j);
  packed(out, 'graph.pos', planar(quantize(Int32Array, graph.nodes.flat(), POS_SCALE, 'graph.pos'), 3));
  out.add('graph.speed', quantize(Uint16Array, graph.speed, SPEED_SCALE, 'graph.speed'));
  out.add('graph.degree', degree);
  out.add('graph.next', Int32Array.from(order, (i) => graph.edges[i][1] - graph.edges[i][0]));
  return graph.speed.reduce((fast, v) => (v > fast ? v : fast), DEFAULT_SPEED);
}

/**
 * The street a waiting rider faces: the other end of the first hop touching their node, in either
 * direction (the order the navigation markers always used).
 */
function facing(graph: GraphBuild, node: number): number {
  for (const [a, b] of graph.edges) {
    if (a === node) return b;
    if (b === node) return a;
  }
  return node;
}

/** Road polylines (0.1 m points, x plane then z plane) and per-road attributes. */
function streetTables(streets: StreetNetwork, out: BinWriter): { kinds: string[]; bounds: TablesMeta['bounds'] } {
  const roads = streets.roads;
  const start = new Uint32Array(roads.length + 1);
  roads.forEach((road, r) => { start[r + 1] = start[r] + road.p.length / 2; });
  const kinds: string[] = [];
  const kindIndex = new Map<string, number>();
  const kind = new Uint8Array(roads.length);
  const pointRoad = new Uint32Array(start[roads.length]);
  const bounds = { x0: Infinity, z0: Infinity, x1: -Infinity, z1: -Infinity };
  roads.forEach((road, r) => {
    if (!kindIndex.has(road.h)) kindIndex.set(road.h, kinds.push(road.h) - 1);
    kind[r] = kindIndex.get(road.h)!;
    pointRoad.fill(r, start[r], start[r + 1]);
    for (let i = 0; i < road.p.length; i += 2) {
      bounds.x0 = Math.min(bounds.x0, road.p[i]);
      bounds.x1 = Math.max(bounds.x1, road.p[i]);
      bounds.z0 = Math.min(bounds.z0, road.p[i + 1]);
      bounds.z1 = Math.max(bounds.z1, road.p[i + 1]);
    }
  });
  if (kinds.length > 255) throw new Error('tables: more than 255 highway classes');
  packed(out, 'road.start', start);
  packed(out, 'road.pts', planar(quantize(Int32Array, roads.flatMap((road) => road.p), ROAD_SCALE, 'road.pts'), 2));
  out.add('road.name', Int16Array.from(roads, (road) => road.n));
  out.add('road.rank', Uint8Array.from(roads, (road) => road.k));
  out.add('road.width', quantize(Uint16Array, roads.map((road) => road.w), ROAD_SCALE, 'road.width'));
  out.add('road.bridge', Uint8Array.from(roads, (road) => road.b));
  out.add('road.oneway', Uint8Array.from(roads, (road) => road.o));
  out.add('road.kind', kind);
  out.add('road.point', ids(pointRoad));
  return { kinds, bounds };
}

/**
 * StreetLookup's grid: every segment in each 24 m cell its padded box touches (half the roadway
 * plus 4 m). Items are a segment's first point.
 */
function lookupGrid(streets: StreetNetwork, out: BinWriter) {
  const cells = new Map<number, number[]>();
  let point = 0;
  for (const road of streets.roads) {
    const pad = road.w / 2 + 4;
    for (let i = 2; i < road.p.length; i += 2) {
      const [x1, z1, x2, z2] = [road.p[i - 2], road.p[i - 1], road.p[i], road.p[i + 1]];
      const id = point + i / 2 - 1;
      const c0 = Math.floor((Math.min(x1, x2) - pad) / LOOKUP_CELL);
      const c1 = Math.floor((Math.max(x1, x2) + pad) / LOOKUP_CELL);
      const r0 = Math.floor((Math.min(z1, z2) - pad) / LOOKUP_CELL);
      const r1 = Math.floor((Math.max(z1, z2) + pad) / LOOKUP_CELL);
      for (let cz = r0; cz <= r1; cz++) {
        for (let cx = c0; cx <= c1; cx++) push(cells, cellKey(cx, cz), id);
      }
    }
    point += road.p.length / 2;
  }
  writeGrid(out, 'lookup', cells);
}

const cellAt = (x: number, z: number, cell: number) => cellKey(Math.floor(x / cell), Math.floor(z / cell));

/**
 * Traffic's street graph. Junction nodes are road ends merged within a few meters (OSM shares
 * coordinates at most intersections, but clipping and dual carriageways leave near misses). Roads
 * that pass through a junction without ending there, or that end on another road's pavement
 * where the export kept no vertex, get a link at their nearest point, so cars can turn onto them
 * too. Signals are the OSM poles within 15 m of a node.
 */
function trafficTables(input: TablesInput, out: BinWriter) {
  const roads = input.streets.roads;
  const n = roads.length;
  const eligible = new Uint8Array(n);
  const rankLimit = new Float32Array(n);
  const freeway = new Uint8Array(n);
  const escape = new Uint8Array(n * 2);
  const endNode = new Int32Array(n * 2).fill(-1);
  const closedEnd = new Uint8Array(n * 2);
  // The region starts where the core terrain grid stops; any motorway point outside it marks
  // the region's motorways (the city's I-5 stays a city road with its city traffic).
  const { x0, z0, cols, rows, cell } = input.terrain;
  const x1 = x0 + cols * cell;
  const z1 = z0 + rows * cell;
  const outside = (road: StreetNetwork['roads'][number]) => {
    for (let i = 0; i < road.p.length; i += 2) {
      const x = road.p[i];
      const z = road.p[i + 1];
      if (x < x0 + 4 || x > x1 - 4 || z < z0 + 4 || z > z1 - 4) return true;
    }
    return false;
  };
  roads.forEach((road, r) => {
    if (road.k >= 2 && road.p.length >= 4) {
      eligible[r] = 1;
      rankLimit[r] = RANK_SPEED[road.k];
    }
    if ((road.h === 'motorway' || road.h === 'motorway_link') && road.p.length >= 4 && outside(road)) {
      freeway[r] = 1;
      eligible[r] = 1;
      rankLimit[r] = road.h === 'motorway' ? FREEWAY_SPEED : FREEWAY_RAMP_SPEED;
    }
  });

  const nodeX: number[] = [];
  const nodeZ: number[] = [];
  interface Link { road: number; i0: number; dir: number; dx: number; dz: number; s: number }
  const nodeLinks: Link[][] = [];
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
        const list = cells.get(cellKey(cx + dx, cz + dz));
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
    push(cells, cellKey(cx, cz), id);
    return id;
  };

  roads.forEach((road, r) => {
    if (!eligible[r]) return;
    const p = road.p;
    for (let e = 0; e < 2; e++) {
      const j = e === 0 ? 0 : p.length - 2;
      endNode[r * 2 + e] = findNode(p[j], p[j + 1]);
    }
  });

  const nodes = nodeX.length;
  for (let i = 0; i < nodes; i++) nodeLinks.push([]);

  roads.forEach((road, r) => {
    if (!eligible[r]) return;
    const count = road.p.length / 2;
    const oneWay = road.o === 1;
    for (let e = 0; e < 2; e++) {
      const i0 = e === 0 ? 0 : count - 1;
      const dir = e === 0 ? 1 : -1;
      if (oneWay && dir < 0) continue;
      addLink(endNode[r * 2 + e], r, i0, dir, 0);
    }
  });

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

  const nodeSignal = new Uint8Array(nodes);
  const nodeRef = new Float32Array(nodes * 2);
  for (let i = 0; i < nodes; i++) {
    const links = nodeLinks[i];
    if (links.length) {
      nodeRef[i * 2] = links[0].dx;
      nodeRef[i * 2 + 1] = links[0].dz;
    } else {
      nodeRef[i * 2] = 1;
    }
    const x = nodeX[i];
    const z = nodeZ[i];
    for (const s of input.signals) {
      if ((s.x - x) ** 2 + (s.z - z) ** 2 < SIGNAL_RADIUS * SIGNAL_RADIUS) {
        nodeSignal[i] = 1;
        break;
      }
    }
  }

  const linkFirst = new Uint32Array(nodes + 1);
  for (let i = 0; i < nodes; i++) linkFirst[i + 1] = linkFirst[i] + nodeLinks[i].length;
  const links = nodeLinks.flat();

  // Distance along each road (m) at every polyline point, for the stop rule and freeway spawns.
  const cum = new Float32Array(roads.reduce((sum, road) => sum + road.p.length / 2, 0));
  let point = 0;
  for (const road of roads) {
    for (let i = 1; i < road.p.length / 2; i++) {
      cum[point + i] = cum[point + i - 1] + Math.hypot(road.p[i * 2] - road.p[i * 2 - 2], road.p[i * 2 + 1] - road.p[i * 2 - 1]);
    }
    point += road.p.length / 2;
  }

  // The spawn grid: every eligible segment in each 40 m cell it crosses (sampled every half cell).
  const grid = new Map<number, number[]>();
  const freewayCells = new Set<number>();
  point = 0;
  roads.forEach((road, r) => {
    const base = point;
    point += road.p.length / 2;
    if (!eligible[r]) return;
    const p = road.p;
    const free = freeway[r] === 1;
    for (let j = 0; j + 3 < p.length; j += 2) {
      const id = base + j / 2;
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

  out.add('traffic.freeway', freeway);
  out.add('traffic.limit', rankLimit);
  out.add('traffic.endNode', endNode);
  out.add('traffic.closedEnd', closedEnd);
  out.add('traffic.escape', escape);
  out.add('traffic.signal', nodeSignal);
  out.add('traffic.ref', nodeRef);
  packed(out, 'traffic.linkFirst', linkFirst);
  out.add('traffic.linkRoad', ids(links.map((l) => l.road)));
  out.add('traffic.linkI0', ids(links.map((l) => l.i0)));
  out.add('traffic.linkDir', Int8Array.from(links, (l) => l.dir));
  out.add('traffic.linkS', Float64Array.from(links, (l) => l.s));
  out.add('traffic.cum', cum);
  const keys = writeGrid(out, 'traffic.grid', grid);
  out.add('traffic.gridFreeway', Uint8Array.from(keys, (key) => (freewayCells.has(key) ? 1 : 0)));
}

/**
 * StreetLife's walking graph: who may use each road, which stretches of its sidewalks are closed
 * (per segment, named by its first point), road-end nodes, dead-end hops, spawn grid. A street with
 * a segment closed on both sides is walked by nobody: there is no side to cross to.
 */
function lifeTables(input: TablesInput, out: BinWriter) {
  const roads = input.streets.roads;
  const n = roads.length;
  const mask = new Uint8Array(n);
  const sidewalk = new Float32Array(n);
  const walkClosed = new Uint8Array(roads.reduce((sum, road) => sum + road.p.length / 2, 0));
  const endNode = new Int32Array(n * 2).fill(-1);
  const { cols, rows, cell, x0, z0 } = input.terrain;
  const gx0 = x0 + CORE_MARGIN;
  const gx1 = x0 + (cols - 1) * cell - CORE_MARGIN;
  const gz0 = z0 + CORE_MARGIN;
  const gz1 = z0 + (rows - 1) * cell - CORE_MARGIN;
  /** The whole run must be over the heightfield: a road leaving the core has no ground to read. */
  const inCore = (p: number[]) => {
    for (let i = 0; i < p.length; i += 2) if (p[i] < gx0 || p[i] > gx1 || p[i + 1] < gz0 || p[i + 1] > gz1) return false;
    return true;
  };
  let first = 0;
  roads.forEach((road, r) => {
    const base = first;
    first += road.p.length / 2;
    if (road.b === 1 || road.p.length < 4 || NO_FOOT[road.h] || !inCore(road.p)) return;
    const walk = SIDEWALK[road.h];
    const closed = walk ? road.c : undefined;
    const walked = walk !== undefined && !closed?.includes(3);
    let m = 0;
    if (walked) m |= PED;
    if (walk !== undefined || road.h === 'service') m |= SCOOTER;
    if (CYCLE_ROADS[road.h]) m |= CYCLIST;
    if (walked && walk > 0) m |= ROBOT;
    mask[r] = m;
    sidewalk[r] = walk ?? 0;
    if (walked && closed) walkClosed.set(closed, base);
  });

  const nodeIds = new Map<number, number>();
  const xs: number[] = [];
  const zs: number[] = [];
  const nodeEnds: number[][] = [];
  roads.forEach((road, r) => {
    if (!mask[r]) return;
    for (let end = 0; end < 2; end++) {
      const j = end === 0 ? 0 : road.p.length - 2;
      const x = road.p[j];
      const z = road.p[j + 1];
      const key = (Math.round(x * 2) + 20000) * 40000 + Math.round(z * 2) + 20000;
      let id = nodeIds.get(key);
      if (id === undefined) {
        id = xs.push(x) - 1;
        zs.push(z);
        nodeIds.set(key, id);
        nodeEnds.push([]);
      }
      endNode[r * 2 + end] = id;
      nodeEnds[id].push(r * 2 + end);
    }
  });
  const cells = new Map<number, number[]>();
  xs.forEach((x, i) => push(cells, cellAt(x, zs[i], LIFE_CELL), i));
  const hop = new Int32Array(xs.length).fill(-1);
  xs.forEach((x, i) => {
    if (nodeEnds[i].length > 1) return;
    let best = HOP_RADIUS * HOP_RADIUS;
    for (let cz = -1; cz <= 1; cz++) {
      for (let cx = -1; cx <= 1; cx++) {
        for (const j of cells.get(cellAt(x + cx * LIFE_CELL, zs[i] + cz * LIFE_CELL, LIFE_CELL)) ?? []) {
          const d = (xs[j] - x) ** 2 + (zs[j] - zs[i]) ** 2;
          if (j !== i && d < best) {
            best = d;
            hop[i] = j;
          }
        }
      }
    }
  });
  const endsFirst = new Uint32Array(xs.length + 1);
  nodeEnds.forEach((ends, i) => { endsFirst[i + 1] = endsFirst[i] + ends.length; });

  // Register segments at points every half cell so long segments land in every cell they cross.
  const grid = new Map<number, number[]>();
  let point = 0;
  roads.forEach((road, r) => {
    const base = point;
    point += road.p.length / 2;
    if (!mask[r]) return;
    const p = road.p;
    for (let j = 0; j + 3 < p.length; j += 2) {
      const id = base + j / 2;
      const len = Math.hypot(p[j + 2] - p[j], p[j + 3] - p[j + 1]);
      const steps = Math.max(1, Math.ceil(len / (LIFE_CELL / 2)));
      let last = -1;
      for (let t = 0; t <= steps; t++) {
        const x = p[j] + ((p[j + 2] - p[j]) * t) / steps;
        const z = p[j + 1] + ((p[j + 3] - p[j + 1]) * t) / steps;
        const key = cellAt(x, z, LIFE_CELL);
        if (key === last) continue;
        last = key;
        const list = grid.get(key);
        if (!list) grid.set(key, [id]);
        else if (list[list.length - 1] !== id) list.push(id);
      }
    }
  });

  out.add('life.mask', mask);
  out.add('life.sidewalk', sidewalk);
  out.add('life.walkClosed', walkClosed);
  out.add('life.endNode', endNode);
  packed(out, 'life.endsFirst', endsFirst);
  out.add('life.ends', ids(nodeEnds.flat()));
  out.add('life.hop', hop);
  writeGrid(out, 'life.grid', grid);
}

/**
 * Street props: trees as exact centimetre/thousandth integers (the scenery's colours hash their
 * yaw; positions x plane, then y, then z), posts as Float32 x, y, z, yaw. Surroundings' 8 m grid
 * numbers them lamps, signals, hydrants, bins, then trees.
 */
function propTables(input: TablesInput, out: BinWriter) {
  const { trees } = input;
  packed(out, 'trees.pos', planar(quantize(Int32Array, trees.flatMap((t) => [t.x, t.y, t.z]), POS_SCALE, 'trees.pos'), 3));
  out.add('trees.s', quantize(Uint16Array, trees.map((t) => t.s), TREE_SIZE_SCALE, 'trees.s'));
  out.add('trees.r', quantize(Uint16Array, trees.map((t) => t.r), TREE_SIZE_SCALE, 'trees.r'));
  out.add('trees.t', Uint8Array.from(trees, (t) => t.t));
  out.add('trees.c', Uint8Array.from(trees, (t) => t.c ?? 0));
  // `+ 0` turns -0 into 0, as the JSON the page used to read did (a -0 yaw draws the same).
  const posts = (list: Post[]) => Float32Array.from(list.flatMap((p) => [p.x + 0, p.y + 0, p.z + 0, p.r + 0]));
  out.add('props.lamps', posts(input.lamps));
  out.add('props.signals', posts(input.signals));
  out.add('props.hydrants', posts(input.hydrants));
  out.add('props.bins', posts(input.bins));
  const cells = new Map<number, number[]>();
  let id = 0;
  for (const list of [input.lamps, input.signals, input.hydrants, input.bins, trees]) {
    for (const p of list) push(cells, cellAt(p.x, p.z, PROP_CELL), id++);
  }
  writeGrid(out, 'props.grid', cells);
}

/** Write every table into `out`; returns what map.json carries besides the section table. */
export function buildTables(input: TablesInput, out: BinWriter): TablesBuild {
  const fastest = routeGraph(input.graph, out);
  const { kinds, bounds } = streetTables(input.streets, out);
  lookupGrid(input.streets, out);
  trafficTables(input, out);
  lifeTables(input, out);
  propTables(input, out);
  return {
    meta: { names: input.streets.names, kinds, bounds, fastest },
    places: input.places.map((p) => ({ ...p, face: facing(input.graph, p.node) })),
  };
}
