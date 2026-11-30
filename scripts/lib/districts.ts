/**
 * Districts: the 2 km cells of the metro lattice (scripts/lib/metro.ts, 4x4 stream tiles each)
 * that carry the area-proportional street data the runtime streams instead of shipping in
 * map.json: the street network, the traffic-signal poles and the local route graph.
 *
 * The route graph splits into transit nodes (both ends of every hop that crosses a district edge,
 * plus every place a rider stands) that ship with the first drive, and each district's local
 * nodes. For each district the build also stores a shortcut clique between its transit nodes
 * (cheapest crossing through the district's own streets), so the runtime router (src/routing.ts)
 * finds exactly the whole-graph route whatever is loaded.
 */
import { CELL_M, cellOf, METRO_X0, METRO_Z0 } from './metro.ts';
import { BinWriter, container } from './binpack.ts';
import type { StreetNetwork } from './streets.ts';
import type { Clique, Place, RouteBackbone, RouteGraphData, RouteOverlay } from '../../src/routing.ts';

/** A road joins every district its polyline passes within this of: lookups near an edge still see it. */
const ROAD_MARGIN = 60;
/** Traffic lights within this of a district join it (traffic matches poles to junctions within 15 m). */
const SIGNAL_MARGIN = 30;
/** The slowest a hop is costed at (m/s); mirrors src/routing.ts. */
const MIN_SPEED = 3;
const NONE = 0xffff;

export interface DistrictPlan {
  size: number;
  x0: number;
  z0: number;
  /** Sorted by row then column. */
  list: { id: string; i: number; j: number }[];
  /** Index into `list` of the district at (x, z); -1 when none. */
  at(x: number, z: number): number;
}

const districtKey = (i: number, j: number) => `d${i}_${j}`;

/** The districts that hold any route node or any road (with its margin). */
export function planDistricts(graph: RouteGraphData, streets: StreetNetwork): DistrictPlan {
  const keys = new Map<string, { i: number; j: number }>();
  const add = (i: number, j: number) => keys.set(districtKey(i, j), { i, j });
  for (const [x, , z] of graph.nodes) {
    const c = cellOf(x, z);
    add(c.i, c.j);
  }
  for (const road of streets.roads) for (const { i, j } of roadCells(road.p)) add(i, j);
  const list = [...keys.values()].sort((a, b) => a.j - b.j || a.i - b.i).map(({ i, j }) => ({ id: districtKey(i, j), i, j }));
  const index = new Map(list.map((d, k) => [d.id, k]));
  return {
    size: CELL_M, x0: METRO_X0, z0: METRO_Z0, list,
    at(x, z) {
      const c = cellOf(x, z);
      return index.get(districtKey(c.i, c.j)) ?? -1;
    },
  };
}

/** Lattice cells a polyline passes within ROAD_MARGIN of (segment bounding boxes, padded). */
function roadCells(p: number[]): { i: number; j: number }[] {
  const out = new Map<string, { i: number; j: number }>();
  for (let k = 0; k + 1 < p.length; k += 2) {
    const k2 = Math.min(k + 2, p.length - 2);
    const a = cellOf(Math.min(p[k], p[k2]) - ROAD_MARGIN, Math.min(p[k + 1], p[k2 + 1]) - ROAD_MARGIN);
    const b = cellOf(Math.max(p[k], p[k2]) + ROAD_MARGIN, Math.max(p[k + 1], p[k2 + 1]) + ROAD_MARGIN);
    for (let j = a.j; j <= b.j; j++) for (let i = a.i; i <= b.i; i++) out.set(districtKey(i, j), { i, j });
  }
  return [...out.values()];
}

/** The route graph cut into the first-drive backbone and per-district overlays. */
export interface PartitionedRoutes {
  backbone: RouteBackbone;
  overlays: RouteOverlay[];
  places: Place[];
  /** Old (whole-graph) node id -> new global id. */
  remap: Int32Array;
  /** Position integers (cm) as shipped, per transit node and per overlay (planar x, y, z). */
  transitCm: Int32Array;
  overlayCm: Int32Array[];
  summary: string;
}

/** Positions ship as whole centimetres; this is the exact Float32 the runtime decodes. */
const fromCm = (q: number) => Math.fround(q / 100);

export function partitionRoutes(graph: RouteGraphData, places: { name: string; node: number }[], plan: DistrictPlan): PartitionedRoutes {
  const n = graph.nodes.length;
  const speed = graph.speed ?? [];
  const home = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    home[i] = plan.at(graph.nodes[i][0], graph.nodes[i][2]);
    if (home[i] < 0) throw new Error(`districts: route node ${i} outside every district`);
  }
  const isTransit = new Uint8Array(n);
  for (const [a, b] of graph.edges) if (home[a] !== home[b]) isTransit[a] = isTransit[b] = 1;
  for (const p of places) isTransit[p.node] = 1;
  // Transit ids first (district order, then old id), then each district's local nodes.
  const byDistrict = (filter: (i: number) => boolean) => {
    const out: number[][] = plan.list.map(() => []);
    for (let i = 0; i < n; i++) if (filter(i)) out[home[i]].push(i);
    return out;
  };
  const transitOf = byDistrict((i) => isTransit[i] === 1);
  const localOf = byDistrict((i) => isTransit[i] === 0);
  const remap = new Int32Array(n).fill(-1);
  let next = 0;
  const tStart: number[] = [];
  for (const ids of transitOf) {
    tStart.push(next);
    for (const id of ids) remap[id] = next++;
  }
  const transit = next;
  const districts: { first: number; count: number }[] = [];
  for (const ids of localOf) {
    districts.push({ first: next, count: ids.length });
    for (const id of ids) remap[id] = next++;
  }
  // Positions as whole centimetres and the Float32 the runtime will decode from them; speeds in
  // half m/s (every typical speed the router uses is a multiple of 0.5).
  const cm = (v: number) => Math.round(v * 100);
  const half = (v: number) => {
    const q = Math.round(v * 2);
    if (Math.abs(q / 2 - v) > 1e-6 || q > 255) throw new Error(`districts: speed ${v} is not a half m/s`);
    return q;
  };
  const pos = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) pos[remap[i] * 3 + k] = fromCm(cm(graph.nodes[i][k]));
  const spd = new Float64Array(n);
  for (let i = 0; i < n; i++) spd[remap[i]] = half(speed[i] ?? 10) / 2;
  const planar = (ids: number[]) => {
    const out = new Int32Array(ids.length * 3);
    ids.forEach((id, k) => {
      for (let c = 0; c < 3; c++) out[c * ids.length + k] = cm(graph.nodes[id][c]);
    });
    return out;
  };
  const transitIds = transitOf.flat();
  const transitCm = planar(transitIds);
  const tPos = new Float32Array(transit * 3);
  const tSpeed = new Uint8Array(transit);
  const tDistrict = new Uint16Array(transit);
  for (let t = 0; t < transit; t++) {
    for (let k = 0; k < 3; k++) tPos[t * 3 + k] = pos[t * 3 + k];
    tSpeed[t] = spd[t] * 2;
  }
  transitOf.forEach((ids, d) => ids.forEach((_, k) => { tDistrict[tStart[d] + k] = d; }));

  // Hops, renumbered: across districts to the backbone, inside one to its overlay.
  const cross: number[] = [];
  const inside: [number, number][][] = plan.list.map(() => []);
  for (const [a, b] of graph.edges) {
    const ra = remap[a];
    const rb = remap[b];
    if (home[a] !== home[b]) cross.push(ra, rb);
    else inside[home[a]].push([ra, rb]);
  }
  const sortPairs = (pairs: [number, number][]) => pairs.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const crossPairs = sortPairs(Array.from({ length: cross.length / 2 }, (_, k) => [cross[2 * k], cross[2 * k + 1]] as [number, number]));

  // Hop cost exactly as src/routing.ts computes it from the decoded positions and speeds.
  const hop = (a: number, b: number) => {
    const length = Math.hypot(pos[a * 3] - pos[b * 3], pos[a * 3 + 1] - pos[b * 3 + 1], pos[a * 3 + 2] - pos[b * 3 + 2]);
    return [length / Math.max(MIN_SPEED, (spd[a] + spd[b]) / 2), length];
  };

  // Shortcut cliques: from each transit node, Dijkstra through the district's own hops, stopping
  // at the first transit node reached on each branch (that node continues with its own row).
  const cliques: Clique[] = [];
  let entries = 0;
  let kept = 0;
  // One CSR over every in-district hop (global ids) and per-search scratch stamped by generation.
  const outStart = new Int32Array(n + 1);
  for (const list of inside) for (const [a] of list) outStart[a + 1]++;
  for (let i = 0; i < n; i++) outStart[i + 1] += outStart[i];
  const outNext = new Int32Array(outStart[n]);
  const outCost = new Float64Array(outStart[n]);
  const outLen = new Float64Array(outStart[n]);
  {
    const fill = outStart.slice(0, n);
    for (const list of inside) {
      for (const [a, b] of list) {
        const k = fill[a]++;
        const [c, l] = hop(a, b);
        outNext[k] = b;
        outCost[k] = c;
        outLen[k] = l;
      }
    }
  }
  const best = new Float64Array(n);
  const bestLen = new Float64Array(n);
  const stamp = new Int32Array(n);
  let generation = 0;
  plan.list.forEach((_, d) => {
    const members = transitOf[d].length;
    const first = tStart[d];
    const costs = new Float64Array(members * members).fill(Infinity);
    const lengths = new Float64Array(members * members);
    for (let m = 0; m < members; m++) {
      const source = first + m;
      generation++;
      stamp[source] = generation;
      best[source] = 0;
      bestLen[source] = 0;
      const heap = new MinHeap();
      heap.push(source, 0);
      while (heap.size) {
        const [u, du] = heap.pop();
        if (du > best[u]) continue;
        if (u !== source && u < transit) {
          const k = m * members + (u - first);
          costs[k] = du;
          lengths[k] = bestLen[u];
          continue;
        }
        for (let e = outStart[u]; e < outStart[u + 1]; e++) {
          const v = outNext[e];
          const dv = du + outCost[e];
          if (stamp[v] !== generation || dv < best[v]) {
            stamp[v] = generation;
            best[v] = dv;
            bestLen[v] = bestLen[u] + outLen[e];
            heap.push(v, dv);
          }
        }
      }
    }
    // Quantize (0.1 s, 1 m), then drop every entry a two-step detour through another member beats
    // outright: the router reaches it that way, and the clique ships half as many numbers.
    const cost = new Uint16Array(members * members).fill(NONE);
    const length = new Uint16Array(members * members).fill(NONE);
    for (let k = 0; k < costs.length; k++) {
      if (!Number.isFinite(costs[k])) continue;
      cost[k] = Math.min(NONE - 1, Math.max(1, Math.round(costs[k] * 10)));
      length[k] = Math.min(NONE - 1, Math.round(lengths[k]));
    }
    const pruned = cost.slice();
    for (let s = 0; s < members; s++) {
      for (let v = 0; v < members; v++) {
        const c = cost[s * members + v];
        if (c === NONE) continue;
        entries++;
        for (let w = 0; w < members; w++) {
          if (w === s || w === v) continue;
          const a = cost[s * members + w];
          const b = cost[w * members + v];
          if (a !== NONE && b !== NONE && a + b < c) {
            pruned[s * members + v] = NONE;
            break;
          }
        }
      }
    }
    for (let k = 0; k < pruned.length; k++) {
      if (pruned[k] === NONE) length[k] = NONE;
      else kept++;
    }
    cliques.push({ members: Uint32Array.from({ length: members }, (_, k) => first + k), cost: pruned, length });
  });

  const overlays: RouteOverlay[] = [];
  const overlayCm: Int32Array[] = [];
  plan.list.forEach((_, d) => {
    const ids = localOf[d];
    const { first, count } = districts[d];
    const p = new Float32Array(count * 3);
    const s = new Uint8Array(count);
    for (let k = 0; k < count; k++) {
      for (let c = 0; c < 3; c++) p[k * 3 + c] = pos[(first + k) * 3 + c];
      s[k] = spd[first + k] * 2;
    }
    const pairs = sortPairs(inside[d]);
    const edges = new Uint32Array(pairs.length * 2);
    pairs.forEach(([a, b], k) => { edges[2 * k] = a; edges[2 * k + 1] = b; });
    overlays.push({ district: d, pos: p, speed: s, edges });
    overlayCm.push(planar(ids));
  });

  // Places stand on transit nodes. Their facing is read off the whole graph, as before: the
  // daily shift's start yaw from the first hop leaving the node, a waiting rider's from any hop.
  const firstOut = new Int32Array(n).fill(-1);
  const anyNeighbour = new Int32Array(n).fill(-1);
  for (const [a, b] of graph.edges) {
    if (firstOut[a] < 0) firstOut[a] = b;
    if (anyNeighbour[a] < 0) anyNeighbour[a] = b;
    if (anyNeighbour[b] < 0) anyNeighbour[b] = a;
  }
  const newPlaces: Place[] = places.map((p) => {
    const [x, , z] = graph.nodes[p.node];
    const q = firstOut[p.node] >= 0 ? graph.nodes[firstOut[p.node]] : null;
    const f = anyNeighbour[p.node] >= 0 ? graph.nodes[anyNeighbour[p.node]] : graph.nodes[p.node];
    return {
      name: p.name,
      node: remap[p.node],
      yaw: q ? Math.round(Math.atan2(q[0] - x, q[2] - z) * 1e4) / 1e4 : 0,
      face: [Math.round(f[0] * 100) / 100, Math.round(f[1] * 100) / 100, Math.round(f[2] * 100) / 100],
    };
  });
  const crossFlat = new Uint32Array(crossPairs.length * 2);
  crossPairs.forEach(([a, b], k) => { crossFlat[2 * k] = a; crossFlat[2 * k + 1] = b; });
  const maxLocal = Math.max(...districts.map((d) => d.count));
  return {
    backbone: { pos: tPos, speed: tSpeed, cross: crossFlat, district: tDistrict, cliques, districts },
    overlays,
    places: newPlaces,
    remap,
    transitCm,
    overlayCm,
    summary:
      `districts: route graph ${n} nodes -> ${transit} transit (${places.length} places) + ${n - transit} local in ${plan.list.length} districts ` +
      `(largest ${maxLocal}); ${crossPairs.length} cross hops; cliques ${kept} of ${entries} shortcuts kept`,
  };
}

/** A tiny binary min-heap of (node, priority). */
export class MinHeap {
  private readonly nodes: number[] = [];
  private readonly keys: number[] = [];
  get size() {
    return this.nodes.length;
  }
  push(node: number, key: number) {
    let i = this.nodes.length;
    this.nodes.push(node);
    this.keys.push(key);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= key) break;
      this.nodes[i] = this.nodes[p];
      this.keys[i] = this.keys[p];
      i = p;
    }
    this.nodes[i] = node;
    this.keys[i] = key;
  }
  pop(): [number, number] {
    const top: [number, number] = [this.nodes[0], this.keys[0]];
    const node = this.nodes.pop()!;
    const key = this.keys.pop()!;
    if (this.nodes.length) {
      let i = 0;
      for (;;) {
        let c = i * 2 + 1;
        if (c >= this.nodes.length) break;
        if (c + 1 < this.nodes.length && this.keys[c + 1] < this.keys[c]) c++;
        if (this.keys[c] >= key) break;
        this.nodes[i] = this.nodes[c];
        this.keys[i] = this.keys[c];
        i = c;
      }
      this.nodes[i] = node;
      this.keys[i] = key;
    }
    return top;
  }
}

/** One district's roads (resolved names, stable ids) and signal poles. */
export interface DistrictStreets {
  roads: { id: number; name: string; k: number; w: number; b: number; o: number; h: string; p: number[] }[];
  /** x, z pairs (cm-rounded metres). */
  signals: number[];
}

export function splitStreets(streets: StreetNetwork, signals: { x: number; z: number }[], plan: DistrictPlan): DistrictStreets[] {
  const out: DistrictStreets[] = plan.list.map(() => ({ roads: [], signals: [] }));
  const index = new Map(plan.list.map((d, k) => [d.id, k]));
  streets.roads.forEach((road, id) => {
    const name = road.n >= 0 ? streets.names[road.n] : '';
    for (const { i, j } of roadCells(road.p)) {
      const d = index.get(districtKey(i, j));
      if (d !== undefined) out[d].roads.push({ id, name, k: road.k, w: road.w, b: road.b, o: road.o, h: road.h, p: road.p });
    }
  });
  for (const s of signals) {
    plan.list.forEach((d, k) => {
      const x0 = plan.x0 + d.i * plan.size - SIGNAL_MARGIN;
      const z0 = plan.z0 + d.j * plan.size - SIGNAL_MARGIN;
      const span = plan.size + 2 * SIGNAL_MARGIN;
      if (s.x >= x0 && s.x < x0 + span && s.z >= z0 && s.z < z0 + span) out[k].signals.push(Math.round(s.x * 100) / 100, Math.round(s.z * 100) / 100);
    });
  }
  return out;
}

/** Douglas-Peucker on an x, z polyline (flat pairs), keeping both ends. */
export function simplifyFlat(p: number[], tol: number): number[] {
  const n = p.length / 2;
  if (n <= 2) return p.slice();
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack: [number, number][] = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    if (b <= a + 1) continue;
    const ax = p[2 * a], az = p[2 * a + 1];
    const vx = p[2 * b] - ax, vz = p[2 * b + 1] - az;
    const len = Math.hypot(vx, vz);
    let worst = -1;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const dx = p[2 * i] - ax, dz = p[2 * i + 1] - az;
      const d = len > 0 ? Math.abs(dx * vz - dz * vx) / len : Math.hypot(dx, dz);
      if (d > worst) { worst = d; at = i; }
    }
    if (worst > tol) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(p[2 * i], p[2 * i + 1]);
  return out;
}

/**
 * The full map's road overview away from the taxi: secondary and up (region roads carry no rank,
 * so their class decides), simplified to 2 m and shipped as whole metres in map.bin: per road its
 * rank, width, class and point count, then every point's x and z as delta-packed Int16 planes.
 */
export function packOverview(streets: StreetNetwork, writer: BinWriter) {
  const major = /^(motorway|trunk|primary|secondary)(_link)?$/;
  const roads = streets.roads.filter((r) => r.k >= 4 || major.test(r.h));
  const classes = [...new Set(roads.map((r) => r.h))];
  const attrs = new Uint8Array(roads.length * 3);
  const counts = new Uint16Array(roads.length);
  const xs: number[] = [];
  const zs: number[] = [];
  roads.forEach((r, k) => {
    const p = simplifyFlat(r.p, 2);
    attrs[k * 3] = r.k;
    attrs[k * 3 + 1] = Math.min(255, Math.round(r.w * 4));
    attrs[k * 3 + 2] = classes.indexOf(r.h);
    counts[k] = p.length / 2;
    for (let i = 0; i < p.length; i += 2) {
      xs.push(Math.round(p[i]));
      zs.push(Math.round(p[i + 1]));
    }
  });
  return {
    classes,
    attrs: writer.add('overview.attrs', attrs),
    counts: writer.add('overview.counts', counts),
    x: writer.addDeltas('overview.x', Int16Array.from(xs)),
    z: writer.addDeltas('overview.z', Int16Array.from(zs)),
  };
}

/** Lake rings simplified to 0.5 m, whole decimetres, planar delta-packed Int32 (the planes are flat). */
export function packLakes(rings: [number, number][][], writer: BinWriter) {
  const counts: number[] = [];
  const xs: number[] = [];
  const zs: number[] = [];
  for (const ring of rings) {
    const p = simplifyFlat(ring.flat(), 0.5);
    counts.push(p.length / 2);
    for (let i = 0; i < p.length; i += 2) {
      xs.push(Math.round(p[i] * 10));
      zs.push(Math.round(p[i + 1] * 10));
    }
  }
  return { counts, x: writer.addDeltas('lakes.x', Int32Array.from(xs)), z: writer.addDeltas('lakes.z', Int32Array.from(zs)) };
}

/** One district blob: JSON header (roads, signals, graph section views) + the graph sections. */
export function packDistrict(id: string, i: number, j: number, streets: DistrictStreets, overlay: RouteOverlay, cm: Int32Array, range: { first: number; count: number }): Buffer {
  const writer = new BinWriter();
  const graph = {
    first: range.first,
    count: range.count,
    pos: writer.addDeltas('pos', cm),
    speed: writer.add('speed', overlay.speed),
    // Hops as planar (from..., to...) so the sorted sources delta down to almost nothing.
    edges: writer.addDeltas('edges', planarPairs(overlay.edges)),
  };
  return container({ id, i, j, roads: streets.roads, signals: streets.signals, graph }, writer);
}

/** (a0, b0, a1, b1, ...) -> (a0, a1, ..., b0, b1, ...). */
export function planarPairs(pairs: Uint32Array): Uint32Array {
  const n = pairs.length / 2;
  const out = new Uint32Array(pairs.length);
  for (let k = 0; k < n; k++) {
    out[k] = pairs[2 * k];
    out[n + k] = pairs[2 * k + 1];
  }
  return out;
}
