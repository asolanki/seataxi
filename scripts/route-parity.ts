// Route parity: the whole route graph against the district split the runtime streams (transit nodes,
// shortcut cliques, per-district overlays). For seeded place pairs it routes on the old single
// graph and on the split with (a) nothing loaded, (b) only the two end districts loaded, (c) every
// district loaded, and the fare oracle (Router.ride); every pair must be reachable and within 2 %.
//
//   pnpm exec tsx scripts/route-parity.ts <old map.json with graph/places/streets> [built public/map dir]
//
// With a built map directory the split is decoded from its map.json/map.bin/districts (what the
// game downloads); without, it is cut in memory from the old graph.
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { Router, type RouteBackbone, type RouteGraphData, type RouteOverlay } from '../src/routing.ts';
import { decodeBackbone } from '../src/districts.ts';
import { decodeDistrict } from '../src/tables.ts';
import { MinHeap, partitionRoutes, planDistricts } from './lib/districts.ts';
import type { StreetNetwork } from './lib/streets.ts';

const readMaybeGz = (path: string) => (existsSync(path) ? readFileSync(path) : gunzipSync(readFileSync(`${path}.gz`)));
const [oldPath, builtDir] = process.argv.slice(2);
if (!oldPath) throw new Error('usage: route-parity.ts <old map.json> [built map dir]');
const old = JSON.parse(readMaybeGz(oldPath).toString('utf8')) as { graph: RouteGraphData; places: { name: string; node: number }[]; streets: StreetNetwork };
const N = old.graph.nodes.length;

// ---- reference: A* on the whole graph, the old router's cost (length over mean typical speed) ----
const adj: number[][] = old.graph.nodes.map(() => []);
for (const [a, b] of old.graph.edges) adj[a].push(b);
const speed = old.graph.speed ?? [];
const len = (a: number, b: number) => {
  const p = old.graph.nodes[a];
  const q = old.graph.nodes[b];
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
};
// A loop, not Math.max(...speed): the joined graph's 187k nodes overflow the argument stack.
const fastest = speed.reduce((m, s) => Math.max(m, s), 29);
function reference(from: number, to: number): { cost: number; length: number } | null {
  const cost = new Float64Array(N).fill(Infinity);
  const dist = new Float64Array(N);
  const closed = new Uint8Array(N);
  const open = new MinHeap();
  open.push(from, 0);
  cost[from] = 0;
  const h = (i: number) => len(i, to) / fastest;
  while (open.size) {
    const [u] = open.pop();
    if (closed[u]) continue;
    if (u === to) return { cost: cost[u], length: dist[u] };
    closed[u] = 1;
    for (const v of adj[u]) {
      const l = len(u, v);
      const c = cost[u] + l / Math.max(3, ((speed[u] ?? 10) + (speed[v] ?? 10)) / 2);
      if (c < cost[v]) {
        cost[v] = c;
        dist[v] = dist[u] + l;
        open.push(v, c + h(v));
      }
    }
  }
  return null;
}

// ---- the split ----
let backbone: RouteBackbone;
let overlays: RouteOverlay[];
let placeNode: (oldNode: number, name: string) => number;
if (builtDir) {
  const meta = JSON.parse(readMaybeGz(`${builtDir}/map.json`).toString('utf8'));
  const bin = readMaybeGz(`${builtDir}/map.bin`);
  backbone = decodeBackbone(meta, bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.length));
  overlays = meta.districts.list.map((d: { id: string }, k: number) => {
    const buf = readMaybeGz(`${builtDir}/districts/${d.id}.bin`);
    return decodeDistrict(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length), k).route;
  });
  const byName = new Map<string, number>(meta.places.map((p: { name: string; node: number }) => [p.name, p.node]));
  placeNode = (_, name) => byName.get(name) ?? -1;
} else {
  const plan = planDistricts(old.graph, old.streets);
  const split = partitionRoutes(old.graph, old.places, plan);
  console.log(split.summary);
  backbone = split.backbone;
  overlays = split.overlays;
  placeNode = (n) => split.remap[n];
}
const router = new Router(backbone);

// ---- seeded pairs ----
let seed = 20261129;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const pairs: [number, number][] = [];
while (pairs.length < 200) {
  const a = Math.floor(rand() * old.places.length);
  const b = Math.floor(rand() * old.places.length);
  if (a !== b) pairs.push([a, b]);
}
const districtOf = (id: number) => (id < router.transit ? backbone.district[id] : backbone.districts.findIndex((d) => id >= d.first && id < d.first + d.count));

type Mode = 'none' | 'ends' | 'all' | 'ride';
const results: Record<Mode, { worst: number; outliers: string[]; unreachable: number; ms: number }> = {
  none: { worst: 0, outliers: [], unreachable: 0, ms: 0 },
  ends: { worst: 0, outliers: [], unreachable: 0, ms: 0 },
  all: { worst: 0, outliers: [], unreachable: 0, ms: 0 },
  ride: { worst: 0, outliers: [], unreachable: 0, ms: 0 },
};
let refUnreachable = 0;
let refMs = 0;
const crossings: number[] = [];
for (const [ia, ib] of pairs) {
  const pa = old.places[ia];
  const pb = old.places[ib];
  const t0 = performance.now();
  const ref = reference(pa.node, pb.node);
  refMs += performance.now() - t0;
  if (!ref) { refUnreachable++; continue; }
  const a = placeNode(pa.node, pa.name);
  const b = placeNode(pb.node, pb.name);
  const ends = new Set([districtOf(a), districtOf(b)]);
  for (const mode of ['none', 'ends', 'all', 'ride'] as Mode[]) {
    for (let d = 0; d < overlays.length; d++) {
      const want = mode === 'all' || (mode === 'ends' && ends.has(d));
      if (want && !router.isLoaded(d)) router.attach(overlays[d]);
      else if (!want && router.isLoaded(d)) router.detach(d);
    }
    const t1 = performance.now();
    const got = mode === 'ride' ? router.ride(a, b) : (() => {
      const path = router.route(a, b);
      return { path, distance: path.length ? router.distance(path) : Infinity };
    })();
    const r = results[mode];
    r.ms += performance.now() - t1;
    if (!Number.isFinite(got.distance)) { r.unreachable++; r.outliers.push(`${pa.name} -> ${pb.name}: unreachable`); continue; }
    if (mode === 'all') {
      const ds = new Set(got.path.map(districtOf));
      crossings.push(ds.size);
    }
    const rel = Math.abs(got.distance - ref.length) / Math.max(1, ref.length);
    r.worst = Math.max(r.worst, rel);
    if (rel > 0.02) r.outliers.push(`${pa.name} -> ${pb.name}: ${ref.length.toFixed(0)} m vs ${got.distance.toFixed(0)} m (${(rel * 100).toFixed(1)} %)`);
  }
}
console.log(`reference: ${pairs.length - refUnreachable}/${pairs.length} reachable on the whole graph, ${(refMs / pairs.length).toFixed(1)} ms/route`);
for (const [mode, r] of Object.entries(results)) {
  console.log(`${mode.padEnd(5)} unreachable ${r.unreachable}, worst ${(r.worst * 100).toFixed(2)} %, >2 %: ${r.outliers.length}, ${(r.ms / pairs.length).toFixed(1)} ms/route`);
  for (const line of r.outliers.slice(0, 12)) console.log(`      ${line}`);
}
crossings.sort((x, y) => x - y);
console.log(`districts per route (all loaded): median ${crossings[crossings.length >> 1]}, max ${crossings[crossings.length - 1]}`);
const bad = Object.values(results).some((r) => r.unreachable > 0 || r.outliers.length > 0);
process.exitCode = bad ? 1 : 0;
