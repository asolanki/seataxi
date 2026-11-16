export interface RouteGraph {
  /** Road surface positions: x, y, z in meters. */
  nodes: [number, number, number][];
  edges: [number, number][];
}
export interface Place { name: string; node: number }

/** Routing follows shared OSM junctions, never geometric crossings of overpasses. */
export class Router {
  private readonly neighbours: number[][];
  private readonly cost: Float64Array;
  private readonly parent: Int32Array;
  private readonly closed: Uint8Array;
  private readonly heap: number[] = [];
  private readonly scores: number[] = [];

  constructor(readonly graph: RouteGraph) {
    this.neighbours = graph.nodes.map(() => []);
    for (const [a, b] of graph.edges) this.neighbours[a].push(b);
    this.cost = new Float64Array(graph.nodes.length);
    this.parent = new Int32Array(graph.nodes.length);
    this.closed = new Uint8Array(graph.nodes.length);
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
    this.push(from, this.length(from, to));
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
        const cost = this.cost[at] + this.length(at, next);
        if (cost >= this.cost[next]) continue;
        this.cost[next] = cost;
        this.parent[next] = at;
        this.push(next, cost + this.length(next, to));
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
