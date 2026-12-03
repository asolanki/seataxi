import type { BufferView } from './streamtiles';

/**
 * public/map/tables.bin: the static lookup tables the build makes once (scripts/lib/tables.ts)
 * and the page views in place. Every section is a typed array; positions the game must reproduce
 * exactly (route nodes, road points, widths) ship as integer multiples of 1/scale and are divided
 * back into the same doubles map.json used to carry.
 */

/** Route node positions and tree positions are whole centimetres. */
export const POS_SCALE = 100;
/** Route node speeds are tenths of m/s. */
export const SPEED_SCALE = 10;
/** Road points and widths are tenths of a metre (scripts/lib/streets.ts exportStreets). */
export const ROAD_SCALE = 10;
/** Tree sizes and yaws are thousandths. */
export const TREE_SIZE_SCALE = 1000;

/** Cell sizes (m) of the grids: StreetLookup, Traffic spawns, StreetLife spawns, Surroundings props. */
export const LOOKUP_CELL = 24;
export const TRAFFIC_CELL = 40;
export const LIFE_CELL = 40;
export const PROP_CELL = 8;

/** One number per grid cell (columns and rows within ±4096 of the origin). */
export function cellKey(cx: number, cz: number): number {
  return (cx + 4096) * 8192 + cz + 4096;
}

/** What map.json carries about tables.bin. */
export interface TablesMeta {
  /** Raw byte size of tables.bin. */
  bytes: number;
  sections: Record<string, BufferView>;
  /** Street names, and the OSM highway classes `road.kind` indexes. */
  names: string[];
  kinds: string[];
  /** Extent of every road point. */
  bounds: { x0: number; z0: number; x1: number; z1: number };
  /** Fastest node speed in the route graph (m/s): A*'s admissible scale. */
  fastest: number;
}

/** Typed-array view of a section at `base` bytes into the buffer. */
export function viewOf<T extends Int8Array | Int16Array | Uint16Array | Uint8Array | Int32Array | Uint32Array | Float32Array | Float64Array>(bin: ArrayBuffer, base: number, b: BufferView): T {
  const at = base + b.offset;
  switch (b.type) {
    case 'Int8Array': return new Int8Array(bin, at, b.length) as T;
    case 'Int16Array': return new Int16Array(bin, at, b.length) as T;
    case 'Uint16Array': return new Uint16Array(bin, at, b.length) as T;
    case 'Int32Array': return new Int32Array(bin, at, b.length) as T;
    case 'Uint32Array': return new Uint32Array(bin, at, b.length) as T;
    case 'Float32Array': return new Float32Array(bin, at, b.length) as T;
    case 'Float64Array': return new Float64Array(bin, at, b.length) as T;
    default: return new Uint8Array(bin, at, b.length) as T;
  }
}

/** Undo the build's byte planes of cumulative deltas (scripts/lib/binpack.ts packDeltas). */
export function decodeDeltas(bin: ArrayBuffer, base: number, b: BufferView): Int16Array | Uint16Array | Uint32Array {
  const { width, count, signed } = b.packed!;
  const bytes = viewOf<Uint8Array>(bin, base, b);
  const mask = width === 2 ? 0xffff : 0xffffffff;
  const out = signed ? new Int16Array(count) : width === 2 ? new Uint16Array(count) : new Uint32Array(count);
  let previous = 0;
  for (let i = 0; i < count; i++) {
    let delta = 0;
    for (let k = 0; k < width; k++) delta |= bytes[k * count + i] << (8 * k);
    previous = (previous + delta) & mask;
    out[i] = previous;
  }
  return out as Int16Array | Uint16Array | Uint32Array;
}

/**
 * decodeDeltas for the tables' 32-bit sections, one monomorphic pass (the page decodes these once,
 * before the JIT has warmed up). Unsigned sections are returned as a Uint32Array view of the result.
 */
function unpack32(bin: ArrayBuffer, b: BufferView): Int32Array | Uint32Array {
  const n = b.packed!.count;
  const bytes = new Uint8Array(bin, b.offset, n * 4);
  const out = new Int32Array(n);
  let previous = 0;
  for (let i = 0; i < n; i++) {
    previous = (previous + (bytes[i] | (bytes[n + i] << 8) | (bytes[2 * n + i] << 16) | (bytes[3 * n + i] << 24))) | 0;
    out[i] = previous;
  }
  return b.packed!.signed ? out : new Uint32Array(out.buffer);
}

/**
 * A sparse grid: sorted cell keys, and for the cell at index c the items
 * `items[start[c]] .. items[start[c + 1] - 1]` in the order the build met them.
 */
export class CellGrid {
  constructor(
    readonly keys: Uint32Array,
    readonly start: Uint32Array,
    readonly items: Uint16Array | Uint32Array,
  ) {}

  /** Index of the cell with this key, or -1 when the cell is empty. */
  find(key: number): number {
    let lo = 0;
    let hi = this.keys.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const k = this.keys[mid];
      if (k < key) lo = mid + 1;
      else if (k > key) hi = mid - 1;
      else return mid;
    }
    return -1;
  }
}

/** The road graph the fares are routed on. */
export interface RouteGraph {
  count: number;
  /** x, y, z (m) of each node on the road surface. */
  pos: Float64Array;
  /** Node i's out-neighbours are next[first[i]] .. next[first[i + 1] - 1], in the build's edge order. */
  first: Uint32Array;
  next: Uint32Array;
  /** Typical speed (m/s) at each node: a hop costs its length over the mean of its ends' speeds. */
  speed: Float64Array;
  fastest: number;
}

/** The exported street network: one polyline per OSM way. */
export interface Streets {
  count: number;
  names: string[];
  kinds: string[];
  /** Road r's points are start[r] .. start[r + 1] - 1 (global point indices). */
  start: Uint32Array;
  /** x, z (m) per point. */
  pts: Float64Array;
  /** The road each point belongs to; a segment is named by its first point. */
  point: Uint16Array | Uint32Array;
  /** Index into `names`, -1 when unnamed. */
  name: Int16Array;
  /** Road rank: 0 footway/service up to 7 motorway. */
  rank: Uint8Array;
  /** Roadway width (m). */
  width: Float64Array;
  bridge: Uint8Array;
  oneway: Uint8Array;
  /** Index into `kinds` (the OSM highway class). */
  kind: Uint8Array;
  bounds: TablesMeta['bounds'];
}

/** Traffic's junction graph over the drivable roads (scripts/lib/tables.ts trafficTables). */
export interface TrafficTables {
  /** Per road: a motorway outside the core, with its own cars, lanes and speeds. */
  freeway: Uint8Array;
  /** Per road: speed limit (m/s). */
  limit: Float32Array;
  /** Per road end (road * 2 + end, end 0 = first point): its junction node, or -1. */
  endNode: Int32Array;
  /** Per road end: a city car arriving there has no way on but to turn around. */
  closedEnd: Uint8Array;
  /** Per freeway road end: another freeway road leaves that node. */
  escape: Uint8Array;
  /** Per node: an OSM signal stands at the junction. */
  signal: Uint8Array;
  /** Per node: x, z of the first link's heading (the signal phases' reference axis). */
  ref: Float32Array;
  /** Node i's links are linkFirst[i] .. linkFirst[i + 1] - 1: enter `linkRoad` at vertex `linkI0`, travelling `linkDir`, `linkS` metres in. */
  linkFirst: Uint32Array;
  linkRoad: Uint16Array | Uint32Array;
  linkI0: Uint16Array | Uint32Array;
  linkDir: Int8Array;
  /** Exact doubles: a car enters mid-segment exactly where the junction projects onto the road. */
  linkS: Float64Array;
  /** Per point: distance along its road (m). */
  cum: Float32Array;
  /** Drivable segments by TRAFFIC_CELL cell, and which cells hold a freeway segment. */
  grid: CellGrid;
  gridFreeway: Uint8Array;
}

/** StreetLife's walking graph (scripts/lib/tables.ts lifeTables). */
export interface LifeTables {
  /** Per road: bit `1 << Kind` set when that kind may use it. */
  mask: Uint8Array;
  /** Per road: sidewalk width per side (m). */
  sidewalk: Float32Array;
  /**
   * Per point: the closed sidewalks of the segment it starts (bit 1 its +n side, offset (-dz, dx)
   * from the road's point order, bit 2 its -n side): a freeway's shoulder, jersey wall, deck edge or water.
   */
  walkClosed: Uint8Array;
  /** Per road end: its node, or -1. */
  endNode: Int32Array;
  /** Node i's road ends (road * 2 + end) are ends[endsFirst[i]] .. ends[endsFirst[i + 1] - 1]. */
  endsFirst: Uint32Array;
  ends: Uint16Array | Uint32Array;
  /** Per dead-end node: a nearby node to hop to, or -1. */
  hop: Int32Array;
  /** Usable segments by LIFE_CELL cell. */
  grid: CellGrid;
}

/** Street trees: positions in centimetres, size and yaw in thousandths (exact). */
export interface Trees {
  count: number;
  x: Int32Array;
  y: Int32Array;
  z: Int32Array;
  s: Uint16Array;
  r: Uint16Array;
  /** 0 broadleaf, 1 conifer, 2 shrub. */
  t: Uint8Array;
  /** Colour class (LEAF_COLORS / NEEDLE_COLORS), 0 = default. */
  c: Uint8Array;
}

/** Street props. Posts are x, y, z, yaw per item. */
export interface Props {
  trees: Trees;
  lamps: Float32Array;
  signals: Float32Array;
  hydrants: Float32Array;
  bins: Float32Array;
  /** Prop ids by PROP_CELL cell: lamps, then signals, hydrants, bins and trees. */
  grid: CellGrid;
}

export interface MapTables {
  graph: RouteGraph;
  streets: Streets;
  /** StreetLookup's segments by LOOKUP_CELL cell (padded by half the roadway plus 4 m). */
  lookup: CellGrid;
  traffic: TrafficTables;
  life: LifeTables;
  props: Props;
}

/**
 * Planar integer components (x… then y… …) back to interleaved doubles: q / scale is the nearest
 * double to the decimal the build rounded to, the same number JSON.parse gave.
 */
function exact(q: ArrayLike<number>, scale: number, stride = 1): Float64Array {
  const out = new Float64Array(q.length);
  const count = q.length / stride;
  for (let k = 0; k < stride; k++) {
    for (let i = 0; i < count; i++) out[i * stride + k] = q[k * count + i] / scale;
  }
  return out;
}

/**
 * View tables.bin. Delta-packed sections (offsets, sorted cell keys, positions) are unpacked, and
 * node positions, speeds, road points and widths are divided back into metres; the rest are views
 * into `bin`, which is consumed: the route graph's relative hop targets are made absolute in place.
 */
export function decodeTables(meta: TablesMeta, bin: ArrayBuffer): MapTables {
  const read = <T extends Int8Array | Int16Array | Uint16Array | Uint8Array | Int32Array | Uint32Array | Float32Array | Float64Array>(name: string): T => {
    const section = meta.sections[name];
    if (!section) throw new Error(`SeaTaxi: tables.bin has no ${name}`);
    return (section.packed ? unpack32(bin, section) : viewOf(bin, 0, section)) as T;
  };
  const grid = (name: string) => new CellGrid(read(`${name}.keys`), read(`${name}.start`), read(`${name}.items`));

  const degree = read<Uint8Array>('graph.degree');
  const count = degree.length;
  const first = new Uint32Array(count + 1);
  for (let i = 0; i < count; i++) first[i + 1] = first[i] + degree[i];
  const hops = read<Int32Array>('graph.next');
  const next = new Uint32Array(hops.buffer, hops.byteOffset, hops.length);
  for (let a = 0; a < count; a++) {
    for (let e = first[a]; e < first[a + 1]; e++) next[e] = a + hops[e];
  }
  const start = read<Uint32Array>('road.start');
  const trees = read<Int32Array>('trees.pos');
  const treeCount = trees.length / 3;
  return {
    graph: {
      count,
      pos: exact(read('graph.pos'), POS_SCALE, 3),
      first,
      next,
      speed: exact(read('graph.speed'), SPEED_SCALE),
      fastest: meta.fastest,
    },
    streets: {
      count: start.length - 1,
      names: meta.names,
      kinds: meta.kinds,
      start,
      pts: exact(read('road.pts'), ROAD_SCALE, 2),
      point: read('road.point'),
      name: read('road.name'),
      rank: read('road.rank'),
      width: exact(read('road.width'), ROAD_SCALE),
      bridge: read('road.bridge'),
      oneway: read('road.oneway'),
      kind: read('road.kind'),
      bounds: meta.bounds,
    },
    lookup: grid('lookup'),
    traffic: {
      freeway: read('traffic.freeway'),
      limit: read('traffic.limit'),
      endNode: read('traffic.endNode'),
      closedEnd: read('traffic.closedEnd'),
      escape: read('traffic.escape'),
      signal: read('traffic.signal'),
      ref: read('traffic.ref'),
      linkFirst: read('traffic.linkFirst'),
      linkRoad: read('traffic.linkRoad'),
      linkI0: read('traffic.linkI0'),
      linkDir: read('traffic.linkDir'),
      linkS: read('traffic.linkS'),
      cum: read('traffic.cum'),
      grid: grid('traffic.grid'),
      gridFreeway: read('traffic.gridFreeway'),
    },
    life: {
      mask: read('life.mask'),
      sidewalk: read('life.sidewalk'),
      walkClosed: read('life.walkClosed'),
      endNode: read('life.endNode'),
      endsFirst: read('life.endsFirst'),
      ends: read('life.ends'),
      hop: read('life.hop'),
      grid: grid('life.grid'),
    },
    props: {
      trees: {
        count: treeCount,
        x: trees.subarray(0, treeCount),
        y: trees.subarray(treeCount, treeCount * 2),
        z: trees.subarray(treeCount * 2),
        s: read('trees.s'),
        r: read('trees.r'),
        t: read('trees.t'),
        c: read('trees.c'),
      },
      lamps: read('props.lamps'),
      signals: read('props.signals'),
      hydrants: read('props.hydrants'),
      bins: read('props.bins'),
      grid: grid('props.grid'),
    },
  };
}
