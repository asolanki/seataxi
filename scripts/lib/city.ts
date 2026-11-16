/**
 * Buildings and street life.
 *
 * Buildings are OSM footprints extruded to a height and painted by district:
 * the look is a stylized read of the real city — Pioneer Square brick, downtown
 * glass, Capitol Hill's brick low-rise, the waterfront's dark piers. Each wall
 * carries (u, v, seed) so the shader can draw real window grids and storefronts
 * without a single texture.
 */
import * as THREE from 'three';
import {
  CELL, COLS, hash01, MeshData, mulberry32, pointInRing, ringBounds, ROWS, sampleGrid, signedArea, X0, Z0,
  type OsmRelation, type OsmWay, type Ring, type Tags,
} from './mapdata.ts';
import type { Road } from './streets.ts';

// ---------- districts ----------
type District = 'market' | 'waterfront' | 'pioneer' | 'downtown' | 'slu' | 'belltown' | 'capitol' | 'firsthill' | 'center';

/** Rough neighborhood centers in map meters (+x east, +z south); buildings take the nearest. */
const DISTRICT_CENTERS: { d: District; x: number; z: number; maxR?: number }[] = [
  // The Market is a few blocks, not a neighborhood: cap its reach.
  { d: 'market', x: -575, z: 395, maxR: 190 },
  { d: 'waterfront', x: -720, z: 640 },
  { d: 'waterfront', x: -960, z: 120 },
  { d: 'pioneer', x: -120, z: 1220 },
  { d: 'downtown', x: -150, z: 520 },
  { d: 'downtown', x: -380, z: 160 },
  { d: 'slu', x: -260, z: -460 },
  { d: 'belltown', x: -840, z: -260 },
  { d: 'capitol', x: 980, z: -260 },
  { d: 'capitol', x: 1150, z: -620 },
  { d: 'firsthill', x: 720, z: 430 },
  { d: 'center', x: -1290, z: -900 },
];

interface Palette { walls: string[]; brick: string[]; glass: number; awnings: string[] | null }

const DISTRICT_STYLE: Record<District, Palette> = {
  // Pike Place: cream and white stucco with red and green awnings.
  market: { walls: ['#ece4cf', '#e2d7bd', '#f1ede3', '#d9cdb2', '#c9cfba'], brick: ['#a5614a', '#94523e'], glass: 0.05, awnings: ['#b0302b', '#3f6e4a', '#b0302b'] },
  waterfront: { walls: ['#7d3f34', '#8f4a3a', '#6a5a4c', '#a05a44', '#c9c0ae'], brick: ['#8f4a3a'], glass: 0.15, awnings: null },
  pioneer: { walls: ['#9c5a44', '#a9694f', '#8b4a38', '#b07a5a', '#c8b48f'], brick: ['#9c5a44', '#8b4a38', '#a9694f'], glass: 0.08, awnings: ['#2f3a40', '#5d2622', '#3f5a3a'] },
  downtown: { walls: ['#8d9aa3', '#6f8797', '#5d7b8c', '#a9b3b8', '#c4c1b8', '#4d5a66'], brick: ['#9c6650'], glass: 0.65, awnings: null },
  slu: { walls: ['#7d8f98', '#9aa8ad', '#5f7482', '#b6bcb8', '#6d7d86'], brick: ['#a0634c'], glass: 0.55, awnings: null },
  belltown: { walls: ['#b79a86', '#6f7f8a', '#c2b6a4', '#9fa7a3', '#8f4a3a'], brick: ['#9c5a44', '#8f4a3a'], glass: 0.35, awnings: ['#2f3a40', '#7a2a2a', '#2f4f7a'] },
  capitol: { walls: ['#cbb79a', '#d8cbb2', '#b8c0bd', '#e2dccb', '#9aa7a2'], brick: ['#9c5a44', '#b07a5a', '#8b4a38', '#7a4a3c'], glass: 0.12, awnings: ['#2f3a40', '#7a2a2a', '#3f6e4a', '#2f4f7a', '#8a6a2a'] },
  firsthill: { walls: ['#c4b8a4', '#b9c2c2', '#9aa39c', '#d8d0c0'], brick: ['#a9684f', '#8a5a46'], glass: 0.25, awnings: null },
  center: { walls: ['#c9c2b2', '#a8b0ae', '#8f9a9c', '#d6cdb8', '#7d8a8e'], brick: ['#9c6650'], glass: 0.4, awnings: null },
};

const DISTRICT_LABEL: Record<District, string> = {
  market: 'Pike Place Market', waterfront: 'Waterfront', pioneer: 'Pioneer Square', downtown: 'Downtown',
  slu: 'Denny Triangle', belltown: 'Belltown', capitol: 'Capitol Hill', firsthill: 'First Hill', center: 'Seattle Center',
};

/** Neighborhood seeds for the HUD: the same nearest-center rule the building styles use. */
export const NEIGHBORHOODS = DISTRICT_CENTERS.map((c) => ({ name: DISTRICT_LABEL[c.d], x: c.x, z: c.z, maxR: c.maxR }));

const districtAt = (x: number, z: number): District => {
  let best = DISTRICT_CENTERS[0];
  let bestD = Infinity;
  for (const c of DISTRICT_CENTERS) {
    const d = (c.x - x) ** 2 + (c.z - z) ** 2;
    if (c.maxR !== undefined && d > c.maxR ** 2) continue;
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best.d;
};

// ---------- footprints ----------
export interface Footprint { outer: Ring; holes: Ring[]; tags: Tags; id: number }

/** Stitch relation member ways into closed rings of projected points. */
function stitch(members: OsmWay[], nodes: Map<number, [number, number]>): Ring[] {
  const segments = members.map((m) => m.nodes.slice()).filter((n) => n.length > 1);
  const rings: Ring[] = [];
  while (segments.length) {
    let ring = segments.shift()!;
    let grew = true;
    while (ring[0] !== ring[ring.length - 1] && grew) {
      grew = false;
      for (let i = 0; i < segments.length; i++) {
        const s = segments[i];
        const end = ring[ring.length - 1];
        if (s[0] === end) ring = ring.concat(s.slice(1));
        else if (s[s.length - 1] === end) ring = ring.concat(s.slice(0, -1).reverse());
        else continue;
        segments.splice(i, 1);
        grew = true;
        break;
      }
    }
    if (ring[0] !== ring[ring.length - 1]) continue;
    const pts = ring.slice(0, -1).map((id) => nodes.get(id)).filter((p): p is [number, number] => !!p);
    if (pts.length >= 3) rings.push(pts);
  }
  return rings;
}

const relationRings = (rel: OsmRelation, byId: Map<number, OsmWay>, nodes: Map<number, [number, number]>, role: string): Ring[] =>
  stitch(
    rel.members
      .filter((m) => m.type === 'way' && (m.role === role || (role === 'outer' && m.role === '')))
      .map((m) => byId.get(m.ref))
      .filter((w): w is OsmWay => !!w),
    nodes,
  );

export function collectFootprints(
  ways: OsmWay[],
  relations: OsmRelation[],
  nodes: Map<number, [number, number]>,
  byId: Map<number, OsmWay>,
): { outlines: Footprint[]; parts: Footprint[] } {
  const outlines: Footprint[] = [];
  const parts: Footprint[] = [];
  for (const w of ways) {
    if (w.nodes.length < 4 || w.nodes[0] !== w.nodes[w.nodes.length - 1]) continue;
    const ring = w.nodes.slice(0, -1).map((id) => nodes.get(id)).filter((p): p is [number, number] => !!p);
    if (ring.length < 3) continue;
    if (w.tags['building:part']) parts.push({ outer: ring, holes: [], tags: w.tags, id: w.id });
    else if (w.tags.building) outlines.push({ outer: ring, holes: [], tags: w.tags, id: w.id });
  }
  for (const rel of relations) {
    if (!rel.tags.building && !rel.tags['building:part']) continue;
    const holes = relationRings(rel, byId, nodes, 'inner');
    for (const outer of relationRings(rel, byId, nodes, 'outer')) {
      const f: Footprint = { outer, holes: holes.filter((h) => pointInRing(h[0][0], h[0][1], outer)), tags: rel.tags, id: rel.id };
      (rel.tags['building:part'] ? parts : outlines).push(f);
    }
  }
  return { outlines, parts };
}

// ---------- heights & style ----------
const LEVEL = 3.4;

function parseMeters(v: string | undefined): number | null {
  if (!v) return null;
  const feet = v.match(/^([\d.]+)\s*(ft|')/);
  if (feet) return parseFloat(feet[1]) * 0.3048;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

function buildingHeight(f: Footprint, area: number, district: District): { top: number; base: number; estimated: boolean } {
  const t = f.tags;
  const minLevel = parseFloat(t['building:min_level'] ?? '') || 0;
  const levelTag = parseFloat(t['building:levels'] ?? '');
  // building:levels counts from the ground; a part that tags fewer levels than its min_level
  // means the levels above it (Hillclimb Court: min_level 4, levels 3).
  const levels = levelTag > 0 ? (levelTag <= minLevel ? minLevel + levelTag : levelTag) : null;
  const height = parseMeters(t.height);
  // Storeys under min_level scale with the tagged height, so a crown tagged `height=129.5
  // building:levels=41 building:min_level=40` starts at 126 m, not 40 × 3.4 = 136 m above its top.
  const perLevel = height !== null && levels ? height / levels : LEVEL;
  const minHeight = parseMeters(t.min_height) ?? minLevel * perLevel;
  let tagged = height ?? (levels ? levels * LEVEL + 1 : null);
  if (height === null && tagged !== null && tagged <= minHeight) tagged = minHeight + Math.max(1, (levels ?? 0) - minLevel) * LEVEL;
  const type = t.building ?? t['building:part'] ?? '';
  // Canopies (building=roof) are a slab overhead, not a solid block: cars drive under them.
  if (type === 'roof' || type === 'carport') {
    const top = Math.max(tagged ?? 0, 6);
    return { top, base: Math.max(minHeight, top - 0.6), estimated: tagged === null };
  }
  if (tagged !== null) return { top: tagged, base: minHeight, estimated: false };
  const guess =
    type === 'house' || type === 'detached' || type === 'shed' || type === 'garage' || type === 'hut' ? 2
    : type === 'apartments' || type === 'residential' || type === 'dormitory' ? 5
    : type === 'office' ? (district === 'downtown' || district === 'slu' ? 12 : 5)
    : type === 'commercial' || type === 'retail' ? (area > 2500 ? 6 : 3)
    : type === 'hotel' ? 10
    : type === 'parking' || type === 'garage' ? 4
    : area > 4000 ? (district === 'downtown' || district === 'slu' ? 10 : 4)
    : area > 1200 ? 3
    : 2;
  return { top: guess * LEVEL + 1, base: minHeight, estimated: true };
}

const ROOF_DARK = new THREE.Color('#3f3c38');
const HVAC = new THREE.Color('#a9aca8');

/** Facade kinds, read by the building shader (src/materials.ts). Keep in sync. */
export const enum Facade {
  Roof = 0,
  Punched = 1, // brick/stone: punched windows, sills, cornice
  Curtain = 2, // glass tower: mullions and spandrels
  Storefront = 3, // shops below, punched windows above
  Parapet = 4, // plain wall, no windows
  Plain = 5, // awnings, rooftop units
  Garage = 6, // open parking decks
}

interface Style { wall: THREE.Color; roof: THREE.Color; seed: number; facade: Facade; gable: boolean; awning: THREE.Color | null }

function pick<T>(list: T[], seed: number): T {
  return list[Math.floor(seed * list.length) % list.length];
}

function styleFor(f: Footprint, height: number, district: District): Style {
  const palette = DISTRICT_STYLE[district];
  const t = f.tags;
  const seed = hash01(f.id);
  const type = t.building ?? t['building:part'] ?? '';
  const taggedColour = (t['building:colour'] ?? t.colour ?? '').split(';')[0].trim().toLowerCase();
  const material = (t['building:material'] ?? t['building:facade:material'] ?? '').toLowerCase();

  const tower = height > 45;
  const glassy = material.includes('glass') || (tower && seed < palette.glass + (height > 90 ? 0.25 : 0));
  const brick = material.includes('brick') || (!glassy && !tower && seed > 1 - palette.brick.length * 0.12);

  let wall: THREE.Color;
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(taggedColour) || taggedColour in THREE.Color.NAMES) wall = new THREE.Color(taggedColour);
  else if (glassy) wall = new THREE.Color(pick(['#5f7686', '#6d8797', '#4f6676', '#7f949e', '#56707e'], seed));
  else if (brick) wall = new THREE.Color(pick(palette.brick, hash01(f.id + 3)));
  else if (material.includes('concrete')) wall = new THREE.Color('#b9b3a6');
  else {
    wall = new THREE.Color(pick(palette.walls, seed));
    // Tall towers in a low-rise palette still read as towers: cool them toward stone.
    if (tower) wall.lerp(new THREE.Color('#8f9aa2'), 0.45);
  }
  wall.offsetHSL((seed - 0.5) * 0.02, 0, (seed - 0.5) * 0.05);

  const roofTag = (t['roof:colour'] ?? '').split(';')[0].trim().toLowerCase();
  const roof = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(roofTag) ? new THREE.Color(roofTag) : wall.clone().lerp(ROOF_DARK, 0.6);

  const facade =
    type === 'parking' || type === 'garage' || t.amenity === 'parking' ? Facade.Garage
    : glassy ? Facade.Curtain
    : height < 16 && palette.awnings ? Facade.Storefront
    : Facade.Punched;

  const shape = (t['roof:shape'] ?? '').toLowerCase();
  const gable = shape === 'gabled' || shape === 'hipped' || shape === 'gambrel' || (height < 12 && /house|garage|shed|detached|church/.test(type) && seed > 0.35);
  const awning = palette.awnings && facade !== Facade.Garage && height < 40 && hash01(f.id + 11) < 0.7 ? new THREE.Color(pick(palette.awnings, hash01(f.id + 5))) : null;
  return { wall, roof, seed, facade, gable, awning };
}

// ---------- extrusion ----------
const orient = (ring: Ring, wantNegative: boolean) => (signedArea(ring) < 0 === wantNegative ? ring : ring.slice().reverse());

/** Facade attribute w: kind in the low 3 bits, wall top (m above street, or parapet height) above. */
const facadeW = (kind: Facade, wallHeight: number) => kind + 8 * Math.round(wallHeight);

export interface StreetProbe {
  /** Meters between (x, z) and the nearest road edge (negative: on the road). */
  clearance(x: number, z: number, way: number): number;
}

/** A stretch of street centerline under a footprint, padded by one sample each side so it crosses the walls. */
export interface StreetRun { pts: { x: number; z: number; h: number }[]; half: number }

/** Street centerline samples, bucketed so footprints can ask "does a street run under me?". */
export class StreetPoints {
  private readonly size = 24;
  private readonly cells = new Map<string, { road: Road; i: number }[]>();

  constructor(roads: Road[]) {
    for (const road of roads) {
      const passage = road.way.tags.tunnel === 'building_passage' || road.way.tags.covered === 'yes';
      if (road.bridge || (road.rank < 1 && !passage)) continue;
      road.pts.forEach(([x, z], i) => {
        const key = `${Math.floor(x / this.size)},${Math.floor(z / this.size)}`;
        const list = this.cells.get(key);
        if (list) list.push({ road, i });
        else this.cells.set(key, [{ road, i }]);
      });
    }
  }

  /** The streets running through the ring, or null. */
  under(ring: Ring): StreetRun[] | null {
    const b = ringBounds(ring);
    const hits = new Map<Road, number[]>();
    for (let cz = Math.floor(b.minZ / this.size); cz <= Math.floor(b.maxZ / this.size); cz++) {
      for (let cx = Math.floor(b.minX / this.size); cx <= Math.floor(b.maxX / this.size); cx++) {
        for (const { road, i } of this.cells.get(`${cx},${cz}`) ?? []) {
          const [x, z] = road.pts[i];
          if (x < b.minX || x > b.maxX || z < b.minZ || z > b.maxZ || !pointInRing(x, z, ring)) continue;
          const list = hits.get(road);
          if (list) list.push(i);
          else hits.set(road, [i]);
        }
      }
    }
    if (!hits.size) return null;
    const runs: StreetRun[] = [];
    for (const [road, idx] of hits) {
      idx.sort((a, b) => a - b);
      let start = 0;
      for (let k = 1; k <= idx.length; k++) {
        if (k < idx.length && idx[k] === idx[k - 1] + 1) continue;
        const lo = Math.max(0, idx[start] - 1);
        const hi = Math.min(road.pts.length - 1, idx[k - 1] + 1);
        const pts = [];
        for (let i = lo; i <= hi; i++) pts.push({ x: road.pts[i][0], z: road.pts[i][1], h: road.heights[i] });
        runs.push({ pts, half: road.width / 2 });
        start = k;
      }
    }
    return runs;
  }
}

/** Clear height kept under any building a street runs beneath. */
const PASSAGE_CLEARANCE = 6;
/** Wall within this many meters of a passage street's roadway stays open down to the street. */
const PASSAGE_MARGIN = 1;
/** Wall pieces along an edge, when deciding where a passage opens. */
const PASSAGE_STEP = 1;
/** Walls reach this far below the lowest ground under the footprint (coarse terrain LODs sag). */
const GROUND_SINK = 1.5;
/** Parts must cover this share of their outline, or the outline is drawn too (with the parts on it). */
const OUTLINE_COVERAGE = 0.9;
/** An outline drawn under its parts sits this far inside and below them, so the parts' faces win. */
const OUTLINE_INSET = 0.25;
/** A raised part counts as supported by a volume whose top is within this of its base. */
const SUPPORT_TOLERANCE = 2;

/** A footprint resolved to world heights, ready to extrude. */
export interface Solid {
  f: Footprint;
  district: District;
  area: number;
  /** Ground the tags measure from: the building's mean ground, shared by all its parts. */
  ref: number;
  /** Top above ref. */
  height: number;
  /** Wall foot (where a passage opens, the wall stops at the street's clearance instead). */
  bottom: number;
  top: number;
  estimated: boolean;
  /** Raised off the ground: min_height, canopies, skybridges over a street. */
  overhead: boolean;
  /** Streets passing under a grounded solid, and the ceiling over them. */
  passage: StreetRun[] | null;
  ceiling: number;
  /** Drawn although it has parts: inset, capped flat, no rooftop kit. */
  underParts: boolean;
}

const centroid = (ring: Ring): [number, number] => [ring.reduce((s, p) => s + p[0], 0) / ring.length, ring.reduce((s, p) => s + p[1], 0) / ring.length];
const insideFootprint = (x: number, z: number, f: Footprint) => pointInRing(x, z, f.outer) && !f.holes.some((h) => pointInRing(x, z, h));

/** Share of the outline's area under any of its parts, sampled on a grid. */
function partCoverage(o: Footprint, parts: Footprint[], area: number): number {
  const b = ringBounds(o.outer);
  const step = THREE.MathUtils.clamp(Math.sqrt(area) / 16, 0.5, 3);
  let n = 0;
  let hit = 0;
  for (let z = b.minZ + step / 2; z < b.maxZ; z += step) {
    for (let x = b.minX + step / 2; x < b.maxX; x += step) {
      if (!insideFootprint(x, z, o)) continue;
      n++;
      if (parts.some((p) => insideFootprint(x, z, p))) hit++;
    }
  }
  return n ? hit / n : 1;
}

/** Lowest ground under the footprint: along every wall (the visible foot) and on the grid inside. */
function lowestGround(f: Footprint, terrain: Float32Array): number {
  let low = Infinity;
  for (const ring of [f.outer, ...f.holes]) {
    for (let i = 0; i < ring.length; i++) {
      const [ax, az] = ring[i];
      const [bx, bz] = ring[(i + 1) % ring.length];
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / (CELL / 2)));
      for (let k = 0; k < n; k++) low = Math.min(low, sampleGrid(terrain, ax + ((bx - ax) * k) / n, az + ((bz - az) * k) / n));
    }
  }
  const b = ringBounds(f.outer);
  for (let r = Math.max(0, Math.ceil((b.minZ - Z0) / CELL)); r <= Math.min(ROWS - 1, Math.floor((b.maxZ - Z0) / CELL)); r++) {
    for (let c = Math.max(0, Math.ceil((b.minX - X0) / CELL)); c <= Math.min(COLS - 1, Math.floor((b.maxX - X0) / CELL)); c++) {
      if (pointInRing(X0 + c * CELL, Z0 + r * CELL, f.outer)) low = Math.min(low, terrain[r * COLS + c]);
    }
  }
  return low;
}

/**
 * Resolve footprints to solids. Simple 3D Buildings: an outline with parts is drawn by its parts,
 * unless they leave much of it uncovered (a cathedral mapped with only its towers as parts).
 * Every part measures heights from its building's ground, so stacked parts meet on a hillside.
 * Grounded solids reach down to the lowest ground under them; a raised part (min_height) stays
 * raised only where something holds it up, the tags say it spans (bridge, layer), or a street
 * runs under it.
 */
export function planSolids(
  outlines: Footprint[],
  parts: Footprint[],
  terrain: Float32Array,
  streetPoints: StreetPoints,
  excluded: (f: Footprint) => boolean,
): Solid[] {
  const meanGround = (ring: Ring) => ring.reduce((s, [x, z]) => s + sampleGrid(terrain, x, z), 0) / ring.length;
  const parentOf = new Map<Footprint, Footprint>();
  const children = new Map<Footprint, Footprint[]>();
  for (const p of parts) {
    const [cx, cz] = centroid(p.outer);
    let best: Footprint | undefined;
    let bestArea = Infinity;
    for (const o of outlines) {
      const b = ringBounds(o.outer);
      if (cx < b.minX || cx > b.maxX || cz < b.minZ || cz > b.maxZ || !pointInRing(cx, cz, o.outer)) continue;
      const a = Math.abs(signedArea(o.outer));
      if (a < bestArea) {
        best = o;
        bestArea = a;
      }
    }
    if (!best) continue;
    parentOf.set(p, best);
    const list = children.get(best);
    if (list) list.push(p);
    else children.set(best, [p]);
  }

  type Draft = Omit<Solid, 'bottom' | 'top' | 'overhead' | 'passage'> & { minHeight: number; canopy: boolean; spans: boolean; streets: StreetRun[] | null };
  const drafts: Draft[] = [];
  const refs = new Map<Footprint, number>();
  const draft = (f: Footprint, underParts: boolean) => {
    const area = Math.abs(signedArea(f.outer));
    if (area < 6) return null;
    const district = districtAt(...centroid(f.outer));
    const h = buildingHeight(f, area, district);
    if (h.top < 2.2) return null;
    const parent = parentOf.get(f);
    const ref = refs.get(parent ?? f) ?? meanGround((parent ?? f).outer);
    refs.set(parent ?? f, ref);
    const streets = streetPoints.under(f.outer);
    const ceiling = streets ? Math.max(...streets.flatMap((r) => r.pts.map((p) => p.h))) + PASSAGE_CLEARANCE : -Infinity;
    // Too low to keep a street running under it clear.
    if (ref + h.top <= ceiling + 0.6) return null;
    const type = f.tags.building ?? f.tags['building:part'] ?? '';
    const d: Draft = {
      f, district, area, ref, height: h.top, minHeight: h.base, estimated: h.estimated, underParts, streets, ceiling,
      canopy: type === 'roof' || type === 'carport',
      spans: type === 'bridge' || f.tags['building:part'] === 'bridge' || parseInt(f.tags.layer ?? '0', 10) >= 1,
    };
    drafts.push(d);
    return d;
  };
  const partDrafts = new Map<Footprint, Draft>();
  for (const p of parts) {
    const d = draft(p, false);
    if (d) partDrafts.set(p, d);
  }
  for (const o of outlines) {
    if (excluded(o)) continue;
    const kids = children.get(o);
    if (kids && partCoverage(o, kids, Math.abs(signedArea(o.outer))) >= OUTLINE_COVERAGE) continue;
    const d = draft(o, !!kids);
    if (!d || !kids || !d.estimated) continue;
    // A guessed outline height never swallows the tagged parts standing on it.
    const partTops = kids.map((k) => partDrafts.get(k)).filter((k) => k && !k.canopy).map((k) => k!.height);
    if (partTops.length) d.height = Math.min(d.height, Math.max(...partTops));
  }

  // Bucket drafts so raised parts can look for what holds them up.
  const size = 32;
  const buckets = new Map<string, Draft[]>();
  for (const d of drafts) {
    if (d.canopy) continue;
    const b = ringBounds(d.f.outer);
    for (let cz = Math.floor(b.minZ / size); cz <= Math.floor(b.maxZ / size); cz++) {
      for (let cx = Math.floor(b.minX / size); cx <= Math.floor(b.maxX / size); cx++) {
        const key = `${cx},${cz}`;
        const list = buckets.get(key);
        if (list) list.push(d);
        else buckets.set(key, [d]);
      }
    }
  }
  /** Top of the highest volume under the draft's base (centroid or any corner), or null if none. */
  const restingOn = (d: Draft) => {
    const base = d.ref + d.minHeight;
    const [cx, cz] = centroid(d.f.outer);
    // Corners pulled a little inside, so a corner on a shared wall tests the volume it belongs to.
    const probes: [number, number][] = [[cx, cz], ...d.f.outer.map(([x, z]): [number, number] => {
      const len = Math.hypot(cx - x, cz - z) || 1;
      const t = Math.min(0.5, len / 2) / len;
      return [x + (cx - x) * t, z + (cz - z) * t];
    })];
    let best: number | null = null;
    for (const [x, z] of probes) {
      for (const q of buckets.get(`${Math.floor(x / size)},${Math.floor(z / size)}`) ?? []) {
        if (q === d || q.ref + q.minHeight >= base - 0.5 || !insideFootprint(x, z, q.f)) continue;
        best = Math.max(best ?? -Infinity, Math.min(base, q.ref + q.height));
      }
    }
    return best;
  };

  const solids: Solid[] = [];
  for (const d of drafts) {
    const { streets, ceiling } = d;
    // Outlines keep their min_height as tagged, as do canopies, bridges and anything over a street.
    // A raised part rests on whatever is under it (stacked parts whose tags leave a gap close it)
    // and comes down to the ground when nothing is.
    let base = d.minHeight > 0 ? d.ref + d.minHeight : null;
    if (base !== null && !d.canopy && !d.spans && !streets && d.f.tags['building:part']) {
      const rest = restingOn(d);
      base = rest === null ? null : base - rest > SUPPORT_TOLERANCE ? rest : base;
    }
    const overhead = base !== null || (d.spans && streets !== null);
    const top = d.ref + d.height - (d.underParts ? OUTLINE_INSET : 0);
    // Overhead: keep any street under it clear. Grounded: down to the lowest ground under it, and
    // where a street runs under, the walls open over it and a ceiling closes the passage.
    const bottom = overhead ? Math.max(base ?? -Infinity, ceiling) : lowestGround(d.f, terrain) - GROUND_SINK;
    if (top <= bottom + 0.6) continue;
    solids.push({
      f: d.f, district: d.district, area: d.area, ref: d.ref, height: d.height, bottom, top, estimated: d.estimated,
      overhead, passage: overhead ? null : streets, ceiling, underParts: d.underParts,
    });
  }
  return solids;
}

export function buildBuildings(
  outlines: Footprint[],
  parts: Footprint[],
  terrain: Float32Array,
  streets: StreetProbe,
  streetPoints: StreetPoints,
  excluded: (f: Footprint) => boolean,
): { mesh: MeshData; total: number; estimated: number; lifted: number } {
  const mesh = new MeshData('building');
  const solids = planSolids(outlines, parts, terrain, streetPoints, excluded);
  for (const s of solids) extrude(mesh, s, terrain, streets);
  return {
    mesh,
    total: solids.length,
    estimated: solids.filter((s) => s.estimated).length,
    lifted: solids.filter((s) => s.ceiling > -Infinity).length,
  };
}

/** Axis-aligned box in the building mesh, with plain (window-less) facade. */
function roofBox(mesh: MeshData, x: number, y: number, z: number, sx: number, sy: number, sz: number, yaw: number, color: THREE.Color) {
  const c = Math.cos(yaw);
  const sn = Math.sin(yaw);
  const corner = (dx: number, dz: number): [number, number] => [x + dx * c + dz * sn, z - dx * sn + dz * c];
  const ring: Ring = [corner(-sx / 2, -sz / 2), corner(sx / 2, -sz / 2), corner(sx / 2, sz / 2), corner(-sx / 2, sz / 2)];
  const r = orient(ring, true);
  const w = facadeW(Facade.Plain, sy);
  for (let i = 0; i < 4; i++) {
    const [ax, az] = r[i];
    const [bx, bz] = r[(i + 1) % 4];
    mesh.quad(
      mesh.vert(ax, y, az, color, 0, 0, 0, w), mesh.vert(bx, y, bz, color, 0, 0, 0, w),
      mesh.vert(bx, y + sy, bz, color, 0, sy, 0, w), mesh.vert(ax, y + sy, az, color, 0, sy, 0, w),
    );
  }
  const top = color.clone().multiplyScalar(0.9);
  const t = r.map(([px, pz]) => mesh.vert(px, y + sy, pz, top, 0, 0, 0, Facade.Roof));
  mesh.quad(t[0], t[3], t[2], t[1]);
}

/** The ring moved inward by d meters, for a negative-area ring (miter joins, eased at sharp corners). */
function inset(ring: Ring, d: number): Ring {
  const n = ring.length;
  return ring.map(([x, z], i) => {
    const [px, pz] = ring[(i + n - 1) % n];
    const [qx, qz] = ring[(i + 1) % n];
    const l1 = Math.hypot(x - px, z - pz) || 1;
    const l2 = Math.hypot(qx - x, qz - z) || 1;
    // Inward normals of the edges into and out of this corner (see addAwnings for outward).
    const n1x = (z - pz) / l1;
    const n1z = -(x - px) / l1;
    const n2x = (qz - z) / l2;
    const n2z = -(qx - x) / l2;
    const k = d / Math.max(0.25, 1 + n1x * n2x + n1z * n2z);
    return [x + (n1x + n2x) * k, z + (n1z + n2z) * k];
  });
}

/** Triangulated flat cap over the footprint at height y. */
function cap(mesh: MeshData, outer: Ring, holes: Ring[], y: number, color: THREE.Color, seed: number, kind: number) {
  const contour = outer.map(([x, z]) => new THREE.Vector2(x, z));
  const holePts = holes.map((h) => h.map(([x, z]) => new THREE.Vector2(x, z)));
  const all = [contour, ...holePts].flat();
  const verts = all.map((p) => mesh.vert(p.x, y, p.y, color, 0, 0, seed, kind));
  for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(contour, holePts)) {
    const [pa, pb, pc] = [all[a], all[b], all[c]];
    const up = (pb.y - pa.y) * (pc.x - pa.x) - (pb.x - pa.x) * (pc.y - pa.y);
    if (up >= 0) mesh.tri(verts[a], verts[b], verts[c]);
    else mesh.tri(verts[a], verts[c], verts[b]);
  }
}

/** Where a wall point stands over a passage street: the lintel height (street + clearance), else null. */
function passageLintel(x: number, z: number, runs: StreetRun[]): number | null {
  let lintel: number | null = null;
  for (const run of runs) {
    for (let i = 1; i < run.pts.length; i++) {
      const a = run.pts[i - 1];
      const b = run.pts[i];
      const vx = b.x - a.x;
      const vz = b.z - a.z;
      const t = THREE.MathUtils.clamp(((x - a.x) * vx + (z - a.z) * vz) / (vx * vx + vz * vz || 1), 0, 1);
      if (Math.hypot(x - (a.x + vx * t), z - (a.z + vz * t)) - run.half > PASSAGE_MARGIN) continue;
      const h = a.h + (b.h - a.h) * t + PASSAGE_CLEARANCE;
      lintel = lintel === null ? h : Math.max(lintel, h);
    }
  }
  return lintel;
}

function extrude(mesh: MeshData, s: Solid, terrain: Float32Array, streets: StreetProbe) {
  const { f, area, height, bottom, top, district } = s;
  const style = styleFor(f, height, district);
  const outer = s.underParts ? inset(orient(f.outer, true), OUTLINE_INSET) : orient(f.outer, true);
  const holes = f.holes.map((h) => orient(h, false));
  const [cx, cz] = centroid(outer);

  for (const ring of [outer, ...holes]) {
    let u = 0;
    for (let i = 0; i < ring.length; i++) {
      const [ax, az] = ring[i];
      const [bx, bz] = ring[(i + 1) % ring.length];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.01) continue;
      // v is measured from street level at this wall, so windows line up with the sidewalk
      // even where the wall extends below grade on a hillside.
      const street = Math.min(sampleGrid(terrain, ax, az), sampleGrid(terrain, bx, bz));
      // w carries the wall's top in the same street-relative units as v (cornices, last floor).
      const w = facadeW(style.facade, Math.max(0, top - street));
      // Over a passage the wall is cut into pieces, open below the lintel where the street passes.
      const n = s.passage ? Math.max(1, Math.ceil(len / PASSAGE_STEP)) : 1;
      const foot = (k: number) => (s.passage ? passageLintel(ax + ((bx - ax) * (k + 0.5)) / n, az + ((bz - az) * (k + 0.5)) / n, s.passage) ?? bottom : bottom);
      let k0 = 0;
      let y0 = foot(0);
      for (let k = 1; k <= n; k++) {
        const y = k < n ? foot(k) : NaN;
        if (y === y0) continue;
        const [px, pz] = [ax + ((bx - ax) * k0) / n, az + ((bz - az) * k0) / n];
        const [qx, qz] = [ax + ((bx - ax) * k) / n, az + ((bz - az) * k) / n];
        const [u0, u1] = [u + (len * k0) / n, u + (len * k) / n];
        mesh.quad(
          mesh.vert(px, y0, pz, style.wall, u0, y0 - street, style.seed, w), mesh.vert(qx, y0, qz, style.wall, u1, y0 - street, style.seed, w),
          mesh.vert(qx, top, qz, style.wall, u1, top - street, style.seed, w), mesh.vert(px, top, pz, style.wall, u0, top - street, style.seed, w),
        );
        k0 = k;
        y0 = y;
      }
      u += len;
    }
  }

  // The passage ceiling: the underside of the floors above the street.
  if (s.passage) cap(mesh, outer, holes, s.ceiling, style.wall.clone().multiplyScalar(0.55), 0, facadeW(Facade.Plain, 0));

  // Awnings over street-facing ground floors.
  if (style.awning && !s.overhead && !s.passage && height > 4.5) addAwnings(mesh, outer, f.id, style.awning, terrain, streets);

  // Roof: gable when compact and small, otherwise flat with a parapet and rooftop kit. An outline
  // drawn under its parts stays a plain slab: anything on it would poke through the parts.
  const b = ringBounds(outer);
  const bw = b.maxX - b.minX;
  const bd = b.maxZ - b.minZ;
  const compact = area / Math.max(1, bw * bd) > 0.78;
  if (style.gable && compact && Math.max(bw, bd) < 22 && height < 14 && !s.underParts) {
    gableRoof(mesh, b, top, Math.min(Math.min(bw, bd) * 0.3, 3.2), style.roof);
    return;
  }
  cap(mesh, outer, holes, top, style.roof, style.seed, Facade.Roof);
  if (s.underParts) return;

  // Parapet: the outer wall carried past the roof line (the material is double-sided).
  const parapet = height > 45 ? 1.6 : 0.9;
  const pc = style.facade === Facade.Curtain ? style.wall.clone().lerp(new THREE.Color('#c9ced1'), 0.5) : style.wall.clone().multiplyScalar(0.88);
  const pw = facadeW(Facade.Parapet, parapet);
  for (let i = 0; i < outer.length; i++) {
    const [ax, az] = outer[i];
    const [bx, bz] = outer[(i + 1) % outer.length];
    mesh.quad(
      mesh.vert(ax, top, az, pc, 0, 0, 0, pw), mesh.vert(bx, top, bz, pc, 0, 0, 0, pw),
      mesh.vert(bx, top + parapet, bz, pc, 0, parapet, 0, pw), mesh.vert(ax, top + parapet, az, pc, 0, parapet, 0, pw),
    );
  }

  // Rooftop kit: mechanical penthouse on towers, HVAC units on mid-size roofs.
  const rnd = mulberry32(f.id);
  const yaw = Math.atan2(outer[1][1] - outer[0][1], outer[1][0] - outer[0][0]);
  const inside = (x: number, z: number) => pointInRing(x, z, outer) && !holes.some((h) => pointInRing(x, z, h));
  if (height > 45 && inside(cx, cz)) {
    const side = Math.min(bw, bd) * 0.42;
    const pent = Math.min(12, 5 + height * 0.04);
    roofBox(mesh, cx, top, cz, side, pent, side * (0.8 + rnd() * 0.4), -yaw, style.wall.clone().lerp(ROOF_DARK, 0.25));
    if (height > 120) roofBox(mesh, cx, top + pent, cz, side * 0.45, pent * 0.7, side * 0.45, -yaw, style.wall.clone().lerp(new THREE.Color('#d6dadb'), 0.4));
  } else if (area > 250) {
    const units = Math.min(6, Math.floor(area / 500) + 1);
    for (let k = 0; k < units; k++) {
      for (let attempt = 0; attempt < 6; attempt++) {
        const ux = b.minX + rnd() * bw;
        const uz = b.minZ + rnd() * bd;
        const sx = 2 + rnd() * 3;
        const sz = 1.6 + rnd() * 2.4;
        if (!inside(ux, uz) || !inside(ux + sx / 2, uz) || !inside(ux - sx / 2, uz) || !inside(ux, uz + sz / 2) || !inside(ux, uz - sz / 2)) continue;
        roofBox(mesh, ux, top, uz, sx, 1.1 + rnd() * 1.4, sz, -yaw, HVAC);
        break;
      }
    }
  }
}

function gableRoof(mesh: MeshData, b: { minX: number; minZ: number; maxX: number; maxZ: number }, top: number, rise: number, c: THREE.Color) {
  const [x0, z0, x1, z1] = [b.minX, b.minZ, b.maxX, b.maxZ];
  const ridgeY = top + rise;
  if (x1 - x0 >= z1 - z0) {
    const zm = (z0 + z1) / 2;
    const a = mesh.vert(x0, top, z0, c); const bb = mesh.vert(x1, top, z0, c);
    const cc = mesh.vert(x1, ridgeY, zm, c); const d = mesh.vert(x0, ridgeY, zm, c);
    mesh.quad(a, bb, cc, d);
    const e = mesh.vert(x0, top, z1, c); const f2 = mesh.vert(x1, top, z1, c);
    mesh.quad(f2, e, d, cc);
    mesh.tri(e, a, d);
    mesh.tri(bb, f2, cc);
  } else {
    const xm = (x0 + x1) / 2;
    const a = mesh.vert(x0, top, z0, c); const bb = mesh.vert(x0, top, z1, c);
    const cc = mesh.vert(xm, ridgeY, z1, c); const d = mesh.vert(xm, ridgeY, z0, c);
    mesh.quad(a, bb, cc, d);
    const e = mesh.vert(x1, top, z0, c); const f2 = mesh.vert(x1, top, z1, c);
    mesh.quad(f2, e, d, cc);
    mesh.tri(e, a, d);
    mesh.tri(bb, f2, cc);
  }
}

const AWNING_HEIGHT = 3.4;
const AWNING_DEPTH = 1.5;

/** Sloped fabric awnings along wall runs that face a street. */
function addAwnings(mesh: MeshData, outer: Ring, id: number, color: THREE.Color, terrain: Float32Array, streets: StreetProbe) {
  const valance = color.clone().multiplyScalar(0.8);
  const w = facadeW(Facade.Plain, 1);
  for (let i = 0; i < outer.length; i++) {
    const [ax, az] = outer[i];
    const [bx, bz] = outer[(i + 1) % outer.length];
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 4) continue;
    const dx = (bx - ax) / len;
    const dz = (bz - az) / len;
    // Outward normal for a negative-area ring (see orient()).
    const nx = -dz;
    const nz = dx;
    const mx = (ax + bx) / 2;
    const mz = (az + bz) / 2;
    if (streets.clearance(mx + nx * 2.5, mz + nz * 2.5, -1) > 2.2) continue;
    // Split long walls into shop-width awnings with gaps between storefronts.
    const shops = Math.max(1, Math.round(len / 7));
    const span = len / shops;
    for (let k = 0; k < shops; k++) {
      if (hash01(id * 13 + i * 7 + k) < 0.25) continue;
      const s0 = k * span + 0.6;
      const s1 = (k + 1) * span - 0.6;
      if (s1 - s0 < 2) continue;
      const p0x = ax + dx * s0;
      const p0z = az + dz * s0;
      const p1x = ax + dx * s1;
      const p1z = az + dz * s1;
      const g = sampleGrid(terrain, (p0x + p1x) / 2, (p0z + p1z) / 2);
      const yIn = g + AWNING_HEIGHT;
      const yOut = yIn - 0.55;
      const ox = nx * AWNING_DEPTH;
      const oz = nz * AWNING_DEPTH;
      const lift = 0.05; // off the wall face to avoid z-fighting
      mesh.quad(
        mesh.vert(p0x + nx * lift, yIn, p0z + nz * lift, color, 0, 0, 0, w),
        mesh.vert(p1x + nx * lift, yIn, p1z + nz * lift, color, 0, 0, 0, w),
        mesh.vert(p1x + ox, yOut, p1z + oz, color, 0, 0, 0, w),
        mesh.vert(p0x + ox, yOut, p0z + oz, color, 0, 0, 0, w),
      );
      mesh.quad(
        mesh.vert(p0x + ox, yOut, p0z + oz, valance, 0, 0, 0, w),
        mesh.vert(p1x + ox, yOut, p1z + oz, valance, 0, 0, 0, w),
        mesh.vert(p1x + ox, yOut - 0.4, p1z + oz, valance, 0, 0, 0, w),
        mesh.vert(p0x + ox, yOut - 0.4, p0z + oz, valance, 0, 0, 0, w),
      );
    }
  }
}

/** 1 where a building footprint covers the terrain cell (keeps trees out of buildings). */
export function footprintRaster(footprints: Footprint[], dilate: boolean): Uint8Array {
  const grid = new Uint8Array(ROWS * COLS);
  for (const f of footprints) {
    const b = ringBounds(f.outer);
    const c0 = Math.max(0, Math.floor((b.minX - X0) / CELL));
    const c1 = Math.min(COLS - 1, Math.ceil((b.maxX - X0) / CELL));
    const r0 = Math.max(0, Math.floor((b.minZ - Z0) / CELL));
    const r1 = Math.min(ROWS - 1, Math.ceil((b.maxZ - Z0) / CELL));
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        if (pointInRing(X0 + c * CELL, Z0 + r * CELL, f.outer)) grid[r * COLS + c] = 1;
      }
    }
  }
  if (!dilate) return grid;
  // Dilate by one cell so canopies don't clip walls.
  const out = grid.slice();
  for (let r = 1; r < ROWS - 1; r++) {
    for (let c = 1; c < COLS - 1; c++) {
      const k = r * COLS + c;
      if (grid[k] || grid[k - 1] || grid[k + 1] || grid[k - COLS] || grid[k + COLS]) out[k] = 1;
    }
  }
  return out;
}

// ---------- trees ----------
/** t: 1 = conifer. g: street trees stand in a sidewalk grate, aligned to this heading. */
export interface Tree { x: number; y: number; z: number; s: number; t: number; r: number; g?: number }

const CONIFER = /pinus|picea|abies|pseudotsuga|thuja|tsuga|sequoia|cupressus|chamaecyparis/i;

/**
 * Trees: OSM-mapped trees, street trees along named streets, and canopy scattered over
 * green ground (parks and steep greenbelts) — Seattle's slopes read as evergreen.
 */
export function placeTrees(
  nodes: Map<number, [number, number]>,
  nodeTags: Map<number, Tags>,
  roads: Road[],
  ground: Uint8Array,
  occupied: Uint8Array,
  streets: StreetProbe,
  terrain: Float32Array,
): Tree[] {
  const trees: Tree[] = [];
  const rnd = mulberry32(424242);
  const blocked = (x: number, z: number) => {
    const c = Math.round((x - X0) / CELL);
    const r = Math.round((z - Z0) / CELL);
    if (c < 0 || r < 0 || c >= COLS || r >= ROWS) return true;
    return occupied[r * COLS + c] === 1 || streets.clearance(x, z, -1) < 0.8;
  };
  const push = (x: number, z: number, seed: number, coniferBias: number, grate?: number) => {
    if (blocked(x, z)) return;
    const h = hash01(seed);
    trees.push({
      x, y: sampleGrid(terrain, x, z), z,
      s: 0.75 + hash01(seed + 3) * 0.6,
      t: h < coniferBias ? 1 : 0,
      r: hash01(seed + 7) * Math.PI * 2,
      g: grate,
    });
  };

  for (const [id, [x, z]] of nodes) {
    const tags = nodeTags.get(id);
    if (tags?.natural !== 'tree') continue;
    const species = `${tags.genus ?? ''} ${tags.species ?? ''} ${tags.taxon ?? ''}`;
    push(x, z, id, CONIFER.test(species) ? 0.95 : 0.1);
  }

  for (const road of roads) {
    if (road.bridge || road.rank < 2 || road.rank > 4 || !road.name) continue;
    let travelled = 0;
    for (let i = 1; i < road.pts.length; i++) {
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      const len = Math.hypot(bx - ax, bz - az) || 1;
      travelled += len;
      if (travelled < 12) continue;
      travelled = 0;
      const dx = (bx - ax) / len;
      const dz = (bz - az) / len;
      if (road.sidewalk === 0) continue;
      const off = road.width / 2 + Math.min(1.3, road.sidewalk * 0.4);
      for (const side of [1, -1]) {
        if (rnd() < 0.35) continue;
        const along = (rnd() - 0.5) * 3;
        push(bx - dz * off * side + dx * along, bz + dx * off * side + dz * along, road.way.id * 31 + i * 2 + side, 0.08, Math.atan2(dx, dz));
      }
    }
  }

  const step = 4; // cells: one candidate per 8 m
  for (let r = 0; r < ROWS; r += step) {
    for (let c = 0; c < COLS; c += step) {
      if (ground[r * COLS + c] !== 1 || rnd() > 0.62) continue;
      const x = X0 + (c + (rnd() - 0.5) * step) * CELL;
      const z = Z0 + (r + (rnd() - 0.5) * step) * CELL;
      push(x, z, Math.round(x * 7 + z * 13), 0.45);
    }
  }

  const max = 9000;
  if (trees.length <= max) return trees;
  const keep = max / trees.length;
  return trees.filter((t) => hash01(Math.round(t.x * 31 + t.z * 17)) < keep);
}
