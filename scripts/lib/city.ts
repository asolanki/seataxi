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
  hash01, MeshData, mulberry32, pointInRing, ringBounds, sampleGrid, signedArea,
  type OsmRelation, type OsmWay, type Ring, type Tags,
} from './mapdata.ts';
import { signText, type Road } from './streets.ts';

// ---------- districts ----------
type District = 'waterfront' | 'pioneer' | 'downtown' | 'slu' | 'belltown' | 'capitol' | 'firsthill' | 'center';

const DISTRICT_CENTERS: { d: District; x: number; z: number }[] = [
  { d: 'waterfront', x: -640, z: 0 },
  { d: 'pioneer', x: -300, z: 620 },
  { d: 'downtown', x: -430, z: 250 },
  { d: 'slu', x: -200, z: -220 },
  { d: 'belltown', x: -700, z: -260 },
  { d: 'capitol', x: 520, z: -300 },
  { d: 'firsthill', x: 90, z: 470 },
  { d: 'center', x: -980, z: -720 },
];

const DISTRICT_STYLE: Record<District, { walls: string[]; roof: string; glass: number }> = {
  waterfront: { walls: ['#7d3f34', '#8f4a3a', '#6a3a30', '#a05a44'], roof: '#3f3a36', glass: 0.15 },
  pioneer: { walls: ['#9c5a44', '#a9694f', '#8b4a38', '#b07a5a', '#7e4634'], roof: '#46403a', glass: 0.1 },
  downtown: { walls: ['#8d9aa3', '#6f8797', '#5d7b8c', '#a9b3b8', '#4d5a66'], roof: '#42484e', glass: 0.62 },
  slu: { walls: ['#7d8f98', '#9aa8ad', '#5f7482', '#b6bcb8', '#6d7d86'], roof: '#454b50', glass: 0.55 },
  belltown: { walls: ['#9c5a44', '#b79a86', '#6f7f8a', '#8f4a3a', '#c2b6a4'], roof: '#413d3a', glass: 0.3 },
  capitol: { walls: ['#9c5a44', '#b07a5a', '#8b4a38', '#cbb79a', '#d8cbb2', '#7a4a3c'], roof: '#4a443c', glass: 0.12 },
  firsthill: { walls: ['#a9684f', '#c4b8a4', '#8a5a46', '#b9c2c2', '#9aa39c'], roof: '#45403c', glass: 0.2 },
  center: { walls: ['#c9c2b2', '#a8b0ae', '#8f9a9c', '#d6cdb8', '#7d8a8e'], roof: '#494540', glass: 0.4 },
};

const districtAt = (x: number, z: number): District => {
  let best = DISTRICT_CENTERS[0];
  let bestD = Infinity;
  for (const c of DISTRICT_CENTERS) {
    const d = (c.x - x) ** 2 + (c.z - z) ** 2;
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
  if (tagged !== null) return { top: tagged, base: minHeight, estimated: false };
  const type = t.building ?? t['building:part'] ?? '';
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

interface Style { wall: THREE.Color; roof: THREE.Color; seed: number; glass: number; gable: boolean }

function styleFor(f: Footprint, height: number, district: District): Style {
  const palette = DISTRICT_STYLE[district];
  const t = f.tags;
  const seed = hash01(f.id);
  const taggedColour = (t['building:colour'] ?? t.colour ?? '').split(';')[0].trim().toLowerCase();
  const taggedMaterial = (t['building:material'] ?? '').toLowerCase();
  let wall: THREE.Color;
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(taggedColour) || taggedColour in THREE.Color.NAMES) wall = new THREE.Color(taggedColour);
  else if (taggedMaterial.includes('brick')) wall = new THREE.Color(palette.walls.find((c) => /9c|8b|a6|7e|b0/i.test(c)) ?? palette.walls[0]);
  else if (taggedMaterial.includes('glass')) wall = new THREE.Color('#6d8797');
  else if (taggedMaterial.includes('concrete')) wall = new THREE.Color('#b9b3a6');
  else {
    wall = new THREE.Color(palette.walls[Math.floor(seed * palette.walls.length) % palette.walls.length]);
    // Tall towers in a brick palette still read as towers: cool them down.
    if (height > 45 && palette.glass < 0.4) wall.lerp(new THREE.Color('#77889a'), 0.55);
  }
  wall.offsetHSL((seed - 0.5) * 0.02, 0, (seed - 0.5) * 0.06);
  const roofTag = (t['roof:colour'] ?? '').split(';')[0].trim().toLowerCase();
  const roof = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(roofTag) ? new THREE.Color(roofTag) : wall.clone().lerp(ROOF_DARK, 0.55);
  const shape = (t['roof:shape'] ?? '').toLowerCase();
  const small = height < 15;
  const gable = shape === 'gabled' || shape === 'hipped' || shape === 'gambrel' || (small && /house|garage|shed|detached|retail|church/.test(t.building ?? '') && seed > 0.45);
  return { wall, roof, seed, glass: palette.glass, gable };
}

// ---------- extrusion ----------
const orient = (ring: Ring, wantNegative: boolean) => (signedArea(ring) < 0 === wantNegative ? ring : ring.slice().reverse());
const WALL = 1;
const ROOF = 0;

export function buildBuildings(
  outlines: Footprint[],
  parts: Footprint[],
  terrain: Float32Array,
  excluded: (f: Footprint) => boolean,
): { mesh: MeshData; total: number; estimated: number } {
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
  for (const f of [...outlines.filter((o) => !covered.has(o) && !excluded(o)), ...parts]) {
    const solid = extrude(mesh, f, terrain);
    if (solid) {
      total++;
      if (solid.estimated) estimated++;
    }
  }
  return { mesh, total, estimated };
}

function extrude(mesh: MeshData, f: Footprint, terrain: Float32Array): { estimated: boolean } | null {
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
  const bottom = minHeight > 0 ? groundAvg + minHeight : groundMin - 1.5;
  const top = groundAvg + height;
  if (top <= bottom + 0.6) return null;

  const style = styleFor(f, height, district);
  outer = orient(outer, true);
  const holes = f.holes.map((h) => orient(h, false));
  const wallHeight = top - bottom;

  for (const ring of [outer, ...holes]) {
    let u = 0;
    for (let i = 0; i < ring.length; i++) {
      const [ax, az] = ring[i];
      const [bx, bz] = ring[(i + 1) % ring.length];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.01) continue;
      const a0 = mesh.vert(ax, bottom, az, style.wall, u, 0, style.seed, WALL);
      const b0 = mesh.vert(bx, bottom, bz, style.wall, u + len, 0, style.seed, WALL);
      const b1 = mesh.vert(bx, top, bz, style.wall, u + len, wallHeight, style.seed, WALL);
      const a1 = mesh.vert(ax, top, az, style.wall, u, wallHeight, style.seed, WALL);
      mesh.quad(a0, b0, b1, a1);
      u += len;
    }
  }

  // Roof: flat slab, or a gable when the footprint is compact enough to read as one.
  const b = ringBounds(outer);
  const bw = b.maxX - b.minX;
  const bd = b.maxZ - b.minZ;
  // Gables only where the bbox closely matches the footprint: a big L-shaped building would
  // otherwise sprout a roof plane spanning its whole bounding box.
  const compact = area / Math.max(1, bw * bd) > 0.78;
  if (style.gable && compact && Math.max(bw, bd) < 22 && height < 14) {
    const ridgeAlongX = bw >= bd;
    const rise = Math.min(Math.min(bw, bd) * 0.3, 3.2);
    const ridgeY = top + rise;
    const [x0, z0, x1, z1] = [b.minX, b.minZ, b.maxX, b.maxZ];
    const c = style.roof;
    if (ridgeAlongX) {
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
  } else {
    const contour = outer.map(([x, z]) => new THREE.Vector2(x, z));
    const holePts = holes.map((h) => h.map(([x, z]) => new THREE.Vector2(x, z)));
    const all = [contour, ...holePts].flat();
    const base = all.map((p) => mesh.vert(p.x, top, p.y, style.roof, 0, 0, style.seed, ROOF));
    for (const [a, bIdx, c] of THREE.ShapeUtils.triangulateShape(contour, holePts)) {
      const [pa, pb, pc] = [all[a], all[bIdx], all[c]];
      const up = (pb.y - pa.y) * (pc.x - pa.x) - (pb.x - pa.x) * (pc.y - pa.y);
      if (up >= 0) mesh.tri(base[a], base[bIdx], base[c]);
      else mesh.tri(base[a], base[c], base[bIdx]);
    }
  }
  return { estimated };
}

// ---------- trees ----------
export interface Tree { x: number; y: number; z: number; s: number; t: number; r: number }

const CONIFER = /pinus|picea|abies|pseudotsuga|thuja|tsuga|sequoia|cupressus|chamaecyparis/i;

export function placeTrees(
  nodes: Map<number, [number, number]>,
  nodeTags: Map<number, Tags>,
  roads: Road[],
  parks: Ring[],
  terrain: Float32Array,
): Tree[] {
  const trees: Tree[] = [];
  const rnd = mulberry32(424242);
  const push = (x: number, z: number, seed: number, coniferBias = 0.25) => {
    const h = hash01(seed);
    trees.push({
      x, y: sampleGrid(terrain, x, z), z,
      s: 0.72 + h * 0.62,
      t: h < coniferBias ? 1 : 0,
      r: hash01(seed + 7) * Math.PI * 2,
    });
  };

  // Trees mapped in OSM.
  for (const [id, [x, z]] of nodes) {
    const tags = nodeTags.get(id);
    if (tags?.natural !== 'tree') continue;
    const species = `${tags.genus ?? ''} ${tags.species ?? ''} ${tags.taxon ?? ''}`;
    push(x, z, id, CONIFER.test(species) ? 0.95 : 0.12);
  }

  // Street trees along commercial and residential blocks.
  for (const road of roads) {
    if (road.bridge || road.rank < 2 || road.rank > 4 || !road.name) continue;
    const spacing = 13;
    let travelled = 0;
    for (let i = 1; i < road.pts.length; i++) {
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      travelled += Math.hypot(bx - ax, bz - az);
      if (travelled < spacing) continue;
      travelled = 0;
      const side = Math.floor(rnd() * 2) ? 1 : -1;
      const len = Math.hypot(bx - ax, bz - az) || 1;
      const nx = (-(bz - az) / len) * side;
      const nz = ((bx - ax) / len) * side;
      const off = road.width / 2 + road.sidewalk * 0.55;
      const jitter = (rnd() - 0.5) * 4;
      push(bx + nx * off + jitter, bz + nz * off + jitter, road.way.id * 31 + i, 0.18);
    }
  }

  // Park canopy: a jittered grid inside each park polygon.
  for (const ring of parks) {
    const b = ringBounds(ring);
    for (let z = b.minZ + 4; z < b.maxZ - 4; z += 9) {
      for (let x = b.minX + 4; x < b.maxX - 4; x += 9) {
        if (rnd() > 0.55) continue;
        const jx = x + (rnd() - 0.5) * 6;
        const jz = z + (rnd() - 0.5) * 6;
        if (!pointInRing(jx, jz, ring)) continue;
        push(jx, jz, Math.round(jx * 7 + jz * 13), 0.3);
      }
    }
  }

  // Thinning: keep the city green without a forest of instances on every street.
  const max = 6500;
  if (trees.length <= max) return trees;
  const keep = max / trees.length;
  // Deterministic thinning: keep a hash-chosen subset so trees stay evenly spread.
  return trees.filter((t) => hash01(Math.round(t.x * 31 + t.z * 17)) < keep);
}

// ---------- props ----------
export interface Prop { x: number; y: number; z: number; r: number }

export function placeProps(nodes: Map<number, [number, number]>, nodeTags: Map<number, Tags>, terrain: Float32Array) {
  const signals: Prop[] = [];
  const lamps: Prop[] = [];
  for (const [id, tags] of nodeTags) {
    const p = nodes.get(id);
    if (!p) continue;
    const y = sampleGrid(terrain, p[0], p[1]);
    const r = hash01(id) * Math.PI * 2;
    if (tags.highway === 'traffic_signals') signals.push({ x: p[0], y, z: p[1], r });
    else if (tags.highway === 'street_lamp') lamps.push({ x: p[0], y, z: p[1], r });
  }
  return { signals, lamps };
}

/** Shop names on Pike/Pine storefronts, used for awnings and blade signs. */
export function storefrontNames(outlines: Footprint[]): { x: number; z: number; yaw: number; text: string }[] {
  return outlines
    .filter((f) => (f.tags.shop || f.tags.amenity === 'restaurant' || f.tags.amenity === 'cafe') && f.tags.name)
    .slice(0, 400)
    .map((f) => {
      const b = ringBounds(f.outer);
      return {
        x: (b.minX + b.maxX) / 2,
        z: (b.minZ + b.maxZ) / 2,
        yaw: 0,
        text: signText(f.tags.name!.slice(0, 22)),
      };
    });
}
