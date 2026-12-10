/**
 * Fare routing over a two-level graph that never has to be resident all at once.
 *
 * Node ids are global. The transit nodes [0, transit) are every end of a road hop that crosses a
 * district edge plus every place a rider stands; their positions and the hops between districts
 * ride in map.bin with the first drive. Every other node belongs to one 2 km district and arrives
 * with that district's blob (`attach`), as one contiguous id range.
 *
 * For a district that is not loaded, the build stored a shortcut clique between its transit
 * nodes: the cheapest way across the district from one to the other, through its own streets
 * only, as (seconds, metres). A route therefore costs exactly what it would on the whole graph,
 * whatever is loaded; a step between two transit nodes of an unloaded district is a "jump" whose
 * street geometry appears once the district does.
 */

/** Routing speed (m/s) for pedestrian streets that still have a carriageway. Not a pickup lane. */
export const PEDESTRIAN_ROUTE_SPEED = 4;

/** The whole graph as the build makes it (scripts/lib/routes.ts) before it is cut into districts. */
export interface RouteGraphData {
  /** Road surface positions: x, y, z in meters. */
  nodes: [number, number, number][];
  edges: [number, number][];
  /** Typical speed (m/s) at each node; a hop costs its length over the mean of its ends' speeds. */
  speed?: number[];
}

/** Per district, the shortcut clique between its transit nodes (n x n, row = from). */
export interface Clique {
  /** Global transit ids in this district, ascending. */
  members: Uint32Array;
  /** Seconds, exactly as the whole-graph search sums the same streets; Infinity = no shortcut (unreachable or never the cheapest). */
  cost: Float64Array;
  /** Metres, same layout. */
  length: Float64Array;
}

/** The first-drive part of the graph. */
export interface RouteBackbone {
  /** Transit node positions, x y z. */
  pos: Float64Array;
  /** Transit node typical speeds, half metres per second. */
  speed: Uint8Array;
  /** Directed hops between transit nodes of different districts, as (from, to) pairs. */
  cross: Uint32Array;
  /** District index per transit node (index into `districts`). */
  district: Uint16Array;
  /** One clique per district (same order as `districts`); empty when it has no transit nodes. */
  cliques: Clique[];
  /** Global id range of each district's local nodes, in district order. */
  districts: { first: number; count: number }[];
}

/** One district's share of the graph: its local nodes and every hop inside it. */
export interface RouteOverlay {
  district: number;
  /** Local node positions (ids first .. first + count - 1), x y z. */
  pos: Float64Array;
  /** Local node typical speeds, half metres per second. */
  speed: Uint8Array;
  /**
   * Hops inside the district over search slots (the local nodes, then the district's transit
   * members in clique order): slot s's targets (global ids) are next[start[s]] .. next[start[s + 1] - 1].
   */
  start: Uint32Array;
  next: Uint32Array;
}

export interface Place {
  name: string;
  /** A transit node: its position is always known. */
  node: number;
  /** Heading along the first street leaving the place (the daily shift's start yaw). */
  yaw: number;
  /** A neighbouring road point, to face a waiting rider along their street. */
  face: [number, number, number];
}

export type NodePos = readonly [number, number, number];

/** The slowest a hop is costed at (m/s). */
export const MIN_SPEED = 3;

/** Side (m) of the nearest-node grids' cells. */
const CELL = 100;
/** Starting points whose routes stay cached: the taxi's node, plus a few pickup places dealt from it. */
const CACHED_SOURCES = 8;

/**
 * Nodes bucketed by CELL-sized square, in id order within a cell (CSR): one over the transit nodes,
 * one per loaded district.
 */
interface Grid {
  pos: Float64Array;
  /** Global id of the grid's node 0. */
  first: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  cols: number;
  rows: number;
  cellFirst: Int32Array;
  /** Node indexes (global id - first), cell by cell. */
  cellNodes: Int32Array;
}

function makeGrid(pos: Float64Array, count: number, first: number): Grid {
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < count; i++) {
    const x = pos[i * 3], z = pos[i * 3 + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  if (!count) minX = minZ = maxX = maxZ = 0;
  const cols = Math.floor((maxX - minX) / CELL) + 1;
  const rows = Math.floor((maxZ - minZ) / CELL) + 1;
  const cellOf = new Int32Array(count);
  const cellFirst = new Int32Array(cols * rows + 1);
  for (let i = 0; i < count; i++) {
    const c = Math.floor((pos[i * 3 + 2] - minZ) / CELL) * cols + Math.floor((pos[i * 3] - minX) / CELL);
    cellOf[i] = c;
    cellFirst[c + 1]++;
  }
  for (let c = 0; c < cols * rows; c++) cellFirst[c + 1] += cellFirst[c];
  const fill = cellFirst.slice(0, -1);
  const cellNodes = new Int32Array(count);
  for (let i = 0; i < count; i++) cellNodes[fill[cellOf[i]]++] = i;
  return { pos, first, minX, minZ, maxX, maxZ, cols, rows, cellFirst, cellNodes };
}

/** The best node so far of a nearest() query, across grids. */
interface Nearest { best: number; distance: number }

/**
 * Improve `q` with the grid's node closest to (x, z) on the ground plane, the lowest id on a tie:
 * rings of cells outward until every cell left is farther than the best node.
 */
function searchGrid(g: Grid, x: number, z: number, q: Nearest) {
  const { pos, first, cols, rows, minX, minZ, cellFirst, cellNodes } = g;
  const cx = Math.min(cols - 1, Math.max(0, Math.floor((x - minX) / CELL)));
  const cz = Math.min(rows - 1, Math.max(0, Math.floor((z - minZ) / CELL)));
  for (let r = 0; ; r++) {
    const x0 = Math.max(0, cx - r), x1 = Math.min(cols - 1, cx + r);
    const z0 = Math.max(0, cz - r), z1 = Math.min(rows - 1, cz + r);
    // Ring r: the square's edge cells (the one cell when r = 0); inner rows only at both ends.
    for (let gz = z0; gz <= z1; gz++) {
      const full = gz === cz - r || gz === cz + r;
      for (let gx = full ? x0 : cx - r; gx <= x1; gx += full ? 1 : 2 * r) {
        if (gx < 0) continue;
        const c = gz * cols + gx;
        for (let k = cellFirst[c]; k < cellFirst[c + 1]; k++) {
          const i = cellNodes[k];
          const d = (pos[i * 3] - x) ** 2 + (pos[i * 3 + 2] - z) ** 2;
          if (d < q.distance || (d === q.distance && first + i < q.best)) { q.distance = d; q.best = first + i; }
        }
      }
    }
    // Every cell not yet searched lies past one of the square's open sides: stop once the
    // nearest such side is farther than the best node (with room for rounding, so no tie hides).
    let bound = Infinity;
    if (x0 > 0) bound = Math.min(bound, x - (minX + x0 * CELL));
    if (x1 < cols - 1) bound = Math.min(bound, minX + (x1 + 1) * CELL - x);
    if (z0 > 0) bound = Math.min(bound, z - (minZ + z0 * CELL));
    if (z1 < rows - 1) bound = Math.min(bound, minZ + (z1 + 1) * CELL - z);
    if (bound === Infinity) return;
    const clear = bound - 1e-6;
    if (q.best >= 0 && clear > 0 && clear * clear > q.distance) return;
  }
}

interface Loaded {
  district: number;
  first: number;
  count: number;
  /** Search-array slot of local node 0; transit nodes use their own id as slot. */
  base: number;
  pos: Float64Array;
  speed: Uint8Array;
  /** Local node positions as tuples, each made when first asked for. */
  nodes: NodePos[];
  /** CSR over local nodes then the district's transit members (slot = count + member index). */
  start: Uint32Array;
  next: Uint32Array;
  /** Each hop's seconds (same layout as `next`), worked out on first use (NaN until then). */
  hops: Float64Array;
  grid: Grid;
}

/**
 * One A* search that can stop and pick up again. Its scratch arrays are indexed by search slot and
 * valid for a slot only while the slot's `seen` stamp is this search's, so starting one never
 * clears them. A search is dropped (`reset`) whenever districts come or go, as slots move.
 */
class Search {
  from = -1;
  to = -1;
  /** Over transit hops and cliques only (Router.ride). */
  oracle = false;
  /** The route once settled (empty if `to` is unreachable); null while the search runs. */
  path: number[] | null = null;
  cost = new Float64Array(0);
  /** Node ids (not slots), so the path is read back directly. */
  parent = new Int32Array(0);
  seen = new Uint32Array(0);
  closed = new Uint32Array(0);
  stamp = 0;
  /** Binary min-heap of (score, node) pairs, interleaved so a comparison and its move share a cache line. */
  private heap = new Float64Array(2048);
  size = 0;
  tx = 0;
  ty = 0;
  tz = 0;

  resize(size: number) {
    this.cost = new Float64Array(size);
    this.parent = new Int32Array(size);
    this.seen = new Uint32Array(size);
    this.closed = new Uint32Array(size);
    this.stamp = 0;
  }

  reset() {
    this.from = this.to = -1;
    this.path = null;
    this.size = 0;
  }

  push(node: number, score: number) {
    if (this.size * 2 === this.heap.length) {
      const grown = new Float64Array(this.heap.length * 2);
      grown.set(this.heap);
      this.heap = grown;
    }
    const heap = this.heap;
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p * 2] <= score) break;
      heap[i * 2] = heap[p * 2]; heap[i * 2 + 1] = heap[p * 2 + 1]; i = p;
    }
    heap[i * 2] = score; heap[i * 2 + 1] = node;
  }

  pop(): number {
    const heap = this.heap;
    const out = heap[1];
    const size = --this.size;
    if (!size) return out;
    const score = heap[size * 2], node = heap[size * 2 + 1];
    let i = 0;
    while (i * 2 + 1 < size) {
      let child = i * 2 + 1;
      if (child + 1 < size && heap[child * 2 + 2] < heap[child * 2]) child++;
      if (heap[child * 2] >= score) break;
      heap[i * 2] = heap[child * 2]; heap[i * 2 + 1] = heap[child * 2 + 1]; i = child;
    }
    heap[i * 2] = score; heap[i * 2 + 1] = node;
    return out;
  }
}

/** Routing follows shared OSM junctions, never geometric crossings of overpasses. */
export class Router {
  /** Bumps whenever a district attaches or detaches, or deferred cliques arrive: routes computed before may now be finer. */
  version = 0;
  readonly transit: number;
  private readonly tNodes: NodePos[] = [];
  private readonly crossStart: Int32Array;
  private readonly crossNext: Uint32Array;
  /** Each cross-district hop's seconds (same layout as `crossNext`), worked out on first use. */
  private readonly crossHops: Float64Array;
  /** Index of each transit node inside its district's clique. */
  private readonly member: Int32Array;
  private readonly tGrid: Grid;
  private readonly query: Nearest = { best: -1, distance: Infinity };
  private readonly loaded = new Map<number, Loaded>();
  /** Loaded districts sorted by first id, for id -> district lookups. */
  private order: Loaded[] = [];
  private readonly fastest: number;
  /** Search slots the scratch arrays hold: transit ids, then every loaded district's local nodes. */
  private capacity = 0;
  /** route()'s searches (and ride()'s), and prefetch()'s, which route() finishes when it asks for the same ends. */
  private readonly now = new Search();
  private readonly ahead = new Search();
  /** within()'s queue. */
  private readonly around = new Search();
  /** Routes are a pure function of their ends and what is loaded: the last few sources' routes by destination. */
  private readonly routes = new Map<number, Map<number, readonly number[]>>();

  constructor(readonly backbone: RouteBackbone) {
    const { pos, speed, cross, district, cliques } = backbone;
    this.transit = speed.length;
    for (let i = 0; i < this.transit; i++) this.tNodes.push([pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]]);
    // Cross-district hops as CSR.
    this.crossStart = new Int32Array(this.transit + 1);
    for (let k = 0; k < cross.length; k += 2) this.crossStart[cross[k] + 1]++;
    for (let i = 0; i < this.transit; i++) this.crossStart[i + 1] += this.crossStart[i];
    this.crossNext = new Uint32Array(cross.length / 2);
    const fill = this.crossStart.slice(0, this.transit);
    for (let k = 0; k < cross.length; k += 2) this.crossNext[fill[cross[k]]++] = cross[k + 1];
    this.crossHops = new Float64Array(this.crossNext.length).fill(NaN);
    this.member = new Int32Array(this.transit).fill(-1);
    for (const clique of cliques) clique.members.forEach((id, m) => { this.member[id] = m; });
    let fast = 10;
    for (let i = 0; i < speed.length; i++) fast = Math.max(fast, speed[i] / 2);
    for (let i = 0; i < district.length; i++) if (district[i] >= cliques.length) throw new Error('routing: transit node outside the district list');
    // The highest speed any node can have (motorways): the A* estimate must never overestimate.
    this.fastest = Math.max(fast, 29);
    this.tGrid = makeGrid(pos, this.transit, 0);
    this.resize();
  }

  /** Add a district's local graph; routes through it stop jumping. */
  attach(overlay: RouteOverlay) {
    if (this.loaded.has(overlay.district)) return;
    const range = this.backbone.districts[overlay.district];
    const { pos, speed, start, next } = overlay;
    const hops = new Float64Array(next.length).fill(NaN);
    const grid = makeGrid(pos, range.count, range.first);
    this.loaded.set(overlay.district, { district: overlay.district, first: range.first, count: range.count, base: 0, pos, speed, nodes: new Array<NodePos>(range.count), start, next, hops, grid });
    this.reorder();
  }

  /** Drop a district's local graph (its local node ids stop resolving). */
  detach(district: number) {
    if (!this.loaded.delete(district)) return;
    this.reorder();
  }

  /** A joined map's deferred cliques are now in the backbone (src/districts.ts completeBackbone): routes may cross those districts unloaded. */
  cliquesArrived() {
    this.reorder();
  }

  isLoaded(district: number): boolean {
    return this.loaded.has(district);
  }

  /** The district a node belongs to (loaded or not); -1 for an unknown id. */
  districtOf(id: number): number {
    if (id >= 0 && id < this.transit) return this.backbone.district[id];
    const list = this.backbone.districts;
    let lo = 0;
    let hi = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (id < list[mid].first) hi = mid - 1;
      else if (id >= list[mid].first + list[mid].count) lo = mid + 1;
      else return mid;
    }
    return -1;
  }

  private reorder() {
    // Empty districts share their `first` with the next one; they resolve nothing, so keep them out.
    this.order = [...this.loaded.values()].filter((d) => d.count > 0).sort((a, b) => a.first - b.first);
    let base = this.transit;
    for (const d of this.order) {
      d.base = base;
      base += d.count;
    }
    this.resize();
    this.version++;
    // Slots moved and routes may now be finer: nothing cached or half-searched still holds.
    this.routes.clear();
    this.now.reset();
    this.ahead.reset();
  }

  private resize() {
    let total = this.transit;
    for (const d of this.order) total += d.count;
    if (this.capacity >= total) return;
    this.capacity = Math.ceil(total * 1.25);
    this.now.resize(this.capacity);
    this.ahead.resize(this.capacity);
  }

  /** The loaded district holding a local node id, or undefined. */
  private localOf(id: number): Loaded | undefined {
    let lo = 0;
    let hi = this.order.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const d = this.order[mid];
      if (id < d.first) hi = mid - 1;
      else if (id >= d.first + d.count) lo = mid + 1;
      else return d;
    }
    return undefined;
  }

  /** Position of a node, or undefined when its district is not loaded. */
  node(id: number): NodePos | undefined {
    if (id >= 0 && id < this.transit) return this.tNodes[id];
    const d = this.localOf(id);
    if (!d) return undefined;
    const i = id - d.first;
    return (d.nodes[i] ??= [d.pos[i * 3], d.pos[i * 3 + 1], d.pos[i * 3 + 2]]);
  }

  /** Typical speed (m/s) at a resident node. */
  speedOf(id: number): number {
    if (id < this.transit) return this.backbone.speed[id] / 2;
    const d = this.localOf(id)!;
    return d.speed[id - d.first] / 2;
  }

  private slot(id: number): number {
    if (id < this.transit) return id;
    const d = this.localOf(id);
    return d ? d.base + id - d.first : -1;
  }

  /** The nearest node that is resident (transit nodes and loaded districts); the lowest id on a tie. */
  nearest(x: number, z: number): number {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return this.scan(x, z);
    const q = this.query;
    q.best = -1;
    q.distance = Infinity;
    searchGrid(this.tGrid, x, z, q);
    for (const d of this.order) {
      // A district whose box is already farther than the best node holds nothing nearer.
      const g = d.grid;
      const dx = Math.max(g.minX - x, 0, x - g.maxX);
      const dz = Math.max(g.minZ - z, 0, z - g.maxZ);
      if (dx * dx + dz * dz > q.distance) continue;
      searchGrid(g, x, z, q);
    }
    return q.best;
  }

  /** nearest() for a point off the number line: what the full scan gives (no node, for NaN or ±Infinity). */
  private scan(x: number, z: number): number {
    let best = -1;
    let distance = Infinity;
    const pos = this.backbone.pos;
    for (let i = 0; i < this.transit; i++) {
      const d = (pos[i * 3] - x) ** 2 + (pos[i * 3 + 2] - z) ** 2;
      if (d < distance) { distance = d; best = i; }
    }
    for (const dist of this.order) {
      const p = dist.pos;
      for (let i = 0; i < dist.count; i++) {
        const d = (p[i * 3] - x) ** 2 + (p[i * 3 + 2] - z) ** 2;
        if (d < distance) { distance = d; best = dist.first + i; }
      }
    }
    return best;
  }

  private length(a: NodePos, b: NodePos) {
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  }

  /** Seconds to drive one hop: its length over the mean of the two ends' typical speeds. */
  private hop(a: number, b: number) {
    const mean = (this.speedOf(a) + this.speedOf(b)) / 2;
    return this.length(this.node(a)!, this.node(b)!) / Math.max(MIN_SPEED, mean);
  }

  /**
   * The clique entry a -> b of an unloaded district, as [seconds, metres], or null. Both ends must
   * be transit nodes of the same district.
   */
  private jump(a: number, b: number): [number, number] | null {
    if (a >= this.transit || b >= this.transit) return null;
    const d = this.backbone.district[a];
    if (d !== this.backbone.district[b]) return null;
    const clique = this.backbone.cliques[d];
    const k = this.member[a] * clique.members.length + this.member[b];
    if (clique.cost[k] === Infinity) return null;
    return [clique.cost[k], clique.length[k]];
  }

  /** Metres along a route; jumps across unloaded districts count their street length. */
  distance(path: readonly number[]): number {
    let total = 0;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1];
      const b = path[i];
      const pa = this.node(a);
      const pb = this.node(b);
      if (a < this.transit && b < this.transit && this.backbone.district[a] === this.backbone.district[b] && !this.loaded.has(this.backbone.district[a])) {
        const j = this.jump(a, b);
        if (j) { total += j[1]; continue; }
      }
      if (pa && pb) total += this.length(pa, pb);
    }
    return total;
  }

  /** The nodes one hop out of `id` over what is loaded (a jump's far end where its district is not). */
  neighbours(id: number): number[] {
    const out: number[] = [];
    if (!this.node(id)) return out;
    const local = id < this.transit ? this.loaded.get(this.backbone.district[id]) : this.localOf(id);
    if (id < this.transit) {
      for (let k = this.crossStart[id]; k < this.crossStart[id + 1]; k++) out.push(this.crossNext[k]);
      if (!local) {
        const clique = this.backbone.cliques[this.backbone.district[id]];
        const n = clique.members.length;
        const row = this.member[id] * n;
        for (let m = 0; m < n; m++) if (clique.cost[row + m] !== Infinity) out.push(clique.members[m]);
        return out;
      }
    }
    const s = id < this.transit ? local!.count + this.member[id] : id - local!.first;
    for (let k = local!.start[s]; k < local!.start[s + 1]; k++) out.push(local!.next[k]);
    return out;
  }

  /**
   * The nodes one hop from `id` either way over what is loaded: out of it (neighbours) and into it,
   * so a one-way street's way in counts too. Empty when `id` is not resident.
   */
  linked(id: number): number[] {
    const out = this.neighbours(id);
    if (!this.node(id)) return out;
    if (id < this.transit) {
      for (let a = 0; a < this.transit; a++) {
        for (let k = this.crossStart[a]; k < this.crossStart[a + 1]; k++) if (this.crossNext[k] === id) out.push(a);
      }
    }
    const d = id < this.transit ? this.loaded.get(this.backbone.district[id]) : this.localOf(id);
    if (d) {
      const members = this.backbone.cliques[d.district].members;
      const slots = d.start.length - 1;
      for (let s = 0; s < slots; s++) {
        for (let k = d.start[s]; k < d.start[s + 1]; k++) if (d.next[k] === id) out.push(s < d.count ? d.first + s : members[s - d.count]);
      }
    }
    return out;
  }

  /** Every resident node (transit nodes, then each loaded district's) with its position and typical speed (m/s). */
  forEachResident(visit: (id: number, x: number, y: number, z: number, speed: number) => void) {
    const { pos, speed } = this.backbone;
    for (let i = 0; i < this.transit; i++) visit(i, pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2], speed[i] / 2);
    for (const d of this.order) {
      for (let i = 0; i < d.count; i++) visit(d.first + i, d.pos[i * 3], d.pos[i * 3 + 1], d.pos[i * 3 + 2], d.speed[i] / 2);
    }
  }

  /**
   * Every node within `max` metres of `from` by road over what is loaded (never across an unloaded
   * district's jump), with its distance. Empty when `from` is not resident.
   */
  within(from: number, max: number): Map<number, number> {
    const out = new Map<number, number>();
    if (!this.node(from)) return out;
    const heap = this.around;
    heap.size = 0;
    out.set(from, 0);
    heap.push(from, 0);
    const done = new Set<number>();
    while (heap.size) {
      const id = heap.pop();
      if (done.has(id)) continue;
      done.add(id);
      const d = out.get(id)!;
      const p = this.node(id)!;
      const unloaded = id < this.transit && !this.loaded.has(this.backbone.district[id]) ? this.backbone.district[id] : -1;
      for (const next of this.neighbours(id)) {
        if (unloaded >= 0 && next < this.transit && this.backbone.district[next] === unloaded) continue;
        const q = this.node(next);
        if (!q) continue;
        const nd = d + this.length(p, q);
        if (nd > max || nd >= (out.get(next) ?? Infinity)) continue;
        out.set(next, nd);
        heap.push(next, nd);
      }
    }
    return out;
  }

  /**
   * The cheapest route from `from` to `to` over what is loaded (jumps across the rest), `from`
   * first. Empty when either end is not resident or no route exists. Shared: never mutate it.
   * With `avoid`, the cheapest that never passes that node, settling at most `budget` nodes (empty
   * if that is not enough; not cached).
   */
  route(from: number, to: number, avoid = -1, budget = Infinity): readonly number[] {
    if (avoid >= 0) {
      const search = this.now;
      this.start(search, from, to, false);
      if (!search.path && avoid !== from && avoid !== to && this.node(avoid)) search.closed[this.slot(avoid)] = search.stamp;
      if (this.run(search, budget) < 0) search.reset();
      return search.path ?? [];
    }
    const hit = this.routes.get(from)?.get(to);
    if (hit) return hit;
    let search = this.ahead;
    if (search.from !== from || search.to !== to || search.oracle) { search = this.now; this.start(search, from, to, false); }
    this.run(search, Infinity);
    return this.keep(from, to, search.path!);
  }

  /**
   * Work toward route(from, to) for at most `budget` settled nodes, so that asking for it later is a
   * cache hit; asking for other ends meanwhile, or a district coming or going, drops the unfinished
   * one. Returns the budget left once the route is ready, or -1 while it is not.
   */
  prefetch(from: number, to: number, budget: number): number {
    if (this.routes.get(from)?.has(to)) return budget;
    const search = this.ahead;
    if (search.from !== from || search.to !== to || search.oracle) this.start(search, from, to, false);
    const left = this.run(search, budget);
    if (left >= 0) this.keep(from, to, search.path!);
    return left;
  }

  private keep(from: number, to: number, path: readonly number[]) {
    let cached = this.routes.get(from);
    if (!cached) {
      if (this.routes.size >= CACHED_SOURCES) this.routes.delete(this.routes.keys().next().value!);
      this.routes.set(from, cached = new Map());
    }
    cached.set(to, path);
    return path;
  }

  /**
   * A ride's route and length from the first-drive graph alone (transit hops and cliques, never a
   * loaded district), so the same two places always give the same answer: fares and the daily
   * shift's offers must not depend on what happens to be streamed in. Both ends must be transit
   * nodes (places are); anything else falls back to `route`.
   */
  ride(from: number, to: number): { path: readonly number[]; distance: number } {
    if (from >= this.transit || to >= this.transit) {
      const path = this.route(from, to);
      return { path, distance: path.length ? this.distance(path) : Infinity };
    }
    const search = this.now;
    this.start(search, from, to, true);
    this.run(search, Infinity);
    const path = search.path!;
    if (!path.length) return { path, distance: Infinity };
    let distance = 0;
    for (let i = 1; i < path.length; i++) {
      const j = this.jump(path[i - 1], path[i]);
      distance += j ? j[1] : this.length(this.tNodes[path[i - 1]], this.tNodes[path[i]]);
    }
    return { path, distance };
  }

  private start(search: Search, from: number, to: number, oracle: boolean) {
    search.from = from; search.to = to; search.oracle = oracle;
    search.size = 0;
    const source = this.node(from);
    const target = this.node(to);
    if (!source || !target) { search.path = []; return; }
    search.path = null;
    if (++search.stamp === 0xffffffff) { search.seen.fill(0); search.closed.fill(0); search.stamp = 1; }
    search.tx = target[0]; search.ty = target[1]; search.tz = target[2];
    const s = oracle ? from : this.slot(from);
    search.cost[s] = 0;
    search.parent[s] = -1;
    search.seen[s] = search.stamp;
    search.push(from, Math.hypot(source[0] - target[0], source[1] - target[1], source[2] - target[2]) / this.fastest);
  }

  /** Relax the hop at -> node (search slot `s`, position pos[i * 3..]) at total cost `c`. */
  private relax(search: Search, at: number, node: number, s: number, c: number, pos: Float64Array, i: number) {
    if (search.closed[s] === search.stamp) return;
    if (search.seen[s] === search.stamp && c >= search.cost[s]) return;
    search.seen[s] = search.stamp;
    search.cost[s] = c;
    search.parent[s] = at;
    // A*'s straight-line estimate to `to` at the fastest speed in the graph: never an overestimate.
    const estimate = Math.hypot(pos[i * 3] - search.tx, pos[i * 3 + 1] - search.ty, pos[i * 3 + 2] - search.tz) / this.fastest;
    search.push(node, c + estimate);
  }

  /** Settle up to `budget` nodes (queue entries popped); returns the budget left, or -1 while still searching. */
  private run(search: Search, budget: number): number {
    if (search.path) return budget;
    const { cost, parent, closed, stamp, to, oracle } = search;
    const T = this.transit;
    const { pos: tpos, district, cliques } = this.backbone;
    const { crossStart, crossNext, crossHops, member } = this;
    while (search.size) {
      if (budget-- <= 0) return -1;
      const at = search.pop();
      const own = at < T ? undefined : this.localOf(at)!;
      const s = own ? own.base + at - own.first : at;
      if (closed[s] === stamp) continue;
      if (at === to) {
        const path: number[] = [];
        for (let i = at; i !== -1; i = parent[oracle ? i : this.slot(i)]) path.push(i);
        search.path = path.reverse();
        return budget;
      }
      closed[s] = stamp;
      const atCost = cost[s];
      let local = own;
      let row: number;
      if (!own) {
        for (let k = crossStart[at]; k < crossStart[at + 1]; k++) {
          const node = crossNext[k];
          let hop = crossHops[k];
          if (hop !== hop) hop = crossHops[k] = this.hop(at, node);
          this.relax(search, at, node, node, atCost + hop, tpos, node);
        }
        const d = district[at];
        local = oracle ? undefined : this.loaded.get(d);
        if (!local) {
          const clique = cliques[d];
          const n = clique.members.length;
          const r = member[at] * n;
          for (let m = 0; m < n; m++) {
            const c = clique.cost[r + m];
            if (c === Infinity) continue;
            const node = clique.members[m];
            this.relax(search, at, node, node, atCost + c, tpos, node);
          }
          continue;
        }
        row = local.count + member[at];
      } else row = at - own.first;
      // Hops inside the district: to its own local nodes, or to its transit members.
      const { start, next, hops, first, base, pos } = local!;
      for (let k = start[row]; k < start[row + 1]; k++) {
        const node = next[k];
        let hop = hops[k];
        if (hop !== hop) hop = hops[k] = this.hop(at, node);
        if (node < T) this.relax(search, at, node, node, atCost + hop, tpos, node);
        else this.relax(search, at, node, base + node - first, atCost + hop, pos, node - first);
      }
    }
    search.path = [];
    return budget;
  }
}
