import { Router, type Place, type RouteGraph } from '../../src/routing.ts';
import type { OsmData } from './mapdata.ts';
import type { Road } from './streets.ts';

const DESTINATIONS = new Set([
  'Pike Place Market', 'Space Needle', 'Seattle Great Wheel', 'Seattle Art Museum',
  'Westlake Park', 'Cal Anderson Park', 'Paramount Theatre', 'Pacific Science Center',
  'Seattle Convention Center Arch', 'Seattle Convention Center Summit',
]);
const key = (x: number, z: number) => `${x.toFixed(4)},${z.toFixed(4)}`;

export function buildRoutes(roads: Road[], osm: OsmData, spawn: { x: number; z: number }) {
  const graph: RouteGraph = { nodes: [], edges: [] };
  const shared = new Map<number, number>();
  const pickupNodes = new Set<number>();
  for (const road of roads) {
    // Keep navigation on city streets; freeways and alleys remain available for free driving.
    if (road.rank < 1 || road.rank >= 6 || road.way.tags.highway === 'pedestrian') continue;
    const originals = new Map<string, number>();
    for (const id of road.way.nodes) {
      const p = osm.nodes.get(id);
      if (p) originals.set(key(...p), id);
    }
    let previous = -1;
    for (let i = 0; i < road.pts.length; i++) {
      const [x, z] = road.pts[i];
      const osmId = originals.get(key(x, z));
      if (osmId === undefined && i % 4 !== 0 && i !== road.pts.length - 1) continue;
      let id = osmId === undefined ? undefined : shared.get(osmId);
      if (id === undefined) {
        id = graph.nodes.length;
        graph.nodes.push([x, road.heights[i], z]);
        if (osmId !== undefined) shared.set(osmId, id);
      }
      if (!road.bridge && road.name) pickupNodes.add(id);
      if (previous !== -1 && previous !== id) {
        // Arcade rules allow both directions; OSM junction topology is still authoritative.
        graph.edges.push([previous, id], [id, previous]);
      }
      previous = id;
    }
  }
  const router = new Router(graph);
  const root = router.nearest(spawn.x, spawn.z);
  const adjacency = graph.nodes.map(() => [] as number[]);
  for (const [a, b] of graph.edges) adjacency[a].push(b);
  const reached = new Set<number>([root]);
  const queue = [root];
  for (let i = 0; i < queue.length; i++) for (const next of adjacency[queue[i]]) {
    if (!reached.has(next)) { reached.add(next); queue.push(next); }
  }
  // Drop disconnected street islands so nearest() can never strand a fare on one.
  const remap = new Map<number, number>();
  const connected: RouteGraph = { nodes: [], edges: [] };
  for (const id of reached) { remap.set(id, connected.nodes.length); connected.nodes.push(graph.nodes[id]); }
  for (const [a, b] of graph.edges) if (reached.has(a) && reached.has(b)) connected.edges.push([remap.get(a)!, remap.get(b)!]);
  const candidates = new Map<string, [number, number]>();
  for (const [id, tags] of osm.nodeTags) {
    if (DESTINATIONS.has(tags.name) && osm.nodes.has(id)) candidates.set(tags.name, osm.nodes.get(id)!);
  }
  for (const w of osm.ways) {
    if (!DESTINATIONS.has(w.tags.name) || candidates.has(w.tags.name)) continue;
    const pts = w.nodes.map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p);
    if (pts.length) candidates.set(w.tags.name, [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length]);
  }
  const places: Place[] = [];
  for (const [name, [x, z]] of candidates) {
    let best = -1, distance = Infinity;
    for (const old of pickupNodes) {
      const id = remap.get(old);
      if (id === undefined) continue;
      const p = connected.nodes[id];
      const d = Math.hypot(p[0] - x, p[2] - z);
      if (d < distance) { distance = d; best = id; }
    }
    if (best !== -1 && distance < 200 && !places.some((p) => p.node === best)) places.push({ name, node: best });
  }
  if (places.length < 2) throw new Error('Fares need at least two reachable mapped places');
  console.log(`routing: ${connected.nodes.length} nodes, ${connected.edges.length} edges, ${places.length} reachable places`);
  return { graph: connected, places };
}
