import type { RouteGraph } from './tables';

/** A fare stop: its route node, and the node a waiting rider faces (their street's next node). */
export interface Place { name: string; node: number; face: number }

/** The slowest a hop can be costed at (m/s). */
const MIN_SPEED = 3;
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
}

/** Routing follows shared OSM junctions, never geometric crossings of overpasses. */
export class Router {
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
      const d = (pos[i * 3] - x) ** 2 + (pos[i * 3 + 2] - z) ** 2;
      if (d < distance) { distance = d; best = i; }
    }
    return best;
  }

  distance(path: readonly number[]): number {
    const pos = this.graph.pos;
    let total = 0;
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
