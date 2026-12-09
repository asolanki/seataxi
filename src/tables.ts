import { decodeInt32, decodePlanes, readSections, viewOf, type BufferView } from './binview';
import type { RouteOverlay } from './routing';

/**
 * A district's tables: the street network, StreetLookup's segment grid, Traffic's junction graph
 * and spawn grid, StreetLife's walking graph and spawn grid and the local route graph, built once
 * at map build time over the whole map (scripts/lib/tables.ts) and cut into
 * the 2 km districts the game streams. The page views them in place; what is cheaper to derive
 * than to download (each point's road, a junction's reference axis, distances along a road) is
 * derived from them, in one pass at decode or per road when first asked for.
 *
 * Road ids are the build's global street index; a road ships with every district it passes within
 * 60 m of, and every copy is the same. Junction and walking nodes ship once, with the district
 * holding their position, and are numbered `district << 16 | local` (see `nodeDistrict`).
 */

/** Road points and widths are tenths of a metre (scripts/lib/streets.ts exportStreets). */
export const ROAD_SCALE = 10;
/** Road height profiles are centimetres, along and up (scripts/lib/streets.ts heightProfile). */
export const PROFILE_SCALE = 100;

/** Cell sizes (m) of the grids: StreetLookup, Traffic spawns, StreetLife spawns. */
export const LOOKUP_CELL = 24;
export const TRAFFIC_CELL = 40;
export const LIFE_CELL = 40;
/**
 * A walking-mask bit above the agent kinds' `1 << Kind`: a shared street, where people walk, stand
 * and cross anywhere across the carriageway (scripts/lib/tables.ts lifeGraph: OSM living and
 * pedestrian streets, and alleys as busy as a shopping street).
 */
export const LIFE_SHARED = 1 << 4;

/** The district a junction or walking node belongs to, and its index there. */
export const nodeDistrict = (node: number) => node >>> 16;
export const nodeLocal = (node: number) => node & 0xffff;

/** A district blob's sections, in the order the build writes them (scripts/lib/tables.ts). */
export const DISTRICT_SECTIONS = [
  'road.id', 'road.start', 'road.pts', 'road.width', 'road.rank', 'road.bridge', 'road.oneway', 'road.kind', 'road.name', 'road.profile.start', 'road.profile',
  'names.bytes', 'names.start',
  'lookup.box', 'lookup.count', 'lookup.items',
  'traffic.limit', 'traffic.freeway', 'traffic.endNode', 'traffic.closedEnd', 'traffic.escape',
  'traffic.signal', 'traffic.seed', 'traffic.linkFirst', 'traffic.linkRoad', 'traffic.linkI0', 'traffic.linkDir', 'traffic.linkS',
  'traffic.grid.box', 'traffic.grid.count', 'traffic.grid.items', 'traffic.gridFreeway',
  'life.mask', 'life.sidewalk', 'life.busy', 'life.walkClosed', 'life.endNode', 'life.endsFirst', 'life.ends', 'life.hop',
  'life.grid.box', 'life.grid.count', 'life.grid.items',
  'route.pos', 'route.speed', 'route.start', 'route.next',
] as const;

export type DistrictSection = (typeof DISTRICT_SECTIONS)[number];

/** Seconds in one signal cycle; a junction's offset into it hashes its index in the whole-map junction graph (Traffic). */
export const LIGHT_CYCLE = 24;

/**
 * A grid over the box of a district's non-empty cells (`box`: first column and row, columns,
 * rows); cell c (row by row) holds `items[start[c]] .. items[start[c + 1] - 1]`, in the order the
 * build met them.
 */
export class CellGrid {
  readonly start: Uint32Array;
  private readonly cx0: number;
  private readonly cz0: number;
  private readonly cols: number;
  private readonly rows: number;

  constructor(box: Int32Array, count: Uint16Array, readonly items: Uint16Array | Uint32Array) {
    [this.cx0, this.cz0, this.cols, this.rows] = box;
    this.start = new Uint32Array(count.length + 1);
    for (let c = 0; c < count.length; c++) this.start[c + 1] = this.start[c] + count[c];
  }

  /** Index of cell (cx, cz) (column and row of the grid's cell size), or -1 when it holds nothing. */
  cell(cx: number, cz: number): number {
    const x = cx - this.cx0;
    const z = cz - this.cz0;
    if (x < 0 || z < 0 || x >= this.cols || z >= this.rows) return -1;
    const c = z * this.cols + x;
    return this.start[c + 1] > this.start[c] ? c : -1;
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
  /** Per node: an OSM signal stands at the junction. */
  signal: Uint8Array;
  /** Per node: x, z of the first link's heading (the signal phases' reference axis), derived at decode. */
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
  /** Per road: bit `1 << Kind` set when that kind may use it, and LIFE_SHARED on a shared street. */
  mask: Uint8Array;
  /** Per road: sidewalk width per side (m). */
  sidewalk: Float32Array;
  /** Per road: its footfall per 100 m (scripts/lib/footfall.ts: shops, food, markets), 0..255. */
  busy: Uint8Array;
  /**
   * Per point: the closed sidewalks of the segment it starts (bit 1 its +n side, offset (-dz, dx)
   * from the road's point order, bit 2 its -n side): a freeway's shoulder, jersey wall, deck edge or water.
   */
  walkClosed: Uint8Array;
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
  /** The road each point belongs to (a segment is named by its first point), derived at decode. */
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
  /**
   * Where a road's surface leaves the terrain grid (a deck, a bore, a stretch lifted over a lower
   * road): road r's height profile is profile[profileStart[r] * 2 ..] up to profileStart[r + 1],
   * (m along its points, height) pairs; none where the grid holds it (see `roadProfile`).
   */
  profileStart: Uint32Array;
  profile: Float64Array;
  names: NameTable;
  /** StreetLookup's segments (their first point) by LOOKUP_CELL cell, padded by half the roadway plus 4 m. */
  lookup: CellGrid;
  traffic: TrafficTables;
  life: LifeTables;
  route: RouteOverlay;
  /** Per road, its points (see `roadPoints`), its distances along (see `roadCum`) and its profile (see `roadProfile`) as views, made when first asked for. */
  views: Float64Array[];
  cums: Float32Array[];
  profiles: (Float64Array | null)[];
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

/**
 * Road r's distance along itself (m) at each of its points, summed in float32 when first asked
 * for, exactly as the build's tables did (scripts/lib/tables.ts once shipped them).
 */
export function roadCum(t: DistrictTables, r: number): Float32Array {
  let cum = t.cums[r];
  if (cum) return cum;
  const first = t.start[r];
  const p = t.pts;
  cum = new Float32Array(t.start[r + 1] - first);
  for (let i = 1, a = first * 2; i < cum.length; i++, a += 2) cum[i] = cum[i - 1] + Math.hypot(p[a + 2] - p[a], p[a + 3] - p[a + 1]);
  t.bytes += cum.byteLength;
  return (t.cums[r] = cum);
}

/** Road r's height profile, (m along, height) pairs as one view, or null where it rides the terrain grid. */
export function roadProfile(t: DistrictTables, r: number): Float64Array | null {
  const view = t.profiles[r];
  if (view !== undefined) return view;
  const a = t.profileStart[r], b = t.profileStart[r + 1];
  return (t.profiles[r] = b > a ? t.profile.subarray(a * 2, b * 2) : null);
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

/** Planar centimetre integers -> interleaved metres, the same doubles the whole-graph router read. */
export function positions(cm: Int32Array, count: number): Float64Array {
  const out = new Float64Array(count * 3);
  for (let k = 0; k < count; k++) for (let c = 0; c < 3; c++) out[k * 3 + c] = cm[c * count + k] / 100;
  return out;
}

const SECTION_INDEX = new Map<string, number>(DISTRICT_SECTIONS.map((name, k) => [name, k]));

/**
 * View one district blob. Packed sections (offsets, road ids, positions; node ids, road
 * indices as byte planes) are unpacked, road points and widths divided back into metres, the grids'
 * cell offsets summed and each point's road and each junction's reference axis derived; everything
 * else is a view into `buffer`.
 */
export function decodeDistrict(buffer: ArrayBuffer, index: number): DistrictTables {
  const views = readSections(buffer);
  if (views.length !== DISTRICT_SECTIONS.length) throw new Error(`SeaTaxi: district ${index} has ${views.length} sections, expected ${DISTRICT_SECTIONS.length}`);
  let decoded = 0;
  const read = <T extends Int8Array | Int16Array | Uint16Array | Uint8Array | Int32Array | Uint32Array | Float32Array | Float64Array>(name: DistrictSection): T => {
    const view: BufferView = views[SECTION_INDEX.get(name)!];
    if (!view.packed) return viewOf<T>(buffer, view);
    if (view.packed.raw) {
      const planes = decodePlanes(buffer, view);
      decoded += planes.byteLength;
      return planes as T;
    }
    const out = decodeInt32(buffer, view);
    decoded += out.byteLength;
    return (view.packed.signed ? out : new Uint32Array(out.buffer, out.byteOffset, out.length)) as T;
  };
  const grid = (name: 'lookup' | 'traffic.grid' | 'life.grid') => {
    const cells = new CellGrid(read(`${name}.box`), read(`${name}.count`), read(`${name}.items`));
    decoded += cells.start.byteLength;
    return cells;
  };
  const roadId = read<Uint32Array>('road.id');
  const start = read<Uint32Array>('road.start');
  const pts = exact(read<Int32Array>('road.pts'), ROAD_SCALE, 2);
  const point = roadId.length <= 0x10000 ? new Uint16Array(start[roadId.length]) : new Uint32Array(start[roadId.length]);
  for (let r = 0; r < roadId.length; r++) point.fill(r, start[r], start[r + 1]);
  const seed = read<Uint32Array>('traffic.seed');
  const phase = new Float32Array(seed.length);
  for (let i = 0; i < seed.length; i++) phase[i] = ((seed[i] * 0.61803398875) % 1) * LIGHT_CYCLE;
  // A junction's reference axis: its first link's heading (scripts/lib/tables.ts addLink), or +x.
  const linkFirst = read<Uint32Array>('traffic.linkFirst');
  const linkRoad = read<Uint16Array | Uint32Array>('traffic.linkRoad');
  const linkI0 = read<Uint16Array | Uint32Array>('traffic.linkI0');
  const linkDir = read<Int8Array>('traffic.linkDir');
  const ref = new Float32Array(seed.length * 2);
  for (let i = 0; i < seed.length; i++) {
    const k = linkFirst[i];
    if (k === linkFirst[i + 1]) {
      ref[i * 2] = 1;
      continue;
    }
    const a = (start[linkRoad[k]] + linkI0[k]) * 2;
    const b = a + linkDir[k] * 2;
    const dx = pts[b] - pts[a];
    const dz = pts[b + 1] - pts[a + 1];
    const len = Math.hypot(dx, dz) || 1;
    ref[i * 2] = dx / len;
    ref[i * 2 + 1] = dz / len;
  }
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
  const profile = exact(read<Int32Array>('road.profile'), PROFILE_SCALE, 2);
  decoded += pts.byteLength + point.byteLength + width.byteLength + profile.byteLength + phase.byteLength + ref.byteLength + route.pos.byteLength;
  const lookup = grid('lookup');
  const trafficGrid = grid('traffic.grid');
  const lifeGrid = grid('life.grid');
  return {
    index,
    roadId,
    start,
    pts,
    point,
    width,
    rank: read('road.rank'),
    bridge: read('road.bridge'),
    oneway: read('road.oneway'),
    kind: read('road.kind'),
    name: read('road.name'),
    profileStart: read('road.profile.start'),
    profile,
    names: new NameTable(read('names.bytes'), read('names.start')),
    lookup,
    traffic: {
      limit: read('traffic.limit'),
      freeway: read('traffic.freeway'),
      endNode: read('traffic.endNode'),
      closedEnd: read('traffic.closedEnd'),
      escape: read('traffic.escape'),
      signal: read('traffic.signal'),
      ref,
      phase,
      linkFirst,
      linkRoad,
      linkI0,
      linkDir,
      linkS: read('traffic.linkS'),
      grid: trafficGrid,
      gridFreeway: read('traffic.gridFreeway'),
    },
    life: {
      mask: read('life.mask'),
      sidewalk: read('life.sidewalk'),
      busy: read('life.busy'),
      walkClosed: read('life.walkClosed'),
      endNode: read('life.endNode'),
      endsFirst: read('life.endsFirst'),
      ends: read('life.ends'),
      hop: read('life.hop'),
      grid: lifeGrid,
    },
    route,
    views: new Array<Float64Array>(roadId.length),
    cums: new Array<Float32Array>(roadId.length),
    profiles: new Array<Float64Array | null>(roadId.length),
    bytes: buffer.byteLength + decoded,
  };
}
