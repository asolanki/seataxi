import type { RouteGraph } from './tables';

/** A fare stop: its route node, and the node a waiting rider faces (their street's next node). */
export interface Place { name: string; node: number; face: number }

/** The slowest a hop can be costed at (m/s). */
const MIN_SPEED = 3;

/** Routing follows shared OSM junctions, never geometric crossings of overpasses. */
export class Router {
  private readonly cost: Float64Array;
  private readonly parent: Int32Array;
  private readonly closed: Uint8Array;
  private readonly heap: number[] = [];
  private readonly scores: number[] = [];

  constructor(readonly graph: RouteGraph) {
    this.cost = new Float64Array(graph.count);
    this.parent = new Int32Array(graph.count);
    this.closed = new Uint8Array(graph.count);
  }

  nearest(x: number, z: number): number {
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

  route(from: number, to: number): number[] {
    const { count, first, next } = this.graph;
    if (!(from >= 0 && from < count && to >= 0 && to < count)) return [];
    this.cost.fill(Infinity); this.parent.fill(-1); this.closed.fill(0);
    this.heap.length = this.scores.length = 0;
    this.cost[from] = 0;
    this.push(from, this.estimate(from, to));
    while (this.heap.length) {
      const at = this.pop();
      if (this.closed[at]) continue;
      if (at === to) {
        const path: number[] = [];
        for (let i = at; i !== -1; i = this.parent[i]) path.push(i);
        return path.reverse();
      }
      this.closed[at] = 1;
      for (let e = first[at]; e < first[at + 1]; e++) {
        const node = next[e];
        const cost = this.cost[at] + this.hop(at, node);
        if (cost >= this.cost[node]) continue;
        this.cost[node] = cost;
        this.parent[node] = at;
        this.push(node, cost + this.estimate(node, to));
      }
    }
    return [];
  }

  private push(node: number, score: number) {
    let i = this.heap.length;
    this.heap.push(node); this.scores.push(score);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.scores[p] <= score) break;
      this.heap[i] = this.heap[p]; this.scores[i] = this.scores[p]; i = p;
    }
    this.heap[i] = node; this.scores[i] = score;
  }

  private pop(): number {
    const out = this.heap[0];
    const node = this.heap.pop()!, score = this.scores.pop()!;
    if (!this.heap.length) return out;
    let i = 0;
    while (i * 2 + 1 < this.heap.length) {
      let child = i * 2 + 1;
      if (child + 1 < this.heap.length && this.scores[child + 1] < this.scores[child]) child++;
      if (this.scores[child] >= score) break;
      this.heap[i] = this.heap[child]; this.scores[i] = this.scores[child]; i = child;
    }
    this.heap[i] = node; this.scores[i] = score;
    return out;
  }
}
