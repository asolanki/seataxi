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
  const minHeight = parseMeters(t.min_height) ?? (t['building:min_level'] ? parseFloat(t['building:min_level']) * LEVEL : 0);
  const tagged = parseMeters(t.height) ?? (t['building:levels'] ? parseFloat(t['building:levels']) * LEVEL + 1 : null);
  const type = t.building ?? t['building:part'] ?? '';
  // Canopies (building=roof) are a slab overhead, not a solid block: cars drive under them.
  if (type === 'roof' || type === 'carport') {
    const top = Math.max(tagged ?? 0, 6);
    return { top, base: Math.max(minHeight, top - 0.6), estimated: tagged === null };
  }
  if (tagged !== null) return { top: tagged, base: minHeight, estimated: false };
  const levels =
    type === 'house' || type === 'detached' || type === 'shed' || type === 'garage' || type === 'hut' ? 2
    : type === 'apartments' || type === 'residential' || type === 'dormitory' ? 5
    : type === 'office' ? (district === 'downtown' || district === 'slu' ? 12 : 5)
    : type === 'commercial' || type === 'retail' ? (area > 2500 ? 6 : 3)
    : type === 'hotel' ? 10
    : type === 'parking' || type === 'garage' ? 4
    : area > 4000 ? (district === 'downtown' || district === 'slu' ? 10 : 4)
    : area > 1200 ? 3
    : 2;
  return { top: levels * LEVEL + 1, base: minHeight, estimated: true };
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

/** Street centerline samples, bucketed so footprints can ask "does a street run under me?". */
export class StreetPoints {
  private readonly size = 24;
  private readonly cells = new Map<string, { x: number; z: number; h: number }[]>();

  constructor(roads: Road[]) {
    for (const r of roads) {
      const passage = r.way.tags.tunnel === 'building_passage' || r.way.tags.covered === 'yes';
      if (r.bridge || (r.rank < 1 && !passage)) continue;
      r.pts.forEach(([x, z], i) => {
        const key = `${Math.floor(x / this.size)},${Math.floor(z / this.size)}`;
        const list = this.cells.get(key);
        const p = { x, z, h: r.heights[i] };
        if (list) list.push(p);
        else this.cells.set(key, [p]);
      });
    }
  }

  /** Highest street running through the ring, or null. */
  under(ring: Ring): number | null {
    const b = ringBounds(ring);
    let best: number | null = null;
    for (let cz = Math.floor(b.minZ / this.size); cz <= Math.floor(b.maxZ / this.size); cz++) {
      for (let cx = Math.floor(b.minX / this.size); cx <= Math.floor(b.maxX / this.size); cx++) {
        for (const p of this.cells.get(`${cx},${cz}`) ?? []) {
          if (p.x < b.minX || p.x > b.maxX || p.z < b.minZ || p.z > b.maxZ || !pointInRing(p.x, p.z, ring)) continue;
          best = best === null ? p.h : Math.max(best, p.h);
        }
      }
    }
    return best;
  }
}

/** Clear height kept under any building a street runs beneath. */
const PASSAGE_CLEARANCE = 6;

export function buildBuildings(
  outlines: Footprint[],
  parts: Footprint[],
  terrain: Float32Array,
  streets: StreetProbe,
  streetPoints: StreetPoints,
  excluded: (f: Footprint) => boolean,
): { mesh: MeshData; total: number; estimated: number; lifted: number } {
  // Simple 3D Buildings: an outline that contains parts is drawn by its parts instead.
  const covered = new Set<Footprint>();
  for (const p of parts) {
    const cx = p.outer.reduce((s, q) => s + q[0], 0) / p.outer.length;
    const cz = p.outer.reduce((s, q) => s + q[1], 0) / p.outer.length;
    for (const o of outlines) {
      const b = ringBounds(o.outer);
      if (cx < b.minX || cx > b.maxX || cz < b.minZ || cz > b.maxZ) continue;
      if (pointInRing(cx, cz, o.outer)) covered.add(o);
    }
  }
  const mesh = new MeshData('building');
  let total = 0;
  let estimated = 0;
  let lifted = 0;
  for (const f of [...outlines.filter((o) => !covered.has(o) && !excluded(o)), ...parts]) {
    const solid = extrude(mesh, f, terrain, streets, streetPoints.under(f.outer));
    if (solid) {
      total++;
      if (solid.estimated) estimated++;
      if (solid.lifted) lifted++;
    }
  }
  return { mesh, total, estimated, lifted };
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

function extrude(mesh: MeshData, f: Footprint, terrain: Float32Array, streets: StreetProbe, streetUnder: number | null): { estimated: boolean; lifted: boolean } | null {
  let outer = f.outer;
  const area = Math.abs(signedArea(outer));
  if (area < 6) return null;
  const cx = outer.reduce((s, p) => s + p[0], 0) / outer.length;
  const cz = outer.reduce((s, p) => s + p[1], 0) / outer.length;
  const district = districtAt(cx, cz);
  const { top: height, base: minHeight, estimated } = buildingHeight(f, area, district);
  if (height < 2.2) return null;
  const grounds = outer.map(([x, z]) => sampleGrid(terrain, x, z));
  const groundMin = Math.min(...grounds);
  const groundAvg = grounds.reduce((a, b) => a + b, 0) / grounds.length;
  let bottom = minHeight > 0 ? groundAvg + minHeight : groundMin - 1.5;
  // A street runs under this footprint (a passage, or an outline drawn over the road): keep it open.
  const lifted = streetUnder !== null && bottom < streetUnder + PASSAGE_CLEARANCE;
  if (lifted) bottom = streetUnder + PASSAGE_CLEARANCE;
  const top = groundAvg + height;
  if (top <= bottom + 0.6) return null;

  const style = styleFor(f, height, district);
  outer = orient(outer, true);
  const holes = f.holes.map((h) => orient(h, false));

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
      const v0 = bottom - street;
      // w carries the wall's top in the same street-relative units as v (cornices, last floor).
      const w = facadeW(style.facade, Math.max(0, top - street));
      const a0 = mesh.vert(ax, bottom, az, style.wall, u, v0, style.seed, w);
      const b0 = mesh.vert(bx, bottom, bz, style.wall, u + len, v0, style.seed, w);
      const b1 = mesh.vert(bx, top, bz, style.wall, u + len, top - street, style.seed, w);
      const a1 = mesh.vert(ax, top, az, style.wall, u, top - street, style.seed, w);
      mesh.quad(a0, b0, b1, a1);
      u += len;
    }
  }

  // Awnings over street-facing ground floors.
  if (style.awning && minHeight === 0 && !lifted && height > 4.5) addAwnings(mesh, outer, f.id, style.awning, terrain, streets);

  // Roof: gable when compact and small, otherwise flat with a parapet and rooftop kit.
  const b = ringBounds(outer);
  const bw = b.maxX - b.minX;
  const bd = b.maxZ - b.minZ;
  const compact = area / Math.max(1, bw * bd) > 0.78;
  if (style.gable && compact && Math.max(bw, bd) < 22 && height < 14) {
    gableRoof(mesh, b, top, Math.min(Math.min(bw, bd) * 0.3, 3.2), style.roof);
    return { estimated, lifted };
  }

  const contour = outer.map(([x, z]) => new THREE.Vector2(x, z));
  const holePts = holes.map((h) => h.map(([x, z]) => new THREE.Vector2(x, z)));
  const all = [contour, ...holePts].flat();
  const base = all.map((p) => mesh.vert(p.x, top, p.y, style.roof, 0, 0, style.seed, Facade.Roof));
  for (const [a, bIdx, c] of THREE.ShapeUtils.triangulateShape(contour, holePts)) {
    const [pa, pb, pc] = [all[a], all[bIdx], all[c]];
    const up = (pb.y - pa.y) * (pc.x - pa.x) - (pb.x - pa.x) * (pc.y - pa.y);
    if (up >= 0) mesh.tri(base[a], base[bIdx], base[c]);
    else mesh.tri(base[a], base[c], base[bIdx]);
  }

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
  return { estimated, lifted };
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
