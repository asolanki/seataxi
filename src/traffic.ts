import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { Districts, Road } from './districts';
import type { HeightSampler } from './streamtiles';
import { NetworkRebuild } from './streets';

/**
 * Counts kept alive around the taxi, per archetype. `night` (0..1) turns headlights on; it is the
 * same value the shift slot and setTimeOfDay use. Counts are clamped to internal pool sizes.
 */
export interface TrafficMix {
  sedan: number;
  delivery: number;
  wayfare: number;
  subaru: number;
  shuttle: number;
  bus: number;
  gig: number;
  night: number;
}

/** What the taxi is doing, as Traffic needs it (same shape StreetLife takes). */
export interface TrafficCarState {
  position: THREE.Vector3;
  velocity: THREE.Vector3;
  heading: THREE.Vector3;
}

const enum Arch {
  Sedan = 0,
  Delivery = 1,
  Wayfare = 2,
  Subaru = 3,
  Shuttle = 4,
  Bus = 5,
  Gig = 6,
}

const ARCH_COUNT = 7;
/** Pools are sized for the busiest shift; setMix clamps to these. */
const CAPACITY = [64, 18, 14, 16, 6, 6, 16];
const LABELS = ['sedan', 'delivery van', 'rival robotaxi', 'Subaru', 'tech shuttle', 'Metro bus', 'gig driver'];

const KEEP_RADIUS = 300;
const DESPAWN_RADIUS = 330;
const SPAWN_MIN_RADIUS = 120;
const INITIAL_MIN_RADIUS = 18;
const SPAWN_TRIES = 24;
const SPAWN_PER_FRAME = 4;
const INITIAL_PER_FRAME = 40;
const SPAWN_AHEAD_SHARE = 0.65;
const TELEPORT_DISTANCE = 90;
const SPAWN_GAP = 11;
/**
 * Cars never stop (double park, stuck pod, bus stop) on a bridge or within this many metres of
 * either end of a road, so junctions, ramps and tunnel or passage mouths stay clear.
 */
const STOP_END_CLEARANCE = 30;

const SEG_CELL = 40;
const NODE_CELL = 12;
const NODE_MERGE = 6;
/**
 * Time (ms) a rebuild of the junction graph may take per frame once the loaded roads change (see
 * NetworkRebuild in streets.ts); cars keep driving the previous graph until it is done.
 */
const REBUILD_SLICE_MS = 2;
/**
 * A road end also joins any other road whose pavement it touches, even where the export kept no
 * vertex: the centreline simplification drops junction vertices on straight runs (Boren Ave at
 * Spring St is 0.1 m off its own chord but 20 m from a kept vertex), and OSM leaves dual
 * carriageways and small loops a few metres apart. Two pavements meet within half of each
 * roadway's width; the cap keeps a car from sliding across a lot.
 */
const LINK_REACH_MIN = 6;
const LINK_REACH_MAX = 12;
/** A car waits this long at a real dead end, then creeps round at this speed. */
const U_TURN_PAUSE = 0.8;
const U_TURN_SPEED = 2.5;
/** A city bridge whose deck never stands this far above the ground is a street: keep it grounded. */
const DECK_LIFT = 2;

/** Kinematic bodies exist only for the nearest cars, so the taxi can hit them for real. */
const PHYS_CARS = 12;
const PHYS_RADIUS = 60;
const PHYS_RADIUS_SQ = PHYS_RADIUS * PHYS_RADIUS;

const NEAR_MISS_GAP = 1.0;
const NEAR_MISS_SPEED = 8;
const NEAR_MISS_COOLDOWN = 4;
const TAXI_HALF_W = 0.95;
const TAXI_HALF_L = 2.15;

const SIGNAL_RADIUS = 15;
const SIGNAL_SEARCH = 0.55;
const LIGHT_CYCLE = 24;
const GREEN_TIME = 10;
const YELLOW_TIME = 2;

const STOP_MARGIN = 2.6;
const SIGNAL_LOOKAHEAD = 30;
const BRAKE_COMFORT = 3.4;

const FOLLOW_GAP = 1.4;
const BLOCK_HONK_TIME = 2;
const HONK_INTERVAL = 2.6;
const SWAY_SPEED = 5;
const SWAY_CLEARANCE = 0.45;

/** Speed limit by road rank (m/s): service up to motorway. */
const RANK_SPEED = [0, 4, 9, 11, 13, 16, 21, 26];

/**
 * Freeways: lane geometry, speed and the wider ring the taxi's 60 mph needs. Region roads are
 * exported with rank 1 (city traffic skips them), so the motorway tag picks the freeways out.
 */
const FREEWAY_LANE = 3.6;
const FREEWAY_MAX_LANES = 5;
/** 60 mph mainline and 35 mph ramps, before each driver's pace (m/s). */
const FREEWAY_SPEED = 26.8;
const FREEWAY_RAMP_SPEED = 15.6;
/**
 * At 27 m/s a 300 m ring is 11 s of road, so freeway cars appear 500 m ahead, well past the
 * distance where a car is more than a few pixels, and stay until 820 m behind.
 */
const FREEWAY_SPAWN_MIN = 500;
const FREEWAY_SPAWN_MAX = 730;
const FREEWAY_DESPAWN_RADIUS = 820;
/** A teleport onto the freeway fills the empty road around the taxi instead of only ahead. */
const FREEWAY_INITIAL_MIN = 60;
/**
 * Freeway share of each archetype's target. The ring is 2.5x the city's, so the same cars are
 * spread thinner; sedans and Subarus dominate, with a few buses, shuttles and vans.
 */
const FREEWAY_SHARE = [0.85, 0.4, 0.34, 0.85, 0.67, 0.67, 0.75];
/** Same-lane space a newly spawned freeway car must have; it starts at traffic speed. */
const FREEWAY_SPAWN_GAP = 30;
/** Freeway spawns need many more ring rolls: the forward cone only clips a thin road corridor. */
const FREEWAY_SPAWN_TRIES = 64;
/**
 * While cruising, half the freeway cars start behind the taxi where the chase camera cannot see
 * them appear; faster cars then overtake into view instead of popping in 500 m ahead.
 */
const FREEWAY_BEHIND_SHARE = 0.5;
const FREEWAY_BEHIND_MIN = 90;
const FREEWAY_BEHIND_MAX = 320;
const FREEWAY_AHEAD_CONE = 0.35;
const FREEWAY_BEHIND_CONE = 0.6;
/** Top speed a freeway car will pick, so a pace-1.18 gig car stays near 65 mph (m/s). */
const FREEWAY_TOP_SPEED = 30;
/**
 * Deck probes per frame: a new road costs one raycast per vertex (~40 us), and the initial fill
 * needs a few dozen roads, so this is the floor of how fast freeway traffic can appear.
 */
const DECK_PROBES_PER_FRAME = 8;
const DECK_SKY_Y = 400;
const DECK_SKY_DIST = 800;
/** A stacked deck reads as one step; anything taller per vertex is another road or a lid. */
const DECK_STEP = 2.5;
/** Near a merge, a freeway car eases off this far back when the lane it enters is occupied. */
const MERGE_LOOKAHEAD = 45;
const MERGE_SPEED = 13;

interface ArchSpec {
  label: string;
  halfW: number;
  halfL: number;
  height: number;
  minRank: number;
  maxRank: number;
  accel: number;
  brake: number;
  pace: [number, number];
  colors: number[];
}

/** Lookalikes, never real liveries. Silhouettes and half extents are shared with the colliders. */
const SPECS: ArchSpec[] = [
  {
    label: LABELS[Arch.Sedan], halfW: 0.92, halfL: 2.3, height: 1.5, minRank: 2, maxRank: 7,
    accel: 3.4, brake: 5.5, pace: [0.9, 1.12],
    colors: [0x8b8f92, 0xb7bcc0, 0x24272b, 0xe4e2dc, 0x35493d, 0x5c3037],
  },
  {
    label: LABELS[Arch.Delivery], halfW: 1.03, halfL: 2.9, height: 2.55, minRank: 2, maxRank: 5,
    accel: 2.9, brake: 5.0, pace: [0.72, 0.92],
    colors: [0x2f3d4d, 0x36424f],
  },
  {
    label: LABELS[Arch.Wayfare], halfW: 0.98, halfL: 2.25, height: 1.85, minRank: 2, maxRank: 5,
    accel: 3.0, brake: 7.0, pace: [1, 1],
    colors: [0xf1f3f4],
  },
  {
    label: LABELS[Arch.Subaru], halfW: 0.93, halfL: 2.35, height: 1.62, minRank: 2, maxRank: 5,
    accel: 3.0, brake: 5.2, pace: [0.82, 1.0],
    colors: [0x51695a, 0x77807b],
  },
  {
    label: LABELS[Arch.Shuttle], halfW: 1.25, halfL: 5.25, height: 3.3, minRank: 4, maxRank: 6,
    accel: 1.7, brake: 3.6, pace: [0.78, 0.92],
    colors: [0xeef1f2],
  },
  {
    label: LABELS[Arch.Bus], halfW: 1.28, halfL: 6.05, height: 3.25, minRank: 3, maxRank: 6,
    accel: 1.3, brake: 3.2, pace: [0.7, 0.85],
    colors: [0xeef0f0],
  },
  {
    label: LABELS[Arch.Gig], halfW: 0.89, halfL: 2.2, height: 1.45, minRank: 2, maxRank: 7,
    accel: 3.8, brake: 6.0, pace: [0.95, 1.18],
    colors: [0x6f7276, 0x2a2c30, 0xe7e5e0, 0x8f9295],
  },
];

/** Wiring data per archetype, indexed by Arch. */
const HEIGHT = SPECS.map((s) => s.height);

interface Link {
  road: number;
  /** First vertex of the segment to enter, and which way to travel from it. */
  i0: number;
  dir: number;
  dx: number;
  dz: number;
  rank: number;
  /** Distance from this junction to the entry vertex. */
  dist: number;
  /** Distance along the road from vertex i0 to the point the car actually enters at. */
  s: number;
  /** Freeway only: the road's far end still has a motorway to continue on. */
  escape: number;
}

/**
 * Everything Traffic indexes by road or junction, built over a snapshot of the loaded roads and
 * swapped in whole. A road's local index is its position in `roads` (ascending id).
 */
interface TrafficNet {
  roads: Road[];
  /** Road id -> local index. */
  local: Map<number, number>;
  /** Roads that left while this graph was in use: never entered again, and their cars dropped. */
  dead: Uint8Array;
  /** Drivable for cars: no service alleys, ramps, footways or living streets. */
  eligible: Uint8Array;
  rankLimit: Float32Array;
  freeway: Uint8Array;
  escape: Uint8Array;
  endNode: Int32Array;
  closedEnd: Uint8Array;
  roadCum: Float32Array[];
  deckY: (Float32Array | null)[];
  nodeLinks: Link[][];
  nodeSignal: Uint8Array;
  nodeRefX: Float32Array;
  nodeRefZ: Float32Array;
  nodePhase: Float32Array;
  segRoad: number[];
  segIndex: number[];
  segGrid: Map<number, number[]>;
  freewayCells: Set<number>;
}

function cellKey(x: number, z: number, cell: number) {
  return (Math.floor(x / cell) + 4096) * 8192 + Math.floor(z / cell) + 4096;
}

function addLink(net: TrafficNet, node: number, road: number, i0: number, dir: number, dist: number, s: number) {
  const p = net.roads[road].p;
  const a = i0 * 2;
  const b = (i0 + dir) * 2;
  if (b < 0 || b >= p.length) return;
  const dx = p[b] - p[a];
  const dz = p[b + 1] - p[a + 1];
  const len = Math.hypot(dx, dz) || 1;
  net.nodeLinks[node].push({
    road, i0, dir, dx: dx / len, dz: dz / len, rank: net.roads[road].k, dist, s, escape: 0,
  });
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
 * Junction nodes are road ends merged within a few meters (OSM shares coordinates at most
 * intersections, but clipping and dual carriageways leave near misses). Roads that pass
 * through a junction without ending there, or that end on another road's pavement where the
 * export kept no vertex, get a link at their nearest point, so cars can turn onto them too.
 * Signals are the OSM poles within 15 m of a node. Yields whenever `late()` says the slice is spent.
 */
function* buildGraph(net: TrafficNet, signals: { x: number; z: number }[], late: () => boolean): Generator<void, void, void> {
  const { roads, eligible, endNode, nodeLinks, freeway, escape, closedEnd } = net;
  const nodeX: number[] = [];
  const nodeZ: number[] = [];
  /** Per node: the first road end merged into it (road id * 2 + end), which keys its signal phase. */
  const nodeSeed: number[] = [];
  const cells = new Map<number, number[]>();
  const findNode = (x: number, z: number, seed: number) => {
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
    nodeSeed.push(seed);
    const key = (cx + 4096) * 8192 + cz + 4096;
    const list = cells.get(key);
    if (list) list.push(id);
    else cells.set(key, [id]);
    return id;
  };

  for (let r = 0; r < roads.length; r++) {
    if (late()) yield;
    if (!eligible[r]) continue;
    const p = roads[r].p;
    for (let e = 0; e < 2; e++) {
      const j = e === 0 ? 0 : p.length - 2;
      endNode[r * 2 + e] = findNode(p[j], p[j + 1], roads[r].id * 2 + e);
    }
  }

  const nodes = nodeX.length;
  for (let i = 0; i < nodes; i++) nodeLinks.push([]);

  for (let r = 0; r < roads.length; r++) {
    if (late()) yield;
    if (!eligible[r]) continue;
    const n = roads[r].p.length / 2;
    const oneWay = roads[r].o === 1;
    for (let e = 0; e < 2; e++) {
      const i0 = e === 0 ? 0 : n - 1;
      const dir = e === 0 ? 1 : -1;
      if (oneWay && dir < 0) continue;
      addLink(net, endNode[r * 2 + e], r, i0, dir, 0, 0);
    }
  }

  // Roads meeting away from their ends. The exported polyline keeps no vertex at a junction on
  // a straight run (simplification drops it), so a side street ending on a through street, or
  // on the far half of a dual carriageway, had no link at all: cars arriving refused to go on
  // and turned around, which read as whole streets being closed to traffic. Project every node
  // onto the segments of the other roads around it and link the pavement it actually touches.
  const segCells = new Map<number, number[]>();
  for (let r = 0; r < roads.length; r++) {
    if (late()) yield;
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
        const key = cellKey(ax + (ex * t) / steps, az + (ez * t) / steps, NODE_CELL);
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
  for (let r = 0; r < roads.length; r++) {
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
    if (late()) yield;
    const x = nodeX[node];
    const z = nodeZ[node];
    const list = segCells.get(cellKey(x, z, NODE_CELL));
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
      const reach = Math.min(
        LINK_REACH_MAX,
        Math.max(LINK_REACH_MIN, (roads[r].w + nodeWidth[node]) * 0.5),
      );
      if (d > reach) continue;
      const k = node * roads.length + r;
      const prev = bestLink.get(k);
      if (prev && prev.d <= d) continue;
      bestLink.set(k, { j, t, len: Math.sqrt(len2), d });
    }
  }
  for (const [k, best] of bestLink) {
    if (late()) yield;
    const node = Math.floor(k / roads.length);
    const r = k % roads.length;
    const s = best.t * best.len;
    // An entry within half a metre of a vertex starts at that vertex: no near-zero segment.
    if (best.len - s < 0.5) addLink(net, node, r, best.j + 1, 1, best.d, 0);
    else addLink(net, node, r, best.j, 1, best.d, s);
    if (roads[r].o === 1) continue;
    if (s < 0.5) addLink(net, node, r, best.j, -1, best.d, 0);
    else addLink(net, node, r, best.j + 1, -1, best.d, best.len - s);
  }

  // A freeway link is only worth taking if the road it enters still has motorway at its far
  // end: exit ramps land on a ROAD CLOSED street, and the last run of a stub ends at a
  // barricade. Those ends are where a freeway car would have to turn around, so skip them.
  for (let r = 0; r < roads.length; r++) {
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
  for (let node = 0; node < nodes; node++) {
    if (late()) yield;
    for (const l of nodeLinks[node]) {
      if (freeway[l.road]) l.escape = escape[l.road * 2 + (l.dir > 0 ? 1 : 0)];
    }
  }

  // A city car arriving at an end with no link but the reverse one can only turn around. A
  // one-way end must not even try: the way back is against traffic, so it leaves the ring.
  for (let r = 0; r < roads.length; r++) {
    if (late()) yield;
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

  const poles = new Map<number, number[]>();
  for (const s of signals) {
    const key = cellKey(s.x, s.z, SIGNAL_RADIUS);
    const list = poles.get(key);
    if (list) list.push(s.x, s.z);
    else poles.set(key, [s.x, s.z]);
  }
  net.nodeSignal = new Uint8Array(nodes);
  net.nodeRefX = new Float32Array(nodes);
  net.nodeRefZ = new Float32Array(nodes);
  net.nodePhase = new Float32Array(nodes);
  for (let i = 0; i < nodes; i++) {
    if (late()) yield;
    const links = nodeLinks[i];
    if (links.length) {
      net.nodeRefX[i] = links[0].dx;
      net.nodeRefZ[i] = links[0].dz;
    } else {
      net.nodeRefX[i] = 1;
    }
    if (signalNear(poles, nodeX[i], nodeZ[i])) net.nodeSignal[i] = 1;
    // Keyed to the node's first road end rather than its index, so a light keeps its phase
    // through every rebuild while the roads around it stay loaded.
    net.nodePhase[i] = ((nodeSeed[i] * 0.61803398875) % 1) * LIGHT_CYCLE;
  }
}

/** Spawn grid: every drivable segment in each SEG_CELL cell it crosses, and the freeway cells. */
function* buildSegmentGrid(net: TrafficNet, late: () => boolean): Generator<void, void, void> {
  const { roads, eligible, freeway, segRoad, segIndex, segGrid, freewayCells } = net;
  for (let r = 0; r < roads.length; r++) {
    if (late()) yield;
    if (!eligible[r]) continue;
    const p = roads[r].p;
    const free = freeway[r] === 1;
    for (let j = 0; j + 3 < p.length; j += 2) {
      const id = segRoad.push(r) - 1;
      segIndex.push(j / 2);
      const x1 = p[j];
      const z1 = p[j + 1];
      const x2 = p[j + 2];
      const z2 = p[j + 3];
      const steps = Math.max(1, Math.ceil(Math.hypot(x2 - x1, z2 - z1) / (SEG_CELL / 2)));
      let last = -1;
      for (let t = 0; t <= steps; t++) {
        const x = x1 + ((x2 - x1) * t) / steps;
        const z = z1 + ((z2 - z1) * t) / steps;
        const key = cellKey(x, z, SEG_CELL);
        if (key === last) continue;
        last = key;
        if (free) freewayCells.add(key);
        const list = segGrid.get(key);
        if (!list) segGrid.set(key, [id]);
        else if (list[list.length - 1] !== id) list.push(id);
      }
    }
  }
}

/** One traffic car. Allocated once per pool slot and reused; no allocation while driving. */
class Vehicle {
  id = 0;
  arch: Arch = Arch.Sedan;
  // Current path segment: from vertex i0 toward i0 + dir on `road`.
  road = 0;
  i0 = 0;
  dir = 1;
  /** Distance from vertex i0 to where this segment starts (a junction inside a polyline run). */
  s0 = 0;
  ax = 0;
  az = 0;
  dx = 0;
  dz = 1;
  len = 0;
  s = 0;
  /** Lateral offset right of travel (m). */
  lat = 0;
  lane = 0;
  side = 1;
  /** Freeway car: stays on motorways, holds a lane index (0 = rightmost) and never stops. */
  free = false;
  laneIdx = 0;
  /** Freeway car that ran out of motorway (barricade or closed exit): removed at the road end. */
  leave = false;
  sway = 0;
  swayTarget = 0;
  parkShift = 0;
  speed = 0;
  /** Chosen through a junction, then taken at switchAt. */
  nRoad = 0;
  nI0 = 0;
  nDir = 1;
  /** Entry point of the planned segment, as a distance from vertex nI0. */
  nEntry = 0;
  nNode = -1;
  switchAt = 0;
  curveLimit = 99;
  /** Subaru at a four-way: seconds still owed at the line. */
  junctionWait = 0;
  /** Generic stopped timer (double park, stuck pod, bus stop). */
  wait = 0;
  hazards = false;
  braking = false;
  blocked = 0;
  nextHonk = 0;
  timer = 0;
  phantom = 0;
  phantomHold = 0;
  pace = 1;
  // Visual state.
  x = 0;
  z = 0;
  y = 0;
  px = 0;
  pz = 0;
  py = 0;
  yaw = 0;
  corrX = 0;
  corrZ = 0;
  pitch = 0;
  roll = 0;
  paintR = 1;
  paintG = 1;
  paintB = 1;
  phase = 0;
  brakeGlow = 0;
  lastMiss = -1e9;
  physSlot = -1;
  readonly miss = { id: 0, label: '' };
}

/**
 * Per-vertex aRig = (paint slot, light slot, dome centre z, spins). Per-instance iGlow =
 * (brake, headlight, hazard, phase). Vertex colors carry the fixed lens/glass/stripe colors; the
 * body parts (slot 0) multiply in instanceColor, so one draw covers every paint job and every
 * brake-light state.
 */
const RIG_GLSL = /* glsl */ `
uniform float uTime;
attribute vec4 aPart;
attribute vec4 iGlow;
varying vec4 vPart;
varying vec3 vGlow;
float trafficSpin() { return uTime * 2.2 + iGlow.w * 6.2831853; }
`;

const BEGIN_NORMAL_GLSL = /* glsl */ `
#include <beginnormal_vertex>
if (aPart.w > 0.5) {
  float a = trafficSpin();
  float c = cos(a);
  float s = sin(a);
  vec2 n = objectNormal.xz;
  objectNormal.x = n.x * c + n.y * s;
  objectNormal.z = -n.x * s + n.y * c;
}
`;

const BEGIN_VERTEX_GLSL = /* glsl */ `
#include <begin_vertex>
if (aPart.w > 0.5) {
  float a = trafficSpin();
  float c = cos(a);
  float s = sin(a);
  vec2 p = transformed.xz - vec2(0.0, aPart.z);
  transformed.x = p.x * c + p.y * s;
  transformed.z = -p.x * s + p.y * c + aPart.z;
}
`;

const COLOR_GLSL = /* glsl */ `
vColor = vec4(1.0);
vColor.rgb *= color;
if (aPart.x < 0.5) vColor.rgb *= instanceColor.rgb;
vPart = aPart;
vGlow = iGlow.xyz;
`;

const EMISSION_GLSL = /* glsl */ `
vec3 trafficEmis = vec3(0.0);
if (vPart.y > 1.5) {
  if (vPart.y < 2.5) trafficEmis = vec3(1.0, 0.03, 0.012) * vGlow.x * 2.6;
  else if (vPart.y < 3.5) trafficEmis = vec3(1.0, 0.87, 0.68) * vGlow.y * 2.2;
  else if (vPart.y < 4.5) trafficEmis = vec3(1.0, 0.47, 0.03) * vGlow.z * 3.0;
  else trafficEmis = vColor.rgb * 1.35;
}
gl_FragColor.rgb += trafficEmis;
`;

/** Light slots baked into the geometry. */
const enum Light {
  None = 0,
  Fixed = 1,
  Brake = 2,
  Head = 3,
  Hazard = 4,
  Sign = 5,
}

const GLASS = 0x1a222a;
const TYRE = 0x14171a;
const TRIM = 0x2a2e32;
const BRAKE_LENS = 0x4a0a08;
const HEAD_LENS = 0xdfe7de;
const HAZARD_LENS = 0x8a4a00;
const RIVAL_BLUE = 0x37c7f2;
const SMILE_BLUE = 0x74c6e8;
const SHUTTLE_TEAL = 0x2fb7a3;
const METRO_BLUE = 0x1a5aa8;
const METRO_TEAL = 0x18a3a3;
const GIG_AMBER = 0xffb23a;

/** Merges transformed boxes/cylinders into one geometry with color and aPart attributes. */
class RigBuilder {
  private readonly parts: THREE.BufferGeometry[] = [];
  private readonly m = new THREE.Matrix4();
  private readonly e = new THREE.Euler();
  private readonly c = new THREE.Color();

  box(
    w: number, h: number, d: number, x: number, y: number, z: number,
    hex: number, light: Light, rotX = 0, rotZ = 0, spinZ = -1,
  ) {
    const geo = new THREE.BoxGeometry(w, h, d);
    this.m.makeRotationFromEuler(this.e.set(rotX, 0, rotZ, 'XYZ'));
    this.m.setPosition(x, y, z);
    geo.applyMatrix4(this.m);
    this.add(geo, hex, light, spinZ);
  }

  cyl(
    rTop: number, rBottom: number, h: number, seg: number, x: number, y: number, z: number,
    hex: number, light: Light, spinZ = -1,
  ) {
    const geo = new THREE.CylinderGeometry(rTop, rBottom, h, seg);
    this.m.makeTranslation(x, y, z);
    geo.applyMatrix4(this.m);
    this.add(geo, hex, light, spinZ);
  }

  private add(geo: THREE.BufferGeometry, hex: number, light: Light, spinZ: number) {
    this.c.setHex(hex);
    const paint = light === Light.None;
    const count = geo.attributes.position.count;
    const col = new Float32Array(count * 3);
    const part = new Float32Array(count * 4);
    const r = paint ? 1 : this.c.r;
    const g = paint ? 1 : this.c.g;
    const b = paint ? 1 : this.c.b;
    for (let i = 0; i < count; i++) {
      col[i * 3] = r;
      col[i * 3 + 1] = g;
      col[i * 3 + 2] = b;
      part[i * 4] = paint ? 0 : 1;
      part[i * 4 + 1] = light;
      part[i * 4 + 2] = spinZ < 0 ? 0 : spinZ;
      part[i * 4 + 3] = spinZ < 0 ? 0 : 1;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setAttribute('aPart', new THREE.BufferAttribute(part, 4));
    this.parts.push(geo);
  }

  build(): THREE.BufferGeometry {
    const merged = mergeGeometries(this.parts, false);
    for (const p of this.parts) p.dispose();
    if (!merged) throw new Error('traffic geometry merge failed');
    return merged;
  }
}

function wheels(b: RigBuilder, x: number, y: number, zs: number[], w: number, d: number) {
  for (const z of zs) {
    b.box(w, d, d + 0.06, x, y, z, TYRE, Light.Fixed);
    b.box(w, d, d + 0.06, -x, y, z, TYRE, Light.Fixed);
  }
}

function sedanGeometry(): THREE.BufferGeometry {
  const b = new RigBuilder();
  wheels(b, 0.84, 0.31, [1.42, -1.42], 0.22, 0.62);
  b.box(1.78, 0.62, 4.5, 0, 0.62, 0.1, 0xffffff, Light.None);
  b.box(1.72, 0.16, 1.15, 0, 0.95, 1.55, 0xffffff, Light.None);
  b.box(1.72, 0.18, 0.9, 0, 0.94, -1.72, 0xffffff, Light.None);
  b.box(1.6, 0.5, 2.05, 0, 1.12, -0.25, 0xffffff, Light.None);
  b.box(1.63, 0.32, 2.0, 0, 1.2, -0.25, GLASS, Light.Fixed);
  b.box(1.54, 0.1, 1.9, 0, 1.43, -0.25, 0xffffff, Light.None);
  b.box(1.42, 0.1, 0.75, 0, 1.27, 0.84, GLASS, Light.Fixed, -0.6);
  b.box(1.38, 0.1, 0.6, 0, 1.29, -1.35, GLASS, Light.Fixed, 0.5);
  b.box(1.8, 0.16, 0.22, 0, 0.44, 2.28, TRIM, Light.Fixed);
  b.box(1.8, 0.16, 0.22, 0, 0.44, -2.28, TRIM, Light.Fixed);
  b.box(0.36, 0.12, 0.06, 0.6, 0.83, 2.29, HEAD_LENS, Light.Head);
  b.box(0.36, 0.12, 0.06, -0.6, 0.83, 2.29, HEAD_LENS, Light.Head);
  b.box(0.4, 0.14, 0.06, 0.62, 0.89, -2.29, BRAKE_LENS, Light.Brake);
  b.box(0.4, 0.14, 0.06, -0.62, 0.89, -2.29, BRAKE_LENS, Light.Brake);
  b.box(0.9, 0.12, 0.05, 0, 0.62, 2.29, GLASS, Light.Fixed);
  return b.build();
}

function deliveryGeometry(): THREE.BufferGeometry {
  const b = new RigBuilder();
  wheels(b, 0.9, 0.37, [1.64, -1.66], 0.26, 0.72);
  b.box(2.02, 1.95, 3.35, 0, 1.4, -0.88, 0xffffff, Light.None);
  b.box(1.98, 1.3, 2.15, 0, 1.03, 1.55, 0xffffff, Light.None);
  b.box(1.9, 0.46, 0.7, 0, 0.72, 2.58, 0xffffff, Light.None);
  b.box(1.86, 0.7, 0.1, 0, 1.6, 2.6, GLASS, Light.Fixed, 0.08);
  b.box(0.06, 0.48, 0.95, 1.0, 1.55, 1.6, GLASS, Light.Fixed);
  b.box(0.06, 0.48, 0.95, -1.0, 1.55, 1.6, GLASS, Light.Fixed);
  b.box(1.92, 1.68, 0.1, 0, 1.36, -2.62, 0xffffff, Light.None);
  b.box(1.2, 0.5, 0.06, 0, 1.9, -2.67, GLASS, Light.Fixed);
  // The smile swoosh: an arc of light-blue plates down each flank, ends high, middle low.
  for (let i = 0; i < 7; i++) {
    const t = i / 6;
    const z = 1.15 - t * 3.45;
    const y = 1.34 - Math.sin(Math.PI * t) * 0.2;
    const angle = Math.cos(Math.PI * t) * 0.22;
    for (const side of [1, -1]) {
      b.box(0.03, 0.11, 0.62, side * 1.02, y, z, SMILE_BLUE, Light.Fixed, angle);
    }
  }
  b.box(0.14, 0.62, 0.06, 0.92, 1.5, -2.68, BRAKE_LENS, Light.Brake);
  b.box(0.14, 0.62, 0.06, -0.92, 1.5, -2.68, BRAKE_LENS, Light.Brake);
  b.box(0.34, 0.2, 0.07, 0.72, 0.86, 2.9, HEAD_LENS, Light.Head);
  b.box(0.34, 0.2, 0.07, -0.72, 0.86, 2.9, HEAD_LENS, Light.Head);
  b.box(1.94, 0.2, 0.24, 0, 0.42, 2.85, TRIM, Light.Fixed);
  b.box(0.16, 0.16, 0.06, 0.94, 0.64, 2.89, HAZARD_LENS, Light.Hazard);
  b.box(0.16, 0.16, 0.06, -0.94, 0.64, 2.89, HAZARD_LENS, Light.Hazard);
  b.box(0.16, 0.16, 0.06, 0.94, 0.64, -2.66, HAZARD_LENS, Light.Hazard);
  b.box(0.16, 0.16, 0.06, -0.94, 0.64, -2.66, HAZARD_LENS, Light.Hazard);
  return b.build();
}

function wayfareGeometry(): THREE.BufferGeometry {
  const b = new RigBuilder();
  wheels(b, 0.86, 0.32, [1.48, -1.5], 0.22, 0.64);
  b.box(1.9, 0.58, 4.1, 0, 0.55, 0, 0xffffff, Light.None);
  b.box(1.8, 0.64, 3.6, 0, 1.1, -0.06, 0xffffff, Light.None);
  b.box(1.86, 0.38, 3.3, 0, 1.07, -0.06, GLASS, Light.Fixed);
  b.box(1.7, 0.12, 3.2, 0, 1.45, -0.08, 0xffffff, Light.None);
  b.box(1.78, 0.18, 0.35, 0, 0.72, 2.02, TRIM, Light.Fixed);
  b.box(1.78, 0.18, 0.35, 0, 0.72, -2.02, TRIM, Light.Fixed);
  b.box(1.5, 0.08, 0.06, 0, 0.94, 2.06, HEAD_LENS, Light.Head);
  b.box(1.6, 0.08, 0.06, 0, 0.97, -2.06, BRAKE_LENS, Light.Brake);
  b.box(0.14, 0.14, 0.06, 0.9, 0.6, 2.04, HAZARD_LENS, Light.Hazard);
  b.box(0.14, 0.14, 0.06, -0.9, 0.6, 2.04, HAZARD_LENS, Light.Hazard);
  b.box(0.14, 0.14, 0.06, 0.9, 0.6, -2.04, HAZARD_LENS, Light.Hazard);
  b.box(0.14, 0.14, 0.06, -0.9, 0.6, -2.04, HAZARD_LENS, Light.Hazard);
  // Rival pod's spinning lidar dome and its little blue ring.
  b.cyl(0.6, 0.62, 0.16, 12, 0, 1.53, 0.12, 0x0f1318, Light.Fixed, 0.12);
  b.cyl(0.42, 0.58, 0.44, 12, 0, 1.76, 0.12, 0x14181d, Light.Fixed, 0.12);
  b.cyl(0.43, 0.43, 0.05, 12, 0, 1.56, 0.12, RIVAL_BLUE, Light.Sign, 0.12);
  return b.build();
}

function subaruGeometry(): THREE.BufferGeometry {
  const b = new RigBuilder();
  wheels(b, 0.84, 0.32, [1.44, -1.47], 0.22, 0.62);
  b.box(1.8, 0.6, 4.55, 0, 0.6, 0, 0xffffff, Light.None);
  b.box(1.74, 0.14, 1.25, 0, 0.92, 1.5, 0xffffff, Light.None);
  b.box(1.72, 0.72, 2.65, 0, 1.11, -0.55, 0xffffff, Light.None);
  b.box(1.74, 0.34, 3.05, 0, 1.2, -0.55, GLASS, Light.Fixed);
  b.box(1.62, 0.1, 3.15, 0, 1.5, -0.55, 0xffffff, Light.None);
  b.box(0.07, 0.07, 2.95, 0.66, 1.57, -0.55, TRIM, Light.Fixed);
  b.box(0.07, 0.07, 2.95, -0.66, 1.57, -0.55, TRIM, Light.Fixed);
  b.box(1.3, 0.42, 0.06, 0, 1.24, -1.92, GLASS, Light.Fixed);
  b.box(1.82, 0.18, 0.24, 0, 0.44, 2.28, TRIM, Light.Fixed);
  b.box(1.82, 0.18, 0.24, 0, 0.44, -2.3, TRIM, Light.Fixed);
  b.box(0.32, 0.16, 0.07, 0.62, 0.86, 2.3, HEAD_LENS, Light.Head);
  b.box(0.32, 0.16, 0.07, -0.62, 0.86, 2.3, HEAD_LENS, Light.Head);
  b.box(0.3, 0.28, 0.07, 0.75, 1.02, -2.31, BRAKE_LENS, Light.Brake);
  b.box(0.3, 0.28, 0.07, -0.75, 1.02, -2.31, BRAKE_LENS, Light.Brake);
  return b.build();
}

function shuttleGeometry(): THREE.BufferGeometry {
  const b = new RigBuilder();
  wheels(b, 1.05, 0.4, [3.5, -0.8, -3.6], 0.3, 0.8);
  b.box(2.5, 1.3, 9.4, 0, 1.05, -0.4, 0xffffff, Light.None);
  b.box(2.46, 1.35, 9.0, 0, 2.35, -0.4, 0xffffff, Light.None);
  b.box(2.52, 0.9, 8.1, 0, 2.16, -0.5, GLASS, Light.Fixed);
  b.box(2.53, 0.09, 9.3, 0, 1.55, -0.4, SHUTTLE_TEAL, Light.Fixed);
  b.box(2.38, 0.18, 9.0, 0, 3.06, -0.4, 0xffffff, Light.None);
  b.box(2.2, 0.92, 0.12, 0, 2.25, 4.55, GLASS, Light.Fixed);
  b.box(2.4, 0.95, 0.5, 0, 1.2, 4.6, 0xffffff, Light.None);
  b.box(0.5, 0.18, 0.08, 0.8, 0.86, 4.88, HEAD_LENS, Light.Head);
  b.box(0.5, 0.18, 0.08, -0.8, 0.86, 4.88, HEAD_LENS, Light.Head);
  b.box(0.2, 0.5, 0.08, 1.0, 1.35, -5.14, BRAKE_LENS, Light.Brake);
  b.box(0.2, 0.5, 0.08, -1.0, 1.35, -5.14, BRAKE_LENS, Light.Brake);
  return b.build();
}

function busGeometry(): THREE.BufferGeometry {
  const b = new RigBuilder();
  wheels(b, 1.1, 0.42, [3.9, -1.2, -4.2], 0.32, 0.84);
  b.box(2.55, 2.0, 11.3, 0, 1.4, 0, 0xffffff, Light.None);
  b.box(2.58, 0.95, 9.6, 0, 2.2, -0.1, GLASS, Light.Fixed);
  b.box(2.57, 0.42, 11.2, 0, 1.05, 0, METRO_BLUE, Light.Fixed);
  b.box(2.58, 0.1, 11.2, 0, 0.8, 0, METRO_TEAL, Light.Fixed);
  b.box(2.42, 0.16, 11.0, 0, 2.92, 0, 0xffffff, Light.None);
  b.box(2.3, 1.1, 0.12, 0, 2.25, 5.55, GLASS, Light.Fixed);
  b.box(2.45, 1.0, 0.4, 0, 1.1, 5.62, 0xffffff, Light.None);
  b.box(0.5, 0.22, 0.08, 0.85, 0.82, 5.84, HEAD_LENS, Light.Head);
  b.box(0.5, 0.22, 0.08, -0.85, 0.82, 5.84, HEAD_LENS, Light.Head);
  b.box(0.22, 0.5, 0.08, 1.05, 1.3, -5.66, BRAKE_LENS, Light.Brake);
  b.box(0.22, 0.5, 0.08, -1.05, 1.3, -5.66, BRAKE_LENS, Light.Brake);
  return b.build();
}

function gigGeometry(): THREE.BufferGeometry {
  const b = new RigBuilder();
  wheels(b, 0.82, 0.29, [1.35, -1.36], 0.2, 0.58);
  b.box(1.74, 0.55, 4.2, 0, 0.57, 0, 0xffffff, Light.None);
  b.box(1.68, 0.12, 1.0, 0, 0.9, 1.48, 0xffffff, Light.None);
  b.box(1.68, 0.14, 0.7, 0, 0.9, -1.62, 0xffffff, Light.None);
  b.box(1.56, 0.52, 1.9, 0, 1.03, -0.15, 0xffffff, Light.None);
  b.box(1.58, 0.34, 1.85, 0, 1.1, -0.15, GLASS, Light.Fixed);
  b.box(1.5, 0.1, 1.7, 0, 1.34, -0.15, 0xffffff, Light.None);
  b.box(0.34, 0.14, 0.06, 0, 1.28, 0.74, GIG_AMBER, Light.Sign);
  b.box(1.76, 0.15, 0.2, 0, 0.4, 2.1, TRIM, Light.Fixed);
  b.box(1.76, 0.15, 0.2, 0, 0.4, -2.1, TRIM, Light.Fixed);
  b.box(0.32, 0.12, 0.06, 0.56, 0.78, 2.11, HEAD_LENS, Light.Head);
  b.box(0.32, 0.12, 0.06, -0.56, 0.78, 2.11, HEAD_LENS, Light.Head);
  b.box(0.34, 0.13, 0.06, 0.58, 0.84, -2.11, BRAKE_LENS, Light.Brake);
  b.box(0.34, 0.13, 0.06, -0.58, 0.84, -2.11, BRAKE_LENS, Light.Brake);
  return b.build();
}

function archetypeGeometry(arch: Arch): THREE.BufferGeometry {
  switch (arch) {
    case Arch.Delivery: return deliveryGeometry();
    case Arch.Wayfare: return wayfareGeometry();
    case Arch.Subaru: return subaruGeometry();
    case Arch.Shuttle: return shuttleGeometry();
    case Arch.Bus: return busGeometry();
    case Arch.Gig: return gigGeometry();
    default: return sedanGeometry();
  }
}

/**
 * Traffic: the city's other drivers in a ring around the taxi, drawn as seven instanced archetype
 * meshes (one draw each, shadows aside). Cars follow the real street graph in the right-hand lane,
 * obey a fixed signal cycle at OSM-tagged junctions, queue behind the taxi, and commit the small
 * sins of Seattle traffic. The nearest dozen within 60 m get kinematic Rapier bodies so the taxi
 * can crash into them for real; the rest are purely visual. The graph covers the loaded districts
 * only and is rebuilt as they come and go; cars spawn on loaded roads and leave with their road.
 */
export class Traffic {
  /** Cars the taxi just slipped past; refreshed every update, fed to the stunt tracker. */
  readonly nearMisses: { id: number; label: string }[] = [];
  /** Times a blocked car has honked since the last read (parent wires audio, then zero it). */
  honks = 0;

  /** Rebuilds the graph below when the loaded roads change (see NetworkRebuild). */
  private readonly rebuild: NetworkRebuild<TrafficNet>;
  // The graph in use (see TrafficNet): local road indices throughout, swapped whole by install().
  private roads: Road[] = [];
  private local = new Map<number, number>();
  private dead: Uint8Array = new Uint8Array(0);
  private rankLimit: Float32Array = new Float32Array(0);
  private endNode: Int32Array = new Int32Array(0);
  /** Per road end: a city car arriving there has no way on but to turn around. */
  private closedEnd: Uint8Array = new Uint8Array(0);
  private nodeLinks: Link[][] = [];
  private nodeSignal: Uint8Array = new Uint8Array(0);
  private nodeRefX: Float32Array = new Float32Array(0);
  private nodeRefZ: Float32Array = new Float32Array(0);
  private nodePhase: Float32Array = new Float32Array(0);
  /** Per road: distance along it (m) at each polyline point, for the stop rule. */
  private roadCum: Float32Array[] = [];

  private segRoad: number[] = [];
  private segIndex: number[] = [];
  private segGrid = new Map<number, number[]>();

  private readonly buckets: (Vehicle[] | undefined)[] = [];
  private readonly usedBuckets: number[] = [];

  /** Roads outside the city that are motorways: their own cars, lanes, speeds and deck heights. */
  private freeway: Uint8Array = new Uint8Array(0);
  /** Per road end: another freeway road leaves that node (used to skip dead-end ramps and stubs). */
  private escape: Uint8Array = new Uint8Array(0);
  /** Road surface height (m) at each polyline vertex of a deck, probed off fixed colliders; null until sampled. */
  private deckY: (Float32Array | null)[] = [];
  /** The same profiles by road id: a rebuild keeps them for as long as the road stays loaded. */
  private readonly deckById = new Map<number, Float32Array>();
  /** A road left while cars may be on it: drop those before the next step. */
  private reap = false;
  private freewayCells = new Set<number>();
  private readonly deckRay = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
  private readonly fixedOnly = (collider: RAPIER.Collider) => collider.parent()?.isFixed() === true;
  private deckBudget = 0;
  private freewayNear = false;

  private readonly pools: Vehicle[][];
  private readonly live = new Int32Array(ARCH_COUNT);
  /** Freeway cars alive per archetype, and the share of each target that may ride the freeways. */
  private readonly liveFree = new Int32Array(ARCH_COUNT);
  private readonly freeCap = new Int32Array(ARCH_COUNT);
  private readonly target = new Int32Array(ARCH_COUNT);
  private night = 0;
  private nextId = 1;
  private hasCar = false;
  private readonly lastCar = new THREE.Vector3();

  private readonly meshes: THREE.InstancedMesh[] = [];
  private readonly glowAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly timeUniform = { value: 0 };
  private readonly dummy = new THREE.Object3D();
  private readonly bodyEuler = new THREE.Euler();
  private readonly bodyRotation = new THREE.Quaternion();

  private readonly bodies: RAPIER.RigidBody[] = [];
  private readonly colliders: RAPIER.Collider[] = [];
  private readonly cuboids: RAPIER.Cuboid[] = [];
  private readonly slotOwner: (Vehicle | null)[] = new Array(PHYS_CARS).fill(null);
  private readonly slotArch = new Int32Array(PHYS_CARS).fill(-1);
  private readonly nearest: (Vehicle | null)[] = new Array(PHYS_CARS).fill(null);
  private readonly nearestD = new Float64Array(PHYS_CARS);
  private readonly bodyPos = { x: 0, y: -1000, z: 0 };
  private readonly paint = new THREE.Color();

  constructor(
    scene: THREE.Scene,
    private readonly physics: RAPIER.World,
    private readonly districts: Districts,
    private readonly terrain: HeightSampler,
    gradient: THREE.Texture,
  ) {
    this.pools = CAPACITY.map((cap) => Array.from({ length: cap }, () => new Vehicle()));
    // The graph over what is loaded now; later changes rebuild it a slice per frame in update().
    this.rebuild = new NetworkRebuild(
      districts,
      REBUILD_SLICE_MS,
      (roads, late) => this.buildNet(roads, late),
      (net, left) => this.install(net, left),
      (removed) => this.forget(removed),
    );
    this.rebuild.buildNow();

    const material = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient });
    material.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = this.timeUniform;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${RIG_GLSL}`)
        .replace('#include <beginnormal_vertex>', BEGIN_NORMAL_GLSL)
        .replace('#include <begin_vertex>', BEGIN_VERTEX_GLSL)
        .replace('#include <color_vertex>', COLOR_GLSL);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec4 vPart;\nvarying vec3 vGlow;')
        .replace('#include <opaque_fragment>', `#include <opaque_fragment>\n${EMISSION_GLSL}`);
    };
    material.customProgramCacheKey = () => 'traffic-rig';

    for (let a = 0; a < ARCH_COUNT; a++) {
      const geo = archetypeGeometry(a as Arch);
      const glow = new THREE.InstancedBufferAttribute(new Float32Array(CAPACITY[a] * 4), 4);
      glow.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('iGlow', glow);
      const mesh = new THREE.InstancedMesh(geo, material, CAPACITY[a]);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(CAPACITY[a] * 3), 3);
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      mesh.customDepthMaterial = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.count = 0;
      mesh.visible = false;
      mesh.name = `traffic-${SPECS[a].label.replace(' ', '-')}`;
      scene.add(mesh);
      this.meshes.push(mesh);
      this.glowAttrs.push(glow);
    }

    for (let s = 0; s < PHYS_CARS; s++) {
      const body = physics.createRigidBody(
        RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, -1000, 0),
      );
      const collider = physics.createCollider(
        RAPIER.ColliderDesc.cuboid(0.9, 0.8, 2.3).setFriction(0.4).setRestitution(0.05),
        body,
      );
      body.setEnabled(false);
      this.bodies.push(body);
      this.colliders.push(collider);
    }
    for (let a = 0; a < ARCH_COUNT; a++) {
      this.cuboids.push(new RAPIER.Cuboid(SPECS[a].halfW, SPECS[a].height / 2, SPECS[a].halfL));
    }

    // Weekday-afternoon default; the parent overrides per shift.
    this.setMix({ sedan: 40, delivery: 10, wayfare: 6, subaru: 8, shuttle: 3, bus: 3, gig: 8, night: 0 });
  }

  /** Cars currently kept alive around the taxi. */
  get count(): number {
    return this.live[0] + this.live[1] + this.live[2] + this.live[3] + this.live[4] + this.live[5] + this.live[6];
  }

  setMix(mix: TrafficMix) {
    const counts = [mix.sedan, mix.delivery, mix.wayfare, mix.subaru, mix.shuttle, mix.bus, mix.gig];
    for (let a = 0; a < ARCH_COUNT; a++) {
      this.target[a] = Math.max(0, Math.min(CAPACITY[a], Math.round(counts[a] || 0)));
      this.freeCap[a] = Math.max(0, Math.min(CAPACITY[a], Math.round(this.target[a] * FREEWAY_SHARE[a])));
    }
    this.setNight(mix.night);
  }

  /** 0 = day, 1 = night: headlights and lens glow. */
  setNight(n: number) {
    this.night = THREE.MathUtils.clamp(n, 0, 1);
  }

  /** Read and clear the honk counter (audio wants an edge per honk batch, not a total). */
  takeHonks(): number {
    const n = this.honks;
    this.honks = 0;
    return n;
  }

  // ---------------------------------------------------------------- street graph

  /** The graph over `roads` (ascending id), built in slices: yields whenever `late()` says so. */
  private *buildNet(roads: Road[], late: () => boolean): Generator<void, TrafficNet, void> {
    const n = roads.length;
    const net: TrafficNet = {
      roads,
      local: new Map(),
      dead: new Uint8Array(n),
      eligible: new Uint8Array(n),
      rankLimit: new Float32Array(n),
      freeway: new Uint8Array(n),
      escape: new Uint8Array(n * 2),
      endNode: new Int32Array(n * 2).fill(-1),
      closedEnd: new Uint8Array(n * 2),
      roadCum: new Array<Float32Array>(n),
      deckY: new Array<Float32Array | null>(n).fill(null),
      nodeLinks: [],
      nodeSignal: new Uint8Array(0),
      nodeRefX: new Float32Array(0),
      nodeRefZ: new Float32Array(0),
      nodePhase: new Float32Array(0),
      segRoad: [],
      segIndex: [],
      segGrid: new Map(),
      freewayCells: new Set(),
    };
    // The region starts where the core terrain grid stops; any motorway point outside it marks
    // the region's motorways (the city's I-5 stays a city road with its city traffic).
    const { x0, z0, cols, rows, cell } = this.terrain.grid;
    const x1 = x0 + cols * cell;
    const z1 = z0 + rows * cell;
    const outside = (road: Road) => {
      for (let i = 0; i < road.p.length; i += 2) {
        const x = road.p[i];
        const z = road.p[i + 1];
        if (x < x0 + 4 || x > x1 - 4 || z < z0 + 4 || z > z1 - 4) return true;
      }
      return false;
    };
    for (let r = 0; r < n; r++) {
      if (late()) yield;
      const road = roads[r];
      net.local.set(road.id, r);
      if (road.k >= 2 && road.p.length >= 4) {
        net.eligible[r] = 1;
        net.rankLimit[r] = RANK_SPEED[road.k];
      }
      if ((road.h === 'motorway' || road.h === 'motorway_link') && road.p.length >= 4 && outside(road)) {
        net.freeway[r] = 1;
        net.eligible[r] = 1;
        net.rankLimit[r] = road.h === 'motorway' ? FREEWAY_SPEED : FREEWAY_RAMP_SPEED;
      }
      const cum = new Float32Array(road.p.length / 2);
      for (let i = 1; i < cum.length; i++) {
        cum[i] = cum[i - 1] + Math.hypot(road.p[i * 2] - road.p[i * 2 - 2], road.p[i * 2 + 1] - road.p[i * 2 - 1]);
      }
      net.roadCum[r] = cum;
    }
    yield* buildGraph(net, this.districts.signals(), late);
    yield* buildSegmentGrid(net, late);
    return net;
  }

  /**
   * Swap in a rebuilt graph. Cars keep their place by road id, and a junction they planned for is
   * the same road end in the new graph; a car whose road has left is dropped, and one whose next
   * road has left plans again.
   */
  private install(net: TrafficNet, left: ReadonlySet<number>) {
    for (const id of left) {
      const r = net.local.get(id);
      if (r !== undefined) net.dead[r] = 1;
    }
    // Deck profiles probed while the graph was being built.
    for (const [id, ys] of this.deckById) {
      const r = net.local.get(id);
      if (r !== undefined) net.deckY[r] = ys;
    }
    for (let i = 0; i < this.usedBuckets.length; i++) this.buckets[this.usedBuckets[i]]!.length = 0;
    this.usedBuckets.length = 0;
    if (this.buckets.length > net.roads.length) this.buckets.length = net.roads.length;
    const old = this.roads;
    this.roads = net.roads;
    this.local = net.local;
    this.dead = net.dead;
    this.rankLimit = net.rankLimit;
    this.freeway = net.freeway;
    this.escape = net.escape;
    this.endNode = net.endNode;
    this.closedEnd = net.closedEnd;
    this.roadCum = net.roadCum;
    this.deckY = net.deckY;
    this.nodeLinks = net.nodeLinks;
    this.nodeSignal = net.nodeSignal;
    this.nodeRefX = net.nodeRefX;
    this.nodeRefZ = net.nodeRefZ;
    this.nodePhase = net.nodePhase;
    this.segRoad = net.segRoad;
    this.segIndex = net.segIndex;
    this.segGrid = net.segGrid;
    this.freewayCells = net.freewayCells;
    this.reap = false;
    for (let a = 0; a < ARCH_COUNT; a++) {
      const pool = this.pools[a];
      for (let i = this.live[a] - 1; i >= 0; i--) {
        const v = pool[i];
        const road = net.local.get(old[v.road].id);
        if (road === undefined || net.dead[road]) {
          this.despawn(a, i);
          continue;
        }
        const next = net.local.get(old[v.nRoad].id);
        v.road = road;
        if (v.nNode >= 0) v.nNode = net.endNode[road * 2 + (v.dir > 0 ? 1 : 0)];
        if (next === undefined || net.dead[next]) {
          v.leave = false;
          this.planNext(v);
        } else v.nRoad = next;
      }
    }
  }

  /** Roads that left: their decks go, and nothing enters them until the rebuild drops them. */
  private forget(removed: Road[]) {
    for (const road of removed) {
      this.deckById.delete(road.id);
      const r = this.local.get(road.id);
      if (r === undefined) continue;
      this.dead[r] = 1;
      this.reap = true;
    }
  }

  /** Drop the cars on, or about to turn onto, a road that has left. */
  private reapDead() {
    this.reap = false;
    for (let a = 0; a < ARCH_COUNT; a++) {
      const pool = this.pools[a];
      for (let i = this.live[a] - 1; i >= 0; i--) {
        if (this.dead[pool[i].road] || this.dead[pool[i].nRoad]) this.despawn(a, i);
      }
    }
  }

  /** Lane centre, right of travel for a two-way road; one-way roads pick either lane. */
  private laneOf(a: Vehicle) {
    if (a.free) return this.freewayLat(a.road, a.laneIdx);
    const w = this.roads[a.road].w;
    return a.side * Math.min(Math.max(w * 0.22, 1.25), 6);
  }

  /** Freeway lanes across the full OSM width: 3.6 m each, shoulders left over. */
  private lanesOf(road: number) {
    return Math.min(FREEWAY_MAX_LANES, Math.max(1, Math.floor(this.roads[road].w / FREEWAY_LANE)));
  }

  /** Lanes for the direction of travel; a two-way freeway halves its width between directions. */
  private lanesFor(road: number) {
    const lanes = this.lanesOf(road);
    return this.roads[road].o === 1 ? lanes : Math.max(1, Math.floor(lanes / 2));
  }

  /** Lane centre right of travel: lane 0 is the right lane, whichever way the road runs. */
  private freewayLat(road: number, lane: number) {
    const lanes = this.lanesOf(road);
    const k = Math.min(lane, this.lanesFor(road) - 1);
    if (this.roads[road].o === 1) return ((lanes - 1) / 2 - k) * FREEWAY_LANE;
    return (k + 0.5) * (this.roads[road].w / 2 / this.lanesFor(road));
  }

  /** Freeway lane at spawn: buses, coaches and vans keep right; cars spread with a right bias. */
  private pickLane(arch: Arch, road: number) {
    const lanes = this.lanesFor(road);
    if (lanes <= 1 || arch === Arch.Bus || arch === Arch.Shuttle || arch === Arch.Delivery) return 0;
    return Math.min(lanes - 1, Math.floor(Math.pow(Math.random(), 1.7) * lanes));
  }

  /** True when a freeway segment runs within a couple of 40 m cells of the point. */
  private nearFreeway(x: number, z: number) {
    const cx = Math.floor(x / SEG_CELL);
    const cz = Math.floor(z / SEG_CELL);
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        if (this.freewayCells.has((cx + dx + 4096) * 8192 + cz + dz + 4096)) return true;
      }
    }
    return false;
  }

  private probeDeck(x: number, z: number, from: number, dist: number) {
    this.deckRay.origin.x = x;
    this.deckRay.origin.y = from;
    this.deckRay.origin.z = z;
    const hit = this.physics.castRay(
      this.deckRay, dist, true, undefined, undefined, undefined, undefined, this.fixedOnly,
    );
    return hit ? from - hit.timeOfImpact : NaN;
  }

  /**
   * Deck heights for a road whose surface is not the terrain grid (a freeway deck, or a city
   * street OSM marks as a bridge), one vertical probe per vertex against fixed colliders.
   * A probe from above is exact except where something is stacked over the road (another deck, a
   * lid, a building), so the profile is walked from both ends and the pass without a cliff that
   * still matches the most probes wins. Cached: sampling costs one raycast per vertex, once.
   */
  private deckOf(road: number): Float32Array | null {
    const cached = this.deckY[road];
    if (cached) return cached;
    if (this.deckBudget <= 0) return null;
    this.deckBudget--;
    const p = this.roads[road].p;
    const n = p.length >> 1;
    const sky = new Float32Array(n);
    let hits = 0;
    for (let i = 0; i < n; i++) {
      const h = this.probeDeck(p[i * 2], p[i * 2 + 1], DECK_SKY_Y, DECK_SKY_DIST);
      if (isFinite(h)) {
        sky[i] = h;
        hits++;
      } else {
        sky[i] = i > 0 ? sky[i - 1] : NaN;
      }
    }
    if (hits * 2 < n) {
      // Region colliders are built after the first frame, so an early probe mostly misses; a
      // profile stitched from the one or two hits would be cached wrong forever.
      this.deckBudget = 0;
      return null;
    }
    for (let i = 0; i < n; i++) if (!isFinite(sky[i])) sky[i] = i > 0 ? sky[i - 1] : 0;
    // A road ends on the same deck as the road it joins; a cached neighbour is the best seed.
    const joinY = (e: number) => {
      const node = this.endNode[road * 2 + e];
      if (node < 0) return NaN;
      for (const l of this.nodeLinks[node]) {
        if (l.road === road) continue;
        const other = this.deckY[l.road];
        if (other) return other[l.i0];
      }
      return NaN;
    };
    const startJoin = joinY(0);
    const endJoin = joinY(1);
    const forward = new Float32Array(n);
    const backward = new Float32Array(n);
    forward[0] = isFinite(startJoin) ? startJoin : sky[0];
    for (let i = 1; i < n; i++) forward[i] = sky[i] > forward[i - 1] + DECK_STEP ? forward[i - 1] : sky[i];
    backward[n - 1] = isFinite(endJoin) ? endJoin : sky[n - 1];
    for (let i = n - 2; i >= 0; i--) backward[i] = sky[i] > backward[i + 1] + DECK_STEP ? backward[i + 1] : sky[i];
    let fJump = 0;
    let bJump = 0;
    let fMatch = 0;
    let bMatch = 0;
    for (let i = 0; i < n; i++) {
      if (Math.abs(sky[i] - forward[i]) <= DECK_STEP) fMatch++;
      if (Math.abs(sky[i] - backward[i]) <= DECK_STEP) bMatch++;
      if (i > 0) {
        fJump = Math.max(fJump, Math.abs(forward[i] - forward[i - 1]));
        bJump = Math.max(bJump, Math.abs(backward[i] - backward[i - 1]));
      }
    }
    const fBad = fJump > DECK_STEP * 2;
    const bBad = bJump > DECK_STEP * 2;
    const pick = fBad !== bBad ? (fBad ? backward : forward) : bMatch > fMatch ? backward : forward;
    if (isFinite(startJoin)) pick[0] = startJoin;
    else if (n > 1 && Math.abs(pick[0] - pick[1]) > DECK_STEP) pick[0] = pick[1];
    if (isFinite(endJoin)) pick[n - 1] = endJoin;
    else if (n > 1 && Math.abs(pick[n - 1] - pick[n - 2]) > DECK_STEP) pick[n - 1] = pick[n - 2];
    this.deckY[road] = pick;
    this.deckById.set(this.roads[road].id, pick);
    return pick;
  }

  /**
   * Deck profile for a city street OSM marks as a bridge. A probe taken before the terrain and
   * deck tiles under the bridge have streamed in reads the ground the bridge flies over, so the
   * profile is only kept when some span really stands above that ground; otherwise the road
   * stays on the terrain and the probe is retried later.
   */
  private cityDeckOf(road: number): Float32Array | null {
    const cached = this.deckY[road];
    if (cached) return cached;
    const ys = this.deckOf(road);
    if (!ys) return null;
    const p = this.roads[road].p;
    let lift = 0;
    // A deck's landings sit on the ground, so the lift shows between them, not at the ends.
    for (let i = 0; i + 1 < ys.length; i++) {
      const mx = (p[i * 2] + p[i * 2 + 2]) * 0.5;
      const mz = (p[i * 2 + 1] + p[i * 2 + 3]) * 0.5;
      lift = Math.max(lift, (ys[i] + ys[i + 1]) * 0.5 - this.terrain.heightAt(mx, mz));
    }
    if (lift < DECK_LIFT) {
      this.deckY[road] = null;
      this.deckById.delete(this.roads[road].id);
      return null;
    }
    return ys;
  }

  private releaseBody(a: Vehicle) {
    const slot = a.physSlot;
    if (slot < 0) return;
    this.bodies[slot].setEnabled(false);
    this.slotOwner[slot] = null;
    a.physSlot = -1;
  }

  // ---------------------------------------------------------------- update

  update(dt: number, car: TrafficCarState, time: number) {
    dt = Math.min(dt, 0.1);
    this.rebuild.step();
    if (this.reap) this.reapDead();
    this.nearMisses.length = 0;
    this.timeUniform.value = time;
    this.deckBudget = DECK_PROBES_PER_FRAME;
    const cp = car.position;
    this.freewayNear = this.nearFreeway(cp.x, cp.z);
    const fresh = !this.hasCar || Math.hypot(cp.x - this.lastCar.x, cp.z - this.lastCar.z) > TELEPORT_DISTANCE;
    this.hasCar = true;
    this.lastCar.copy(cp);
    if (fresh) {
      for (let a = 0; a < ARCH_COUNT; a++) {
        while (this.live[a] > 0) this.despawn(a, this.live[a] - 1);
      }
    }
    let budget = fresh ? INITIAL_PER_FRAME : SPAWN_PER_FRAME;
    for (let a = 0; a < ARCH_COUNT; a++) {
      const pool = this.pools[a];
      for (let i = this.live[a] - 1; i >= 0; i--) {
        const v = pool[i];
        const reach = v.free ? FREEWAY_DESPAWN_RADIUS : DESPAWN_RADIUS;
        // A non-finite pose would compare false forever and leak a pool slot for the whole run.
        if (!Number.isFinite(v.x) || !Number.isFinite(v.z) ||
          (v.x - cp.x) ** 2 + (v.z - cp.z) ** 2 > reach * reach) {
          this.despawn(a, i);
        }
      }
      while (this.live[a] > this.target[a]) this.despawn(a, this.farthest(a, cp));
      const minR = fresh ? INITIAL_MIN_RADIUS : SPAWN_MIN_RADIUS;
      while (budget > 0 && this.live[a] < this.target[a]) {
        if (this.freewayNear && this.liveFree[a] < this.freeCap[a] &&
          this.spawn(a as Arch, car, minR, true, fresh)) {
          budget--;
          continue;
        }
        if (!this.spawn(a as Arch, car, minR, false, fresh)) break;
        budget--;
      }
    }

    for (let i = 0; i < this.usedBuckets.length; i++) this.buckets[this.usedBuckets[i]]!.length = 0;
    this.usedBuckets.length = 0;
    for (let a = 0; a < ARCH_COUNT; a++) {
      const pool = this.pools[a];
      for (let i = 0; i < this.live[a]; i++) {
        const v = pool[i];
        let b = this.buckets[v.road];
        if (!b) {
          b = [];
          this.buckets[v.road] = b;
        }
        if (b.length === 0) this.usedBuckets.push(v.road);
        b.push(v);
      }
    }

    const carSpeed = Math.hypot(car.velocity.x, car.velocity.z);
    for (let a = 0; a < ARCH_COUNT; a++) {
      const pool = this.pools[a];
      const mesh = this.meshes[a];
      for (let i = 0; i < this.live[a]; i++) {
        const v = pool[i];
        this.step(v, dt, car, time);
        // A freeway car out of motorway has reached a barricade at a closed end: drop it there
        // instead of turning it around into oncoming traffic.
        if (v.leave && v.s >= v.switchAt) {
          this.despawn(a, i);
          i--;
          continue;
        }
        this.pose(v, dt);
        this.write(v, a, i, time);
        if (carSpeed > NEAR_MISS_SPEED) this.checkMiss(v, car, time);
      }
      mesh.count = this.live[a];
      mesh.visible = this.live[a] > 0;
      mesh.instanceMatrix.needsUpdate = true;
      mesh.instanceColor!.needsUpdate = true;
      this.glowAttrs[a].needsUpdate = true;
    }
    this.updateBodies(cp);
  }

  // ---------------------------------------------------------------- pool

  private despawn(arch: number, i: number) {
    const pool = this.pools[arch];
    const last = --this.live[arch];
    const v = pool[i];
    this.releaseBody(v);
    if (v.free) this.liveFree[arch]--;
    pool[i] = pool[last];
    pool[last] = v;
  }

  private farthest(arch: number, cp: THREE.Vector3) {
    let best = 0;
    let far = -1;
    const pool = this.pools[arch];
    for (let i = 0; i < this.live[arch]; i++) {
      const v = pool[i];
      const d = (v.x - cp.x) ** 2 + (v.z - cp.z) ** 2;
      if (d > far) {
        far = d;
        best = i;
      }
    }
    return best;
  }

  /**
   * Start a car on `road`, travelling `dir` from vertex i0. `s0` moves the start along the
   * segment: a junction inside a polyline run enters the road partway between two vertices.
   */
  private setSegment(a: Vehicle, road: number, i0: number, dir: number, s0 = 0) {
    const p = this.roads[road].p;
    a.road = road;
    a.i0 = i0;
    a.dir = dir;
    a.s0 = s0;
    const ex = p[(i0 + dir) * 2] - p[i0 * 2];
    const ez = p[(i0 + dir) * 2 + 1] - p[i0 * 2 + 1];
    const full = Math.max(Math.hypot(ex, ez), 1e-3);
    a.dx = ex / full;
    a.dz = ez / full;
    a.ax = p[i0 * 2] + a.dx * s0;
    a.az = p[i0 * 2 + 1] + a.dz * s0;
    a.len = Math.max(full - s0, 1e-3);
  }

  private overlaps(x: number, z: number, radius: number) {
    const r2 = radius * radius;
    for (let a = 0; a < ARCH_COUNT; a++) {
      const pool = this.pools[a];
      for (let i = 0; i < this.live[a]; i++) {
        const v = pool[i];
        if ((v.x - x) ** 2 + (v.z - z) ** 2 < r2) return true;
      }
    }
    return false;
  }

  private step(a: Vehicle, dt: number, car: TrafficCarState, time: number) {
    const spec = SPECS[a.arch];
    if (a.wait > 0) a.wait = Math.max(0, a.wait - dt);
    this.behave(a, dt);
    let target = this.speedLimit(a);
    const toSwitch = a.switchAt - a.s;
    // At freeway speed the curve limit must arrive while there is still road to brake on.
    const look = a.free ? 18 + a.speed * 1.4 : 18;
    if (toSwitch < look) target = Math.min(target, a.curveLimit);
    const toStop = toSwitch - STOP_MARGIN - spec.halfL;
    if (!a.free && a.junctionWait > 0 && toStop < 1.5) {
      target = Math.min(target, this.stopSpeed(toStop));
      if (toStop < 0.8 && a.speed < 0.6) {
        a.wait = a.junctionWait;
        a.junctionWait = 0;
      }
    }
    if (!a.free && a.phantomHold > 0) target = 0;
    if (!a.free && a.nNode >= 0 && this.nodeSignal[a.nNode] !== 0 && toStop < SIGNAL_LOOKAHEAD && toStop > -1) {
      const node = a.nNode;
      const phase = (time + this.nodePhase[node]) % LIGHT_CYCLE;
      const along = Math.abs(a.dx * this.nodeRefX[node] + a.dz * this.nodeRefZ[node]) > SIGNAL_SEARCH;
      const green = along
        ? phase < GREEN_TIME
        : phase >= GREEN_TIME + YELLOW_TIME && phase < LIGHT_CYCLE - YELLOW_TIME;
      if (!green && !(toStop < 1 && a.speed > 3)) target = Math.min(target, this.stopSpeed(toStop));
    }
    const bucket = this.buckets[a.road];
    if (bucket) {
      const reach = a.free ? 80 : 34;
      for (const o of bucket) {
        if (o === a || o.dir !== a.dir) continue;
        const dx = o.px - a.px;
        const dz = o.pz - a.pz;
        const ahead = dx * a.dx + dz * a.dz;
        if (ahead <= 0.2 || ahead > reach) continue;
        if (Math.abs(o.lat - a.lat) > spec.halfW + SPECS[o.arch].halfW + 0.45) continue;
        const gap = ahead - spec.halfL - SPECS[o.arch].halfL;
        if (a.free) {
          // Time headway instead of the city's bumper gap: 60 mph needs ~50 m of notice.
          const headway = 6 + a.speed * 0.9;
          target = Math.min(target, o.speed + (gap - headway) * 0.7);
        } else {
          target = Math.min(target, gap < 1.2 ? 0 : Math.max(0, o.speed + (gap - FOLLOW_GAP - 0.6) * 1.5));
        }
      }
    }
    target = Math.min(target, this.taxiLimit(a, car, dt, time));
    // Ease off before a freeway merge if the lane being entered is occupied; a ramp is one-way
    // and stopping at 60 mph is not an option.
    if (a.free && a.nRoad !== a.road && toSwitch < MERGE_LOOKAHEAD && this.mergeBlocked(a)) {
      target = Math.min(target, MERGE_SPEED);
    }
    if (!a.free && a.nNode >= 0 && toSwitch < 3 && this.entryBlocked(a, car)) {
      target = Math.min(target, this.stopSpeed(toSwitch));
    }
    if (a.wait > 0) target = 0;
    const rate = target < a.speed ? spec.brake : spec.accel;
    a.speed += Math.min(Math.max(target - a.speed, -rate * dt), rate * dt);
    if (a.speed < 0.03 && target < 0.03) a.speed = 0;
    a.braking = target < a.speed - 0.2 || (a.speed < 0.3 && target < 0.1);
    a.brakeGlow = a.braking ? 1 : a.hazards ? 0.3 : 0;
    a.s += a.speed * dt;
    let guard = 0;
    while (a.s >= a.switchAt && guard++ < 3) {
      if (a.leave) {
        a.s = a.switchAt;
        break;
      }
      this.transition(a);
    }
    if (a.s > a.switchAt) a.s = a.switchAt;
    const ds = a.swayTarget - a.sway;
    const ss = 1.6 * dt;
    a.sway = Math.abs(ds) <= ss ? a.swayTarget : a.sway + Math.sign(ds) * ss;
    const dl = a.lane + a.sway + a.parkShift - a.lat;
    const ls = 1.9 * dt;
    a.lat = Math.abs(dl) <= ls ? a.lat + dl : a.lat + Math.sign(dl) * ls;
  }

  private transition(a: Vehicle) {
    const carry = a.s - a.switchAt;
    const oldX = a.ax + a.dx * a.switchAt - a.dz * a.lat + a.corrX;
    const oldZ = a.az + a.dz * a.switchAt + a.dx * a.lat + a.corrZ;
    this.setSegment(a, a.nRoad, a.nI0, a.nDir, a.nEntry);
    if (a.free) {
      // Keep the lane counted from the right, so a ramp's right lane merges into the right lane.
      a.laneIdx = Math.min(a.laneIdx, this.lanesFor(a.nRoad) - 1);
    } else if (this.roads[a.nRoad].o !== 1) {
      a.side = 1;
    }
    a.lane = this.laneOf(a);
    a.lat = a.lane;
    a.sway = a.swayTarget = 0;
    a.s = carry;
    a.corrX += oldX - (a.ax + a.dx * a.s - a.dz * a.lat);
    a.corrZ += oldZ - (a.az + a.dz * a.s + a.dx * a.lat);
    const c = Math.hypot(a.corrX, a.corrZ);
    if (c > 8) {
      a.corrX *= 8 / c;
      a.corrZ *= 8 / c;
    }
    this.planNext(a);
  }

  /** A car already moving away on the road we mean to enter, or the taxi in the junction: wait. */
  private entryBlocked(a: Vehicle, car: TrafficCarState) {
    const p = this.roads[a.nRoad].p;
    const j = a.nI0 + a.nDir;
    const b = j * 2;
    if (b < 0 || b + 1 >= p.length) return false;
    const ex = p[b] - p[a.nI0 * 2];
    const ez = p[b + 1] - p[a.nI0 * 2 + 1];
    const len = Math.hypot(ex, ez) || 1;
    const nx = ex / len;
    const nz = ez / len;
    const x = p[a.nI0 * 2] + nx * a.nEntry;
    const z = p[a.nI0 * 2 + 1] + nz * a.nEntry;
    for (let k = 0; k < ARCH_COUNT; k++) {
      const pool = this.pools[k];
      for (let i = 0; i < this.live[k]; i++) {
        const v = pool[i];
        if (v === a || v.road !== a.nRoad) continue;
        const dx = v.px - x;
        const dz = v.pz - z;
        const along = dx * nx + dz * nz;
        if (along >= -1 && along < 14 && (dx * dx + dz * dz) < 100) return true;
      }
    }
    const dx = car.position.x - x;
    const dz = car.position.z - z;
    const along = dx * nx + dz * nz;
    return along >= -1 && along < 12 && dx * dx + dz * dz < 100;
  }

  /**
   * Is the freeway lane a merging car is about to enter occupied just ahead of the entry vertex?
   * Checked only in the last MERGE_LOOKAHEAD metres, so it is one bucket scan at a gore point.
   */
  private mergeBlocked(a: Vehicle) {
    const bucket = this.buckets[a.nRoad];
    if (!bucket) return false;
    const p = this.roads[a.nRoad].p;
    const j = a.nI0;
    const b = (j + a.nDir) * 2;
    const ex = p[b] - p[j * 2];
    const ez = p[b + 1] - p[j * 2 + 1];
    const len = Math.hypot(ex, ez) || 1;
    const nx = ex / len;
    const nz = ez / len;
    const x = p[j * 2] + nx * a.nEntry;
    const z = p[j * 2 + 1] + nz * a.nEntry;
    for (const o of bucket) {
      const dx = o.px - x;
      const dz = o.pz - z;
      const along = dx * nx + dz * nz;
      if (along < -4 || along > MERGE_LOOKAHEAD) continue;
      if (Math.abs(dx * -nz + dz * nx) < 5) return true;
    }
    return false;
  }

  /** Archetype comedy: double parking, phantom braking, random stuck pods and bus stops. */
  private behave(a: Vehicle, dt: number) {
    // Freeway traffic has no comedy stops: no double parking, no phantom braking, no pods.
    if (a.free) {
      a.hazards = false;
      a.parkShift = 0;
      return;
    }
    if (a.wait > 0) {
      if (a.arch === Arch.Delivery || a.arch === Arch.Wayfare) a.hazards = true;
      return;
    }
    if (a.arch === Arch.Delivery) {
      a.hazards = false;
      a.parkShift = 0;
      a.timer -= dt;
      if (a.timer <= 0 && this.canStop(a)) {
        a.wait = 20 + Math.random() * 40;
        a.timer = 15 + Math.random() * 30;
        a.hazards = true;
        a.parkShift = 0.5;
      }
    } else if (a.arch === Arch.Wayfare) {
      a.hazards = false;
      a.phantom = Math.max(0, a.phantom - dt);
      a.phantomHold = Math.max(0, a.phantomHold - dt);
      if (a.phantom <= 0) {
        a.phantom = 22 + Math.random() * 12;
        a.phantomHold = 1.4 + Math.random();
      }
      a.timer -= dt;
      if (a.timer <= 0 && this.canStop(a)) {
        a.wait = 30 + Math.random() * 60;
        a.timer = 45 + Math.random() * 40;
        a.hazards = true;
      }
    } else if (a.arch === Arch.Bus) {
      a.timer -= dt;
      if (a.timer <= 0 && this.canStop(a)) {
        a.wait = 8;
        a.timer = 30 + Math.random() * 45;
      }
    }
  }

  /** Off bridges, and where the car comes to rest is clear of the road's ends (STOP_END_CLEARANCE). */
  private canStop(a: Vehicle) {
    if (a.free || this.roads[a.road].b) return false;
    const cum = this.roadCum[a.road];
    const total = cum[cum.length - 1];
    const from = cum[a.i0];
    const along = a.dir > 0 ? from + a.s0 + a.s : from - a.s0 - a.s;
    const rest = along + a.dir * (a.speed * a.speed) / (2 * SPECS[a.arch].brake);
    const clear = (d: number) => d >= STOP_END_CLEARANCE && total - d >= STOP_END_CLEARANCE;
    return clear(along) && clear(rest);
  }

  private speedLimit(a: Vehicle) {
    if (a.arch === Arch.Wayfare && !a.free) return 11;
    const limit = this.rankLimit[a.road] * a.pace;
    return a.free ? Math.min(FREEWAY_TOP_SPEED, limit) : limit;
  }

  private stopSpeed(d: number) {
    return d <= 0.05 ? 0 : Math.sqrt(2 * BRAKE_COMFORT * Math.max(0, d - 0.25));
  }

  private taxiLimit(a: Vehicle, car: TrafficCarState, dt: number, time: number): number {
    const spec = SPECS[a.arch];
    const dx = car.position.x - a.px;
    const dz = car.position.z - a.pz;
    const ahead = dx * a.dx + dz * a.dz;
    const lateral = dx * -a.dz + dz * a.dx;
    // 60 mph needs 100 m of a stopped taxi to ease down; city cars only ever see the next bay.
    const reach = a.free ? 120 : 32;
    if (!a.free && a.sway !== 0 && ahead < -spec.halfL - 1) a.swayTarget = 0;
    if (ahead <= 0 || ahead > reach || Math.abs(lateral) > spec.halfW + TAXI_HALF_W + 0.3) {
      a.blocked = 0;
      return !a.free && a.sway !== 0 ? SWAY_SPEED : 99;
    }
    const gap = ahead - spec.halfL - TAXI_HALF_L;
    if (gap < 4 && a.speed < 0.6) a.blocked += dt;
    else a.blocked = 0;
    if (!a.free && a.blocked > BLOCK_HONK_TIME) {
      if (time >= a.nextHonk) {
        this.honks++;
        a.nextHonk = time + HONK_INTERVAL;
      }
      if (a.swayTarget === 0) this.pickSway(a, lateral, gap);
    }
    const limit = this.stopSpeed(gap - 0.4);
    return !a.free && a.sway !== 0 ? Math.min(limit, SWAY_SPEED) : limit;
  }

  /** Steer around a taxi parked in the lane, if there is a clear lane on one side. */
  private pickSway(a: Vehicle, taxiLat: number, gap: number) {
    const spec = SPECS[a.arch];
    const half = this.roads[a.road].w / 2;
    const limit = Math.max(0, half - spec.halfW - 0.35);
    const need = spec.halfW + TAXI_HALF_W + SWAY_CLEARANCE;
    const first = taxiLat >= 0 ? -1 : 1;
    const here = a.lat + taxiLat;
    for (let k = 0; k < 2; k++) {
      const dir = k === 0 ? first : -first;
      const target = here + dir * need;
      if (Math.abs(target) > limit) continue;
      if (!this.laneClear(a, target, gap)) continue;
      a.swayTarget = target - a.lane;
      return;
    }
  }

  private laneClear(a: Vehicle, targetLat: number, gap: number) {
    const bucket = this.buckets[a.road];
    if (!bucket) return true;
    const spec = SPECS[a.arch];
    for (const o of bucket) {
      if (o === a) continue;
      const dx = o.px - a.px;
      const dz = o.pz - a.pz;
      const ahead = dx * a.dx + dz * a.dz;
      if (ahead < -6 || ahead > Math.max(32, gap + 8)) continue;
      const rel = o.dir === a.dir ? o.lat : -o.lat;
      if (Math.abs(rel - targetLat) < spec.halfW + SPECS[o.arch].halfW + 0.5) return false;
    }
    return true;
  }

  /** Kill the physics for everything but the nearest dozen within 60 m of the taxi. */
  private updateBodies(cp: THREE.Vector3) {
    const nearest = this.nearest;
    const nearD = this.nearestD;
    let count = 0;
    for (let a = 0; a < ARCH_COUNT; a++) {
      const pool = this.pools[a];
      for (let i = 0; i < this.live[a]; i++) {
        const v = pool[i];
        const dx = v.px - cp.x;
        const dz = v.pz - cp.z;
        const d2 = dx * dx + dz * dz;
        if (d2 > PHYS_RADIUS_SQ) continue;
        let at: number;
        if (count < PHYS_CARS) at = count++;
        else if (d2 < nearD[PHYS_CARS - 1]) at = PHYS_CARS - 1;
        else continue;
        nearest[at] = v;
        nearD[at] = d2;
        while (at > 0 && nearD[at - 1] > nearD[at]) {
          const tv = nearest[at - 1];
          nearest[at - 1] = nearest[at];
          nearest[at] = tv;
          const td = nearD[at - 1];
          nearD[at - 1] = nearD[at];
          nearD[at] = td;
          at--;
        }
      }
    }
    for (let s = 0; s < PHYS_CARS; s++) {
      const owner = this.slotOwner[s];
      if (!owner) continue;
      let keep = false;
      for (let i = 0; i < count; i++) {
        if (nearest[i] === owner) {
          keep = true;
          break;
        }
      }
      if (!keep) this.releaseBody(owner);
    }
    for (let i = 0; i < count; i++) {
      const v = nearest[i]!;
      let slot = v.physSlot;
      if (slot < 0) {
        slot = -1;
        for (let s = 0; s < PHYS_CARS; s++) {
          if (!this.slotOwner[s]) {
            slot = s;
            break;
          }
        }
        if (slot < 0) continue;
        v.physSlot = slot;
        this.slotOwner[slot] = v;
        this.bodies[slot].setEnabled(true);
        if (this.slotArch[slot] !== v.arch) {
          this.colliders[slot].setShape(this.cuboids[v.arch]);
          this.slotArch[slot] = v.arch;
        }
        this.bodyPos.x = v.px;
        this.bodyPos.y = v.py + HEIGHT[v.arch] / 2;
        this.bodyPos.z = v.pz;
        this.bodies[slot].setTranslation(this.bodyPos, true);
      }
      const body = this.bodies[slot];
      this.bodyPos.x = v.px;
      this.bodyPos.y = v.py + HEIGHT[v.arch] / 2;
      this.bodyPos.z = v.pz;
      this.bodyEuler.set(v.pitch, v.yaw, v.roll, 'YXZ');
      this.bodyRotation.setFromEuler(this.bodyEuler);
      body.setNextKinematicTranslation(this.bodyPos);
      body.setNextKinematicRotation(this.bodyRotation);
    }
  }

  /** Choose the segment after this one and how fast the car may take the corner into it. */
  private planNext(a: Vehicle) {
    const p = this.roads[a.road].p;
    const n = p.length / 2;
    const i1 = a.i0 + a.dir;
    a.junctionWait = 0;
    a.nNode = -1;
    a.nRoad = a.road;
    a.nI0 = i1;
    a.nDir = a.dir;
    a.nEntry = 0;
    a.switchAt = a.len;
    a.curveLimit = 99;
    if (i1 > 0 && i1 < n - 1) {
      a.curveLimit = this.bendLimit(a, a.road, i1, a.dir);
      return;
    }
    const node = this.endNode[a.road * 2 + (a.dir > 0 ? 1 : 0)];
    a.nNode = node;
    if (a.free) {
      const link = this.chooseLink(a, node);
      if (link) {
        a.nRoad = link.road;
        a.nI0 = link.i0;
        a.nDir = link.dir;
        a.nEntry = link.s;
      } else {
        // Out of motorway: the road ends at a barricade, and the car leaves the service area
        // there rather than turning around into oncoming traffic.
        a.leave = true;
        a.curveLimit = 14;
      }
    } else if (a.arch === Arch.Gig && this.roads[a.road].o !== 1 && Math.random() < 0.22) {
      a.nRoad = a.road;
      a.nI0 = i1;
      a.nDir = -a.dir;
      a.junctionWait = 1;
      a.curveLimit = 3;
    } else {
      const link = this.chooseLink(a, node);
      if (link) {
        a.nRoad = link.road;
        a.nI0 = link.i0;
        a.nDir = link.dir;
        a.nEntry = link.s;
        if (a.arch === Arch.Subaru && !this.nodeSignal[node] && this.nodeLinks[node].length >= 3) {
          a.junctionWait = 2 + Math.random() * 2;
        }
      } else if (this.roads[a.road].o === 1) {
        // Nothing ahead on a one-way street: turning back would drive into oncoming traffic, so
        // the car leaves at the closed end (spawns never aim at one).
        a.leave = true;
        a.curveLimit = 14;
      } else {
        // A real dead end (cul-de-sac, map edge, barricade): stop at the line and turn round.
        a.nRoad = a.road;
        a.nI0 = i1;
        a.nDir = -a.dir;
        a.junctionWait = U_TURN_PAUSE;
        a.curveLimit = U_TURN_SPEED;
      }
    }
    if (!a.leave) a.curveLimit = Math.min(a.curveLimit, this.bendLimit(a, a.nRoad, a.nI0, a.nDir));
  }

  /** A random onward road, weighted straight ahead, restricted to what this archetype drives on. */
  private chooseLink(a: Vehicle, node: number): Link | null {
    const spec = SPECS[a.arch];
    let total = 0;
    let chosen: Link | null = null;
    let fallback: Link | null = null;
    let fallbackScore = -1;
    for (const l of this.nodeLinks[node]) {
      // Never reverse onto the road just used. A loop road (both ends at one node) still offers
      // its own onward link, so cars drive round the loop instead of turning around on it.
      if (l.road === a.road && l.dir === -a.dir) continue;
      if (this.dead[l.road]) continue;
      // City cars never merge onto the freeway and freeway cars never leave it for a city street.
      if ((this.freeway[l.road] === 1) !== a.free) continue;
      const straight = l.dx * a.dx + l.dz * a.dz;
      const ok = a.free ? l.escape === 1 : l.rank >= spec.minRank && l.rank <= spec.maxRank;
      if (ok) {
        const w = 1 + Math.max(0, straight) * 1.8;
        total += w;
        if (Math.random() * total < w) chosen = l;
      }
      const score = Math.max(0, straight) * 2 + (a.free ? l.escape * 2 : l.rank * 0.1);
      if (score > fallbackScore) {
        fallbackScore = score;
        fallback = l;
      }
    }
    return chosen ?? fallback;
  }

  private bendLimit(a: Vehicle, road: number, i0: number, dir: number) {
    const p = this.roads[road].p;
    const b = i0 + dir;
    if (b < 0 || b * 2 + 1 >= p.length) return 3;
    const e = b * 2;
    const s = i0 * 2;
    const ex = p[e] - p[s];
    const ez = p[e + 1] - p[s + 1];
    const len = Math.hypot(ex, ez) || 1;
    const dot = THREE.MathUtils.clamp((ex * a.dx + ez * a.dz) / len, -1, 1);
    const turn = Math.acos(dot);
    // Freeway curves are long and shallow: a 5° bend should not drop a 60 mph car to city speed.
    if (a.free) return Math.max(9, 28 - turn * 26);
    return Math.max(3, 11 - turn * 4.5);
  }

  /** Snap the visual pose to the road: yaw easing, hills under the wheels, and a little lean. */
  private pose(v: Vehicle, dt: number) {
    const decay = Math.exp(-dt * 7);
    v.corrX *= decay;
    v.corrZ *= decay;
    v.x = v.ax + v.dx * v.s - v.dz * v.lat;
    v.z = v.az + v.dz * v.s + v.dx * v.lat;
    v.px = v.x + v.corrX;
    v.pz = v.z + v.corrZ;
    let d = Math.atan2(v.dx, v.dz) - v.yaw;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    const turn = 5.5 * dt;
    v.yaw += Math.min(Math.max(d, -turn), turn);
    // The deck profile replaces the terrain grid: a bridge deck is not the ground it flies over
    // (Madison St over I-5 is 70.4 m while the freeway under it is 59.7 m), and the profile is
    // where the road surface actually is. Freeway roads always use it; city streets only when
    // OSM marks them a bridge (a low one probes back to the ground and is unchanged).
    const bridge = this.roads[v.road].b === 1;
    const ys = v.free ? (this.deckY[v.road] ?? this.deckOf(v.road))
      : bridge ? this.cityDeckOf(v.road) : null;
    if (ys) {
      const i1 = v.i0 + v.dir;
      const t = Math.min(1, v.s / v.len);
      const deck = ys[i1] - ys[v.i0];
      const full = v.len + v.s0;
      const t0 = full > 0 ? v.s0 / full : 0;
      const y0 = ys[v.i0] + deck * t0;
      const y1 = ys[v.i0] + deck;
      v.py = y0 + (y1 - y0) * t;
      v.pitch = THREE.MathUtils.clamp(-Math.atan2((deck / (full || 1)) * v.dir, 1), -0.28, 0.28);
      v.roll = 0;
      return;
    }
    const spec = SPECS[v.arch];
    const fx = Math.sin(v.yaw);
    const fz = Math.cos(v.yaw);
    const rx = -fz;
    const rz = fx;
    const hw = spec.halfW;
    const hl = spec.halfL;
    const yF = this.terrain.heightAt(v.px + fx * hl, v.pz + fz * hl);
    const yB = this.terrain.heightAt(v.px - fx * hl, v.pz - fz * hl);
    const yR = this.terrain.heightAt(v.px + rx * hw, v.pz + rz * hw);
    const yL = this.terrain.heightAt(v.px - rx * hw, v.pz - rz * hw);
    v.py = this.terrain.heightAt(v.px, v.pz);
    v.pitch = THREE.MathUtils.clamp(-Math.atan2(yF - yB, 2 * hl), -0.28, 0.28);
    v.roll = THREE.MathUtils.clamp(Math.atan2(yL - yR, 2 * hw), -0.24, 0.24);
  }

  private write(v: Vehicle, arch: number, i: number, time: number) {
    const o = this.dummy;
    o.position.set(v.px, v.py, v.pz);
    o.rotation.set(v.pitch, v.yaw, v.roll, 'YXZ');
    o.scale.setScalar(1);
    o.updateMatrix();
    const mesh = this.meshes[arch];
    mesh.setMatrixAt(i, o.matrix);
    const col = mesh.instanceColor!.array as Float32Array;
    col[i * 3] = v.paintR;
    col[i * 3 + 1] = v.paintG;
    col[i * 3 + 2] = v.paintB;
    const glow = this.glowAttrs[arch].array as Float32Array;
    const blink = v.hazards && ((time * 1.5 + v.phase) % 1) < 0.5 ? 1 : 0;
    glow[i * 4] = v.brakeGlow;
    glow[i * 4 + 1] = this.night;
    glow[i * 4 + 2] = blink;
    glow[i * 4 + 3] = v.phase;
  }

  private checkMiss(v: Vehicle, car: TrafficCarState, time: number) {
    const dx = car.position.x - v.px;
    const dz = car.position.z - v.pz;
    const c = Math.cos(v.yaw);
    const s = Math.sin(v.yaw);
    const lx = dx * c - dz * s;
    const lz = dx * s + dz * c;
    const spec = SPECS[v.arch];
    const gx = Math.max(Math.abs(lx) - (spec.halfW + TAXI_HALF_W), 0);
    const gz = Math.max(Math.abs(lz) - (spec.halfL + TAXI_HALF_L), 0);
    const gap = Math.hypot(gx, gz);
    if (gap > 0.05 && gap < NEAR_MISS_GAP && time - v.lastMiss > NEAR_MISS_COOLDOWN) {
      v.lastMiss = time;
      this.nearMisses.push(v.miss);
    }
  }

  /**
   * The freeway segment the taxi is on: road, the direction its heading takes along the polyline,
   * and where it sits on the current segment. Ring spawns otherwise scatter cars across every
   * parallel ramp, leaving the player's own lanes empty.
   */
  private heroFreeway(x: number, z: number, hx: number, hz: number) {
    const cx = Math.floor(x / SEG_CELL);
    const cz = Math.floor(z / SEG_CELL);
    let best: { road: number; i0: number; dir: number; s: number; score: number } | null = null;
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const list = this.segGrid.get((cx + dx + 4096) * 8192 + cz + dz + 4096);
        if (!list) continue;
        for (const seg of list) {
          const road = this.segRoad[seg];
          if (!this.freeway[road] || this.dead[road]) continue;
          const p = this.roads[road].p;
          const j = this.segIndex[seg];
          const x1 = p[j * 2];
          const z1 = p[j * 2 + 1];
          const ex = p[j * 2 + 2] - x1;
          const ez = p[j * 2 + 3] - z1;
          const len = Math.hypot(ex, ez) || 1;
          const t = Math.max(0, Math.min(1, ((x - x1) * ex + (z - z1) * ez) / (len * len)));
          const d = Math.hypot(x - (x1 + ex * t), z - (z1 + ez * t));
          if (d > 45) continue;
          const align = (ex * hx + ez * hz) / len;
          if (Math.abs(align) < 0.35) continue;
          const score = d + (1 - Math.abs(align)) * 30;
          if (!best || score < best.score) {
            best = { road, i0: j, dir: align > 0 ? 1 : -1, s: t * len, score };
          }
        }
      }
    }
    return best;
  }

  /** A point `delta` metres along the road from (i0, s0) in travel direction `dir`, same road. */
  private onRoadAt(road: number, i0: number, dir: number, s0: number, delta: number) {
    const cum = this.roadCum[road];
    const total = cum[cum.length - 1];
    const along = cum[i0] + dir * (s0 + delta);
    if (along < 0 || along > total) return null;
    let j = 0;
    while (j < cum.length - 2 && cum[j + 1] < along) j++;
    return dir > 0
      ? { road, i0: j, dir: 1, s: along - cum[j] }
      : { road, i0: j + 1, dir: -1, s: cum[j + 1] - along };
  }

  /**
   * A point `dist` metres ahead of the taxi on its freeway: walks the road, then follows escaped
   * motorway links at way boundaries, so a car 600 m ahead can sit on a later road.
   */
  private aheadFreeway(road: number, i0: number, dir: number, s0: number, dist: number) {
    let left = dist;
    for (let hop = 0; hop < 8; hop++) {
      const cum = this.roadCum[road];
      const total = cum[cum.length - 1];
      const along = cum[i0] + dir * s0;
      const toEnd = dir > 0 ? total - along : along;
      if (left <= toEnd) return this.onRoadAt(road, i0, dir, s0, left);
      left -= toEnd;
      const node = this.endNode[road * 2 + (dir > 0 ? 1 : 0)];
      if (node < 0) return null;
      const p = this.roads[road].p;
      const n = p.length >> 1;
      const tx = dir > 0 ? p[(n - 1) * 2] - p[(n - 2) * 2] : p[0] - p[2];
      const tz = dir > 0 ? p[(n - 1) * 2 + 1] - p[(n - 2) * 2 + 1] : p[1] - p[3];
      const tl = Math.hypot(tx, tz) || 1;
      let next: Link | null = null;
      let bestStraight = -2;
      for (const l of this.nodeLinks[node]) {
        if (l.road === road || !this.freeway[l.road] || l.escape === 0 || this.dead[l.road]) continue;
        const straight = (l.dx * tx + l.dz * tz) / tl;
        if (straight > bestStraight) {
          bestStraight = straight;
          next = l;
        }
      }
      if (!next || bestStraight < -0.5) return null;
      road = next.road;
      i0 = next.i0;
      dir = next.dir;
      s0 = next.s;
    }
    return null;
  }

  private spawn(arch: Arch, car: TrafficCarState, minR: number, free: boolean, fresh: boolean): boolean {
    const cp = car.position;
    const speed = Math.hypot(car.velocity.x, car.velocity.z);
    const moving = speed > 2;
    const fx = moving ? car.velocity.x : car.heading.x;
    const fz = moving ? car.velocity.z : car.heading.z;
    const forward = Math.atan2(fx, fz);
    const cruising = free && !fresh && speed > 6;
    const near = free ? (fresh ? FREEWAY_INITIAL_MIN : FREEWAY_SPAWN_MIN) : minR;
    const far = free ? FREEWAY_SPAWN_MAX : KEEP_RADIUS;
    // Keep the player's own freeway populated first: the ring alone scatters cars across every
    // parallel ramp in range and leaves the near lanes empty. A teleport fills the lanes the
    // player is about to look down; a cruising taxi gets far-ahead and close-behind cars only.
    if (free) {
      const hl = speed || 1;
      const hero = this.heroFreeway(cp.x, cp.z, fx / hl, fz / hl);
      if (hero && !(this.roads[hero.road].o === 1 && hero.dir < 0)) {
        // Two tries: close behind (out of the chase camera's view, where a car can appear) and
        // far ahead (never visible as a pop). A stopped taxi still gets the behind passers by.
        for (let k = 0; k < 2; k++) {
          const behind = k === 0 && (fresh ? Math.random() < 0.25 : !cruising || Math.random() < FREEWAY_BEHIND_SHARE);
          const dist = behind
            ? (fresh ? 80 + Math.random() * 260 : FREEWAY_BEHIND_MIN + Math.random() * (FREEWAY_BEHIND_MAX - FREEWAY_BEHIND_MIN))
            : fresh && k === 0
              ? 90 + Math.random() * 380
              : FREEWAY_SPAWN_MIN + Math.random() * (FREEWAY_SPAWN_MAX - FREEWAY_SPAWN_MIN);
          const pt = behind
            ? this.onRoadAt(hero.road, hero.i0, hero.dir, hero.s, -dist)
            : this.aheadFreeway(hero.road, hero.i0, hero.dir, hero.s, dist);
          if (pt && this.placeCar(arch, car, pt.road, pt.i0, pt.dir, pt.s, true, behind, dist * 0.6, dist * 1.4)) {
            return true;
          }
        }
      }
    }
    for (let t = 0, tries = free ? FREEWAY_SPAWN_TRIES : SPAWN_TRIES; t < tries; t++) {
      let angle: number;
      let r = 0;
      let lo = near;
      let hi = far;
      let behind = false;
      if (free) {
        if (!fresh && cruising && Math.random() < FREEWAY_BEHIND_SHARE) {
          behind = true;
          angle = forward + Math.PI + (Math.random() - 0.5) * FREEWAY_BEHIND_CONE * 2;
          lo = FREEWAY_BEHIND_MIN;
          hi = FREEWAY_BEHIND_MAX;
          r = lo + Math.random() * (hi - lo);
        } else if (fresh) {
          // A teleport onto the freeway populates the empty road all around the taxi at once.
          angle = forward + (Math.random() - 0.5) * Math.PI * 2;
          r = near + Math.sqrt(Math.random()) * (far - near);
        } else {
          // Far ahead, in a narrow cone: at 60 mph a car appearing at 300 m is a visible pop.
          angle = forward + (Math.random() - 0.5) * FREEWAY_AHEAD_CONE * 2;
          r = near + Math.sqrt(Math.random()) * (far - near);
        }
      } else {
        angle = Math.random() < SPAWN_AHEAD_SHARE
          ? forward + (Math.random() - 0.5) * 2.4
          : Math.random() * Math.PI * 2;
        r = near + Math.sqrt(Math.random()) * (far - near);
      }
      const list = this.segGrid.get(cellKey(cp.x + Math.sin(angle) * r, cp.z + Math.cos(angle) * r, SEG_CELL));
      if (!list) continue;
      const seg = list[Math.floor(Math.random() * list.length)];
      const road = this.segRoad[seg];
      const vi = this.segIndex[seg];
      const oneWay = this.roads[road].o === 1;
      const dir = oneWay ? 1 : Math.random() < 0.5 ? 1 : -1;
      if (this.placeCar(arch, car, road, dir > 0 ? vi : vi + 1, dir, -1, free, behind, lo, hi)) return true;
    }
    return false;
  }

  /** Put a car on (road, i0, dir) at `s` (or anywhere on the segment for s < 0), if it fits. */
  private placeCar(
    arch: Arch, car: TrafficCarState, road: number, i0: number, dir: number, s: number,
    free: boolean, behind: boolean, lo: number, hi: number,
  ): boolean {
    const spec = SPECS[arch];
    // Only loaded roads: one that has left stays in the graph until the next rebuild swaps it out.
    if (this.dead[road] || (this.freeway[road] === 1) !== free) return false;
    if (!free && (this.roads[road].k < spec.minRank || this.roads[road].k > spec.maxRank)) return false;
    // A freeway car needs its road's deck; probing is budgeted, so a fresh road may wait a frame.
    if (free && this.deckOf(road) === null) return false;
    // Never start a car aimed at a closed end: it would have to vanish (or turn around) there.
    // A two-way dead end is a real cul-de-sac, so cars may still drive in and turn round; a
    // one-way one would send them back against traffic, so nothing is spawned at it.
    if (free && this.escape[road * 2 + (dir > 0 ? 1 : 0)] === 0) return false;
    const oneWay = this.roads[road].o === 1;
    if (!free && oneWay && this.closedEnd[road * 2 + (dir > 0 ? 1 : 0)] === 1) return false;
    const v = this.pools[arch][this.live[arch]];
    this.setSegment(v, road, i0, dir);
    v.s = s < 0 ? Math.random() * v.len : Math.min(s, v.len);
    v.arch = arch;
    v.free = free;
    v.leave = false;
    v.laneIdx = free ? this.pickLane(arch, road) : 0;
    if (behind) v.laneIdx = Math.max(1, v.laneIdx);
    v.side = !free && oneWay && this.roads[road].w > 9 && Math.random() < 0.5 ? -1 : 1;
    v.lane = this.laneOf(v);
    v.lat = v.lane;
    v.sway = v.swayTarget = v.parkShift = 0;
    v.speed = 0;
    v.wait = 0;
    v.hazards = false;
    v.braking = false;
    v.blocked = 0;
    v.nextHonk = 0;
    v.junctionWait = 0;
    v.curveLimit = 99;
    v.phantom = 0;
    v.phantomHold = 0;
    v.timer = 0;
    v.physSlot = -1;
    v.lastMiss = -1e9;
    v.corrX = v.corrZ = 0;
    v.phase = Math.random();
    v.id = this.nextId++;
    v.pace = spec.pace[0] + Math.random() * (spec.pace[1] - spec.pace[0]);
    if (behind && arch !== Arch.Bus && arch !== Arch.Shuttle && arch !== Arch.Delivery) {
      v.pace = Math.max(v.pace, 1.06);
    }
    // Freeway cars appear at traffic speed: a 0 m/s car in a 60 mph lane is a hazard.
    if (free) v.speed = Math.min(FREEWAY_TOP_SPEED, this.rankLimit[road] * v.pace * (0.9 + Math.random() * 0.12));
    v.miss.id = v.id;
    v.miss.label = spec.label;
    this.paint.setHex(spec.colors[Math.floor(Math.random() * spec.colors.length)]);
    v.paintR = this.paint.r;
    v.paintG = this.paint.g;
    v.paintB = this.paint.b;
    if (arch === Arch.Delivery) v.timer = 8 + Math.random() * 22;
    else if (arch === Arch.Wayfare) {
      v.phantom = 18 + Math.random() * 14;
      v.timer = 35 + Math.random() * 55;
    } else if (arch === Arch.Bus) v.timer = 25 + Math.random() * 45;
    v.x = v.ax + v.dx * v.s - v.dz * v.lat;
    v.z = v.az + v.dz * v.s + v.dx * v.lat;
    const d2 = (v.x - car.position.x) ** 2 + (v.z - car.position.z) ** 2;
    if (d2 < lo * lo * 0.8 || d2 > hi * hi) return false;
    if (this.overlaps(v.x, v.z, free ? FREEWAY_SPAWN_GAP + spec.halfL * 2 : SPAWN_GAP)) return false;
    v.yaw = Math.atan2(v.dx, v.dz);
    this.pose(v, 1);
    this.planNext(v);
    this.live[arch]++;
    if (free) this.liveFree[arch]++;
    return true;
  }
}
