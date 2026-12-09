/**
 * The street network, its tables and the local route graph stream in 2 km districts (the
 * lattice's squares, 4x4 stream tiles each). Each district blob carries the roads that pass within 60 m
 * of it with their lookup, traffic and street-life tables, and its share of the route graph, all
 * built at map build time (scripts/lib/tables.ts, src/tables.ts). Consumers read the loaded
 * districts' tables in place: a road by its global id (`roadRef`), a junction or walking node in
 * the district its id names, a grid cell in the district under it. The router gets each
 * district's local graph as it attaches.
 */
import { decodeDeltas, decodeFloatPlanes, decodeInt32, viewOf, type BufferView } from './binview';
import type { Clique, RouteBackbone, Router } from './routing';
import { decodeDistrict, positions, roadPoints, roadProfile, type DistrictTables } from './tables';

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
  /** The lattice's columns and rows: a point past its edge belongs to the edge's district. */
  cols: number;
  rows: number;
  /** Roads in the whole map (global ids are 0 .. roads - 1). */
  roads: number;
  /** The OSM highway classes a road's `kind` indexes. */
  kinds: string[];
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
  /** Presence bitmask over every district's clique (n x n, district order), concatenated; the deferred districts' are left out. */
  mask: BufferView;
  /** Kept entries' costs, seconds, Float64 byte planes (exact). */
  cost: BufferView;
  /** Kept entries' lengths, metres, Float64 byte planes (exact). */
  length: BufferView;
  /** A joined map: the districts off the core, whose cliques (mask, entries alike) ride in areas.bin. */
  deferred?: { districts: number[]; mask: BufferView; cost: BufferView; length: BufferView };
}

/** Told after a district attaches (`attached`), and after one leaves (its roads already gone from `roadRef`). */
export type DistrictListener = (district: DistrictTables, attached: boolean) => void;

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

/** The kept entries of `which` districts' cliques (in district order) from one file's mask and entry planes. */
function fillCliques(cliques: Clique[], which: number[], bin: ArrayBuffer, views: { mask: BufferView; cost: BufferView; length: BufferView }) {
  const mask = viewOf<Uint8Array>(bin, views.mask);
  const costs = decodeFloatPlanes(bin, views.cost);
  const lengths = decodeFloatPlanes(bin, views.length);
  let bit = 0;
  let entry = 0;
  for (const d of which) {
    const { cost, length } = cliques[d];
    for (let k = 0; k < cost.length; k++, bit++) {
      if (!((mask[bit >> 3] >> (bit & 7)) & 1)) continue;
      cost[k] = costs[entry];
      length[k] = lengths[entry];
      entry++;
    }
  }
}

/**
 * The first-drive route graph from map.bin (copies out of `bin`, so the buffer can go). On a
 * joined map the deferred districts' cliques stay empty (no jump across them) until
 * `completeBackbone` reads areas.bin; pass `areas` to read both at once.
 */
export function decodeBackbone(meta: { route: RouteMeta; districts: DistrictsMeta }, bin: ArrayBuffer, areas?: ArrayBuffer): RouteBackbone {
  const { route, districts } = meta;
  const n = route.transit;
  const district = viewOf<Uint16Array>(bin, route.district).slice();
  const cliques: Clique[] = [];
  let t = 0;
  for (let d = 0; d < districts.list.length; d++) {
    const first = t;
    while (t < n && district[t] === d) t++;
    const m = t - first;
    cliques.push({ members: Uint32Array.from({ length: m }, (_, k) => first + k), cost: new Float64Array(m * m).fill(Infinity), length: new Float64Array(m * m).fill(Infinity) });
  }
  const later = new Set(route.deferred?.districts);
  fillCliques(cliques, districts.list.flatMap((_, d) => (later.has(d) ? [] : [d])), bin, route);
  const backbone: RouteBackbone = {
    pos: positions(decodeInt32(bin, route.pos), n),
    speed: viewOf<Uint8Array>(bin, route.speed).slice(),
    cross: pairs(decodeDeltas(bin, route.cross) as Uint32Array),
    district,
    cliques,
    districts: districts.list.map((d) => ({ first: d.first, count: d.count })),
  };
  if (areas) completeBackbone(meta, backbone, areas);
  return backbone;
}

/** A joined map's deferred cliques from areas.bin, into a backbone decodeBackbone made (tell its Router: `cliquesArrived`). */
export function completeBackbone(meta: { route: RouteMeta }, backbone: RouteBackbone, areas: ArrayBuffer) {
  const deferred = meta.route.deferred;
  if (deferred) fillCliques(backbone.cliques, deferred.districts, areas, deferred);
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

export interface DistrictStats {
  total: number;
  loaded: number;
  pending: number;
  inflight: number;
  roads: number;
  routeNodes: number;
  /** Bytes the loaded districts hold (blobs and the arrays decoded from them). */
  bytes: number;
  pinned: number;
  /** Longest single district step (decode, router, attach), ms. */
  worstStep: number;
}

/**
 * Loads the districts around the stream focus, attaches them to the router and the street
 * consumers one step per frame, and drops them when far (unless a route still runs through them).
 */
export class Districts {
  /** Loaded districts' tables by district index; null while a district is not loaded. */
  readonly tables: (DistrictTables | null)[];
  /**
   * Per global road id: a loaded copy as `district << 16 | local road`, or -1. Every district
   * passing near a road carries the same copy; this names the first one loaded that still is.
   */
  readonly roadRef: Int32Array;
  /** District index per lattice cell (-1 where the map has none). */
  private readonly lattice: Int16Array;
  private roadCount = 0;
  private readonly inflight = new Set<number>();
  private readonly ready: { index: number; buffer: ArrayBuffer }[] = [];
  /** The district being attached a step per frame (see update). */
  private staged: { district: DistrictTables; routed: boolean } | null = null;
  private readonly failedAt = new Map<number, number>();
  private readonly listeners = new Set<DistrictListener>();
  private readonly pins = new Map<string, Set<number>>();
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
    initial: DistrictTables[],
  ) {
    this.tables = meta.list.map(() => null);
    this.roadRef = new Int32Array(meta.roads).fill(-1);
    this.lattice = new Int16Array(meta.cols * meta.rows).fill(-1);
    meta.list.forEach((d, k) => { this.lattice[d.j * meta.cols + d.i] = k; });
    for (const d of initial) this.attach(d);
  }

  /** Index of the district holding (x, z) (past the lattice's edge, the edge's), or -1 if the map has none there. */
  indexAt(x: number, z: number): number {
    const { meta } = this;
    const i = Math.min(meta.cols - 1, Math.max(0, Math.floor((x - meta.x0) / meta.size)));
    const j = Math.min(meta.rows - 1, Math.max(0, Math.floor((z - meta.z0) / meta.size)));
    return this.lattice[j * meta.cols + i];
  }

  /** The loaded district holding (x, z), or null. */
  at(x: number, z: number): DistrictTables | null {
    const k = this.indexAt(x, z);
    return k < 0 ? null : this.tables[k];
  }

  /** True when the district containing (x, z) is loaded (no district there counts as loaded). */
  loadedAt(x: number, z: number): boolean {
    const k = this.indexAt(x, z);
    return k < 0 || this.tables[k] !== null;
  }

  /** True when every district within `radius` of (x, z) is loaded. */
  covered(x: number, z: number, radius: number): boolean {
    return this.meta.list.every((d, k) => this.tables[k] !== null || rectDistance(this.meta, d, x, z) > radius);
  }

  onChange(listener: DistrictListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---------------------------------------------------------------- roads (by global id; must be loaded)

  /** The district holding the loaded copy of a road. */
  roadTables(id: number): DistrictTables {
    return this.tables[this.roadRef[id] >>> 16]!;
  }

  /** Its points (x, z pairs), as one view into that district's point table. */
  points(id: number): Float64Array {
    const ref = this.roadRef[id];
    return roadPoints(this.tables[ref >>> 16]!, ref & 0xffff);
  }

  width(id: number): number {
    const ref = this.roadRef[id];
    return this.tables[ref >>> 16]!.width[ref & 0xffff];
  }

  /** 0 footway/service up to 7 motorway. */
  rank(id: number): number {
    const ref = this.roadRef[id];
    return this.tables[ref >>> 16]!.rank[ref & 0xffff];
  }

  oneway(id: number): number {
    const ref = this.roadRef[id];
    return this.tables[ref >>> 16]!.oneway[ref & 0xffff];
  }

  bridge(id: number): number {
    const ref = this.roadRef[id];
    return this.tables[ref >>> 16]!.bridge[ref & 0xffff];
  }

  /** Its height profile where its surface leaves the terrain grid ((m along, height) pairs), else null. */
  profile(id: number): Float64Array | null {
    const ref = this.roadRef[id];
    return roadProfile(this.tables[ref >>> 16]!, ref & 0xffff);
  }

  /** The OSM highway class. */
  kind(id: number): string {
    const ref = this.roadRef[id];
    return this.meta.kinds[this.tables[ref >>> 16]!.kind[ref & 0xffff]];
  }

  /** The street name, '' when unnamed. */
  name(id: number): string {
    const ref = this.roadRef[id];
    const t = this.tables[ref >>> 16]!;
    const n = t.name[ref & 0xffff];
    return n < 0 ? '' : t.names.get(n);
  }

  // ---------------------------------------------------------------- loading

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
    while (!want.every((d) => this.tables[d] !== null)) {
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

  /** Per frame, with the taxi's position: fetch, attach at most one district step, drop the far ones. */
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
      if (this.tables[k] || this.inflight.has(k) || this.staged?.district.index === k || this.ready.some((r) => r.index === k)) return;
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
    // router's overlay, then the roads and the street consumers.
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
    for (let k = 0; k < this.tables.length; k++) {
      if (!this.tables[k] || pinned.has(k)) continue;
      const dist = Math.min(rectDistance(this.meta, this.meta.list[k], this.fx, this.fz), rectDistance(this.meta, this.meta.list[k], x, z));
      if (dist > this.unloadRadius) {
        const t0 = performance.now();
        this.detach(k);
        this.worstStep = Math.max(this.worstStep, performance.now() - t0);
        return;
      }
    }
  }

  private attach(d: DistrictTables) {
    if (this.tables[d.index]) return;
    this.tables[d.index] = d;
    const { roadId } = d;
    for (let r = 0; r < roadId.length; r++) {
      if (this.roadRef[roadId[r]] >= 0) continue;
      this.roadRef[roadId[r]] = (d.index << 16) | r;
      this.roadCount++;
    }
    this.router.attach(d.route);
    for (const listener of this.listeners) listener(d, true);
  }

  private detach(index: number) {
    const d = this.tables[index];
    if (!d) return;
    this.tables[index] = null;
    // Roads whose copy was this district's move to another loaded district carrying them, if any.
    let moved = 0;
    for (const id of d.roadId) {
      if (this.roadRef[id] >>> 16 !== index) continue;
      this.roadRef[id] = -1;
      moved++;
    }
    for (const other of this.tables) {
      if (!other || !moved) continue;
      const { roadId } = other;
      for (let r = 0; r < roadId.length; r++) {
        if (this.roadRef[roadId[r]] >= 0) continue;
        this.roadRef[roadId[r]] = (other.index << 16) | r;
        moved--;
      }
    }
    this.roadCount -= moved;
    this.router.detach(index);
    for (const listener of this.listeners) listener(d, false);
  }

  stats(): DistrictStats {
    let bytes = 0;
    let routeNodes = 0;
    let loaded = 0;
    this.tables.forEach((d, k) => {
      if (!d) return;
      loaded++;
      bytes += d.bytes;
      routeNodes += this.meta.list[k].count;
    });
    let pinned = 0;
    for (const set of this.pins.values()) pinned += set.size;
    return {
      total: this.meta.list.length,
      loaded,
      pending: this.ready.length,
      inflight: this.inflight.size,
      roads: this.roadCount,
      routeNodes,
      bytes,
      pinned,
      worstStep: +this.worstStep.toFixed(1),
    };
  }
}
