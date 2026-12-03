import { decodeInt32, readSections, viewOf, type BufferView } from './binview';
import type { RouteOverlay } from './routing';

/**
 * A district's tables: the street network, StreetLookup's segment grid, Traffic's junction graph
 * and spawn grid, StreetLife's walking graph and spawn grid, the encampment streets and the local
 * route graph, built once at map build time over the whole map (scripts/lib/tables.ts) and cut into
 * the 2 km districts the game streams. The page views them in place: nothing is parsed or indexed
 * when a district loads.
 *
 * Road ids are the build's global street index; a road ships with every district it passes within
 * 60 m of, and every copy is the same. Junction and walking nodes ship once, with the district
 * holding their position, and are numbered `district << 16 | local` (see `nodeDistrict`).
 */

/** Road points and widths are tenths of a metre (scripts/lib/streets.ts exportStreets). */
export const ROAD_SCALE = 10;

/** Cell sizes (m) of the grids: StreetLookup, Traffic spawns, StreetLife spawns. */
export const LOOKUP_CELL = 24;
export const TRAFFIC_CELL = 40;
export const LIFE_CELL = 40;

/** One number per grid cell (columns and rows within ±4096 of the origin). */
export function cellKey(cx: number, cz: number): number {
  return (cx + 4096) * 8192 + cz + 4096;
}

/** The district a junction or walking node belongs to, and its index there. */
export const nodeDistrict = (node: number) => node >>> 16;
export const nodeLocal = (node: number) => node & 0xffff;

/** A district blob's sections, in the order the build writes them (scripts/lib/tables.ts). */
export const DISTRICT_SECTIONS = [
  'road.id', 'road.start', 'road.pts', 'road.width', 'road.rank', 'road.bridge', 'road.oneway', 'road.kind', 'road.name', 'road.point',
  'names.bytes', 'names.start',
  'lookup.keys', 'lookup.start', 'lookup.items',
  'traffic.limit', 'traffic.freeway', 'traffic.endNode', 'traffic.closedEnd', 'traffic.escape', 'traffic.cum',
  'traffic.signal', 'traffic.ref', 'traffic.seed', 'traffic.linkFirst', 'traffic.linkRoad', 'traffic.linkI0', 'traffic.linkDir', 'traffic.linkS',
  'traffic.grid.keys', 'traffic.grid.start', 'traffic.grid.items', 'traffic.gridFreeway',
  'life.mask', 'life.sidewalk', 'life.endNode', 'life.endsFirst', 'life.ends', 'life.hop',
  'life.grid.keys', 'life.grid.start', 'life.grid.items',
  'camp',
  'route.pos', 'route.speed', 'route.start', 'route.next',
] as const;

export type DistrictSection = (typeof DISTRICT_SECTIONS)[number];

/** Seconds in one signal cycle; a junction's offset into it hashes its first road end (Traffic). */
export const LIGHT_CYCLE = 24;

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

/** Traffic's junction graph (scripts/lib/tables.ts trafficGraph). Roads are this district's local indices. */
export interface TrafficTables {
  /** Per road: speed limit (m/s), 0 where no car drives. */
  limit: Float32Array;
  /** Per road: a motorway outside the core, with its own cars, lanes and speeds. */
  freeway: Uint8Array;
  /** Per road end (road * 2 + end, end 0 = first point): its junction node, or -1. */
  endNode: Int32Array;
  /** Per road end: a city car arriving there has no way on but to turn around. */
  closedEnd: Uint8Array;
  /** Per freeway road end: another freeway road leaves that node. */
  escape: Uint8Array;
  /** Per point: distance along its road (m). */
  cum: Float32Array;
  /** Per node: an OSM signal stands at the junction. */
  signal: Uint8Array;
  /** Per node: x, z of the first link's heading (the signal phases' reference axis). */
  ref: Float32Array;
  /** Per node: its offset into the signal cycle (s). */
  phase: Float32Array;
  /** Node i's links are linkFirst[i] .. linkFirst[i + 1] - 1: enter local road `linkRoad` at vertex `linkI0`, travelling `linkDir`, `linkS` metres in. */
  linkFirst: Uint32Array;
  linkRoad: Uint16Array | Uint32Array;
  linkI0: Uint16Array | Uint32Array;
  linkDir: Int8Array;
  linkS: Float64Array;
  /** Drivable segments (their first point) by TRAFFIC_CELL cell, and which cells hold a freeway segment. */
  grid: CellGrid;
  gridFreeway: Uint8Array;
}

/** StreetLife's walking graph (scripts/lib/tables.ts lifeGraph). */
export interface LifeTables {
  /** Per road: bit `1 << Kind` set when that kind may use it. */
  mask: Uint8Array;
  /** Per road: sidewalk width per side (m). */
  sidewalk: Float32Array;
  /** Per road end: its node, or -1. */
  endNode: Int32Array;
  /** Node i's road ends (local road * 2 + end) are ends[endsFirst[i]] .. ends[endsFirst[i + 1] - 1]. */
  endsFirst: Uint32Array;
  ends: Uint16Array | Uint32Array;
  /** Per dead-end node: a nearby node to hop to, or -1. */
  hop: Int32Array;
  /** Usable segments (their first point) by LIFE_CELL cell. */
  grid: CellGrid;
}

/** One loaded district's tables. Roads are indexed locally (ascending global id). */
export interface DistrictTables {
  index: number;
  /** Per road: the global road id. */
  roadId: Uint32Array;
  /** Road r's points are start[r] .. start[r + 1] - 1. */
  start: Uint32Array;
  /** x, z (m) per point. */
  pts: Float64Array;
  /** The road each point belongs to; a segment is named by its first point. */
  point: Uint16Array | Uint32Array;
  /** Roadway width (m). */
  width: Float64Array;
  /** 0 footway/service up to 7 motorway. */
  rank: Uint8Array;
  bridge: Uint8Array;
  oneway: Uint8Array;
  /** Index into the map's highway classes (DistrictsMeta.kinds). */
  kind: Uint8Array;
  /** Index into this district's names, -1 when unnamed. */
  name: Int16Array;
  names: NameTable;
  /** StreetLookup's segments (their first point) by LOOKUP_CELL cell, padded by half the roadway plus 4 m. */
  lookup: CellGrid;
  traffic: TrafficTables;
  life: LifeTables;
  /** Segments (their first point) of the streets the encampments can line (src/campsites.ts). */
  camp: Uint16Array | Uint32Array;
  route: RouteOverlay;
  /** Per road, its points (see `roadPoints`) and its distances along (see `roadCum`) as views, made when first asked for. */
  views: Float64Array[];
  cums: Float32Array[];
  /** Raw and decoded bytes held, for the memory stats. */
  bytes: number;
}

/** A district's street names as UTF-8, decoded one at a time when first shown. */
export class NameTable {
  private readonly decoded: string[] = [];
  private static readonly utf8 = new TextDecoder();

  constructor(
    private readonly bytes: Uint8Array,
    private readonly start: Uint32Array,
  ) {}

  get(i: number): string {
    return (this.decoded[i] ??= NameTable.utf8.decode(this.bytes.subarray(this.start[i], this.start[i + 1])));
  }
}

/** Road r's points (x, z pairs) as one view into the district's point table. */
export function roadPoints(t: DistrictTables, r: number): Float64Array {
  return (t.views[r] ??= t.pts.subarray(t.start[r] * 2, t.start[r + 1] * 2));
}

/** Road r's distance along itself (m) at each of its points, as one view. */
export function roadCum(t: DistrictTables, r: number): Float32Array {
  return (t.cums[r] ??= t.traffic.cum.subarray(t.start[r], t.start[r + 1]));
}

/**
 * Planar integer components (x… then z… …) back to interleaved doubles: q / scale is the nearest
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

/** Planar centimetre integers -> interleaved Float32 metres (the build computes the same values). */
export function positions(cm: Int32Array, count: number): Float32Array {
  const out = new Float32Array(count * 3);
  for (let k = 0; k < count; k++) for (let c = 0; c < 3; c++) out[k * 3 + c] = cm[c * count + k] / 100;
  return out;
}

const SECTION_INDEX = new Map<string, number>(DISTRICT_SECTIONS.map((name, k) => [name, k]));

/**
 * View one district blob. Delta-packed sections (offsets, sorted keys, positions) are unpacked and
 * road points and widths divided back into metres; everything else is a view into `buffer`.
 */
export function decodeDistrict(buffer: ArrayBuffer, index: number): DistrictTables {
  const views = readSections(buffer);
  if (views.length !== DISTRICT_SECTIONS.length) throw new Error(`SeaTaxi: district ${index} has ${views.length} sections, expected ${DISTRICT_SECTIONS.length}`);
  let decoded = 0;
  const read = <T extends Int8Array | Int16Array | Uint16Array | Uint8Array | Int32Array | Uint32Array | Float32Array | Float64Array>(name: DistrictSection): T => {
    const view: BufferView = views[SECTION_INDEX.get(name)!];
    if (!view.packed) return viewOf<T>(buffer, view);
    const out = decodeInt32(buffer, view);
    decoded += out.byteLength;
    return (view.packed.signed ? out : new Uint32Array(out.buffer, out.byteOffset, out.length)) as T;
  };
  const grid = (name: 'lookup' | 'traffic.grid' | 'life.grid') => new CellGrid(read(`${name}.keys`), read(`${name}.start`), read(`${name}.items`));
  const roadId = read<Uint32Array>('road.id');
  const pts = exact(read<Int32Array>('road.pts'), ROAD_SCALE, 2);
  const seed = read<Uint32Array>('traffic.seed');
  const phase = new Float32Array(seed.length);
  for (let i = 0; i < seed.length; i++) phase[i] = ((seed[i] * 0.61803398875) % 1) * LIGHT_CYCLE;
  const routeCm = read<Int32Array>('route.pos');
  const routeCount = routeCm.length / 3;
  const route: RouteOverlay = {
    district: index,
    pos: positions(routeCm, routeCount),
    speed: read('route.speed'),
    start: read('route.start'),
    next: read('route.next'),
  };
  const width = exact(read<Uint16Array>('road.width'), ROAD_SCALE);
  decoded += pts.byteLength + width.byteLength + phase.byteLength + route.pos.byteLength;
  return {
    index,
    roadId,
    start: read('road.start'),
    pts,
    point: read('road.point'),
    width,
    rank: read('road.rank'),
    bridge: read('road.bridge'),
    oneway: read('road.oneway'),
    kind: read('road.kind'),
    name: read('road.name'),
    names: new NameTable(read('names.bytes'), read('names.start')),
    lookup: grid('lookup'),
    traffic: {
      limit: read('traffic.limit'),
      freeway: read('traffic.freeway'),
      endNode: read('traffic.endNode'),
      closedEnd: read('traffic.closedEnd'),
      escape: read('traffic.escape'),
      cum: read('traffic.cum'),
      signal: read('traffic.signal'),
      ref: read('traffic.ref'),
      phase,
      linkFirst: read('traffic.linkFirst'),
      linkRoad: read('traffic.linkRoad'),
      linkI0: read('traffic.linkI0'),
      linkDir: read('traffic.linkDir'),
      linkS: read('traffic.linkS'),
      grid: grid('traffic.grid'),
      gridFreeway: read('traffic.gridFreeway'),
    },
    life: {
      mask: read('life.mask'),
      sidewalk: read('life.sidewalk'),
      endNode: read('life.endNode'),
      endsFirst: read('life.endsFirst'),
      ends: read('life.ends'),
      hop: read('life.hop'),
      grid: grid('life.grid'),
    },
    camp: read('camp'),
    route,
    views: new Array<Float64Array>(roadId.length),
    cums: new Array<Float32Array>(roadId.length),
    bytes: buffer.byteLength + decoded,
  };
}
