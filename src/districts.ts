/**
 * The street network and the local route graph stream in 2 km districts (the metro build's cells,
 * 4x4 stream tiles each). Each district blob carries the roads that pass within 60 m of it, its
 * traffic-signal poles and its share of the route graph (scripts/lib/districts.ts). Consumers see
 * the union of the loaded districts and are told when roads come and go; the router gets each
 * district's local graph as it attaches.
 */
import { decodeDeltas, decodeInt32, openContainer, viewOf, type BufferView } from './binview';
import type { Clique, RouteBackbone, RouteOverlay, Router } from './routing';

/** One road of the exported street network. `id` is stable across districts (the build's index). */
export interface Road {
  id: number;
  /** Display name ('' = unnamed; see StreetLookup's fallback). */
  name: string;
  /** Rank: 0 service .. 7 motorway (scripts/lib/streets.ts). */
  k: number;
  /** Carriageway width (m). */
  w: number;
  /** 1 = bridge or deck. */
  b: number;
  /** 1 = one-way. */
  o: number;
  /** OSM highway class. */
  h: string;
  /** Polyline, x, z pairs (m). */
  p: number[];
}

export interface DistrictMeta {
  id: string;
  i: number;
  j: number;
  /** Compressed wire size. */
  bytes: number;
  /** Global route-node id range of the district's local nodes. */
  first: number;
  count: number;
}

export interface DistrictsMeta {
  size: number;
  x0: number;
  z0: number;
  list: DistrictMeta[];
}

/** The backbone sections in map.bin (see scripts/build-map.ts). */
export interface RouteMeta {
  transit: number;
  /** Transit positions: whole centimetres, planar x then y then z, delta-packed Int32. */
  pos: BufferView;
  speed: BufferView;
  district: BufferView;
  /** Cross-district hops, planar (from..., to...), delta-packed. */
  cross: BufferView;
  /** Presence bitmask over every district's clique (n x n, district order), concatenated. */
  mask: BufferView;
  /** Kept entries' costs, Int16 byte planes: tenths of a second minus round(length * 20 / 19). */
  cost: BufferView;
  /** Kept entries' lengths, Uint16 byte planes, metres. */
  length: BufferView;
}

export type RoadListener = (added: Road[], removed: Road[]) => void;

/** A district blob, decoded. */
export interface DecodedDistrict {
  index: number;
  roads: Road[];
  signals: { x: number; z: number }[];
  route: RouteOverlay;
  /** Decoded size, for the memory stats. */
  bytes: number;
}

interface DistrictHeader {
  id: string;
  roads: Road[];
  /** x, z pairs. */
  signals: number[];
  graph: { first: number; count: number; pos: BufferView; speed: BufferView; edges: BufferView };
}

/** Planar centimetre integers -> interleaved Float32 metres (the build computes the same values). */
function positions(cm: Int32Array, count: number): Float32Array {
  const out = new Float32Array(count * 3);
  for (let k = 0; k < count; k++) for (let c = 0; c < 3; c++) out[k * 3 + c] = cm[c * count + k] / 100;
  return out;
}

/** Planar (from..., to...) -> interleaved pairs. */
function pairs(planar: Uint32Array): Uint32Array {
  const n = planar.length / 2;
  const out = new Uint32Array(planar.length);
  for (let k = 0; k < n; k++) {
    out[2 * k] = planar[k];
    out[2 * k + 1] = planar[n + k];
  }
  return out;
}

/** The first-drive route graph from map.bin (copies out of `bin`, so the buffer can go). */
export function decodeBackbone(meta: { route: RouteMeta; districts: DistrictsMeta }, bin: ArrayBuffer): RouteBackbone {
  const { route, districts } = meta;
  const n = route.transit;
  const district = viewOf<Uint16Array>(bin, route.district).slice();
  const mask = viewOf<Uint8Array>(bin, route.mask);
  const costPlanes = viewOf<Uint8Array>(bin, route.cost);
  const lengthPlanes = viewOf<Uint8Array>(bin, route.length);
  const kept = lengthPlanes.length / 2;
  const cliques: Clique[] = [];
  let t = 0;
  let bit = 0;
  let entry = 0;
  for (let d = 0; d < districts.list.length; d++) {
    const first = t;
    while (t < n && district[t] === d) t++;
    const m = t - first;
    const cost = new Uint16Array(m * m).fill(0xffff);
    const length = new Uint16Array(m * m).fill(0xffff);
    for (let k = 0; k < m * m; k++, bit++) {
      if (!((mask[bit >> 3] >> (bit & 7)) & 1)) continue;
      const l = lengthPlanes[entry] | (lengthPlanes[kept + entry] << 8);
      const residual = (costPlanes[entry] | (costPlanes[kept + entry] << 8)) << 16 >> 16;
      length[k] = l;
      cost[k] = residual + Math.round((l * 20) / 19);
      entry++;
    }
    cliques.push({ members: Uint32Array.from({ length: m }, (_, k) => first + k), cost, length });
  }
  return {
    pos: positions(decodeInt32(bin, route.pos), n),
    speed: viewOf<Uint8Array>(bin, route.speed).slice(),
    cross: pairs(decodeDeltas(bin, route.cross) as Uint32Array),
    district,
    cliques,
    districts: districts.list.map((d) => ({ first: d.first, count: d.count })),
  };
}

/** One district blob -> roads, signals and the router's overlay. */
export function decodeDistrict(buffer: ArrayBuffer, index: number): DecodedDistrict {
  const { header, base } = openContainer<DistrictHeader>(buffer);
  const g = header.graph;
  const signals: { x: number; z: number }[] = [];
  for (let k = 0; k + 1 < header.signals.length; k += 2) signals.push({ x: header.signals[k], z: header.signals[k + 1] });
  const route: RouteOverlay = {
    district: index,
    pos: positions(decodeInt32(buffer, g.pos, base), g.count),
    speed: viewOf<Uint8Array>(buffer, g.speed, base).slice(),
    edges: pairs(decodeDeltas(buffer, g.edges, base) as Uint32Array),
  };
  return { index, roads: header.roads, signals, route, bytes: buffer.byteLength };
}

/** Rect distance from a point to a district (0 inside). */
function rectDistance(meta: DistrictsMeta, d: DistrictMeta, x: number, z: number): number {
  const x0 = meta.x0 + d.i * meta.size;
  const z0 = meta.z0 + d.j * meta.size;
  return Math.hypot(Math.max(x0 - x, 0, x - (x0 + meta.size)), Math.max(z0 - z, 0, z - (z0 + meta.size)));
}

/** Districts this close (to the district's edge) to the stream focus load; freeway traffic reaches ~820 m. */
export const DISTRICT_LOAD = 1200;
/** ... and are dropped past this, unless a route pins them. */
export const DISTRICT_UNLOAD = 2000;
/** Seconds of travel the focus leads the taxi. */
const LOOKAHEAD = 3;
const MAX_INFLIGHT = 2;
/** A failed fetch waits this long (ms) before it is tried again. */
const RETRY_MS = 4000;

interface Loaded {
  meta: DistrictMeta;
  roads: Road[];
  signals: { x: number; z: number }[];
  bytes: number;
}

export interface DistrictStats {
  total: number;
  loaded: number;
  pending: number;
  inflight: number;
  roads: number;
  routeNodes: number;
  /** Decoded bytes of loaded districts. */
  bytes: number;
  pinned: number;
  /** Longest single attach (decode + router + listeners), ms. */
  worstStep: number;
}

/**
 * Loads the districts around the stream focus, attaches them to the router and the street
 * consumers one per frame, and drops them when far (unless a route still runs through them).
 */
export class Districts {
  private readonly live = new Map<number, Road>();
  private readonly refs = new Map<number, number>();
  /** Union of loaded districts' roads, deduped by id. Live map; do not mutate. */
  readonly roads: ReadonlyMap<number, Road> = this.live;
  /** Bumps on every attach/detach. */
  version = 0;
  private readonly loaded = new Map<number, Loaded>();
  private readonly inflight = new Set<number>();
  private readonly ready: { index: number; buffer: ArrayBuffer }[] = [];
  /** The district being attached a step per frame (see update). */
  private staged: { district: DecodedDistrict; routed: boolean } | null = null;
  private readonly failedAt = new Map<number, number>();
  private readonly listeners = new Set<RoadListener>();
  private readonly pins = new Map<string, Set<number>>();
  private signalCache: { x: number; z: number }[] | null = null;
  private loadRadius = DISTRICT_LOAD;
  private unloadRadius = DISTRICT_UNLOAD;
  private worstStep = 0;
  private fx = 0;
  private fz = 0;
  private lastX = NaN;
  private lastZ = NaN;
  private lastT = 0;

  constructor(
    readonly meta: DistrictsMeta,
    private readonly router: Router,
    private readonly fetchDistrict: (d: DistrictMeta) => Promise<ArrayBuffer>,
    initial: DecodedDistrict[],
  ) {
    for (const d of initial) this.attach(d);
  }

  /** Index of the district containing (x, z), or -1 if the map has none there. */
  indexAt(x: number, z: number): number {
    const i = Math.floor((x - this.meta.x0) / this.meta.size);
    const j = Math.floor((z - this.meta.z0) / this.meta.size);
    return this.meta.list.findIndex((d) => d.i === i && d.j === j);
  }

  /** True when the district containing (x, z) is loaded (no district there counts as loaded). */
  loadedAt(x: number, z: number): boolean {
    const k = this.indexAt(x, z);
    return k < 0 || this.loaded.has(k);
  }

  /** True when every district within `radius` of (x, z) is loaded. */
  covered(x: number, z: number, radius: number): boolean {
    return this.meta.list.every((d, k) => this.loaded.has(k) || rectDistance(this.meta, d, x, z) > radius);
  }

  /** Traffic-signal poles of loaded districts (a pole near an edge may appear twice). */
  signals(): { x: number; z: number }[] {
    this.signalCache ??= [...this.loaded.values()].flatMap((d) => d.signals);
    return this.signalCache;
  }

  onRoads(listener: RoadListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Keep these districts loaded for `owner` (a fare's ends and its route, a challenge course),
   * fetching them now if needed; an empty list releases the owner's pin.
   */
  pin(owner: string, districts: Iterable<number>) {
    const set = new Set<number>();
    for (const d of districts) if (d >= 0 && d < this.meta.list.length) set.add(d);
    if (set.size) this.pins.set(owner, set);
    else this.pins.delete(owner);
  }

  /** Resolve once every given district is loaded (the update loop must be running). */
  async whenLoaded(districts: Iterable<number>): Promise<void> {
    const want = [...districts].filter((d) => d >= 0);
    while (!want.every((d) => this.loaded.has(d))) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 120);
        requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
      });
    }
  }

  setBudget(loadRadius: number, unloadRadius: number) {
    this.loadRadius = loadRadius;
    this.unloadRadius = unloadRadius;
  }

  /** Per frame, with the taxi's position: fetch, attach at most one district, drop the far ones. */
  update(x: number, z: number) {
    const now = performance.now();
    const dt = (now - this.lastT) / 1000;
    if (Number.isFinite(this.lastX) && dt > 0 && dt < 0.5) {
      const vx = (x - this.lastX) / dt;
      const vz = (z - this.lastZ) / dt;
      const speed = Math.hypot(vx, vz);
      // A jump (teleport) is not a velocity.
      const scale = speed > 120 ? 0 : 1;
      this.fx = x + vx * LOOKAHEAD * scale;
      this.fz = z + vz * LOOKAHEAD * scale;
    } else {
      this.fx = x;
      this.fz = z;
    }
    this.lastX = x;
    this.lastZ = z;
    this.lastT = now;
    const pinned = new Set<number>();
    for (const set of this.pins.values()) for (const d of set) pinned.add(d);
    // Fetch the nearest wanted districts first (the taxi's own before its neighbours').
    const wanted: { k: number; dist: number }[] = [];
    this.meta.list.forEach((d, k) => {
      if (this.loaded.has(k) || this.inflight.has(k) || this.staged?.district.index === k || this.ready.some((r) => r.index === k)) return;
      const failed = this.failedAt.get(k);
      if (failed !== undefined && now - failed < RETRY_MS) return;
      const dist = Math.min(rectDistance(this.meta, d, this.fx, this.fz), rectDistance(this.meta, d, x, z));
      if (dist <= this.loadRadius || pinned.has(k)) wanted.push({ k, dist: pinned.has(k) ? Math.min(dist, this.loadRadius) : dist });
    });
    wanted.sort((a, b) => a.dist - b.dist);
    for (const { k } of wanted) {
      if (this.inflight.size >= MAX_INFLIGHT) break;
      this.inflight.add(k);
      this.fetchDistrict(this.meta.list[k])
        .then((buffer) => {
          this.ready.push({ index: k, buffer });
          this.failedAt.delete(k);
        })
        .catch((error) => {
          this.failedAt.set(k, performance.now());
          console.warn(`SeaTaxi: district ${this.meta.list[k].id} failed to load`, error);
        })
        .finally(() => this.inflight.delete(k));
    }
    // One district step per frame, so no frame carries more than one of them: decode, then the
    // router's overlay, then the roads (the street consumers index theirs in their own slices).
    if (this.staged || this.ready.length) {
      const t0 = performance.now();
      if (!this.staged) {
        this.ready.sort((a, b) => rectDistance(this.meta, this.meta.list[a.index], x, z) - rectDistance(this.meta, this.meta.list[b.index], x, z));
        const item = this.ready.shift()!;
        this.staged = { district: decodeDistrict(item.buffer, item.index), routed: false };
      } else if (!this.staged.routed) {
        this.router.attach(this.staged.district.route);
        this.staged.routed = true;
      } else {
        this.attach(this.staged.district);
        this.staged = null;
      }
      this.worstStep = Math.max(this.worstStep, performance.now() - t0);
      return;
    }
    // At most one release per frame as well.
    for (const [k, d] of this.loaded) {
      if (pinned.has(k)) continue;
      const dist = Math.min(rectDistance(this.meta, d.meta, this.fx, this.fz), rectDistance(this.meta, d.meta, x, z));
      if (dist > this.unloadRadius) {
        this.detach(k);
        return;
      }
    }
  }

  private attach(d: DecodedDistrict) {
    if (this.loaded.has(d.index)) return;
    const added: Road[] = [];
    for (const road of d.roads) {
      const n = this.refs.get(road.id) ?? 0;
      this.refs.set(road.id, n + 1);
      if (n === 0) {
        this.live.set(road.id, road);
        added.push(road);
      }
    }
    this.loaded.set(d.index, { meta: this.meta.list[d.index], roads: d.roads, signals: d.signals, bytes: d.bytes });
    this.router.attach(d.route);
    this.signalCache = null;
    this.version++;
    for (const listener of this.listeners) listener(added, []);
  }

  private detach(index: number) {
    const d = this.loaded.get(index);
    if (!d) return;
    const removed: Road[] = [];
    for (const road of d.roads) {
      const n = (this.refs.get(road.id) ?? 1) - 1;
      if (n > 0) {
        this.refs.set(road.id, n);
        continue;
      }
      this.refs.delete(road.id);
      const live = this.live.get(road.id);
      if (live) removed.push(live);
      this.live.delete(road.id);
    }
    this.loaded.delete(index);
    this.router.detach(index);
    this.signalCache = null;
    this.version++;
    for (const listener of this.listeners) listener([], removed);
  }

  stats(): DistrictStats {
    let bytes = 0;
    let routeNodes = 0;
    for (const d of this.loaded.values()) {
      bytes += d.bytes;
      routeNodes += d.meta.count;
    }
    let pinned = 0;
    for (const set of this.pins.values()) pinned += set.size;
    return {
      total: this.meta.list.length,
      loaded: this.loaded.size,
      pending: this.ready.length,
      inflight: this.inflight.size,
      roads: this.live.size,
      routeNodes,
      bytes,
      pinned,
      worstStep: +this.worstStep.toFixed(1),
    };
  }
}
