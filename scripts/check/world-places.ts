// world:check places: every fare stop reachable on the route graph from every start (src/starts.ts),
// standing on a drivable road (not a freeway), with a stop of its own, and with something near it
// that names it where the game's data says there should be: a venue's hand-built look, a curated
// shop sign, a storefront record's sign. And every drivable road on the route graph.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GlyphAtlasMeta } from '../../src/lettering.ts';
import type { Place } from '../../src/routing.ts';
import { STARTS } from '../../src/starts.ts';
import { drivableRoads, roadwayEdge } from './loadmap.ts';
import { decodeLetterLines, lineText } from './world-buildings.ts';
import { severityOf, type Finding, type World } from './worldgeo.ts';

export const PLACE_KINDS = ['place-unreachable', 'place-off-road', 'place-on-freeway', 'place-shared', 'place-unmarked', 'road-unrouted'] as const;

/** A drivable road with no route graph node this long (m): minor, major, severe. */
const UNROUTED_LIMITS = [0, 50, 200];

/** A stop's node this far outside the nearest drivable roadway (m), or off its surface vertically. */
const OFF_ROAD_LIMITS = [3, 8, 20];
/** Freeway classes a rider cannot be waiting on. */
const FREEWAY = /^motorway(_link)?$/;
/** What names a place must stand within this of its stop (m): stops snap to a street up to 200 m off. */
const MARK_REACH = 150;
const STOREFRONTS = 'scripts/data/storefronts';

/** A recall case's edit to the route graph's hops and the places (both copies the section owns). */
export interface PlaceEdit {
  places?(places: Place[]): void;
  /** Hop targets per node (graph.first/next); return the edited `next`. */
  hops?(first: Uint32Array, next: Uint32Array): Uint32Array;
}

/** Alphanumerics only, upper case: how a sign and a name are compared. */
const fold = (s: string) => s.normalize('NFKD').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();

export function checkPlaces(world: World, edit?: PlaceEdit): Finding[] {
  const { map } = world;
  const t = map.tables();
  const g = t.graph;
  const places = (map.meta.places as Place[]).map((p) => ({ ...p }));
  edit?.places?.(places);
  const next = edit?.hops ? edit.hops(g.first, Uint32Array.from(g.next)) : g.next;
  const found: Finding[] = [];
  const at = (p: Place) => ({ x: g.pos[p.node * 3], y: g.pos[p.node * 3 + 1], z: g.pos[p.node * 3 + 2] });
  const focus = world.focus;
  const inFocus = (p: Place) => !focus || Math.hypot(at(p).x - focus.x, at(p).z - focus.z) <= focus.r;

  // ---- reachable from every start (the picker's and the daily's), on the graph the router searches;
  // a start searches from its nearest node
  const starts = STARTS.map((s) => {
    let node = 0, best = Infinity;
    for (let n = 0; n < g.count; n++) {
      const d = Math.hypot(g.pos[n * 3] - s.x, g.pos[n * 3 + 2] - s.z);
      if (d < best) { best = d; node = n; }
    }
    return { name: s.name, node };
  });
  const missed = new Map<Place, string[]>();
  for (const s of starts) {
    const seen = new Uint8Array(g.count);
    const queue = [s.node];
    seen[s.node] = 1;
    for (let i = 0; i < queue.length; i++) {
      const a = queue[i];
      for (let e = g.first[a]; e < g.first[a + 1]; e++) if (!seen[next[e]]) { seen[next[e]] = 1; queue.push(next[e]); }
    }
    for (const p of places) if (!seen[p.node]) missed.set(p, [...(missed.get(p) ?? []), s.name]);
  }
  for (const [p, from] of missed) {
    if (!inFocus(p)) continue;
    const { x, y, z } = at(p);
    const share = from.length / starts.length;
    found.push({ section: 'places', kind: 'place-unreachable', severity: share >= 1 ? 'severe' : share >= 0.5 ? 'major' : 'minor', name: p.name, x, y, z, value: from.length, unit: 'starts', detail: `no route from ${from.length} of ${starts.length} daily starts (${from.slice(0, 3).join(', ')}${from.length > 3 ? ', …' : ''})` });
  }

  // ---- every drivable road on the route graph: one with no node on it is never a fare's or the
  // nav's (an island the build dropped, a one-way with no way in, a piece of a cut way never joined)
  let unrouted = 0, unroutedM = 0;
  for (const road of drivableRoads(map, true)) {
    if (road.mid.length || !road.hint.every(Number.isNaN)) continue;
    const p = road.pts, n = p.length / 2;
    let m = 0;
    for (let i = 1; i < n; i++) m += Math.hypot(p[i * 2] - p[i * 2 - 2], p[i * 2 + 1] - p[i * 2 - 1]);
    const x = p[(n >> 1) * 2], z = p[(n >> 1) * 2 + 1];
    if (focus && Math.hypot(x - focus.x, z - focus.z) > focus.r) continue;
    unrouted++;
    unroutedM += m;
    found.push({ section: 'places', kind: 'road-unrouted', severity: severityOf(m, UNROUTED_LIMITS)!, name: road.name || road.kind, x, z, value: m, unit: 'm', detail: `${Math.round(m)} m of ${road.kind} with no route graph node: no fare or route drives it` });
  }
  console.log(`places: ${unrouted} drivable roads (${(unroutedM / 1000).toFixed(1)} km) have no route graph node`);

  // ---- on a drivable road at its level; not on a freeway. A stop on the ground is measured on the
  // drawn roadway (the tiles' street field): the street table's polylines are simplified, and a
  // hint interpolated along a long segment misses the hill between its ends.
  const edge = roadwayEdge(map);
  for (const p of places) {
    if (!inFocus(p)) continue;
    const { x, y, z } = at(p);
    let off = Infinity, road = '', freeway = '';
    for (const hit of world.roads.near(x, z, (l) => l.half + 8)) {
      const dy = Number.isNaN(hit.y) ? 0 : Math.abs(hit.y - y);
      const d = Math.max(0, hit.d - hit.line.half) + dy;
      if (d < off) { off = d; road = hit.line.name || hit.line.kind; }
      if (d < 0.5 && FREEWAY.test(hit.line.kind) && hit.d < hit.line.half) freeway = hit.line.name || hit.line.kind;
    }
    const e = edge(x, z);
    if (e < 6 && Math.abs(y - world.terrain.at(x, z)) < 0.5) off = Math.max(0, e);
    const sev = severityOf(off, OFF_ROAD_LIMITS);
    if (sev) found.push({ section: 'places', kind: 'place-off-road', severity: sev, name: p.name, x, y, z, value: Number.isFinite(off) ? off : 99, unit: 'm', detail: Number.isFinite(off) ? `stop is ${off.toFixed(1)} m off the roadway of ${road}` : 'no drivable road within 8 m of its stop' });
    if (freeway) found.push({ section: 'places', kind: 'place-on-freeway', severity: 'major', name: p.name, x, y, z, value: 1, unit: '', detail: `the rider waits on ${freeway}` });
  }

  // ---- one stop per place
  const byNode = new Map<number, Place[]>();
  for (const p of places) byNode.set(p.node, [...(byNode.get(p.node) ?? []), p]);
  for (const list of byNode.values()) {
    if (list.length < 2 || !inFocus(list[0])) continue;
    const { x, y, z } = at(list[0]);
    found.push({ section: 'places', kind: 'place-shared', severity: 'major', name: list.map((p) => p.name).join(' / '), x, y, z, value: list.length, unit: 'places', detail: `${list.length} places share one stop` });
  }

  // ---- named where the data says it is named: a storefront record's sign lines, read off the tiles' lettering
  const claims = new Map<string, string[]>();
  for (const file of readdirSync(STOREFRONTS).filter((f) => f.endsWith('.json'))) {
    const zone = JSON.parse(readFileSync(join(STOREFRONTS, file), 'utf8')) as { records: Record<string, { name?: string; signs?: { lines?: { text: string }[]; art?: unknown; artFrom?: unknown }[] }> };
    for (const r of Object.values(zone.records)) {
      if (!r.name || !r.signs?.length) continue;
      const texts = r.signs.flatMap((s) => (s.lines ?? []).map((l) => fold(l.text))).filter((s) => s.length >= 3);
      // A traced-art board names it by its picture: any lettering or art quad nearby will do.
      if (r.signs.some((s) => s.art || s.artFrom)) texts.push('');
      if (texts.length) claims.set(fold(r.name), texts);
    }
  }
  const glyphs = map.meta.glyphs as GlyphAtlasMeta;
  const lettering: { x: number; z: number; text: string }[] = [];
  for (const meta of map.meta.tiles.list) {
    const tile = map.tile(meta);
    for (const l of decodeLetterLines(tile)) lettering.push({ x: l.x, z: l.z, text: fold(lineText(glyphs, l)) });
    const mesh = world.mesh(tile, 'buildings');
    if (!mesh?.attr) continue;
    // Traced-art and board quads: Facade.Lettering in the building mesh.
    for (let v = 0; v < mesh.pos.length / 3; v += 4) if ((mesh.attr[v * 4 + 3] & 15) === 13) lettering.push({ x: mesh.pos[v * 3], z: mesh.pos[v * 3 + 2], text: '' });
  }
  for (const p of places) {
    const texts = claims.get(fold(p.name));
    if (!texts || !inFocus(p)) continue;
    const { x, y, z } = at(p);
    const near = lettering.filter((l) => Math.hypot(l.x - x, l.z - z) <= MARK_REACH);
    const named = near.some((l) => texts.some((s) => (s === '' ? true : l.text.includes(s) || (l.text.length >= 3 && s.includes(l.text)))));
    if (!named) found.push({ section: 'places', kind: 'place-unmarked', severity: near.length ? 'minor' : 'major', name: p.name, x, y, z, value: near.length, unit: 'signs', detail: `its storefront record's sign (${texts.filter(Boolean).slice(0, 2).join(' / ') || 'traced art'}) is not lettered within ${MARK_REACH} m of the stop` });
  }
  return found;
}
