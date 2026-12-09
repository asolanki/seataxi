// world:check buildings: walls that float over or sink under the ground, footprints standing in a
// lane or on a sidewalk, roofs far off the lidar's, and storefront lettering that is oversized,
// mirrored, facing away from any street or missing glyphs. Reads the stream tiles' building,
// landmark and deck meshes and their lettering runs (scripts/check/loadmap.ts).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeBuildings } from '../lib/buildingdata.ts';
import { project } from '../lib/mapdata.ts';
import { unpackNamedStreets } from '../lib/storefronts.ts';
import type { GlyphAtlasMeta } from '../../src/lettering.ts';
import { viewOf } from '../../src/binview.ts';
import type { MapTile, TileMesh } from './loadmap.ts';
import { mergeNear, SegmentGrid, severityOf, type Finding, type LineFeature, type SurfaceGrid, type World } from './worldgeo.ts';

/** Facade kinds (scripts/lib/city.ts Facade) whose walls stand on something: the building's own walls. */
const STRUCTURAL = new Set([1, 2, 3, 4, 6, 7, 8, 9]);
/** Facade.Lettering, Facade.Plain (awnings, rooftop units) and the rest hang off a wall by design. */
const SAMPLE = 1;
/** How far either side of a wall's foot the ground and the surfaces under it are probed (m). */
const PROBE = 0.15;
/** A wall foot this far over whatever is under it floats (m): minor, major, severe. 1221 Minor Ave hung 0.32 m over its lowest ground. */
const FLOAT_LIMITS = [0.25, 1, 3];
/** Ground this far over a top edge on both sides buries it (m); the share of a solid's top ring buried: minor, major, severe. */
const BURY_DEPTH = 0.3;
const BURY_SHARES = [0.5, 0.8, 0.99];
/** A grounded wall standing this far inside a roadway's edge (m), or inside a sidewalk's. */
const LANE_LIMITS = [1, 2, 3];
/** How far past the inner edge of the band walkers keep to (src/streetlife.ts WALK_EDGE_MIN) a wall stands (m): every walker passes through it; most of the sidewalk; at the kerb. */
const WALK_EDGE_MIN = 1.7;
const WALK_LIMITS = [0, 0.8, 1.5];
/** A roof this far off the lidar's roof band (m, and as a share of the lidar height), each level doubling. */
const LIDAR_MIN = 6;
const LIDAR_SHARE = 0.25;
/** A lidar building this short (m) under a taller game roof is not compared (see lidarHeights). */
const LIDAR_SMALL = 10;
/** Deeper than a storefront awning or a roof's overhang strip (m): what covers this far in front of a sign is a building. */
const AWNING_DEPTH = 2.5;
/**
 * The lidar's roof band is the whole footprint's (median and highest), but the record only says
 * where its centroid is: a podium part over the centroid with the tower beside it is not short.
 * A roof under the band is compared at the highest drawn roof this close to the centroid (m).
 */
const LIDAR_REACH = 8;
/** A lettering em past these (m) is oversized: the #51 bug wrapped -0.06 m into 65 m. */
const EM_LIMITS = [1.6, 4, 12];
/** A sign faces a street when a street's centreline (shipped, or named and fronted by the storefront matcher) lies within this far in front of it (m). */
const FACING_REACH = 45;
/** The street probe: this far around the point FACING_REACH / 2 in front of the sign (m). */
const PROBE_REACH = FACING_REACH / 2 + 4;
/** The named streets the map build recorded (scripts/lib/storefronts.ts packNamedStreets). */
const NAMED_STREETS = 'named-streets.bin';
/** Findings of one kind this close together (m) are one building or one sign. */
const MERGE_BUILDING = 15;
const MERGE_SIGN = 4;

export const BUILDING_KINDS = ['floating', 'buried', 'in-lane', 'on-sidewalk', 'lidar-height', 'letters-size', 'letters-mirrored', 'letters-off-street', 'letters-glyph'] as const;

/** A recall case's edit to a tile's decoded lettering lines (mesh edits go through World.edits). */
export type LetterEdit = (tile: MapTile, lines: LetterLine[]) => void;

export interface LetterLine {
  x: number;
  y: number;
  z: number;
  /** Facing (unit, level). */
  fx: number;
  fz: number;
  em: number;
  style: number;
  glyphs: number[];
  /** Line width (em units summed from the advances). */
  width: number;
}

export function decodeLetterLines(tile: MapTile): LetterLine[] {
  const view = tile.header.letters as { lines: number; origin: never; line: never; glyph: never; kind: never } | undefined;
  if (!view) return [];
  const origin = viewOf<Float32Array>(tile.buffer, view.origin, tile.base);
  const line = viewOf<Uint16Array>(tile.buffer, view.line, tile.base);
  const kind = viewOf<Uint8Array>(tile.buffer, view.kind, tile.base);
  const glyph = viewOf<Uint8Array>(tile.buffer, view.glyph, tile.base);
  const out: LetterLine[] = [];
  for (let i = 0, g = 0; i < view.lines; i++) {
    const turn = (line[i * 3] / 65536) * 2 * Math.PI;
    const n = line[i * 3 + 2];
    const glyphs: number[] = [];
    let width = 0;
    for (let k = 0; k < n; k++, g += 2) {
      glyphs.push(glyph[g]);
      width += glyph[g + 1] / 128;
    }
    // The style index rides in bits 4-6 of the kind byte (bit 7 marks a bright lit face).
    out.push({ x: origin[i * 3], y: origin[i * 3 + 1], z: origin[i * 3 + 2], fx: Math.sin(turn), fz: Math.cos(turn), em: line[i * 3 + 1] / 1000, style: (kind[i] >> 4) & 7, glyphs, width });
  }
  return out;
}

/** The text of a lettering line (a glyph outside the atlas reads as '?'). */
export function lineText(glyphs: GlyphAtlasMeta, l: LetterLine): string {
  const chars = [...glyphs.chars];
  return l.glyphs.map((g) => chars[g] ?? '?').join('');
}

const STYLES = ['sans', 'serif', 'slab', 'script', 'display'];

export function checkBuildings(world: World, letterEdit?: LetterEdit): Finding[] {
  const { map, terrain } = world;
  const found: Finding[] = [];
  const glyphs = map.meta.glyphs as GlyphAtlasMeta;
  const chars = [...glyphs.chars];
  const facing = signStreets(world);
  for (const meta of world.tiles()) {
    const tile = map.tile(meta);
    const mesh = world.mesh(tile, 'buildings');
    if (mesh) {
      const surfaces = world.surfaces.around(tile);
      const feet: Foot[] = [];
      const tops: Top[] = [];
      walls(mesh, (w) => {
        // ---- floating: each foot sample's gap to the ground or a roof under it, judged per foot ring below
        for (const s of w.foot) {
          const g = terrain.at(s.x, s.z);
          if (Number.isNaN(g) || world.wet(s.x, s.z, g)) continue;
          if (surfaces.onEdge(s.x, s.z, s.y, 0.06, 0.5)) { feet.push({ ...s, top: s.y + w.height, gap: 0, onMesh: true }); continue; }
          let gap = Infinity, onMesh = false;
          for (const side of [-PROBE, PROBE]) {
            const px = s.x + w.nx * side, pz = s.z + w.nz * side;
            const ground = terrain.at(px, pz);
            const roof = surfaces.below(px, pz, s.y, Math.min(0.5, w.height / 2));
            const support = Math.max(Number.isNaN(ground) ? -Infinity : ground, roof);
            if (s.y - support < gap) { gap = s.y - support; onMesh = roof > ground; }
          }
          // Lifted over a street on purpose: a passage's opening, a skybridge, an arcade over a walk.
          const span = gap > 2 && world.streets.near(s.x, s.z, (l) => l.half + 1).length > 0;
          if (span) { feet.push({ ...s, top: s.y + w.height, gap, onMesh: false, span }); continue; }
          feet.push({ ...s, top: s.y + w.height, gap, onMesh: onMesh && gap < FLOAT_LIMITS[0] });
        }
        // ---- buried: ground over each top sample on both sides, judged per top ring below
        for (const s of w.top) {
          let depth = Infinity;
          for (const side of [-PROBE * 2, PROBE * 2]) {
            const g = terrain.at(s.x + w.nx * side, s.z + w.nz * side);
            depth = Math.min(depth, Number.isNaN(g) ? -Infinity : g - s.y);
          }
          if (depth > -Infinity) tops.push({ ...s, depth });
        }
        // ---- in a lane / on a sidewalk: a grounded wall foot inside a roadway or a walked sidewalk at its level
        let lane = -Infinity, lx = 0, lz = 0, laneRoad = '';
        let walk = -Infinity, sx = 0, sz = 0, walkRoad = '';
        for (const s of w.foot) {
          const g = terrain.at(s.x, s.z);
          if (Number.isNaN(g) || s.y > g + 1) continue;
          for (const hit of world.roads.near(s.x, s.z, (l) => l.half)) {
            // The road's own surface height (a lane under a lid or over a deck is another level).
            const ry = hit.y;
            if (Number.isNaN(ry) || ry < s.y - 0.5 || ry > s.y + w.height) continue;
            const depth = hit.line.half - hit.d;
            if (depth > lane) { lane = depth; lx = s.x; lz = s.z; laneRoad = hit.line.name || hit.line.kind; }
          }
          // Across the whole band walkers keep to (src/streetlife.ts latMagnitude): every one walks through it.
          for (const hit of world.walks.near(s.x, s.z, (l) => l.half + WALK_EDGE_MIN)) {
            if (hit.d < hit.line.half) continue;
            const ry = Number.isNaN(hit.y) ? g : hit.y;
            if (ry < s.y - 0.5 || ry > s.y + w.height) continue;
            const depth = hit.line.half + WALK_EDGE_MIN - hit.d;
            if (depth > walk) { walk = depth; sx = s.x; sz = s.z; walkRoad = hit.line.name || hit.line.kind; }
          }
        }
        const laneSev = severityOf(lane, LANE_LIMITS);
        if (laneSev) found.push({ section: 'buildings', kind: 'in-lane', severity: laneSev, name: laneRoad, x: lx, z: lz, value: lane, unit: 'm', detail: `wall stands ${lane.toFixed(1)} m inside the roadway of ${laneRoad}` });
        const walkSev = severityOf(walk, WALK_LIMITS);
        if (walkSev && !laneSev) found.push({ section: 'buildings', kind: 'on-sidewalk', severity: walkSev, name: walkRoad, x: sx, z: sz, value: walk, unit: 'm', detail: `wall stands across the walk on ${walkRoad}, ${walk.toFixed(1)} m inside its inner edge` });
      });
      found.push(...floatingRings(world, feet, surfaces), ...buriedRings(world, tops));
    }
    // ---- lettering
    const lines = decodeLetterLines(tile);
    if (!lines.length) continue;
    letterEdit?.(tile, lines);
    const surfaces = world.surfaces.around(tile);
    for (const l of lines) {
      const text = lineText(glyphs, l);
      const name = `"${text}"`;
      const sev = severityOf(l.em, EM_LIMITS);
      if (sev) found.push({ section: 'buildings', kind: 'letters-size', severity: sev, name, x: l.x, y: l.y, z: l.z, value: l.em, unit: 'm', detail: `em ${l.em.toFixed(2)} m (${(l.em * l.width).toFixed(1)} m wide)` });
      const boxes = glyphs.styles[STYLES[l.style]]?.boxes;
      const missing = l.glyphs.filter((g) => g >= chars.length || (chars[g] !== ' ' && !(boxes?.[g * 6 + 2] > 0))).length;
      if (missing) found.push({ section: 'buildings', kind: 'letters-glyph', severity: missing > 2 ? 'major' : 'minor', name, x: l.x, y: l.y, z: l.z, value: missing, unit: 'glyphs', detail: `${missing} of ${l.glyphs.length} glyphs not in the ${STYLES[l.style]} atlas` });
      // The middle of the line, a little up the letters.
      const right = l.width * l.em / 2;
      const mx = l.x + l.fz * right, mz = l.z - l.fx * right, my = l.y + l.em * 0.3;
      const above = (d: number) => surfaces.above(mx + l.fx * d, mz + l.fz * d, my);
      // Built over in front, past an awning's depth (its own shop's awning or a canopy strip covers
      // the first metre or two; a neighbour's awning in a recessed corner reaches further), and open
      // sky behind. A tower's roof 136 m up is still its building: behind counts as open only with
      // nothing at all above, or a plaque on a tower wall beside a neighbour's awning reads as mirrored.
      if (above(1) < my + 60 && above(AWNING_DEPTH) < my + 60 && above(-1) === Infinity) found.push({ section: 'buildings', kind: 'letters-mirrored', severity: 'major', name, x: mx, y: my, z: mz, value: 1, unit: '', detail: 'faces into the building it is on' });
      let street = false;
      for (const hit of facing.near(mx + l.fx * FACING_REACH / 2, mz + l.fz * FACING_REACH / 2, () => PROBE_REACH)) {
        const p = hit.line.pts;
        const qx = p[hit.i * 2] + (p[hit.i * 2 + 2] - p[hit.i * 2]) * hit.t, qz = p[hit.i * 2 + 1] + (p[hit.i * 2 + 3] - p[hit.i * 2 + 1]) * hit.t;
        const ahead = (qx - mx) * l.fx + (qz - mz) * l.fz;
        if (ahead > 0 && Math.hypot(qx - mx, qz - mz) < FACING_REACH) { street = true; break; }
      }
      if (!street) found.push({ section: 'buildings', kind: 'letters-off-street', severity: 'minor', name, x: mx, y: my, z: mz, value: FACING_REACH, unit: 'm', detail: `no street within ${FACING_REACH} m in front of it` });
    }
  }
  found.push(...lidarHeights(world));
  const signs = new Set(['letters-size', 'letters-mirrored', 'letters-off-street', 'letters-glyph']);
  return [
    ...mergeNear(found.filter((f) => !signs.has(f.kind)), MERGE_BUILDING),
    ...mergeNear(found.filter((f) => signs.has(f.kind)), MERGE_SIGN),
  ];
}

/**
 * Every street a storefront sign may face: the shipped streets and the named streets the storefront
 * matcher fronts buildings on (scripts/lib/storefronts.ts namedStreets, as the map build recorded
 * them), which add named tracks, service lanes and promenades the game does not ship.
 */
export function signStreets(world: World): SegmentGrid<LineFeature> {
  const { map } = world;
  if (!existsSync(join(map.dir, NAMED_STREETS)) && !existsSync(join(map.dir, `${NAMED_STREETS}.gz`))) {
    throw new Error(`world:check: ${map.dir} has no ${NAMED_STREETS}; rebuild the map (pnpm map:build)`);
  }
  const named = unpackNamedStreets(map.file(NAMED_STREETS)).map((pts, i): LineFeature => ({ id: -1 - i, pts, half: 0 }));
  return new SegmentGrid<LineFeature>([...world.streets.lines, ...named], 32, PROBE_REACH);
}

interface Foot { x: number; y: number; z: number; top: number; gap: number; onMesh: boolean; span?: boolean }

/**
 * Wall feet by ring (one solid's foot at one level). A ring that stands on another solid anywhere is a part on its podium or tower, whose overhang
 * is the OSM outline's business; a ring with no such support floats where its gaps are, unless posts hold it up.
 */
function floatingRings(world: World, feet: Foot[], surfaces: SurfaceGrid): Finding[] {
  const out: Finding[] = [];
  const all = rings(feet);
  // Grounded rings (a canopy's posts among them): where each stands and the height its walls reach.
  const grounded = all.filter((r) => r.every((f) => f.gap < FLOAT_LIMITS[0])).map((r) => ({
    x: r.reduce((s, f) => s + f.x, 0) / r.length, z: r.reduce((s, f) => s + f.z, 0) / r.length, top: Math.max(...r.map((f) => f.top)),
  }));
  for (const ring of all) {
    // On another solid somewhere, or spanning a street (a skybridge, a hall over the freeway).
    if (ring.some((f) => f.onMesh || f.span)) continue;
    const gaps = ring.filter((f) => f.gap >= FLOAT_LIMITS[0]);
    if (gaps.length * SAMPLE < 1 || heldInside(ring, surfaces) || onPosts(ring, grounded)) continue;
    // Its smallest gap: the whole stretch hangs at least this high (the largest is often an overhang's drop to the street).
    const least = gaps.reduce((a, b) => (b.gap < a.gap ? b : a));
    const most = Math.max(...gaps.map((f) => f.gap));
    out.push({
      section: 'buildings', kind: 'floating', severity: severityOf(least.gap, FLOAT_LIMITS)!, name: world.nearName(least.x, least.z), x: least.x, y: least.y, z: least.z, value: least.gap, unit: 'm',
      detail: `wall foot ${least.gap.toFixed(2)}-${most.toFixed(1)} m over what is under it along ${gaps.length * SAMPLE} of ${ring.length * SAMPLE} m`,
    });
  }
  return out;
}

/** Posts this many or more under a ring, their tops meeting its foot: a canopy slab on its posts (scripts/lib/city.ts canopyPosts). */
const POSTS_MIN = 2;

/** The ring stands on grounded posts inside its span whose walls reach up to its foot. */
function onPosts(ring: Foot[], grounded: { x: number; z: number; top: number }[]): boolean {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const f of ring) { x0 = Math.min(x0, f.x); x1 = Math.max(x1, f.x); z0 = Math.min(z0, f.z); z1 = Math.max(z1, f.z); }
  const foot = ring[0].y;
  let posts = 0;
  for (const g of grounded) {
    if (g.x > x0 && g.x < x1 && g.z > z0 && g.z < z1 && Math.abs(g.top - foot) < 0.15 && ++posts >= POSTS_MIN) return true;
  }
  return false;
}

interface Top { x: number; y: number; z: number; depth: number }

/** A solid's top ring mostly under the ground: the building is sunk out of sight. */
function buriedRings(world: World, tops: Top[]): Finding[] {
  const out: Finding[] = [];
  for (const ring of rings(tops)) {
    const under = ring.filter((t) => t.depth >= BURY_DEPTH);
    const share = under.length / ring.length;
    const sev = severityOf(share, BURY_SHARES);
    if (!sev || under.length * SAMPLE < 4) continue;
    const deepest = under.reduce((a, b) => (b.depth > a.depth ? b : a));
    out.push({
      section: 'buildings', kind: 'buried', severity: sev, name: world.nearName(deepest.x, deepest.z), x: deepest.x, y: deepest.y, z: deepest.z, value: share, unit: 'share',
      detail: `top edge under the ground along ${under.length * SAMPLE} of ${ring.length * SAMPLE} m, up to ${deepest.depth.toFixed(1)} m`,
    });
  }
  return out;
}

/** Edge samples at one level joined along the walls (within 1.6 m): one solid's foot or top ring. */
function rings<T extends { x: number; y: number; z: number }>(feet: T[]): T[][] {
  const parent = feet.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const cells = new Map<string, number[]>();
  feet.forEach((f, i) => {
    const key = `${Math.floor(f.x / 2)},${Math.floor(f.z / 2)},${Math.round(f.y * 10)}`;
    const list = cells.get(key) ?? [];
    list.push(i);
    cells.set(key, list);
  });
  feet.forEach((f, i) => {
    const cx = Math.floor(f.x / 2), cz = Math.floor(f.z / 2), cy = Math.round(f.y * 10);
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const j of cells.get(`${cx + dx},${cz + dz},${cy + dy}`) ?? []) {
        if (j < i && Math.hypot(feet[j].x - f.x, feet[j].z - f.z) < 1.6) parent[find(j)] = find(i);
      }
    }
  });
  const groups = new Map<number, T[]>();
  feet.forEach((f, i) => {
    const r = find(i);
    const list = groups.get(r) ?? [];
    list.push(f);
    groups.set(r, list);
  });
  return [...groups.values()];
}

/**
 * Another solid holds the ring up from inside: it passes through the ring's span under its roof
 * (a cap or a crown wrapped round a tower's top, an outline drawn around its parts), or a lower
 * section's top edge runs under its foot (a stacked tower's section overhanging the one below).
 */
function heldInside(ring: Foot[], surfaces: SurfaceGrid): boolean {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const f of ring) { x0 = Math.min(x0, f.x); x1 = Math.max(x1, f.x); z0 = Math.min(z0, f.z); z1 = Math.max(z1, f.z); }
  const foot = ring[0].y;
  const top = Math.max(...ring.map((f) => f.top));
  const step = Math.max(1, Math.max(x1 - x0, z1 - z0) / 12);
  for (let z = z0 + step / 2; z < z1; z += step) {
    for (let x = x0 + step / 2; x < x1; x += step) {
      const hs = surfaces.heights(x, z);
      // Under its own roof: some other surface between its foot (or just under) and that roof, or a
      // lower section's top edge at its foot level (a stacked tower whose upper section overhangs).
      if (!hs.some((h) => Math.abs(h - top) < 0.1)) continue;
      if (hs.some((h) => h > foot - 0.5 && h < top - 0.1) || surfaces.onEdge(x, z, foot, 0.5, 0.5, step)) return true;
    }
  }
  return false;
}

interface Wall {
  facade: number;
  height: number;
  /** Horizontal unit normal (either side). */
  nx: number;
  nz: number;
  /** Samples along the foot, and along the top. */
  foot: { x: number; y: number; z: number }[];
  top: { x: number; y: number; z: number }[];
}

/** Every vertical wall triangle with a level foot or a level top edge, sampled every SAMPLE m. */
function walls(mesh: TileMesh, visit: (w: Wall) => void) {
  const { pos, idx, attr } = mesh;
  for (let i = 0; i < idx.length; i += 3) {
    const v = [idx[i], idx[i + 1], idx[i + 2]].sort((a, b) => pos[a * 3 + 1] - pos[b * 3 + 1]);
    const facade = attr ? attr[v[0] * 4 + 3] & 15 : 1;
    if (!STRUCTURAL.has(facade)) continue;
    const [lo, mid, hi] = v.map((k) => k * 3);
    const height = pos[hi + 1] - pos[lo + 1];
    if (height < 0.3) continue;
    // A level foot (lo-mid) under a third corner, or a level top (mid-hi) over a first one.
    const footLevel = Math.abs(pos[mid + 1] - pos[lo + 1]) < 0.02;
    const topLevel = Math.abs(pos[hi + 1] - pos[mid + 1]) < 0.02;
    const [a, b, c] = footLevel ? [lo, mid, hi] : topLevel ? [mid, hi, lo] : [-1, -1, -1];
    if (a < 0) continue;
    const ux = pos[b] - pos[a], uz = pos[b + 2] - pos[a + 2];
    const len = Math.hypot(ux, uz);
    if (len < 0.3 || Math.abs(ux * (pos[c + 2] - pos[a + 2]) - uz * (pos[c] - pos[a])) / len > 0.05) continue;
    const n = Math.max(1, Math.round(len / SAMPLE));
    const edge: { x: number; y: number; z: number }[] = [];
    for (let k = 0; k < n; k++) {
      const t = (k + 0.5) / n;
      edge.push({ x: pos[a] + ux * t, y: pos[a + 1], z: pos[a + 2] + uz * t });
    }
    visit({ facade, height, nx: -uz / len, nz: ux / len, foot: footLevel ? edge : [], top: footLevel ? [] : edge });
  }
}

/** Roofs against the lidar's (data/cache/buildings.bin, when the map build's data is here). */
function lidarHeights(world: World): Finding[] {
  const path = world.buildingsBin;
  if (!path || !existsSync(path)) return [];
  const { records } = decodeBuildings(readFileSync(path));
  const found: Finding[] = [];
  const { terrain } = world;
  const byTile = new Map<string, { x: number; z: number; top: number; level: number; ground: number }[]>();
  const size = world.map.meta.tiles.size;
  for (const r of records) {
    if (!Number.isFinite(r.top) || !Number.isFinite(r.ground) || !Number.isFinite(r.level)) continue;
    const [x, z] = project(r.lon, r.lat);
    const key = `${Math.floor(x / size)},${Math.floor(z / size)}`;
    const list = byTile.get(key) ?? [];
    list.push({ x, z, top: r.top, level: r.level, ground: r.ground });
    byTile.set(key, list);
  }
  for (const meta of world.tiles()) {
    const list = byTile.get(`${Math.floor(meta.x / size)},${Math.floor(meta.z / size)}`);
    if (!list) continue;
    const surfaces = world.surfaces.around(world.map.tile(meta));
    for (const r of list) {
      const g = terrain.at(r.x, r.z);
      if (Number.isNaN(g)) continue;
      const roof = Math.max(...surfaces.heights(r.x, r.z));
      // No game building over the record's centroid (a courtyard, a dropped shed, a landmark's stand-in).
      if (!(roof > g + 2)) continue;
      const tall = r.top - r.ground;
      if (tall < 4) continue;
      let high = roof;
      if (roof < r.level) {
        for (let a = 0; a < 8; a++) {
          for (const d of [LIDAR_REACH / 2, LIDAR_REACH]) {
            for (const h of surfaces.heights(r.x + Math.cos((a * Math.PI) / 4) * d, r.z + Math.sin((a * Math.PI) / 4) * d)) high = Math.max(high, h);
          }
        }
      }
      const off = roof > r.top ? roof - r.top : high < r.level ? high - r.level : 0;
      // A tower over a small 2021 lidar footprint is mostly new construction since the flight.
      if (off > 0 && tall < LIDAR_SMALL) continue;
      const limit = Math.max(LIDAR_MIN, LIDAR_SHARE * tall);
      const sev = severityOf(Math.abs(off), [limit, limit * 2, limit * 4]);
      if (!sev) continue;
      found.push({ section: 'buildings', kind: 'lidar-height', severity: sev, name: world.nearName(r.x, r.z), x: r.x, y: roof, z: r.z, value: off, unit: 'm', detail: `roof ${roof.toFixed(1)} m, lidar roof ${r.level.toFixed(1)}-${r.top.toFixed(1)} m (${tall.toFixed(0)} m tall)` });
    }
  }
  return found;
}
