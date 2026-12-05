import type { RouteGraph } from './tables';

/** A fare stop: its route node, and the node a waiting rider faces (their street's next node). */
export interface Place { name: string; node: number; face: number }

/** The slowest a hop can be costed at (m/s). */
const MIN_SPEED = 3;
/** Side (m) of the nearest-node grid's cells. */
const CELL = 100;
/** Starting points whose routes stay cached: the taxi's node, plus a few pickup places dealt from it. */
const CACHED_SOURCES = 8;

/** Routing follows shared OSM junctions, never geometric crossings of overpasses. */
export class Router {
  /** A* state is valid for a node only while its `seen` stamp is the current search's. */
  private readonly cost: Float64Array;
  private readonly parent: Int32Array;
  private readonly seen: Uint32Array;
  private readonly closed: Uint32Array;
  private stamp = 0;
  private heap = new Int32Array(1024);
  private scores = new Float64Array(1024);
  private size = 0;
  /** Each edge's hop time, worked out on first use (NaN until then). */
  private readonly hops: Float64Array;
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
    this.cost = new Float64Array(count);
    this.parent = new Int32Array(count);
    this.seen = new Uint32Array(count);
    this.closed = new Uint32Array(count);
    this.hops = new Float64Array(graph.next.length).fill(NaN);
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

  private length(a: number, b: number) {
    const pos = this.graph.pos;
    return Math.hypot(pos[a * 3] - pos[b * 3], pos[a * 3 + 1] - pos[b * 3 + 1], pos[a * 3 + 2] - pos[b * 3 + 2]);
  }

  /** Seconds to drive one hop: its length over the mean of the two ends' typical speeds. */
  private hop(a: number, b: number) {
    const speed = this.graph.speed;
    return this.length(a, b) / Math.max(MIN_SPEED, (speed[a] + speed[b]) / 2);
  }

  /** A*'s straight-line estimate at the fastest speed in the graph: never an overestimate. */
  private estimate(a: number, b: number) {
    return this.length(a, b) / this.graph.fastest;
  }

  distance(path: readonly number[]): number {
    let total = 0;
    for (let i = 1; i < path.length; i++) total += this.length(path[i - 1], path[i]);
    return total;
  }

  /** The quickest route's nodes, `from` first; empty if `to` is unreachable. Shared: never mutate it. */
  route(from: number, to: number): readonly number[] {
    let cached = this.routes.get(from);
    const hit = cached?.get(to);
    if (hit) return hit;
    const path = this.astar(from, to);
    if (!cached) {
      if (this.routes.size >= CACHED_SOURCES) this.routes.delete(this.routes.keys().next().value!);
      this.routes.set(from, cached = new Map());
    }
    cached.set(to, path);
    return path;
  }

  private astar(from: number, to: number): number[] {
    const { count, first, next, pos, fastest } = this.graph;
    if (!(from >= 0 && from < count && to >= 0 && to < count)) return [];
    const { cost, parent, seen, closed, hops } = this;
    if (++this.stamp === 0xffffffff) { seen.fill(0); closed.fill(0); this.stamp = 1; }
    const search = this.stamp;
    // estimate(node, to) with `to`'s coordinates held: the same expression, so the same doubles.
    const tx = pos[to * 3], ty = pos[to * 3 + 1], tz = pos[to * 3 + 2];
    this.size = 0;
    cost[from] = 0; parent[from] = -1; seen[from] = search;
    this.push(from, this.estimate(from, to));
    while (this.size) {
      const at = this.pop();
      if (closed[at] === search) continue;
      if (at === to) {
        const path: number[] = [];
        for (let i = at; i !== -1; i = parent[i]) path.push(i);
        return path.reverse();
      }
      closed[at] = search;
      for (let e = first[at]; e < first[at + 1]; e++) {
        const node = next[e];
        let hop = hops[e];
        if (hop !== hop) hop = hops[e] = this.hop(at, node);
        const c = cost[at] + hop;
        if (c >= (seen[node] === search ? cost[node] : Infinity)) continue;
        cost[node] = c;
        parent[node] = at;
        seen[node] = search;
        const n = node * 3;
        this.push(node, c + Math.hypot(pos[n] - tx, pos[n + 1] - ty, pos[n + 2] - tz) / fastest);
      }
    }
    return [];
  }

  private push(node: number, score: number) {
    if (this.size === this.heap.length) {
      const heap = new Int32Array(this.size * 2), scores = new Float64Array(this.size * 2);
      heap.set(this.heap); scores.set(this.scores);
      this.heap = heap; this.scores = scores;
    }
    const heap = this.heap, scores = this.scores;
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (scores[p] <= score) break;
      heap[i] = heap[p]; scores[i] = scores[p]; i = p;
    }
    heap[i] = node; scores[i] = score;
  }

  private pop(): number {
    const heap = this.heap, scores = this.scores;
    const out = heap[0];
    const size = --this.size;
    if (!size) return out;
    const node = heap[size], score = scores[size];
    let i = 0;
    while (i * 2 + 1 < size) {
      let child = i * 2 + 1;
      if (child + 1 < size && scores[child + 1] < scores[child]) child++;
      if (scores[child] >= score) break;
      heap[i] = heap[child]; scores[i] = scores[child]; i = child;
    }
    heap[i] = node; scores[i] = score;
    return out;
  }
}
