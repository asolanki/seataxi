export interface RouteGraph {
  /** Road surface positions: x, y, z in meters. */
  nodes: [number, number, number][];
  edges: [number, number][];
  /**
   * Typical speed (m/s) at each node. A hop costs its length over the mean of its ends' speeds,
   * so a long trip takes I-5 the way a driver would. Optional: a graph without it routes by
   * distance alone, as every graph did before the highways.
   */
  speed?: number[];
}
export interface Place { name: string; node: number }

/** Speed of a node the builder left unlabelled, and the slowest a hop can be costed at. */
const DEFAULT_SPEED = 10;
const MIN_SPEED = 3;

/** Routing follows shared OSM junctions, never geometric crossings of overpasses. */
export class Router {
  private readonly neighbours: number[][];
  private readonly cost: Float64Array;
  private readonly parent: Int32Array;
  private readonly closed: Uint8Array;
  private readonly heap: number[] = [];
  private readonly scores: number[] = [];
  /** Fastest node speed: the admissible scale for A*'s remaining-distance estimate. */
  private readonly fastest: number;

  constructor(readonly graph: RouteGraph) {
    this.neighbours = graph.nodes.map(() => []);
    for (const [a, b] of graph.edges) this.neighbours[a].push(b);
    this.cost = new Float64Array(graph.nodes.length);
    this.parent = new Int32Array(graph.nodes.length);
    this.closed = new Uint8Array(graph.nodes.length);
    this.fastest = graph.speed?.reduce((fast, v) => (v > fast ? v : fast), DEFAULT_SPEED) ?? DEFAULT_SPEED;
  }

  nearest(x: number, z: number): number {
    let best = -1, distance = Infinity;
    for (let i = 0; i < this.graph.nodes.length; i++) {
      const p = this.graph.nodes[i];
      const d = (p[0] - x) ** 2 + (p[2] - z) ** 2;
      if (d < distance) { distance = d; best = i; }
    }
    return best;
  }

  private length(a: number, b: number) {
    const p = this.graph.nodes[a], q = this.graph.nodes[b];
    return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
  }

  /** Seconds to drive one hop: its length over the mean of the two ends' typical speeds. */
  private hop(a: number, b: number) {
    const speed = this.graph.speed;
    if (!speed) return this.length(a, b);
    const mean = ((speed[a] ?? DEFAULT_SPEED) + (speed[b] ?? DEFAULT_SPEED)) / 2;
    return this.length(a, b) / Math.max(MIN_SPEED, mean);
  }

  /** A*'s straight-line estimate at the fastest speed in the graph: never an overestimate. */
  private estimate(a: number, b: number) {
    return this.length(a, b) / this.fastest;
  }

  distance(path: readonly number[]): number {
    let total = 0;
    for (let i = 1; i < path.length; i++) total += this.length(path[i - 1], path[i]);
    return total;
  }

  route(from: number, to: number): number[] {
    if (!this.graph.nodes[from] || !this.graph.nodes[to]) return [];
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
      for (const next of this.neighbours[at]) {
        const cost = this.cost[at] + this.hop(at, next);
        if (cost >= this.cost[next]) continue;
        this.cost[next] = cost;
        this.parent[next] = at;
        this.push(next, cost + this.estimate(next, to));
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
