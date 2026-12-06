/**
 * The park pass. Every park, garden, playground and plaza in the playable core gets what OSM
 * knows about it drawn: its footpaths and steps, its plazas, its courts and fields, a kit in each
 * playground, and the furniture mapped inside it (benches, picnic tables, grills, drinking
 * fountains, waste baskets, park lamps). Hand-built details of particular parks live in
 * parksites.ts and run last, on the same context.
 *
 * Decals (paths, surfaces, markings) go to the street-marks layer; instanced furniture goes to
 * map.json as flat `[kind, x, y, z, yaw, size]` tuples the runtime bakes into its prop tiles.
 */
import * as THREE from 'three';
import { hash01, osmLength, relationRings, sampleGrid, type OsmData, type OsmWay, type Tags } from './mapdata.ts';
import { bar, fillPolygon, hex, polylineLength, resample, ribbon, tint } from './parkgeo.ts';
import { drawPitch, drawPlayground, placeProp } from './parkfields.ts';
import { AreaIndex, SegGrid, areaOf, cellAt, makeArea, markDisc, markRing, type Area, type ParkContext, Prop } from './parktypes.ts';
import { buildSites } from './parksites.ts';

const isParkish = (t: Tags) =>
  /^(park|garden|playground|pitch|common|dog_park)$/.test(t.leisure ?? '') ||
  /^(recreation_ground|cemetery|village_green|forest|meadow)$/.test(t.landuse ?? '') ||
  /^(wood|scrub)$/.test(t.natural ?? '') ||
  (t.landuse === 'grass' && !!t.name);

/** The park-like areas of the core: every way, and every outer ring of a relation. */
export function collectAreas(osm: OsmData, byId: Map<number, OsmWay>): Area[] {
  const out: Area[] = [];
  for (const w of osm.ways) {
    if (!isParkish(w.tags)) continue;
    const pts = w.nodes.map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p);
    if (pts.length >= 4 && w.nodes[0] === w.nodes[w.nodes.length - 1]) out.push(makeArea(w.id, w.tags.name ?? '', w.tags, pts.slice(0, -1)));
  }
  for (const rel of osm.relations) {
    if (!isParkish(rel.tags)) continue;
    for (const ring of relationRings(rel, byId, osm.nodes, 'outer')) out.push(makeArea(rel.id, rel.tags.name ?? '', rel.tags, ring));
  }
  return out;
}

// ---------- footpaths and steps ----------
const PATH_COLORS: Record<string, string> = {
  concrete: '#b9b5ab', asphalt: '#6a6e73', paved: '#aaa69c', paving_stones: '#a99f94', brick: '#a2634e', bricks: '#a2634e', sett: '#9a8f84',
  gravel: '#b9a888', fine_gravel: '#c3b496', compacted: '#b7a583', unpaved: '#a99575', pebblestone: '#b5a58a',
  dirt: '#8b7455', ground: '#8e7a5b', earth: '#8b7455', mud: '#7c6648', sand: '#cdbd91', clay: '#a8805a', grass: '#7aa05f', woodchips: '#8b6540',
  wood: '#8a6a47', grass_paver: '#8da36f', stepping_stones: '#8f8b82', rock: '#8c8579', stone: '#9a9488',
};

function pathColor(t: Tags): THREE.Color {
  const key = (t.surface ?? '').split(';')[0].replace(/:.*/, '');
  const hexCode = PATH_COLORS[key] ?? (t.highway === 'path' || t.highway === 'track' ? PATH_COLORS.dirt : PATH_COLORS.concrete);
  return hex(hexCode);
}

function pathWidth(t: Tags): number {
  const tagged = osmLength(t.width);
  if (Number.isFinite(tagged) && tagged > 0.6) return Math.min(tagged, 8);
  switch (t.highway) {
    case 'steps': return 2.2;
    case 'path': return 1.3;
    case 'cycleway': return 2.6;
    case 'pedestrian': return 4.5;
    case 'track': return 3;
    default: return /^(concrete|asphalt|paved|paving_stones|brick|bricks)/.test(t.surface ?? '') ? 2.2 : 1.7;
  }
}

const PATH_HIGHWAYS = /^(footway|path|steps|pedestrian|cycleway|track|bridleway)$/;

/** Park footpaths: ribbons on the terrain, steps as banded treads. Returns the path segments for the furniture pass. */
function drawPaths(ctx: ParkContext): SegGrid {
  const grid = new SegGrid();
  let ways = 0, steps = 0, metres = 0;
  for (const w of ctx.osm.ways) {
    const t = w.tags;
    if (!PATH_HIGHWAYS.test(t.highway ?? '')) continue;
    if (t.footway === 'sidewalk' || t.footway === 'crossing' || t.footway === 'traffic_island' || t.area === 'yes') continue;
    if (t.bridge || t.tunnel || t.indoor || t.level || (t.layer && t.layer !== '0')) continue;
    const pts = w.nodes.map((id) => ctx.osm.nodes.get(id)).filter((p): p is [number, number] => !!p);
    if (pts.length < 2) continue;
    const len = polylineLength(pts);
    if (len < 1.2) continue;
    if (ctx.skipWays.has(w.id)) {
      for (let i = 1; i < pts.length; i++) grid.add(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
      continue;
    }
    // In a park when most of the way lies inside one: a sidewalk that merely grazes a lawn is the street's.
    const samples = resample(pts, 4);
    let inside = 0;
    for (const [x, z] of samples) if (ctx.areas.has(x, z)) inside++;
    if (inside < samples.length * 0.5) continue;
    // Not on the roadway (a path that is really a street's sidewalk or crossing).
    let onRoad = 0;
    for (const [x, z] of samples) if (ctx.streetIndex.clearance(x, z, -1) < -0.3) onRoad++;
    if (onRoad > samples.length * 0.3) continue;

    const width = pathWidth(t);
    const base = pathColor(t);
    if (t.highway === 'steps') {
      const n = Math.max(2, parseInt(t.step_count ?? '', 10) || Math.round(len / 0.32));
      const tread = base.clone().multiplyScalar(1.08);
      const riser = base.clone().multiplyScalar(0.62);
      ribbon(ctx.marks, ctx.terrain, pts, width, () => tread, 0.075);
      for (let k = 0; k < n; k++) bar(ctx.marks, ctx.terrain, pts, (k * len) / n + 0.06, Math.min(0.12, len / n * 0.28), width, riser, 0.085);
      steps++;
    } else {
      ribbon(ctx.marks, ctx.terrain, pts, width, (_t, i) => tint(base, w.id * 31 + i, 0.03), 0.06);
      // A darker edge line on the wider paved paths keeps them from reading as a flat smear on the lawn.
      ways++;
    }
    metres += len;
    for (let i = 1; i < pts.length; i++) grid.add(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
    // Scatter trees stay off the surface.
    for (const [x, z] of resample(pts, 1.5)) markDisc(ctx.blocked, x, z, width / 2 + 0.4);
  }
  ctx.log.push(`paths: ${ways} footways/paths, ${steps} flights of steps, ${metres.toFixed(0)} m`);
  return grid;
}

// ---------- plazas ----------
const PLAZA_COLORS: Record<string, string> = {
  concrete: '#b3afa5', paving_stones: '#a99f94', brick: '#a2634e', bricks: '#a2634e', sett: '#9a8f84', asphalt: '#686c71', paved: '#aaa69c', cobblestone: '#948b80',
};

/**
 * Pedestrian plazas inside parks (Westlake, Pioneer Square, McGraw, Freeway Park's Ellis Plaza):
 * a surface of their own colour. A plaza whose ground is too uneven to lay a decal on cheaply is
 * left to the terrain shader's paving.
 */
function drawPlazas(ctx: ParkContext) {
  let n = 0;
  for (const w of ctx.osm.ways) {
    const t = w.tags;
    if (t.highway !== 'pedestrian' || t.area !== 'yes') continue;
    if (w.nodes[0] !== w.nodes[w.nodes.length - 1] || t.tunnel || t.bridge || t.indoor || t.level) continue;
    const ring = w.nodes.slice(0, -1).map((id) => ctx.osm.nodes.get(id)).filter((p): p is [number, number] => !!p);
    if (ring.length < 3) continue;
    const size = areaOf(ring);
    if (size < 30 || size > 12000) continue;
    const cx = ring.reduce((s, p) => s + p[0], 0) / ring.length;
    const cz = ring.reduce((s, p) => s + p[1], 0) / ring.length;
    if (cellAt(cx, cz) < 0 || ctx.poolAt(cx, cz) || !(t.name || ctx.areas.has(cx, cz))) continue;
    const base = hex(PLAZA_COLORS[(t.surface ?? '').split(';')[0]] ?? PLAZA_COLORS.concrete);
    if (!fillPolygon(ctx.marks, ctx.terrain, ring, [], (x, z) => tint(base, Math.round(x * 2 + z * 3), 0.025), 0.04, 8 + size / 60)) continue;
    markRing(ctx.blocked, ring);
    n++;
  }
  ctx.log.push(`plazas: ${n}`);
}

// ---------- furniture ----------
function facing(paths: SegGrid, roadGrid: SegGrid, id: number, x: number, z: number, along = false): number {
  const hit = paths.nearest(x, z, 9) ?? roadGrid.nearest(x, z, 14);
  if (!hit) return hash01(id) * Math.PI * 2;
  if (along) return Math.atan2(hit.dx, hit.dz);
  if (hit.d < 0.7) {
    // Standing on the path itself: face across it, whichever side the id picks.
    const side = hash01(id) < 0.5 ? 1 : -1;
    return Math.atan2(-hit.dz * side, hit.dx * side);
  }
  return Math.atan2(hit.px - x, hit.pz - z);
}

function placeFurniture(ctx: ParkContext, paths: SegGrid) {
  const roadGrid = new SegGrid();
  for (const r of ctx.roads) {
    if (r.rank < 2 || r.bridge) continue;
    for (let i = 1; i < r.pts.length; i++) roadGrid.add(r.pts[i - 1][0], r.pts[i - 1][1], r.pts[i][0], r.pts[i][1]);
  }
  const counts = { bench: 0, table: 0, grill: 0, bubbler: 0, bin: 0, globe: 0 };
  const at = (x: number, z: number) => cellAt(x, z);
  for (const [id, t] of ctx.osm.nodeTags) {
    const p = ctx.osm.nodes.get(id);
    if (!p) continue;
    const [x, z] = p;
    if (at(x, z) < 0) continue;
    if (t.amenity === 'bench' || t.leisure === 'picnic_table' || t.amenity === 'bbq' || t.amenity === 'drinking_water') {
      const kind = t.amenity === 'bench' ? Prop.Bench : t.leisure === 'picnic_table' ? Prop.Table : t.amenity === 'bbq' ? Prop.Grill : Prop.Bubbler;
      // A table lies along the path it stands by; a bench faces it.
      const r = kind === Prop.Table ? facing(paths, roadGrid, id, x, z, true) : kind === Prop.Bench ? readDirection(t) ?? facing(paths, roadGrid, id, x, z) : hash01(id) * Math.PI * 2;
      if (placeProp(ctx, kind, x, z, r, 1.8)) {
        counts[kind === Prop.Bench ? 'bench' : kind === Prop.Table ? 'table' : kind === Prop.Grill ? 'grill' : 'bubbler']++;
      }
    } else if (t.amenity === 'waste_basket' && ctx.areas.has(x, z) && ctx.footprints[at(x, z)] !== 1 && ctx.streetIndex.clearance(x, z, -1) > 0.2) {
      ctx.bins.push({ x, y: sampleGrid(ctx.terrain, x, z), z, r: hash01(id) * 6.28 });
      counts.bin++;
    } else if (t.highway === 'street_lamp' && ctx.areas.has(x, z) && ctx.streetIndex.clearance(x, z, -1) > 1.2) {
      if (placeProp(ctx, Prop.Globe, x, z, 0, 1)) counts.globe++;
    }
  }
  // Benches drawn as lines or small areas: one every 2.2 m along the way, facing the path.
  for (const w of ctx.osm.ways) {
    if (w.tags.amenity !== 'bench') continue;
    const pts = w.nodes.map((n) => ctx.osm.nodes.get(n)).filter((p): p is [number, number] => !!p);
    if (pts.length < 2) continue;
    const closed = w.nodes[0] === w.nodes[w.nodes.length - 1];
    if (closed) {
      const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
      const cz = pts.reduce((s, p) => s + p[1], 0) / pts.length;
      let best = 0, yaw = 0;
      for (let i = 1; i < pts.length; i++) {
        const l = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
        if (l > best) { best = l; yaw = Math.atan2(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); }
      }
      if (placeProp(ctx, Prop.Bench, cx, cz, yaw + Math.PI / 2, Math.min(3, Math.max(1.2, best)))) counts.bench++;
      continue;
    }
    const total = polylineLength(pts);
    const n = Math.max(1, Math.round(total / 2.2));
    for (let k = 0; k < n; k++) {
      const d = (total * (k + 0.5)) / n;
      let acc = 0;
      for (let i = 1; i < pts.length; i++) {
        const l = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
        if (acc + l >= d) {
          const t = (d - acc) / (l || 1);
          const x = pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t;
          const z = pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t;
          // A bench line is a long seat: the bench lies along it and faces away from the wall it hugs.
          const yaw = Math.atan2(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) + Math.PI / 2;
          if (placeProp(ctx, Prop.Bench, x, z, yaw, 2)) counts.bench++;
          break;
        }
        acc += l;
      }
    }
  }
  for (const p of ctx.props) markDisc(ctx.blocked, p.x, p.z, p.kind === Prop.Globe ? 0.6 : 1.1);
  ctx.log.push(`furniture: ${counts.bench} benches, ${counts.table} picnic tables, ${counts.grill} grills, ${counts.bubbler} drinking fountains, ${counts.bin} waste baskets, ${counts.globe} park lamps`);
}

/** A mapped `direction` (degrees clockwise from north, or N/NE/...) as the yaw the bench faces. */
function readDirection(t: Tags): number | null {
  const raw = t.direction;
  if (!raw) return null;
  const compass: Record<string, number> = { N: 0, NNE: 22.5, NE: 45, ENE: 67.5, E: 90, ESE: 112.5, SE: 135, SSE: 157.5, S: 180, SSW: 202.5, SW: 225, WSW: 247.5, W: 270, WNW: 292.5, NW: 315, NNW: 337.5 };
  const deg = compass[raw.toUpperCase()] ?? parseFloat(raw);
  if (!Number.isFinite(deg)) return null;
  // Compass degrees run clockwise from north, which is -z; the prop's front is (sin r, cos r), so north is r = pi.
  return Math.PI - (deg * Math.PI) / 180;
}

// ---------- entry point ----------
export interface ParkInput {
  osm: OsmData;
  byId: Map<number, OsmWay>;
  terrain: Float32Array;
  roads: ParkContext['roads'];
  streetIndex: ParkContext['streetIndex'];
  footprints: Uint8Array;
  poolAt: (x: number, z: number) => boolean;
  marks: ParkContext['marks'];
  solids: ParkContext['solids'];
}

export interface ParkResult {
  /** `[kind, x, y, z, yaw, size]` per prop, rounded, for map.json. */
  props: number[];
  bins: ParkContext['bins'];
  trees: ParkContext['trees'];
  /** Cells the pass drew on: scattered canopy stays off them. */
  blocked: Uint8Array;
  log: string[];
}

export function buildParks(input: ParkInput): ParkResult {
  const ctx: ParkContext = {
    ...input,
    areas: new AreaIndex(collectAreas(input.osm, input.byId)),
    blocked: new Uint8Array(input.footprints.length),
    skipWays: new Set(),
    props: [],
    bins: [],
    trees: [],
    log: [],
  };
  const verts = () => ctx.marks.pos.length / 3;
  let last = verts();
  const stage = (what: string) => {
    ctx.log.push(`${what}: +${((verts() - last) / 1000).toFixed(1)}k decal verts`);
    last = verts();
  };
  drawPlazas(ctx);
  stage('plazas');
  // Hand-built sites first: they decide which OSM footpaths their own surface already covers.
  buildSites(ctx);
  stage('sites');
  let pitches = 0, playgrounds = 0;
  for (const a of ctx.areas.areas) {
    if (a.tags.leisure === 'pitch') { drawPitch(ctx, a); pitches++; }
    else if (a.tags.leisure === 'playground') { drawPlayground(ctx, a); playgrounds++; }
  }
  ctx.log.push(`fields: ${pitches} pitches, ${playgrounds} playgrounds`);
  stage('fields');
  const paths = drawPaths(ctx);
  stage('paths');
  placeFurniture(ctx, paths);
  const round = (v: number) => Math.round(v * 100) / 100;
  const props: number[] = [];
  for (const p of ctx.props) props.push(p.kind, round(p.x), round(p.y), round(p.z), round(p.r), round(p.s));
  return { props, bins: ctx.bins, trees: ctx.trees, blocked: ctx.blocked, log: ctx.log };
}
