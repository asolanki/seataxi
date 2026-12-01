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
  /** Directed hops inside the district (local or transit ends), as global (from, to) pairs. */
  edges: Uint32Array;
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
const NONE = 0xffff;

interface Loaded {
  district: number;
  first: number;
  count: number;
  /** Search-array slot of local node 0; transit nodes use their own id as slot. */
  base: number;
  pos: Float32Array;
  speed: Uint8Array;
  nodes: NodePos[];
  /** CSR over local nodes then the district's transit members (slot = count + member index). */
  start: Int32Array;
  next: Uint32Array;
}

/** Routing follows shared OSM junctions, never geometric crossings of overpasses. */
export class Router {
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
    const clique = this.backbone.cliques[overlay.district];
    const count = range.count;
    const nodes: NodePos[] = new Array(count);
    for (let i = 0; i < count; i++) nodes[i] = [overlay.pos[i * 3], overlay.pos[i * 3 + 1], overlay.pos[i * 3 + 2]];
    const slots = count + clique.members.length;
    const slotOf = (id: number) => (id < this.transit ? count + this.member[id] : id - range.first);
    const start = new Int32Array(slots + 1);
    const { edges } = overlay;
    for (let k = 0; k < edges.length; k += 2) start[slotOf(edges[k]) + 1]++;
    for (let i = 0; i < slots; i++) start[i + 1] += start[i];
    const next = new Uint32Array(edges.length / 2);
    const fill = start.slice(0, slots);
    for (let k = 0; k < edges.length; k += 2) next[fill[slotOf(edges[k])]++] = edges[k + 1];
    const entry: Loaded = { district: overlay.district, first: range.first, count, base: 0, pos: overlay.pos, speed: overlay.speed, nodes, start, next };
    this.loaded.set(overlay.district, entry);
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
    return d ? d.nodes[id - d.first] : undefined;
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
    if (clique.cost[k] === NONE) return null;
    return [clique.cost[k] / 10, clique.length[k]];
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
