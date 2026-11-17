import { Router, type Place, type RouteGraph } from '../../src/routing.ts';
import { project, type OsmData } from './mapdata.ts';
import type { Road } from './streets.ts';

/** OSM name → the name riders use. Everything here is a pickup or drop-off point. */
const DESTINATIONS = new Map([
  ['Pike Place Market', 'Pike Place Market'], ['Space Needle', 'Space Needle'], ['Seattle Great Wheel', 'Seattle Great Wheel'],
  ['Seattle Art Museum', 'Seattle Art Museum'], ['Westlake Park', 'Westlake Park'], ['Cal Anderson Park', 'Cal Anderson Park'],
  ['Paramount Theatre', 'Paramount Theatre'], ['Pacific Science Center', 'Pacific Science Center'],
  ['Seattle Convention Center Arch', 'Convention Center Arch'], ['Seattle Convention Center Summit', 'Convention Center Summit'],
  ['Amazon.com The Spheres', 'Amazon Spheres'], ['Amazon.com Day 1', 'Amazon Day 1'],
  ['Capitol Hill Light Rail Station', 'Capitol Hill Station'], ['Westlake Center', 'Westlake Center'],
  ["Dick's Drive-In - Broadway", "Dick's Drive-In"], ["Linda's Tavern", "Linda's Tavern"],
  ['Climate Pledge Arena', 'Climate Pledge Arena'], ['MoPOP: Museum of Pop Culture', 'MoPOP'], ['Gum Wall', 'Gum Wall'],
  ['Benaroya Hall', 'Benaroya Hall'], ['Pacific Place', 'Pacific Place'], ['Seattle City Hall', 'City Hall'],
  ['Bell Street Cruise Terminal', 'Pier 66 Cruise Terminal'], ['Smith Tower', 'Smith Tower'], ['Occidental Square', 'Occidental Square'],
]);
/**
 * Venues the OSM extract doesn't carry, at their street addresses (geocoded by hand; the place
 * snaps to the nearest named street within 200 m, so a few meters of error don't matter).
 */
const VENUES: { name: string; lon: number; lat: number; address: string }[] = [
  { name: 'Neumos', lon: -122.31948, lat: 47.61413, address: '925 E Pike St' },
  { name: 'The Showbox', lon: -122.33963, lat: 47.6086, address: '1426 1st Ave' },
  { name: 'Starbucks Reserve Roastery', lon: -122.32835, lat: 47.61405, address: '1124 Pike St' },
  { name: 'Seattle Aquarium', lon: -122.34302, lat: 47.60742, address: '1483 Alaskan Way' },
  { name: 'Colman Dock', lon: -122.33833, lat: 47.60252, address: '801 Alaskan Way (Seattle Ferry Terminal)' },
  { name: 'Harborview', lon: -122.3239, lat: 47.60412, address: '325 9th Ave (Harborview Medical Center)' },
  { name: 'Elliott Bay Book Company', lon: -122.31961, lat: 47.61464, address: '1521 10th Ave' },
  { name: 'KEXP', lon: -122.35546, lat: 47.62262, address: '472 1st Ave N' },
  { name: 'Seattle Central College', lon: -122.3214, lat: 47.6163, address: '1701 Broadway' },
];
const PLACE_SNAP = 200;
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
    const name = DESTINATIONS.get(tags.name);
    if (name && !candidates.has(name) && osm.nodes.has(id)) candidates.set(name, osm.nodes.get(id)!);
  }
  for (const w of osm.ways) {
    const name = DESTINATIONS.get(w.tags.name);
    if (!name || candidates.has(name)) continue;
    const pts = w.nodes.map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p);
    if (pts.length) candidates.set(name, [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length]);
  }
  for (const v of VENUES) candidates.set(v.name, project(v.lon, v.lat));
  const places: Place[] = [];
  const taken = new Set<number>();
  for (const [name, [x, z]] of candidates) {
    // The nearest named-street node not already some other place's stop.
    let best = -1, distance = Infinity;
    for (const old of pickupNodes) {
      const id = remap.get(old);
      if (id === undefined || taken.has(id)) continue;
      const p = connected.nodes[id];
      const d = Math.hypot(p[0] - x, p[2] - z);
      if (d < distance) { distance = d; best = id; }
    }
    if (best === -1 || distance > PLACE_SNAP) { console.log(`routing: no street within ${PLACE_SNAP} m of ${name}`); continue; }
    taken.add(best);
    places.push({ name, node: best });
  }
  if (places.length < 2) throw new Error('Fares need at least two reachable mapped places');
  console.log(`routing: ${connected.nodes.length} nodes, ${connected.edges.length} edges, ${places.length} reachable places`);
  return { graph: connected, places };
}
