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
  /** Tenths of a second, 0xffff = no shortcut (unreachable or never the cheapest). */
  cost: Uint16Array;
  /** Metres, same layout. */
  length: Uint16Array;
}

/** The first-drive part of the graph. */
export interface RouteBackbone {
  /** Transit node positions, x y z. */
  pos: Float32Array;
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
  pos: Float32Array;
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
const MIN_SPEED = 3;
<<<<<<< HEAD
const NONE = 0xffff;

interface Loaded {
  district: number;
  first: number;
  count: number;
  /** Search-array slot of local node 0; transit nodes use their own id as slot. */
  base: number;
  pos: Float32Array;
  speed: Uint8Array;
  /** Local node positions as tuples, each made when first asked for. */
  nodes: NodePos[];
  /** CSR over local nodes then the district's transit members (slot = count + member index). */
  start: Uint32Array;
  next: Uint32Array;
=======
/** Side (m) of the nearest-node grid's cells. */
const CELL = 100;
/** Starting points whose routes stay cached: the taxi's node, plus a few pickup places dealt from it. */
const CACHED_SOURCES = 8;

function length(pos: Float64Array, a: number, b: number) {
  return Math.hypot(pos[a * 3] - pos[b * 3], pos[a * 3 + 1] - pos[b * 3 + 1], pos[a * 3 + 2] - pos[b * 3 + 2]);
}

/**
 * One A* search that can stop and pick up again: its scratch arrays are valid for a node only while
 * the node's `seen` stamp is this search's, so starting one never clears them.
 */
class Search {
  from = -1;
  to = -1;
  /** The route once settled (empty if `to` is unreachable); null while the search runs. */
  path: number[] | null = null;
  private readonly cost: Float64Array;
  private readonly parent: Int32Array;
  private readonly seen: Uint32Array;
  private readonly closed: Uint32Array;
  private stamp = 0;
  /** Binary min-heap of (score, node) pairs, interleaved so a comparison and its move share a cache line. */
  private heap = new Float64Array(2048);
  private size = 0;
  private tx = 0;
  private ty = 0;
  private tz = 0;

  /** `hops`: each edge's hop time, worked out on first use (NaN until then), shared by every search. */
  constructor(private readonly graph: RouteGraph, private readonly hops: Float64Array) {
    this.cost = new Float64Array(graph.count);
    this.parent = new Int32Array(graph.count);
    this.seen = new Uint32Array(graph.count);
    this.closed = new Uint32Array(graph.count);
  }

  start(from: number, to: number) {
    const { count, pos } = this.graph;
    this.from = from; this.to = to;
    this.size = 0;
    if (!(from >= 0 && from < count && to >= 0 && to < count)) { this.path = []; return; }
    this.path = null;
    if (++this.stamp === 0xffffffff) { this.seen.fill(0); this.closed.fill(0); this.stamp = 1; }
    this.tx = pos[to * 3]; this.ty = pos[to * 3 + 1]; this.tz = pos[to * 3 + 2];
    this.cost[from] = 0; this.parent[from] = -1; this.seen[from] = this.stamp;
    this.push(from, this.estimate(from));
  }

  /** A*'s straight-line estimate to `to` at the fastest speed in the graph: never an overestimate. */
  private estimate(node: number) {
    const pos = this.graph.pos, n = node * 3;
    return Math.hypot(pos[n] - this.tx, pos[n + 1] - this.ty, pos[n + 2] - this.tz) / this.graph.fastest;
  }

  /** Settle up to `budget` nodes (queue entries popped); returns the budget left, or -1 while still searching. */
  run(budget: number): number {
    if (this.path) return budget;
    const { first, next, pos, speed } = this.graph;
    const { cost, parent, seen, closed, hops, stamp, to } = this;
    while (this.size) {
      if (budget-- <= 0) return -1;
      const at = this.pop();
      if (closed[at] === stamp) continue;
      if (at === to) {
        const path: number[] = [];
        for (let i = at; i !== -1; i = parent[i]) path.push(i);
        this.path = path.reverse();
        return budget;
      }
      closed[at] = stamp;
      for (let e = first[at]; e < first[at + 1]; e++) {
        const node = next[e];
        let hop = hops[e];
        // Seconds to drive the hop: its length over the mean of the two ends' typical speeds.
        if (hop !== hop) hop = hops[e] = length(pos, at, node) / Math.max(MIN_SPEED, (speed[at] + speed[node]) / 2);
        const c = cost[at] + hop;
        if (c >= (seen[node] === stamp ? cost[node] : Infinity)) continue;
        cost[node] = c;
        parent[node] = at;
        seen[node] = stamp;
        this.push(node, c + this.estimate(node));
      }
    }
    this.path = [];
    return budget;
  }

  private push(node: number, score: number) {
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

  private pop(): number {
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
>>>>>>> origin/main
}

/** Routing follows shared OSM junctions, never geometric crossings of overpasses. */
export class Router {
<<<<<<< HEAD
  /** Bumps whenever a district attaches or detaches: routes computed before may now be finer. */
  version = 0;
  readonly transit: number;
  private readonly tNodes: NodePos[] = [];
  private readonly crossStart: Int32Array;
  private readonly crossNext: Uint32Array;
  /** Index of each transit node inside its district's clique. */
  private readonly member: Int32Array;
  private readonly loaded = new Map<number, Loaded>();
  /** Loaded districts sorted by first id, for id -> district lookups. */
  private order: Loaded[] = [];
  private readonly fastest: number;
  // A* state over search slots: transit ids, then every loaded district's local nodes.
  private cost = new Float64Array(0);
  private parent = new Int32Array(0);
  private seen = new Uint32Array(0);
  private closed = new Uint32Array(0);
  private generation = 0;
  private readonly heap: number[] = [];
  private readonly scores: number[] = [];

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
    this.member = new Int32Array(this.transit).fill(-1);
    for (const clique of cliques) clique.members.forEach((id, m) => { this.member[id] = m; });
    let fast = 10;
    for (let i = 0; i < speed.length; i++) fast = Math.max(fast, speed[i] / 2);
    for (let i = 0; i < district.length; i++) if (district[i] >= cliques.length) throw new Error('routing: transit node outside the district list');
    // The highest speed any node can have (motorways): the A* estimate must never overestimate.
    this.fastest = Math.max(fast, 29);
    this.resize();
  }

  /** Add a district's local graph; routes through it stop jumping. */
  attach(overlay: RouteOverlay) {
    if (this.loaded.has(overlay.district)) return;
    const range = this.backbone.districts[overlay.district];
    const { pos, speed, start, next } = overlay;
    this.loaded.set(overlay.district, { district: overlay.district, first: range.first, count: range.count, base: 0, pos, speed, nodes: new Array<NodePos>(range.count), start, next });
    this.reorder();
  }

  /** Drop a district's local graph (its local node ids stop resolving). */
  detach(district: number) {
    if (!this.loaded.delete(district)) return;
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
  }

  private resize() {
    let total = this.transit;
    for (const d of this.order) total += d.count;
    if (this.cost.length >= total) return;
    const size = Math.ceil(total * 1.25);
    this.cost = new Float64Array(size);
    this.parent = new Int32Array(size);
    this.seen = new Uint32Array(size);
    this.closed = new Uint32Array(size);
    this.generation = 0;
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

  private speedOf(id: number): number {
    if (id < this.transit) return this.backbone.speed[id] / 2;
    const d = this.localOf(id)!;
    return d.speed[id - d.first] / 2;
  }

  private slot(id: number): number {
    if (id < this.transit) return id;
    const d = this.localOf(id);
    return d ? d.base + id - d.first : -1;
  }

  /** The nearest node that is resident: transit nodes and loaded districts. */
  nearest(x: number, z: number): number {
    let best = -1;
    let distance = Infinity;
    const pos = this.backbone.pos;
    for (let i = 0; i < this.transit; i++) {
=======
  /** route()'s searches, and prefetch()'s, which route() finishes when it asks for the same ends. */
  private readonly now: Search;
  private readonly ahead: Search;
  /** Routes are a pure function of their ends: the last few sources' routes by destination. */
  private readonly routes = new Map<number, Map<number, readonly number[]>>();
  /** Nodes bucketed by CELL-sized square, in node order within a cell (CSR like the graph). */
  private readonly minX: number;
  private readonly minZ: number;
  private readonly cols: number;
  private readonly rows: number;
  private readonly cellFirst: Int32Array;
  private readonly cellNodes: Int32Array;

  constructor(readonly graph: RouteGraph) {
    const { count, pos } = graph;
    const hops = new Float64Array(graph.next.length).fill(NaN);
    this.now = new Search(graph, hops);
    this.ahead = new Search(graph, hops);
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < count; i++) {
      const x = pos[i * 3], z = pos[i * 3 + 2];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    if (!count) minX = minZ = maxX = maxZ = 0;
    this.minX = minX; this.minZ = minZ;
    this.cols = Math.floor((maxX - minX) / CELL) + 1;
    this.rows = Math.floor((maxZ - minZ) / CELL) + 1;
    const cellOf = new Int32Array(count);
    const first = new Int32Array(this.cols * this.rows + 1);
    for (let i = 0; i < count; i++) {
      const c = Math.floor((pos[i * 3 + 2] - minZ) / CELL) * this.cols + Math.floor((pos[i * 3] - minX) / CELL);
      cellOf[i] = c;
      first[c + 1]++;
    }
    for (let c = 0; c < this.cols * this.rows; c++) first[c + 1] += first[c];
    const fill = first.slice(0, -1);
    const nodes = new Int32Array(count);
    for (let i = 0; i < count; i++) nodes[fill[cellOf[i]]++] = i;
    this.cellFirst = first;
    this.cellNodes = nodes;
  }

  /** The node closest to (x, z) on the ground plane; the lowest-numbered one on a tie. */
  nearest(x: number, z: number): number {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return this.scan(x, z);
    const pos = this.graph.pos, { cols, rows, minX, minZ, cellFirst, cellNodes } = this;
    const cx = Math.min(cols - 1, Math.max(0, Math.floor((x - minX) / CELL)));
    const cz = Math.min(rows - 1, Math.max(0, Math.floor((z - minZ) / CELL)));
    let best = -1, distance = Infinity;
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
            if (d < distance || (d === distance && i < best)) { distance = d; best = i; }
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
      if (bound === Infinity) return best;
      const clear = bound - 1e-6;
      if (best >= 0 && clear > 0 && clear * clear > distance) return best;
    }
  }

  /** nearest() for a point off the number line: what the full scan gives (no node, for NaN or ±Infinity). */
  private scan(x: number, z: number): number {
    const pos = this.graph.pos;
    let best = -1, distance = Infinity;
    for (let i = 0; i < this.graph.count; i++) {
>>>>>>> origin/main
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

<<<<<<< HEAD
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
    if (clique.cost[k] === NONE) return null;
    return [clique.cost[k] / 10, clique.length[k]];
  }

  /** Metres along a route; jumps across unloaded districts count their street length. */
=======
>>>>>>> origin/main
  distance(path: readonly number[]): number {
    const pos = this.graph.pos;
    let total = 0;
<<<<<<< HEAD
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
    if (this.node(id)) this.expand(id, false, (to) => { out.push(to); });
    return out;
  }

  /** Visit every hop out of `id` with its cost in seconds (`oracle`: transit hops and cliques only). */
  private expand(id: number, oracle: boolean, visit: (to: number, seconds: number) => void) {
    if (id < this.transit) {
      for (let k = this.crossStart[id]; k < this.crossStart[id + 1]; k++) {
        const to = this.crossNext[k];
        visit(to, this.hop(id, to));
      }
      const d = this.backbone.district[id];
      const local = oracle ? undefined : this.loaded.get(d);
      if (local) {
        const s = local.count + this.member[id];
        for (let k = local.start[s]; k < local.start[s + 1]; k++) {
          const to = local.next[k];
          visit(to, this.hop(id, to));
        }
        return;
      }
      const clique = this.backbone.cliques[d];
      const n = clique.members.length;
      const row = this.member[id] * n;
      for (let m = 0; m < n; m++) {
        const c = clique.cost[row + m];
        if (c !== NONE) visit(clique.members[m], c / 10);
      }
      return;
    }
    const local = this.localOf(id);
    if (!local) return;
    const s = id - local.first;
    for (let k = local.start[s]; k < local.start[s + 1]; k++) {
      const to = local.next[k];
      visit(to, this.hop(id, to));
    }
  }

  /**
   * The cheapest route from `from` to `to` over what is loaded (jumps across the rest). Empty when
   * either end is not resident or no route exists.
   */
  route(from: number, to: number): number[] {
    return this.search(from, to, false);
  }

  /**
   * A ride's route and length from the first-drive graph alone (transit hops and cliques, never a
   * loaded district), so the same two places always give the same answer: fares and the daily
   * shift's offers must not depend on what happens to be streamed in. Both ends must be transit
   * nodes (places are); anything else falls back to `route`.
   */
  ride(from: number, to: number): { path: number[]; distance: number } {
    if (from >= this.transit || to >= this.transit) {
      const path = this.route(from, to);
      return { path, distance: path.length ? this.distance(path) : Infinity };
    }
    const path = this.search(from, to, true);
    if (!path.length) return { path, distance: Infinity };
    let distance = 0;
    for (let i = 1; i < path.length; i++) {
      const j = this.jump(path[i - 1], path[i]);
      distance += j ? j[1] : this.length(this.tNodes[path[i - 1]], this.tNodes[path[i]]);
    }
    return { path, distance };
  }

  private search(from: number, to: number, oracle: boolean): number[] {
    const target = this.node(to);
    if (!this.node(from) || !target) return [];
    const slot = (id: number) => (oracle ? id : this.slot(id));
    if (++this.generation === 0xffffffff) {
      this.seen.fill(0);
      this.closed.fill(0);
      this.generation = 1;
    }
    const gen = this.generation;
    const cost = this.cost;
    const parent = this.parent;
    const seen = this.seen;
    const closed = this.closed;
    this.heap.length = this.scores.length = 0;
    const s0 = slot(from);
    seen[s0] = gen;
    cost[s0] = 0;
    parent[s0] = -1;
    // Parent links hold node ids (not slots) so the path is read back directly.
    const estimate = (id: number) => {
      const p = this.node(id)!;
      return Math.hypot(p[0] - target[0], p[1] - target[1], p[2] - target[2]) / this.fastest;
    };
    this.push(from, estimate(from));
    let at = -1;
    let atCost = 0;
    const visit = (next: number, seconds: number) => {
      const s = slot(next);
      if (s < 0) return;
      if (closed[s] === gen) return;
      const c = atCost + seconds;
      if (seen[s] === gen && c >= cost[s]) return;
      seen[s] = gen;
      cost[s] = c;
      parent[s] = at;
      this.push(next, c + estimate(next));
    };
    while (this.heap.length) {
      at = this.pop();
      const s = slot(at);
      if (closed[s] === gen) continue;
      if (at === to) {
        const path: number[] = [];
        for (let i = at; i !== -1; i = parent[slot(i)]) path.push(i);
        return path.reverse();
      }
      closed[s] = gen;
      atCost = cost[s];
      this.expand(at, oracle, visit);
    }
    return [];
=======
    for (let i = 1; i < path.length; i++) total += length(pos, path[i - 1], path[i]);
    return total;
  }

  /** The quickest route's nodes, `from` first; empty if `to` is unreachable. Shared: never mutate it. */
  route(from: number, to: number): readonly number[] {
    const hit = this.routes.get(from)?.get(to);
    if (hit) return hit;
    let search = this.ahead;
    if (search.from !== from || search.to !== to) { search = this.now; search.start(from, to); }
    search.run(Infinity);
    return this.keep(from, to, search.path!);
>>>>>>> origin/main
  }

  /**
   * Work toward route(from, to) for at most `budget` settled nodes, so that asking for it later is a
   * cache hit; asking for other ends meanwhile drops the unfinished one. Returns the budget left once
   * the route is ready, or -1 while it is not.
   */
  prefetch(from: number, to: number, budget: number): number {
    if (this.routes.get(from)?.has(to)) return budget;
    const search = this.ahead;
    if (search.from !== from || search.to !== to) search.start(from, to);
    const left = search.run(budget);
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
}
