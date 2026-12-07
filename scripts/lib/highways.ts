/**
 * The highway region: I-5 from the I-90 interchange north over the Ship Canal Bridge to the
 * NE 45th/50th exits, and I-90 east through the Mount Baker Ridge tunnel and across the Lake
 * Washington floating bridges to Mercer Island — with every motorway ramp, the streets the ramps
 * land on, and the water and ground around them.
 *
 * This is a second, coarser world outside the playable city (AREA). It has its own 4 m DEM grid,
 * its own road-height solve (a masked blur along the road network, like the core's, then bridge
 * and tunnel profiles), its own tiling for distance culling and its own trimesh colliders. The
 * core map stays exactly as it was: region ways are clipped where AREA begins and their ends are
 * snapped to the core road endpoints they continue as, so the two surfaces meet at one height.
 *
 * Only highways, their ramps and the streets at ramp ends are drivable. Every run that ends
 * without a road to join gets a striped ROAD CLOSED barricade: it is the edge of SeaTaxi's
 * service area. Lamps, exit signs, barriers and the bridge structures are emitted with the roads;
 * the deferred pack in build-map.ts turns the meshes into region.bin.
 */
import { readFile } from 'node:fs/promises';
import { fromArrayBuffer } from 'geotiff';
import * as THREE from 'three';
import { CACHE_DIR, REGION_RECTS } from '../area.ts';
import {
  CELL, COLS, I90_BOX, LAKE_LEVEL, project, regionOwnsI90, ringBounds, ROWS, SEABED, smoothstep, unproject,
  WATER_DEM, X0, X1, Z0, Z1, type Ring, type Tags,
} from './mapdata.ts';
import { endKey, isRoadway, isTunnel, roadWidth, roundCorners, solveEnds, type Road } from './streets.ts';
import { joinLines } from './rings.ts';
import { solveRoadHeights, type DeckFloor } from './heights-roads.ts';
import type { StreetNetwork } from './streets.ts';
import {
  auditLaneClearance, barrierRuns, removeTrianglesByKind, stationNormal, sweepWall,
  type BarrierBan, type WallStation,
} from './barriers.ts';

// ---------- region grid ----------
/** Region terrain spacing. The region is seen from the freeway; 4 m beats the far field's 20 m. */
const REG_CELL = 4;
/**
 * The region's rectangles (area.ts) in game metres, snapped out to the 4 m lattice. A rectangle
 * that starts where an earlier one ends (the Eastside leg's west edge, the south leg's north
 * edge) rounds that edge up to the same lattice line the earlier one's edge rounds to: the
 * shared border is one line and no ground is emitted twice (two coplanar tilings of a strip
 * would z-fight).
 */
const REG_RECTS = REGION_RECTS.map((r, i) => {
  const [west, north] = project(r.west, r.north);
  const [east, south] = project(r.east, r.south);
  const earlier = REGION_RECTS.slice(0, i);
  return {
    x0: (earlier.some((o) => o.east === r.west) ? Math.ceil : Math.floor)(west / REG_CELL) * REG_CELL,
    x1: Math.ceil(east / REG_CELL) * REG_CELL,
    z0: (earlier.some((o) => o.south === r.north) ? Math.ceil : Math.floor)(north / REG_CELL) * REG_CELL,
    z1: Math.ceil(south / REG_CELL) * REG_CELL,
  };
});
/** One 4 m grid covers their bounding box; `insideRegion` is the union itself. */
export const REG_X0 = Math.min(...REG_RECTS.map((r) => r.x0));
export const REG_X1 = Math.max(...REG_RECTS.map((r) => r.x1));
export const REG_Z0 = Math.min(...REG_RECTS.map((r) => r.z0));
export const REG_Z1 = Math.max(...REG_RECTS.map((r) => r.z1));
const REG_COLS = Math.round((REG_X1 - REG_X0) / REG_CELL) + 1;
const REG_ROWS = Math.round((REG_Z1 - REG_Z0) / REG_CELL) + 1;

/** Bridge deck over a street below: 16 ft clearance plus structure, as in the core. */
const CLEARANCE = 4.9 + 1.2;
/** A deck's steepest climb to reach clearance, matching streets.ts OVERPASS_GRADE. */
const DECK_GRADE = 0.16;
/** Freeboard of the floating bridges above the lake surface. */
const FLOAT_FREEBOARD = 1.6;
/**
 * SR 520's 2016 floating deck rides 20 ft (6.1 m) above Lake Washington at midspan:
 * WSDOT, "SR 520 Floating Bridge and Landings Project" booklet (April 2017), key facts table
 * (deck height above water at midspan: old 6.5 ft, new 20 ft).
 * https://wsdot.wa.gov/sites/default/files/2021-11/SR520-Booklet-FB042017.pdf
 */
const SR520_FREEBOARD = 6.1;
/** The floating span is 7,710 ft (2,350 m); OSM splits both carriageways where it ends. */
const SR520_EAST_X = project(-122.2469, 47.639)[0];
/** AREA's east edge: the core's west approach meets the floating span here. */
const SR520_WEST_X = project(-122.278, 47.6437)[0];
/**
 * I-90's floating spans start well out in the lake: a fixed west approach carries both bridges
 * down from the Mount Baker portals to their pontoons. OSM ends the Homer M. Hadley's approach
 * (layer 2) and starts its pontoons (layer 1) here, 300 m offshore; it tags the Lacey V. Murrow
 * floating from the shoreline, which left its approach 188 m to fall 25 m from the portal (a 50%
 * drop off the end of the deck). The Murrow's 6,620 ft (2,018 m) floating span (WSDOT), measured
 * west from its east end in OSM, also ends within 35 m of this point. Both spans start here.
 */
const I90_FLOAT_WEST_X = project(-122.28202, 47.59028)[0];
/** The 2016 east high-rise clears the east navigation channel by 70 ft (21.3 m): WSDOT FEIS. */
const SR520_EAST_CLEARANCE = 21.3;
/** Girders and slab above that clearance, so the deck top can be audited against the 70 ft. */
const SR520_EAST_STRUCTURE = 2.0;
/** The 70 ft clearance is only required from the east channel to the Medina landing. */
const SR520_CHANNEL_X = project(-122.2425, 47.6382)[0];
/** The shared-use path on the north side: 14 ft (4.3 m) (WSDOT booklet). */
const SR520_PATH = 4.3;
/** SR 520's bridge cross-section is constant; OSM's lanes=4 on the east approach counts an
 *  auxiliary lane but the deck does not widen. 3 x 3.3 m lanes + 3 m of shoulders = 12.9 m. */
const SR520_ROAD_WIDTH = 12.9;
/** OSM draws the two carriageways 16.8 m apart at 12.9 m wide; fill the 3.9 m median. */
const SR520_MEDIAN = 3.9;
/** Blend from the core's west-approach height down to the floating freeboard over this run. */
const SR520_WEST_BLEND = 350;
/** Sentinels at the floating span's ends: 43 ft (13.1 m) above the deck (WSDOT booklet). */
const SR520_SENTINEL = 13.1;
/** Pontoon spacing: 21 longitudinal pontoons 360 ft (110 m) long across the 7,710 ft span. */
const SR520_PONTOON = 112;
/** Layers closer than this are visual structure above the same roadway, not another crossing. */
const LAYER_CLEARANCE = 7.2;
/** Profile relaxation passes for a deck: enough to spread a span's curvature end to end. */
const DECK_ITERATIONS = 2400;
/** Ground under a deck is cut this far below it (a bridge is not a tunnel). */
const DECK_CUT = 0.35;
const DECK_CUT_BLEND = 11;
/** A ground road's asphalt stands this far (m) above the ground field under it. */
const STREET_LIFT = 0.12;
/**
 * Vertical curves: a deck profile's grade changes by at most 1/VERTICAL_RADIUS per metre of
 * road. A clearance clamp left the SR 520 deck over 108th Ave NE turning from a 16% climb to
 * level in one 3 m station, and the taxi left the deck there at 65 mph; at 30 m/s this radius
 * is 4.5 m/s² of crest, under gravity.
 */
const VERTICAL_RADIUS = 200;
/** How far (m) a rounded crest may dip below its clearance bound, or a sag rise above its cap. */
const VERTICAL_SLACK = 0.8;
/** Two decks leaving one node within this angle are a fork or a merge: their ribbons share asphalt. */
const FORK_ANGLE = Math.cos(THREE.MathUtils.degToRad(35));
/** Past the shared asphalt, a branch eases back to its own profile at most this much extra grade. */
const FORK_GRADE = 0.025;
/** The Ship Canal Bridge is a high-level crossing: its mainline deck clears the canal by this. */
const SHIP_CANAL_CLEARANCE = 35;
/** The express lanes ride one full structure below the mainline on the Ship Canal Bridge. */
const SHIP_CANAL_STACK = 8;
/** The street-height blur: σ ≈ CELL·√(2n/3) over region cells, ~12 m. */
const SMOOTH_PASSES = 42;
/** ROAD_SOLVER=1: passes of the seam blur among street cells (4 m) within SOLVED_SEAM_LEVEL m of each other. */
const SOLVED_SEAM_PASSES = 4;
const SOLVED_SEAM_LEVEL = 1;
/** Ground shoulder either side of a region road. */
const SHOULDER = 7;
/** Run ends this close to a road are junctions, not dead ends; heights must agree too. */
const JUNCTION_MERGE = 12;
const JUNCTION_HEIGHT = 2.5;
/** Street extensions run this far each way from the ramp terminal, then a barricade. */
const STREET_REACH = 250;
/** Ramps to another freeway continue this far onto it, then a barricade. */
const FREEWAY_STUB = 300;
/** Region ways may run this deep into AREA to meet the core road endpoint they continue as. */
const CORE_JOIN_DEPTH = 12;
/** A street that continues in the core is walked out from the city edge this far to meet its stub. */
const CORE_STREET_REACH = 900;
/** The region vertex that starts that walk must be this close to the core road's endpoint. */
const CORE_STREET_GAP = 45;
/** Core road endpoints this far inside the core count as lying on the city edge. */
const EDGE_BAND = 160;
/** A barricaded street stub this close to the city is connected along the real street grid. */
const STUB_CONNECT_EDGE = 1600;
/** Longest street-grid path used to join such a stub to the drivable network. */
const STUB_CONNECT_REACH = 2000;
/**
 * Street corridors: where a fare should reach a place the exits' 250 m stubs do not, the region
 * walks the arterials between two points all the way. Each end snaps to the nearest street node
 * within CORRIDOR_SNAP metres; the walk takes the shortest path with bigger streets cheaper, and
 * ends at a ROAD CLOSED board like any stub.
 */
const CORRIDOR_SNAP = 120;
const CORRIDOR_CLASS_COST: Record<string, number> = {
  primary: 1, primary_link: 1.2, secondary: 1.25, secondary_link: 1.4, tertiary: 1.6, tertiary_link: 1.8,
};
const CORRIDOR_OTHER_COST = 3;
const STREET_CORRIDORS: { name: string; from: [number, number]; to: [number, number] }[] = [
  // NE 85th St off I-405 exit 18 (its start on the bridge over the freeway, inside the exit's
  // own 250 m stubs so the two merge), west past 6th St onto Central Way, to Marina Park on
  // Kirkland's waterfront: downtown Kirkland is two kilometres from the exit.
  { name: 'Kirkland', from: [-122.1863, 47.6793], to: [-122.2082, 47.6762] },
];

/** Fixed tuning for the look. */
const ASPHALT = new THREE.Color('#5a6065');
const CONCRETE = new THREE.Color('#b3ada2');
const CONCRETE_DARK = new THREE.Color('#8f897f');
const STEEL = new THREE.Color('#7e8a90');
const STEEL_DARK = new THREE.Color('#5f6d74');
const WHITE = new THREE.Color('#e9e6de');
const YELLOW = new THREE.Color('#e8b63c');
const TUNNEL_WALL = new THREE.Color('#2a2b2c');
const TUNNEL_CEILING = new THREE.Color('#3a3b3c');
const TUNNEL_LIGHT = new THREE.Color('#fff3d2');
const ORANGE = new THREE.Color('#e8792e');
const GREEN_GROUND = new THREE.Color('#6a9a58');
const URBAN_GROUND = new THREE.Color('#8f8b82');
const LEAFY_GROUND = new THREE.Color('#7b8a68');
const SEABED_COLOR = new THREE.Color('#5f6f62');
const PONTOON = new THREE.Color('#a9a69d');
const WATERLINE = new THREE.Color('#d7e6e6');

// ---------- small helpers ----------
const clamp = THREE.MathUtils.clamp;
const dist2 = (ax: number, az: number, bx: number, bz: number) => Math.hypot(bx - ax, bz - az);

function resample(pts: [number, number][], step = 3): [number, number][] {
  if (pts.length < 2) return pts;
  const out: [number, number][] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const [ax, az] = pts[i - 1];
    const [bx, bz] = pts[i];
    const n = Math.max(1, Math.ceil(dist2(ax, az, bx, bz) / step));
    for (let k = 1; k <= n; k++) out.push([ax + ((bx - ax) * k) / n, az + ((bz - az) * k) / n]);
  }
  return out;
}

function cumulative(pts: [number, number][]): Float64Array {
  const along = new Float64Array(pts.length);
  for (let i = 1; i < pts.length; i++) along[i] = along[i - 1] + dist2(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
  return along;
}

function dirsOf(pts: [number, number][]): [number, number][] {
  return pts.map((_, i) => {
    const [ax, az] = pts[Math.max(0, i - 1)];
    const [bx, bz] = pts[Math.min(pts.length - 1, i + 1)];
    const len = Math.hypot(bx - ax, bz - az) || 1;
    return [(bx - ax) / len, (bz - az) / len] as [number, number];
  });
}

const insideRegion = (x: number, z: number) => REG_RECTS.some((r) => x >= r.x0 && x <= r.x1 && z >= r.z0 && z <= r.z1);
const insideCore = (x: number, z: number) => x > X0 && x < X1 && z > Z0 && z < Z1;
const insideCorePad = (x: number, z: number, pad: number) => x > X0 + pad && x < X1 - pad && z > Z0 + pad && z < Z1 - pad;
/**
 * Within `band` of where region roads meet core roads: AREA's boundary, or I-90's cut west of the
 * Mount Baker portals (REGION_I90's west edge). Inside the box everything is the region's, so its
 * own joints there (and where it crosses AREA's east edge onto the lake) are not seams.
 */
const atCoreSeam = (x: number, z: number, band: number) => {
  const inBox = z > I90_BOX.z0 && z < I90_BOX.z1 && x > I90_BOX.x0 - band;
  // Region runs start CORE_JOIN_DEPTH west of the cut; the portals 40 m east of it are joints.
  if (inBox) return x < I90_BOX.x0 + 3;
  return x > X0 - band && x < X1 + band && z > Z0 - band && z < Z1 + band && !insideCorePad(x, z, band);
};

/** A flat triangle accumulator with per-vertex colour, like MeshData but without facade data. */
class Soup {
  readonly pos: number[] = [];
  readonly col: number[] = [];
  readonly idx: number[] = [];
  /** Debug/audit tags: which generator emitted each triangle and for which road. */
  kind = '';
  road = -1;
  readonly triKinds: string[] = [];
  readonly triRoads: number[] = [];

  vert(x: number, y: number, z: number, c: THREE.Color): number {
    this.pos.push(x, y, z);
    this.col.push(Math.round(c.r * 255), Math.round(c.g * 255), Math.round(c.b * 255));
    return this.pos.length / 3 - 1;
  }

  tri(a: number, b: number, c: number) {
    this.idx.push(a, b, c);
    this.triKinds.push(this.kind);
    this.triRoads.push(this.road);
  }

  quad(a: number, b: number, c: number, d: number) {
    this.idx.push(a, b, c, a, c, d);
    this.triKinds.push(this.kind, this.kind);
    this.triRoads.push(this.road, this.road);
  }

  /** A triangle wound to face up (+y), whatever order its corners come in. */
  triUp(a: number, b: number, c: number) {
    const p = this.pos;
    const cross = (p[b * 3 + 2] - p[a * 3 + 2]) * (p[c * 3] - p[a * 3]) - (p[b * 3] - p[a * 3]) * (p[c * 3 + 2] - p[a * 3 + 2]);
    if (cross >= 0) this.idx.push(a, b, c);
    else this.idx.push(a, c, b);
    this.triKinds.push(this.kind);
    this.triRoads.push(this.road);
  }

  quadUp(a: number, b: number, c: number, d: number) {
    this.triUp(a, b, c);
    this.triUp(a, c, d);
  }

  get triCount() {
    return this.idx.length / 3;
  }
}

/** A grid of quads in a horizontal plane, wound to face up. */
function flatQuad(m: Soup, a: [number, number, number], b: [number, number, number], c: [number, number, number], d: [number, number, number], color: THREE.Color) {
  m.quadUp(m.vert(...a, color), m.vert(...b, color), m.vert(...c, color), m.vert(...d, color));
}

// ---------- region DEM ----------
interface DemTile { west: number; south: number; east: number; north: number; w: number; h: number; data: Float32Array }

/** Read the 2x2 region tiles and return a bilinear sampler in game meters. */
async function loadRegionDem(): Promise<(x: number, z: number) => number> {
  const { tiles } = JSON.parse(await readFile(new URL('region-dem.json', CACHE_DIR), 'utf8')) as {
    tiles: { file: string; bbox: [number, number, number, number] }[];
  };
  const decoded: DemTile[] = [];
  for (const t of tiles) {
    const buf = await readFile(new URL(t.file, CACHE_DIR));
    const img = await (await fromArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer)).getImage();
    const [data] = (await img.readRasters()) as unknown as Float32Array[];
    const [west, south, east, north] = img.getBoundingBox();
    decoded.push({ west, south, east, north, w: img.getWidth(), h: img.getHeight(), data });
  }
  // Sample each tile where it lives instead of stitching one raster. EPSG:4326 pixels are
  // square in meters but not in degrees, the tiles meet at half-pixel overlaps, and a stitched
  // raster that gets either wrong shifts whole hillsides into the lakes.
  return (x: number, z: number): number => {
    const [lon, lat] = unproject(x, z);
    let fallback: DemTile = decoded[0];
    let fallbackD = Infinity;
    for (const d of decoded) {
      if (lon < d.west || lon > d.east || lat < d.south || lat > d.north) {
        // Outside every tile (a couple of meters past the region edge): nearest tile wins.
        const dl = Math.max(d.west - lon, lon - d.east, 0) / (d.east - d.west);
        const db = Math.max(d.south - lat, lat - d.north, 0) / (d.north - d.south);
        const dist = dl + db;
        if (dist < fallbackD) {
          fallbackD = dist;
          fallback = d;
        }
        continue;
      }
      fallback = d;
      fallbackD = 0;
      break;
    }
    const fx = clamp(((lon - fallback.west) / (fallback.east - fallback.west)) * fallback.w - 0.5, 0, fallback.w - 1.001);
    const fy = clamp(((fallback.north - lat) / (fallback.north - fallback.south)) * fallback.h - 0.5, 0, fallback.h - 1.001);
    const c = Math.floor(fx);
    const r = Math.floor(fy);
    const tx = fx - c;
    const ty = fy - r;
    const i = r * fallback.w + c;
    return (fallback.data[i] * (1 - tx) + fallback.data[i + 1] * tx) * (1 - ty)
      + (fallback.data[i + fallback.w] * (1 - tx) + fallback.data[i + fallback.w + 1] * tx) * ty;
  };

}

// ---------- region OSM ----------
interface LatLon { lat: number; lon: number }
type Element =
  | { type: 'way'; id: number; nodes?: number[]; tags?: Tags; geometry?: LatLon[] }
  | { type: 'relation'; id: number; tags?: Tags; members?: { type: string; role: string; geometry?: LatLon[] }[] }
  | { type: 'node'; id: number; lat: number; lon: number; tags?: Tags };

interface RegWay {
  id: number;
  nodes: number[];
  tags: Tags;
  pts: [number, number][];
}

interface RegOsm {
  ways: RegWay[];
  nodes: Map<number, [number, number]>;
  nodeTags: Map<number, Tags>;
  relations: { id: number; tags: Tags; members: { type: string; role: string; geometry?: LatLon[] }[] }[];
}

async function loadRegionOsm(): Promise<RegOsm> {
  const json = JSON.parse(await readFile(new URL('region-osm.json', CACHE_DIR), 'utf8')) as { elements: Element[] };
  const ways: RegWay[] = [];
  const nodes = new Map<number, [number, number]>();
  const nodeTags = new Map<number, Tags>();
  const relations: RegOsm['relations'] = [];
  for (const e of json.elements) {
    if (e.type === 'node') {
      nodes.set(e.id, project(e.lon, e.lat));
      if (e.tags) nodeTags.set(e.id, e.tags);
    } else if (e.type === 'way' && e.geometry && e.geometry.length >= 2) {
      const pts = e.geometry.map((p) => project(p.lon, p.lat));
      const ids = e.nodes ?? pts.map((_, i) => -(e.id * 1e6 + i));
      for (let i = 0; i < ids.length && i < pts.length; i++) if (!nodes.has(ids[i])) nodes.set(ids[i], pts[i]);
      ways.push({ id: e.id, nodes: ids, tags: e.tags ?? {}, pts });
    } else if (e.type === 'relation') {
      relations.push({ id: e.id, tags: e.tags ?? {}, members: e.members ?? [] });
    }
  }
  return { ways, nodes, nodeTags, relations };
}

// ---------- water ----------
/** Stitch a multipolygon relation's member geometries into closed rings by matching endpoints. */
function memberRings(members: { type: string; role: string; geometry?: LatLon[] }[], role: 'outer' | 'inner'): Ring[] {
  const lines = members
    .filter((m) => m.type === 'way' && m.geometry && m.geometry.length > 1 && (m.role === role || (role === 'outer' && m.role === '')))
    .map((m) => m.geometry!.map((p) => [p.lon, p.lat] as [number, number]));
  return joinLines(lines).map((ring) => ring.map(([lon, lat]) => project(lon, lat)));
}

const ringArea = (ring: Ring) => {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, z1] = ring[i];
    const [x2, z2] = ring[(i + 1) % ring.length];
    a += x1 * z2 - x2 * z1;
  }
  return a / 2;
};

interface WaterFeature {
  name: string;
  outer: Ring[];
  inner: Ring[];
  area: number;
}

/** Every lake-level water feature in the region, outer rings for the surface and holes for the bed. */
function regionLakes(osm: RegOsm, dem: (x: number, z: number) => number, coreLakes: Ring[]): { features: WaterFeature[]; holes: Ring[]; lakeLevel: number } {
  const features: WaterFeature[] = [];
  const isWater = (tags: Tags) => tags.natural === 'water' || tags.waterway === 'canal' || tags.waterway === 'riverbank' || tags.landuse === 'reservoir';
  for (const rel of osm.relations) {
    if (!isWater(rel.tags)) continue;
    const outer = memberRings(rel.members, 'outer');
    const inner = memberRings(rel.members, 'inner');
    if (!outer.length) continue;
    const area = outer.reduce((s, r) => s + Math.abs(ringArea(r)), 0);
    features.push({ name: rel.tags.name ?? '', outer, inner, area });
  }
  for (const way of osm.ways) {
    if (!isWater(way.tags) || way.nodes.length < 4 || way.nodes[0] !== way.nodes[way.nodes.length - 1]) continue;
    const ring = way.pts.slice(0, -1);
    features.push({ name: way.tags.name ?? '', outer: [ring], inner: [], area: Math.abs(ringArea(ring)) });
  }
  // A lake's DEM surface is hydro-flattened near 5 m, the Sound is 0 and hilltop ponds are high.
  const chosen = features.filter((f) => {
    if (f.area < 30_000) return false;
    const ring = f.outer.reduce((a, b) => (Math.abs(ringArea(b)) > Math.abs(ringArea(a)) ? b : a));
    let sum = 0;
    let n = 0;
    const stride = Math.max(1, Math.floor(ring.length / 48));
    for (let i = 0; i < ring.length; i += stride) {
      const [x, z] = ring[i];
      if (!insideRegion(x, z)) continue;
      sum += dem(x, z);
      n++;
    }
    if (!n) return false;
    const mean = sum / n;
    return mean > WATER_DEM + 1 && mean < 12;
  });
  // A water body the core already draws (Lake Union, Lake Washington, and with the grown city
  // Portage Bay too) would z-fight with the core's own plane: the same OSM relation reaches the
  // region builder and the core builder, and the two surfaces are coplanar at LAKE_LEVEL. Match
  // them by outline extents — the same relation yields the same projected bounds — and keep only
  // the bodies the core has no polygon for. Every chosen feature's islands are still needed as
  // holes in the region's water mask (Lake Washington's Mercer Island is a 1,092-point inner
  // ring), so only the surfaces go.
  const coreLakeBounds = coreLakes.map((ring) => ringBounds(ring));
  const drawnByCore = (f: WaterFeature) => f.outer.some((ring) => {
    const b = ringBounds(ring);
    return coreLakeBounds.some((c) => Math.abs(b.minX - c.minX) < 3 && Math.abs(b.maxX - c.maxX) < 3
      && Math.abs(b.minZ - c.minZ) < 3 && Math.abs(b.maxZ - c.maxZ) < 3);
  });
  const surface = chosen.filter((f) => !drawnByCore(f));
  const holes = chosen.flatMap((f) => f.inner);
  return { features: surface, holes, lakeLevel: LAKE_LEVEL };
}

/** Toggle raster cells inside a ring (even-odd), in region grid coordinates. */
function fillRing(mask: Uint8Array, ring: Ring) {
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const [, z] of ring) {
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  const r0 = Math.max(0, Math.ceil((minZ - REG_Z0) / REG_CELL));
  const r1 = Math.min(REG_ROWS - 1, Math.floor((maxZ - REG_Z0) / REG_CELL));
  const xs: number[] = [];
  for (let r = r0; r <= r1; r++) {
    const z = REG_Z0 + r * REG_CELL;
    xs.length = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, zi] = ring[i];
      const [xj, zj] = ring[j];
      if (zi > z !== zj > z) xs.push(xi + ((z - zi) / (zj - zi)) * (xj - xi));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.ceil((xs[k] - REG_X0) / REG_CELL));
      const c1 = Math.min(REG_COLS - 1, Math.floor((xs[k + 1] - REG_X0) / REG_CELL));
      for (let c = c0; c <= c1; c++) mask[r * REG_COLS + c] ^= 1;
    }
  }
}

// ---------- road selection ----------
const HW = /^(motorway|motorway_link|trunk|trunk_link)$/;
const isLink = (tags: Tags) => /^(motorway_link|trunk_link)$/.test(tags.highway ?? '');

const normalRef = (tags: Tags) => (tags.ref ?? '').replace(/-/g, ' ').replace(/\s+/g, ' ').trim().toUpperCase();
const refsOf = (tags: Tags) => normalRef(tags).split(';').map((s) => s.trim());
/** SR 520's cached ref is "SR 520" (not the "WA 520" some Overpass extracts use). */
const isSr520 = (tags: Tags) => refsOf(tags).some((r) => r === 'SR 520' || r.startsWith('SR 520 '));
/** I-405 reaches the region only in the Eastside leg: SR 520's interchange north to Kirkland. */
const isI405 = (tags: Tags) => refsOf(tags).some((r) => r === 'I 405' || r.startsWith('I 405 '));
// The freeway corridors the region is built around: every way carrying one of these refs.
const majorRef = (tags: Tags) => isSr520(tags) || isI405(tags) || refsOf(tags).some((r) => r === 'I 5' || r.startsWith('I 5 ') || r === 'I 90' || r.startsWith('I 90 '));
const refLabel = (tags: Tags) => {
  const raw = (tags.ref ?? '').split(';')[0].trim();
  if (!raw) return '';
  const upper = normalRef({ ref: raw });
  if (upper === 'I 5') return 'I-5';
  if (upper === 'I 90') return 'I-90';
  if (upper === 'I 405') return 'I-405';
  if (upper.startsWith('I 5 ')) return `I-5 ${raw.replace(/^I\s*5\s*/i, '')}`.trim();
  if (upper.startsWith('I 90 ')) return `I-90 ${raw.replace(/^I\s*90\s*/i, '')}`.trim();
  if (upper.startsWith('I 405 ')) return `I-405 ${raw.replace(/^I[\s-]*405\s*/i, '')}`.trim();
  return raw;
};

type RoadKind = 'freeway' | 'ramp' | 'street';

interface RegRoad {
  way: RegWay;
  name: string;
  label: string;
  ref: string;
  kind: RoadKind;
  highway: string;
  width: number;
  oneway: boolean;
  bridge: boolean;
  tunnel: boolean;
  floating: boolean;
  layer: number;
  pts: [number, number][];
  heights: number[];
  /** Pinned end heights from the core road this end continues as. */
  pin: [number | undefined, number | undefined];
  joinCore: [boolean, boolean];
  /** Forced barricade flags (extensions and stubs); undefined lets the height solve decide. */
  force: [boolean | undefined, boolean | undefined];
  barricade: [boolean, boolean];
  dest: string;
}

function makeRoad(way: RegWay, pts: [number, number][], kind: RoadKind): RegRoad {
  const tags = way.tags;
  const name = tags.name ?? '';
  const layerTag = parseInt(tags.layer ?? '0', 10);
  const dest = (tags.destination ?? tags['destination:ref'] ?? tags.exit_to ?? '').split(';')[0].trim();
  return {
    way,
    name,
    label: kind === 'street' ? name : kind === 'ramp' ? dest || name || refLabel(tags) : refLabel(tags) || name || dest,
    ref: tags.ref ?? '',
    kind,
    highway: tags.highway ?? 'unclassified',
    width: roadWidth(tags),
    // The express lanes are reversible in OSM; gameplay lets the taxi take them either way.
    oneway: tags.oneway === 'yes' || tags.oneway === '1',
    bridge: !!tags.bridge && tags.bridge !== 'no',
    tunnel: isTunnel(tags),
    floating: false,
    layer: Number.isFinite(layerTag) ? layerTag : 0,
    pts,
    heights: [],
    pin: [undefined, undefined],
    joinCore: [false, false],
    force: [undefined, undefined],
    barricade: [false, false],
    dest,
  };
}

/**
 * An SR 520 road. The bridge's two mainline carriageways carry the name and ref; the east
 * high-rise parts keep the same name after the transition split. Ramps are SR 520 by ref only.
 */
const isSr520Road = (road: RegRoad) => isSr520({ ref: road.ref });
const isSr520Bridge = (road: RegRoad) => isSr520Road(road) && road.bridge && /Evergreen Point/i.test(road.name);
/** A road's midpoint, used to classify the side it rides on. */
function roadMid(road: RegRoad): [number, number] {
  return road.pts[Math.floor(road.pts.length / 2)];
}

/**
 * Clip a resampled centerline into runs inside the region that are not deep inside AREA. I-90's
 * motorways in REGION_I90 stay the region's inside AREA too, reaching CORE_JOIN_DEPTH west of the
 * cut to meet the core's ends there.
 */
function clipRuns(pts: [number, number][], tags: Tags): [number, number][][] {
  const runs: [number, number][][] = [];
  let run: [number, number][] = [];
  for (const p of pts) {
    const keep = insideRegion(p[0], p[1])
      && (!insideCorePad(p[0], p[1], CORE_JOIN_DEPTH) || regionOwnsI90(tags, p[0] + CORE_JOIN_DEPTH, p[1]));
    if (keep) run.push(p);
    else if (run.length) {
      runs.push(run);
      run = [];
    }
  }
  if (run.length) runs.push(run);
  return runs.filter((r) => r.length >= 2 && cumulative(r)[r.length - 1] > 3);
}

/** Split a centerline where it crosses x, so the floating deck and the fixed east high-rise
 *  are separate runs: one rides on pontoons, the other climbs to the Medina bluff on piers. */
function splitAtX(pts: [number, number][], x: number): [number, number][][] {
  const out: [number, number][][] = [];
  let run: [number, number][] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const [ax, az] = pts[i - 1];
    const [bx, bz] = pts[i];
    if ((ax < x) !== (bx < x)) {
      const t = (x - ax) / (bx - ax);
      const p: [number, number] = [x, az + (bz - az) * t];
      run.push(p);
      out.push(run);
      run = [p];
    }
    run.push([bx, bz]);
  }
  out.push(run);
  return out.filter((r) => r.length >= 2 && cumulative(r)[r.length - 1] > 0.5);
}

/** A stretch of one street way covered by a stub, in vertex-index units (fractional = trimmed). */
interface StreetStretch { way: RegWay; from: number; to: number }

/** The point at fractional vertex index `at` of a way. */
function streetPoint(way: RegWay, at: number): [number, number] {
  const i = Math.floor(at);
  const t = at - i;
  if (t < 1e-6) return way.pts[i];
  const a = way.pts[i];
  const b = way.pts[Math.min(i + 1, way.pts.length - 1)];
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/**
 * Walk one non-motorway street away from a node for STREET_REACH metres. Both directions are
 * walked separately: an interchange's off-ramp and on-ramp terminals land on the same street,
 * usually on opposite sides of the ramp, so one walk alone leaves the stub with no way back.
 */
function walkStreet(start: RegWay, fromNode: number, byNode: Map<number, RegWay[]>, reach: number, forward: boolean) {
  const stretches: StreetStretch[] = [];
  const used = new Set<RegWay>();
  let way = start;
  let node = fromNode;
  let budget = reach;
  let far: [number, number] | null = null;
  let farWay: RegWay | null = null;
  let farNode: number | null = null;
  let resumed = false;
  for (;;) {
    if (used.has(way) || budget < 2) break;
    used.add(way);
    const at = way.nodes.indexOf(node);
    if (at < 0) break;
    // A way resumed at a junction starts from its end; carry on away from it, not back along it.
    if (resumed) forward = at === 0 ? true : at === way.nodes.length - 1 ? false : forward;
    const step = forward ? 1 : -1;
    let length = 0;
    let i = at;
    let end = at;
    while (i + step >= 0 && i + step < way.pts.length) {
      const seg = dist2(way.pts[i][0], way.pts[i][1], way.pts[i + step][0], way.pts[i + step][1]);
      if (length + seg >= budget) {
        end = i + step * ((budget - length) / seg);
        length = budget;
        break;
      }
      length += seg;
      i += step;
      end = i;
    }
    if (end !== at) {
      stretches.push({ way, from: Math.min(at, end), to: Math.max(at, end) });
      far = streetPoint(way, end);
      const whole = Math.round(end);
      if (Math.abs(end - whole) < 1e-6) {
        farWay = way;
        farNode = way.nodes[whole];
      }
    }
    budget -= length;
    // A fractional end is the budget running out mid-block: the service-area edge.
    if (Math.abs(end - Math.round(end)) > 1e-6) break;
    const lastNode = way.nodes[Math.round(end)];
    if (budget < 2) break;
    // Continue through a degree-2 node with the same street name; a junction is where it ends.
    const sameName = (byNode.get(lastNode) ?? []).filter((w) =>
      w !== way && isRoadway(w.tags) && !HW.test(w.tags.highway ?? '') && (w.tags.name ?? '') === (way.tags.name ?? ''));
    if (sameName.length !== 1) break;
    way = sameName[0];
    node = lastNode;
    resumed = true;
  }
  return { stretches, far, farWay, farNode };
}

/** Follow a freeway away from a ramp end for FREEWAY_STUB meters, in the same direction of travel. */
function walkFreewayStub(start: RegWay, fromNode: number, byNode: Map<number, RegWay[]>, ref: string): { way: RegWay; pts: [number, number][] }[] {
  const out: { way: RegWay; pts: [number, number][] }[] = [];
  let way = start;
  let node = fromNode;
  let budget = FREEWAY_STUB;
  const used = new Set<RegWay>();
  for (;;) {
    if (used.has(way) || budget < 2) break;
    used.add(way);
    const at = way.nodes.indexOf(node);
    if (at < 0) break;
    const forward = at <= way.nodes.length / 2;
    const pts: [number, number][] = [];
    let length = 0;
    for (let i = 0; i < way.nodes.length; i++) {
      const idx = forward ? at + i : at - i;
      if (idx < 0 || idx >= way.pts.length) break;
      const p = way.pts[idx];
      if (pts.length) length += dist2(pts[pts.length - 1][0], pts[pts.length - 1][1], p[0], p[1]);
      pts.push(p);
      node = way.nodes[idx];
      if (length >= budget) break;
    }
    if (length > budget && pts.length >= 2) {
      const [ax, az] = pts[pts.length - 2];
      const [bx, bz] = pts[pts.length - 1];
      const seg = dist2(ax, az, bx, bz);
      const t = (budget - (length - seg)) / seg;
      pts[pts.length - 1] = [ax + (bx - ax) * t, az + (bz - az) * t];
      length = budget;
    }
    out.push({ way, pts });
    budget -= length;
    const others = (byNode.get(node) ?? []).filter((w) => w !== way && HW.test(w.tags.highway ?? '') && !isLink(w.tags) && refsOf(w.tags).includes(ref));
    if (others.length === 1) {
      way = others[0];
      continue;
    }
    break;
  }
  return out;
}

/** All drivable region ways: I-5/I-90/SR 520, every ramp hanging off them, the streets ramps land on. */
function selectRoads(osm: RegOsm, core: Road[]): RegRoad[] {
  const byNode = new Map<number, RegWay[]>();
  for (const way of osm.ways) {
    if (!isRoadway(way.tags)) continue;
    for (const n of way.nodes) {
      const list = byNode.get(n);
      if (list) list.push(way);
      else byNode.set(n, [way]);
    }
  }
  const selected = new Set<RegWay>();
  // SR 520's mainline ways: the one OSM bridge way that carries the floating span and the east
  // high-rise is cut where they meet (below), because they are built as different structures.
  const sr520Mainline = new Set<RegWay>();
  for (const way of osm.ways) {
    if (!isRoadway(way.tags) || !HW.test(way.tags.highway ?? '') || !majorRef(way.tags)) continue;
    selected.add(way);
    if (isSr520(way.tags) && way.tags.highway === 'motorway') sr520Mainline.add(way);
  }
  // Flood through motorway links only: ramps chain into each other. Freeway mainlines are
  // selected by ref, not by link flood, so a ramp cannot drag another corridor in whole.
  const queue = [...selected];
  while (queue.length) {
    const way = queue.pop()!;
    for (const node of way.nodes) {
      for (const other of byNode.get(node) ?? []) {
        // Bus-only ramps (access=no, bus=yes: SR 520's Medina/Evergreen Point flyer stops) are not
        // roads a car may drive, and one merges into the bridge mid-span, splitting its deck.
        if (selected.has(other) || !isLink(other.tags) || (other.tags.access === 'no' && other.tags.bus === 'yes')) continue;
        selected.add(other);
        queue.push(other);
      }
    }
  }

  // Core road endpoints, for snapping region ends to the streets they continue as.
  const built: RegRoad[] = [];
  const builtWays = new Set<RegWay>();
  for (const way of selected) {
    const kind: RoadKind = isLink(way.tags) ? 'ramp' : HW.test(way.tags.highway ?? '') ? 'freeway' : 'street';
    const bridge = !!way.tags.bridge && way.tags.bridge !== 'no';
    // SR 520's mainline bridge way is cut where the floating span meets the east high-rise; the
    // Murrow's where its fixed west approach meets the pontoons (I90_FLOAT_WEST_X).
    const splitX = !bridge ? null : sr520Mainline.has(way) ? SR520_EAST_X : kind === 'freeway' && /Murrow/.test(way.tags.name ?? '') ? I90_FLOAT_WEST_X : null;
    // Ramps get the core's corner rounding, pinned at the same shared nodes, so a ramp built by both lines up.
    const line = kind === 'ramp' ? roundCorners(way.pts, (i) => (byNode.get(way.nodes[i]) ?? []).some((w) => w !== way)) : way.pts;
    for (const run of clipRuns(resample(line, 3), way.tags)) {
      for (const part of splitX === null ? [run] : splitAtX(run, splitX)) {
        const road = makeRoad(way, part, kind);
        if (isSr520Bridge(road)) road.width = SR520_ROAD_WIDTH;
        built.push(road);
        builtWays.add(way);
      }
    }
  }

  // Street attachments: every point where a selected ramp meets a drivable street.
  const attaches: { way: RegWay; node: number }[] = [];
  const seenAttach = new Set<string>();
  // Ramps to another freeway: 300 m onto it, then a barricade.
  const stubs = new Set<string>();
  for (const way of selected) {
    // A selected way clipped away entirely (SR 520 east of the service edge) is not a junction.
    if (!isLink(way.tags) || !builtWays.has(way)) continue;
    for (const node of [way.nodes[0], way.nodes[way.nodes.length - 1]]) {
      for (const other of byNode.get(node) ?? []) {
        if (selected.has(other)) continue;
        if (isRoadway(other.tags) && !HW.test(other.tags.highway ?? '')) {
          const key = `${other.id}:${node}`;
          if (seenAttach.has(key)) continue;
          seenAttach.add(key);
          attaches.push({ way: other, node });
          continue;
        }
        if (!HW.test(other.tags.highway ?? '') || isLink(other.tags)) continue;
        const key = `${other.id}:${node}`;
        if (stubs.has(key)) continue;
        stubs.add(key);
        const parts = walkFreewayStub(other, node, byNode, normalRef(other.tags));
        parts.forEach((part, pi) => {
          const runs = clipRuns(resample(part.pts, 3), other.tags);
          runs.forEach((run, ri) => {
            const road = makeRoad(other, run, 'freeway');
            if (pi === 0 && ri === 0) road.force[0] = false;
            if (pi === parts.length - 1 && ri === runs.length - 1) road.force[1] = true;
            built.push(road);
          });
        });
      }
    }
  }
  // Street extensions: 250 m each way from every attachment, merged per way. An interchange's
  // off-ramp and on-ramp terminals land on the same street, so their overlapping walks become
  // one continuous street: the exit stub can be left again instead of ending at its barricade.
  const covered = new Map<number, StreetStretch[]>();
  const openEnds = new Set<string>();
  const farEnds = new Set<string>();
  const farList: { way: RegWay; node: number; point: [number, number]; name: string }[] = [];
  const pointKey = (p: [number, number]) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`;
  for (const { way, node } of attaches) {
    const at = way.nodes.indexOf(node);
    if (at < 0) continue;
    openEnds.add(pointKey(way.pts[at]));
    for (const forward of [true, false]) {
      const walk = walkStreet(way, node, byNode, STREET_REACH, forward);
      for (const stretch of walk.stretches) {
        const list = covered.get(stretch.way.id);
        if (list) list.push(stretch); else covered.set(stretch.way.id, [stretch]);
      }
      if (walk.far && walk.stretches.length) {
        farEnds.add(pointKey(walk.far));
        if (walk.farWay && walk.farNode !== null) {
          farList.push({ way: walk.farWay, node: walk.farNode, point: walk.far, name: walk.farWay.tags.name ?? '' });
        }
      }
    }
  }
  const emitStreet = (run: StreetStretch) => {
    const pts: [number, number][] = [streetPoint(run.way, run.from)];
    for (let i = Math.floor(run.from) + 1; i <= Math.floor(run.to); i++) pts.push(run.way.pts[i]);
    if (run.to - Math.floor(run.to) > 1e-6) pts.push(streetPoint(run.way, run.to));
    for (const line of clipRuns(resample(pts, 3), run.way.tags)) {
      if (line.length < 2) continue;
      const road = makeRoad(run.way, line, 'street');
      // A ramp terminal stays open; the far end of a walk is the service-area edge. A run end at
      // an interior way joint is left to the height solve, which sees the junction there.
      for (const e of [0, 1] as const) {
        const p = road.pts[e === 0 ? 0 : road.pts.length - 1];
        const k = pointKey(p);
        if (openEnds.has(k)) road.force[e] = false;
        else if (farEnds.has(k)) road.force[e] = true;
      }
      built.push(road);
    }
  };
  // A street that continues in the core just outside AREA is the city's edge, not the service
  // edge: walk it out from the core up to CORE_STREET_REACH so the exit stub meets the city.
  // Rainier Ave S needs this — Beacon Hill's return is the surface street, not a loop over I-90
  // to Mercer and back because the only I-90 entrance at Rainier faces east.
  const streetByName = new Map<string, RegWay[]>();
  for (const way of osm.ways) {
    if (!isRoadway(way.tags) || HW.test(way.tags.highway ?? '')) continue;
    const name = way.tags.name ?? '';
    if (!name) continue;
    const list = streetByName.get(name);
    if (list) list.push(way); else streetByName.set(name, [way]);
  }
  // Street nodes walked out from the core: a stub that reaches one of these has a way back to
  // the city on the surface, not just to another freeway stub.
  const coreSide = new Set<number>();
  const nearEdge = (x: number, z: number) =>
    x < X0 + EDGE_BAND || x > X1 - EDGE_BAND || z < Z0 + EDGE_BAND || z > Z1 - EDGE_BAND;
  for (const road of core) {
    const ways = road.name ? streetByName.get(road.name) : undefined;
    if (!ways || road.pts.length < 2) continue;
    for (const e of [0, road.pts.length - 1] as const) {
      const [cx, cz] = road.pts[e];
      if (!nearEdge(cx, cz)) continue;
      let bestWay: RegWay | null = null;
      let bestAt = -1;
      let bestD = CORE_STREET_GAP;
      for (const way of ways) {
        for (let i = 0; i < way.pts.length; i++) {
          const [x, z] = way.pts[i];
          if (insideCorePad(x, z, 0)) continue;
          const d = dist2(x, z, cx, cz);
          if (d < bestD) { bestD = d; bestWay = way; bestAt = i; }
        }
      }
      if (!bestWay) continue;
      const nextF = bestWay.pts[bestAt + 1];
      const nextB = bestWay.pts[bestAt - 1];
      const dF = nextF ? dist2(nextF[0], nextF[1], cx, cz) : -1;
      const dB = nextB ? dist2(nextB[0], nextB[1], cx, cz) : -1;
      const walk = walkStreet(bestWay, bestWay.nodes[bestAt], byNode, CORE_STREET_REACH, dF >= dB);
      for (const stretch of walk.stretches) {
        const list = covered.get(stretch.way.id);
        if (list) list.push(stretch); else covered.set(stretch.way.id, [stretch]);
        for (let i = Math.ceil(stretch.from); i <= Math.floor(stretch.to); i++) coreSide.add(stretch.way.nodes[i]);
      }
      openEnds.add(pointKey(bestWay.pts[bestAt]));
    }
  }
  // A barricaded stub that is a short street walk from the drivable network is not the edge of
  // the service area. Connect it along the real street grid: Beacon Hill's Rainier Ave S stub
  // meets S Dearborn and the SoDo streets just past its 250 m, and that is the way back to
  // downtown, because the only I-90 entrance at Rainier faces east.
  const streetAdj = new Map<number, { to: number; way: RegWay; i: number; d: number }[]>();
  for (const way of osm.ways) {
    if (!isRoadway(way.tags) || HW.test(way.tags.highway ?? '')) continue;
    for (let i = 1; i < way.nodes.length; i++) {
      const d = dist2(way.pts[i - 1][0], way.pts[i - 1][1], way.pts[i][0], way.pts[i][1]);
      if (d < 0.5) continue;
      for (const [a, b] of [[way.nodes[i - 1], way.nodes[i]], [way.nodes[i], way.nodes[i - 1]]] as [number, number][]) {
        let list = streetAdj.get(a);
        if (!list) streetAdj.set(a, (list = []));
        list.push({ to: b, way, i: i - 1, d });
      }
    }
  }
  const coveredNodes = new Map<number, string>();
  for (const list of covered.values()) {
    for (const stretch of list) {
      const name = stretch.way.tags.name ?? '';
      for (let i = Math.ceil(stretch.from); i <= Math.floor(stretch.to); i++) coveredNodes.set(stretch.way.nodes[i], name);
    }
  }
  const outsideCore = (x: number, z: number) => Math.max(0, X0 - x, x - X1, Z0 - z, z - Z1);
  const connectedNames = new Set<string>();
  farList.sort((a, b) => outsideCore(...a.point) - outsideCore(...b.point));
  for (const far of farList) {
    // One connection per street: the end nearest the city is the way back; the far end that
    // carries a fare stop stays the service edge with its barricade.
    if (connectedNames.has(far.name)) continue;
    if (outsideCore(...far.point) > STUB_CONNECT_EDGE) continue;
    const dist = new Map<number, number>([[far.node, 0]]);
    const parent = new Map<number, { from: number; way: RegWay; i: number }>();
    const queue = [far.node];
    const done = new Set<number>();
    let target = -1;
    while (queue.length) {
      let bi = 0;
      for (let i = 1; i < queue.length; i++) if (dist.get(queue[i])! < dist.get(queue[bi])!) bi = i;
      const at = queue.splice(bi, 1)[0];
      if (done.has(at)) continue;
      done.add(at);
      const dAt = dist.get(at)!;
      if (dAt > STUB_CONNECT_REACH) break;
      if (at !== far.node && coveredNodes.has(at) && coveredNodes.get(at) !== far.name && coreSide.has(at)) { target = at; break; }
      for (const edge of streetAdj.get(at) ?? []) {
        const d = dAt + edge.d;
        if (d > STUB_CONNECT_REACH || d >= (dist.get(edge.to) ?? Infinity)) continue;
        dist.set(edge.to, d);
        parent.set(edge.to, { from: at, way: edge.way, i: edge.i });
        queue.push(edge.to);
      }
    }
    if (target < 0) continue;
    for (let at = target; at !== far.node;) {
      const p = parent.get(at);
      if (!p) break;
      const list = covered.get(p.way.id);
      const stretch = { way: p.way, from: p.i, to: p.i + 1 };
      if (list) list.push(stretch); else covered.set(p.way.id, [stretch]);
      at = p.from;
    }
    // The old far end is now a street junction, not the service edge; the junction it joins is
    // covered already, so neither gets a board.
    openEnds.add(pointKey(far.point));
    farEnds.delete(pointKey(far.point));
    connectedNames.add(far.name);
  }
  // Street corridors: arterials the region walks past STREET_REACH, along the shortest path
  // between two points (weighted toward the bigger street), so a destination out of town has a
  // street to it. The path starts on a street the ramps already reach and ends at the service edge.
  const nearestStreetNode = ([lon, lat]: [number, number]) => {
    const [x, z] = project(lon, lat);
    let best = -1;
    let bestD = CORRIDOR_SNAP;
    for (const node of streetAdj.keys()) {
      const p = osm.nodes.get(node);
      if (!p) continue;
      const d = dist2(x, z, p[0], p[1]);
      if (d < bestD) { bestD = d; best = node; }
    }
    return best;
  };
  for (const corridor of STREET_CORRIDORS) {
    const start = nearestStreetNode(corridor.from);
    const goal = nearestStreetNode(corridor.to);
    if (start < 0 || goal < 0) {
      console.log(`region street corridor ${corridor.name}: no street within ${CORRIDOR_SNAP} m of its ${start < 0 ? 'start' : 'end'}`);
      continue;
    }
    const dist = new Map<number, number>([[start, 0]]);
    const parent = new Map<number, { from: number; way: RegWay; i: number }>();
    const heap: [number, number][] = [[0, start]];
    const push = (item: [number, number]) => {
      heap.push(item);
      for (let k = heap.length - 1; k > 0;) {
        const up = (k - 1) >> 1;
        if (heap[up][0] <= heap[k][0]) break;
        [heap[up], heap[k]] = [heap[k], heap[up]];
        k = up;
      }
    };
    const pop = () => {
      const top = heap[0];
      const last = heap.pop()!;
      if (heap.length) {
        heap[0] = last;
        for (let k = 0; ;) {
          let m = k;
          for (const c of [2 * k + 1, 2 * k + 2]) if (c < heap.length && heap[c][0] < heap[m][0]) m = c;
          if (m === k) break;
          [heap[m], heap[k]] = [heap[k], heap[m]];
          k = m;
        }
      }
      return top;
    };
    while (heap.length) {
      const [dAt, at] = pop();
      if (dAt > (dist.get(at) ?? Infinity)) continue;
      if (at === goal) break;
      for (const edge of streetAdj.get(at) ?? []) {
        const cost = dAt + edge.d * (CORRIDOR_CLASS_COST[edge.way.tags.highway ?? ''] ?? CORRIDOR_OTHER_COST);
        if (cost >= (dist.get(edge.to) ?? Infinity)) continue;
        dist.set(edge.to, cost);
        parent.set(edge.to, { from: at, way: edge.way, i: edge.i });
        push([cost, edge.to]);
      }
    }
    if (!parent.has(goal)) {
      console.log(`region street corridor ${corridor.name}: no street path between its ends`);
      continue;
    }
    let length = 0;
    for (let at = goal; at !== start;) {
      const p = parent.get(at)!;
      const stretch = { way: p.way, from: p.i, to: p.i + 1 };
      const list = covered.get(p.way.id);
      if (list) list.push(stretch); else covered.set(p.way.id, [stretch]);
      length += dist2(p.way.pts[p.i][0], p.way.pts[p.i][1], p.way.pts[p.i + 1][0], p.way.pts[p.i + 1][1]);
      at = p.from;
    }
    openEnds.add(pointKey(osm.nodes.get(start)!));
    farEnds.add(pointKey(osm.nodes.get(goal)!));
    console.log(`region street corridor ${corridor.name}: ${(length / 1000).toFixed(2)} km of street to the service edge`);
  }
  for (const list of covered.values()) {
    list.sort((a, b) => a.from - b.from);
    let run = list[0];
    for (let i = 1; i < list.length; i++) {
      const next = list[i];
      if (next.from <= run.to + 0.01) run = { way: run.way, from: run.from, to: Math.max(run.to, next.to) };
      else { emitStreet(run); run = next; }
    }
    emitStreet(run);
  }
  return built;
}

// ---------- ground heights ----------
interface RegionGrid {
  h: Float32Array;
  water: Uint8Array;
  /** Cells covered by a ground road: their height is the solved street surface, not DEM. */
  street: Uint8Array;
  lake: number;
}

function buildRegionGrid(dem: (x: number, z: number) => number, coreTerrain: Float32Array, lakes: Ring[], holes: Ring[] = []): RegionGrid {
  const N = REG_ROWS * REG_COLS;
  const raw = new Float32Array(N);
  for (let r = 0; r < REG_ROWS; r++) {
    const z = REG_Z0 + r * REG_CELL;
    for (let c = 0; c < REG_COLS; c++) raw[r * REG_COLS + c] = dem(REG_X0 + c * REG_CELL, z);
  }
  // 3x3 binomial blur, then water cells drop to the bed. The far field also lowers the Sound
  // and its lakes this way, so the water plane's foam finds a real shore slope.
  const h = new Float32Array(N);
  const k = [1, 2, 1];
  for (let r = 0; r < REG_ROWS; r++) {
    for (let c = 0; c < REG_COLS; c++) {
      let sum = 0;
      let wsum = 0;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const rr = r + dr;
          const cc = c + dc;
          if (rr < 0 || rr >= REG_ROWS || cc < 0 || cc >= REG_COLS) continue;
          const wgt = k[dr + 1] * k[dc + 1];
          sum += raw[rr * REG_COLS + cc] * wgt;
          wsum += wgt;
        }
      }
      // The bare-earth DEM is at sea level over the Sound; the global water plane is above it,
      // and a flat seabed keeps the depth tint deep, exactly as the core's terrain does.
      h[r * REG_COLS + c] = raw[r * REG_COLS + c] <= WATER_DEM ? SEABED : sum / wsum;
    }
  }
  const water = new Uint8Array(N);
  for (const ring of lakes) fillRing(water, ring);
  // Island interiors are holes: fillRing toggles, so an inner ring takes its island back out
  // of the water mask instead of the whole lake being dropped to the seabed.
  for (const ring of holes) fillRing(water, ring);
  for (let i = 0; i < N; i++) if (water[i]) h[i] = SEABED;

  // Meet the core's terrain at its edge: the region ground samples the core heights there and
  // eases into the region DEM over a few meters, so the two meshes meet at the same height.
  const BLEND = 10;
  for (let r = 0; r < REG_ROWS; r++) {
    const z = REG_Z0 + r * REG_CELL;
    for (let c = 0; c < REG_COLS; c++) {
      const x = REG_X0 + c * REG_CELL;
      if (x < X0 - BLEND || x > X1 + BLEND || z < Z0 - BLEND || z > Z1 + BLEND) continue;
      const cx = clamp(x, X0, X1);
      const cz = clamp(z, Z0, Z1);
      const core = sampleCore(coreTerrain, cx, cz);
      const d = Math.max(Math.max(X0 - x, x - X1), Math.max(Z0 - z, z - Z1));
      if (d <= 0) {
        h[r * REG_COLS + c] = core;
        // Lake Washington under the region's own I-90 inside AREA stays water: the floating spans
        // are found by how much of their run lies over it.
        const lakeUnderI90 = core <= SEABED + 0.01 && x > I90_BOX.x0 && z > I90_BOX.z0 && z < I90_BOX.z1;
        water[r * REG_COLS + c] = lakeUnderI90 ? 1 : 0;
      } else {
        const f = smoothstep(BLEND, 0, d);
        h[r * REG_COLS + c] = h[r * REG_COLS + c] * (1 - f) + core * f;
        if (f > 0.55) water[r * REG_COLS + c] = 0;
      }
    }
  }
  return { h, water, street: new Uint8Array(N), lake: LAKE_LEVEL };
}

function sampleCore(grid: Float32Array, x: number, z: number): number {
  const fx = clamp((x - X0) / CELL, 0, COLS - 1.001);
  const fz = clamp((z - Z0) / CELL, 0, ROWS - 1.001);
  const c = Math.floor(fx);
  const r = Math.floor(fz);
  const tx = fx - c;
  const tz = fz - r;
  const i = r * COLS + c;
  return (grid[i] * (1 - tx) + grid[i + 1] * tx) * (1 - tz) + (grid[i + COLS] * (1 - tx) + grid[i + COLS + 1] * tx) * tz;
}

function sampleRegion(grid: RegionGrid, x: number, z: number): number {
  const fx = clamp((x - REG_X0) / REG_CELL, 0, REG_COLS - 1.001);
  const fz = clamp((z - REG_Z0) / REG_CELL, 0, REG_ROWS - 1.001);
  const c = Math.floor(fx);
  const r = Math.floor(fz);
  const tx = fx - c;
  const tz = fz - r;
  const i = r * REG_COLS + c;
  const g = grid.h;
  return (g[i] * (1 - tx) + g[i + 1] * tx) * (1 - tz) + (g[i + REG_COLS] * (1 - tx) + g[i + REG_COLS + 1] * tx) * tz;
}

const cellIndex = (x: number, z: number) => {
  const c = clamp(Math.round((x - REG_X0) / REG_CELL), 0, REG_COLS - 1);
  const r = clamp(Math.round((z - REG_Z0) / REG_CELL), 0, REG_ROWS - 1);
  return r * REG_COLS + c;
};

/** Iterate the region cells within reach of a→b. */
function eachRegionCell(a: [number, number], b: [number, number], reach: number, visit: (k: number, t: number, d: number) => void) {
  const [ax, az] = a;
  const [bx, bz] = b;
  const dx = bx - ax;
  const dz = bz - az;
  const len2 = dx * dx + dz * dz || 1;
  const c0 = Math.max(0, Math.floor((Math.min(ax, bx) - reach - REG_X0) / REG_CELL));
  const c1 = Math.min(REG_COLS - 1, Math.ceil((Math.max(ax, bx) + reach - REG_X0) / REG_CELL));
  const r0 = Math.max(0, Math.floor((Math.min(az, bz) - reach - REG_Z0) / REG_CELL));
  const r1 = Math.min(REG_ROWS - 1, Math.ceil((Math.max(az, bz) + reach - REG_Z0) / REG_CELL));
  for (let r = r0; r <= r1; r++) {
    const z = REG_Z0 + r * REG_CELL;
    for (let c = c0; c <= c1; c++) {
      const x = REG_X0 + c * REG_CELL;
      const t = clamp(((x - ax) * dx + (z - az) * dz) / len2, 0, 1);
      const d = Math.hypot(x - (ax + dx * t), z - (az + dz * t));
      if (d <= reach) visit(r * REG_COLS + c, t, d);
    }
  }
}

/**
 * The masked street-height blur: one smooth surface through every ground road and its shoulder.
 * The mask is each road's carriageway (roadWidth without a ramp's shoulders). The shoulders a
 * one-lane ramp is drawn with pushed its strip into the unconnected ramp beside it at the SR 520 /
 * I-405 interchange, and the blend lifted the flyover that starts there 1.4 m over the ramp it
 * crosses at grade; the shoulder band grades the verge out to the drawn edge either way.
 * `solved`: the roads already have their heights (ROAD_SOLVER=1): each street cell takes the
 * nearest ground road's instead of the blur, and the roads keep theirs.
 */
function solveGroundRoads(grid: RegionGrid, roads: RegRoad[], solved = false) {
  const N = grid.h.length;
  grid.street.fill(0);
  const street = grid.street;
  const cells: number[] = [];
  const band: number[] = [];
  const bandMark = new Uint8Array(N);
  const edge = new Float32Array(N).fill(Infinity);
  const halves = new Map(roads.map((road) => [road, roadWidth(road.way.tags, false) / 2 + 1.2]));

  for (const road of roads) {
    if (road.bridge || road.tunnel) continue;
    const half = halves.get(road)!;
    for (let i = 1; i < road.pts.length; i++) {
      eachRegionCell(road.pts[i - 1], road.pts[i], half, (k) => {
        if (!street[k]) {
          street[k] = 1;
          cells.push(k);
        }
      });
    }
  }

  // The shoulder is the band just outside the street cells; it needs its own distance field so
  // natural hillside and cut slope meet the road surface over SHOULDER meters, not a wall.
  for (const road of roads) {
    if (road.bridge || road.tunnel) continue;
    const half = halves.get(road)!;
    for (let i = 1; i < road.pts.length; i++) {
      eachRegionCell(road.pts[i - 1], road.pts[i], half + SHOULDER, (k, _t, d) => {
        if (street[k]) return;
        if (!bandMark[k]) {
          bandMark[k] = 1;
          band.push(k);
        }
        const de = Math.max(0, d - half);
        if (de < edge[k]) edge[k] = de;
      });
    }
  }

  // Masked blur of the street surface: junctions meet, lidar-scale bumps vanish. Solved roads
  // instead lay their own heights on the cells nearest them.
  let a = grid.h.slice();
  if (solved) {
    const near = new Float32Array(N).fill(Infinity);
    for (const road of roads) {
      if (road.bridge || road.tunnel) continue;
      const half = halves.get(road)!;
      for (let i = 1; i < road.pts.length; i++) {
        const ha = road.heights[i - 1];
        const hb = road.heights[i];
        eachRegionCell(road.pts[i - 1], road.pts[i], half, (k, t, d) => {
          if (d >= near[k]) return;
          near[k] = d;
          a[k] = ha + (hb - ha) * t;
        });
      }
    }
  } else for (const k of cells) a[k] = Math.max(a[k], 2.6);
  let b = a.slice();
  // Solved roads blur only among cells at one level (within SOLVED_SEAM_LEVEL m of each other):
  // the seams where two roadways lap grade out, a wall to another level stays.
  for (let pass = 0; pass < (solved ? SOLVED_SEAM_PASSES : SMOOTH_PASSES); pass++) {
    for (const k of cells) {
      const c = k % REG_COLS;
      let sum = 0;
      let n = 0;
      for (let dr = -REG_COLS; dr <= REG_COLS; dr += REG_COLS) {
        for (let dc = -1; dc <= 1; dc++) {
          if ((c === 0 && dc < 0) || (c === REG_COLS - 1 && dc > 0)) continue;
          const nk = k + dr + dc;
          if (nk < 0 || nk >= N || !street[nk]) continue;
          if (solved && Math.abs(a[nk] - a[k]) > SOLVED_SEAM_LEVEL) continue;
          sum += a[nk];
          n++;
        }
      }
      b[k] = sum / n;
    }
    [a, b] = [b, a];
  }
  for (const k of cells) grid.h[k] = a[k];

  // Carry the street height outward into the shoulder, then blend back to natural ground.
  const ext = new Float32Array(N).fill(NaN);
  for (const k of cells) ext[k] = a[k];
  for (let pass = 0; pass < Math.ceil(SHOULDER / REG_CELL) + 1; pass++) {
    for (const k of band) {
      if (!Number.isNaN(ext[k])) continue;
      let sum = 0;
      let n = 0;
      for (const nk of [k - 1, k + 1, k - REG_COLS, k + REG_COLS]) {
        if (nk < 0 || nk >= N || Number.isNaN(ext[nk])) continue;
        sum += ext[nk];
        n++;
      }
      if (n) ext[k] = sum / n;
    }
  }
  for (const k of band) {
    if (Number.isNaN(ext[k])) continue;
    const f = smoothstep(0, SHOULDER, edge[k]);
    grid.h[k] = THREE.MathUtils.lerp(ext[k], grid.h[k], f);
  }
  for (const road of roads) {
    if (road.bridge || road.tunnel || solved) continue;
    road.heights = road.pts.map(([x, z]) => sampleRegion(grid, x, z));
  }
  // The asphalt strip stands a whisker above the ground field; without this the two surfaces
  // are coplanar and the road shimmers against its own shoulder.
  for (const k of cells) grid.h[k] -= STREET_LIFT;
}

/** Blend a road's end heights into the core endpoint heights they continue as. */
function blendPins(roads: RegRoad[]) {
  for (const road of roads) {
    for (const e of [0, 1] as const) {
      const target = road.pin[e];
      if (target === undefined || road.heights.length !== road.pts.length) continue;
      const i = e === 0 ? 0 : road.pts.length - 1;
      const delta = target - road.heights[i];
      if (Math.abs(delta) < 0.01) continue;
      const along = cumulative(e === 0 ? road.pts : road.pts.slice().reverse());
      for (let j = 0; j < road.pts.length; j++) {
        const d = along[e === 0 ? j : road.pts.length - 1 - j];
        road.heights[j] += delta * (1 - smoothstep(0, 32, d));
      }
    }
  }
}

// ---------- road index for clearances and openings ----------
interface Seg {
  x1: number; z1: number; x2: number; z2: number;
  half: number;
  h1: number; h2: number;
  layer: number;
  road: number;
}

class RoadIndex {
  private readonly cellSize = 24;
  private readonly cells = new Map<string, number[]>();
  readonly segs: Seg[] = [];

  add(road: RegRoad, index: number) {
    if (!road.heights.length) return;
    for (let i = 1; i < road.pts.length; i++) {
      const [x1, z1] = road.pts[i - 1];
      const [x2, z2] = road.pts[i];
      const id = this.segs.push({
        x1, z1, x2, z2, half: road.width / 2,
        h1: road.heights[i - 1], h2: road.heights[i], layer: road.layer, road: index,
      }) - 1;
      const key = `${Math.floor(x1 / this.cellSize)},${Math.floor(z1 / this.cellSize)}`;
      const list = this.cells.get(key);
      if (list) list.push(id);
      else this.cells.set(key, [id]);
    }
  }

  /** Segments whose roadway contains (x,z), with their interpolated height. */
  hits(x: number, z: number, skip: number): { h: number; layer: number; road: number; half: number }[] {
    const out: { h: number; layer: number; road: number; half: number }[] = [];
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const id of this.cells.get(`${cx + dx},${cz + dz}`) ?? []) {
          const s = this.segs[id];
          if (s.road === skip) continue;
          const vx = s.x2 - s.x1;
          const vz = s.z2 - s.z1;
          const len2 = vx * vx + vz * vz || 1;
          const t = clamp(((x - s.x1) * vx + (z - s.z1) * vz) / len2, 0, 1);
          // Strictly inside the other roadway: a parallel carriageway 20 m across is not a
          // merge, but a ramp whose asphalt overlaps this edge is.
          if (Math.hypot(x - (s.x1 + vx * t), z - (s.z1 + vz * t)) > s.half - 0.1) continue;
          out.push({ h: s.h1 + (s.h2 - s.h1) * t, layer: s.layer, road: s.road, half: s.half });
        }
      }
    }
    return out;
  }

  /** Segments whose centerline is within `radius`, with their height and distance. */
  near(x: number, z: number, skip: number, radius: number): { h: number; half: number; distance: number; road: number }[] {
    const out: { h: number; half: number; distance: number; road: number }[] = [];
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        for (const id of this.cells.get(`${cx + dx},${cz + dz}`) ?? []) {
          const s = this.segs[id];
          if (s.road === skip) continue;
          const vx = s.x2 - s.x1;
          const vz = s.z2 - s.z1;
          const len2 = vx * vx + vz * vz || 1;
          const t = clamp(((x - s.x1) * vx + (z - s.z1) * vz) / len2, 0, 1);
          const d = Math.hypot(x - (s.x1 + vx * t), z - (s.z1 + vz * t));
          if (d > radius) continue;
          out.push({ h: s.h1 + (s.h2 - s.h1) * t, half: s.half, distance: d, road: s.road });
        }
      }
    }
    return out;
  }

  /** Segments crossing the point within `margin` of their roadway edge, for deck clearance. */
  underpasses(x: number, z: number, skip: number, across: [number, number], margin: number): { h: number; layer: number; road: number }[] {
    const out: { h: number; layer: number; road: number }[] = [];
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const id of this.cells.get(`${cx + dx},${cz + dz}`) ?? []) {
          const s = this.segs[id];
          if (s.road === skip) continue;
          const vx = s.x2 - s.x1;
          const vz = s.z2 - s.z1;
          const len = Math.hypot(vx, vz) || 1;
          if (Math.abs(across[0] * vx + across[1] * vz) > 0.8 * len) continue;
          const len2 = vx * vx + vz * vz || 1;
          const t = clamp(((x - s.x1) * vx + (z - s.z1) * vz) / len2, 0, 1);
          if (Math.hypot(x - (s.x1 + vx * t), z - (s.z1 + vz * t)) - s.half > margin) continue;
          out.push({ h: s.h1 + (s.h2 - s.h1) * t, layer: s.layer, road: s.road });
        }
      }
    }
    return out;
  }
}

// ---------- profiles ----------
interface Chain {
  runs: { road: RegRoad; reverse: boolean }[];
  pts: [number, number][];
  stationRoad: number[];
  stationIndex: number[];
  /** Run points skipped as a shared joint: their height is the chain's previous station. */
  joints: { run: number; index: number; station: number }[];
  /** Highest OSM layer in the chain: it decides which decks are above it. */
  layer: number;
  h0: number;
  h1: number;
}

/** Group deck runs into chains that share unpinned endpoints, then lay each chain head to tail. */
function deckChains(roads: RegRoad[], ends: Map<RegRoad, [number, number]>): Chain[] {
  const byKey = new Map<string, { road: RegRoad; atStart: boolean }[]>();
  const keyOf = (r: RegRoad, atStart: boolean) => endKey(atStart ? r.pts[0][0] : r.pts[r.pts.length - 1][0], atStart ? r.pts[0][1] : r.pts[r.pts.length - 1][1]);
  for (const road of roads) {
    for (const atStart of [true, false]) {
      const k = keyOf(road, atStart);
      const list = byKey.get(k);
      if (list) list.push({ road, atStart });
      else byKey.set(k, [{ road, atStart }]);
    }
  }
  // Only a key where this is not a bridge-to-bridge joint ends a chain. A ground road that
  // happens to end at the same node is an abutment for the chain's end height, not a break in
  // the deck: breaking there pinned mid-bridge joints to the ground under the water.
  const boundary = (k: string) => (byKey.get(k)?.length ?? 0) !== 2;
  const solved = new Set<RegRoad>();
  const chains: Chain[] = [];
  for (const seed of roads) {
    if (solved.has(seed)) continue;
    const steps: { road: RegRoad; reverse: boolean }[] = [{ road: seed, reverse: false }];
    let simple = true;
    // Walk back.
    for (;;) {
      const step = steps[0];
      const k = keyOf(step.road, !step.reverse);
      if (boundary(k)) break;
      const other = byKey.get(k)!.find((e) => e.road !== step.road);
      if (!other) { simple = false; break; }
      if (steps.some((s) => s.road === other.road)) { simple = false; break; }
      steps.unshift({ road: other.road, reverse: !other.atStart });
    }
    if (simple) {
      for (;;) {
        const step = steps[steps.length - 1];
        const k = keyOf(step.road, step.reverse);
        if (boundary(k)) break;
        const other = byKey.get(k)!.find((e) => e.road !== step.road);
        if (!other) { simple = false; break; }
        if (steps.some((s) => s.road === other.road)) { simple = false; break; }
        steps.push({ road: other.road, reverse: !other.atStart });
      }
    }
    if (!simple) {
      // A branch or loop: solve this run on its own, between the heights its ends already have.
      solved.add(seed);
      const [h0, h1] = ends.get(seed)!;
      chains.push({ runs: [{ road: seed, reverse: false }], pts: seed.pts, stationRoad: seed.pts.map(() => 0), stationIndex: seed.pts.map((_, i) => i), joints: [], layer: seed.layer, h0, h1 });
      continue;
    }
    const pts: [number, number][] = [];
    const stationRoad: number[] = [];
    const stationIndex: number[] = [];
    const runs: { road: RegRoad; reverse: boolean }[] = [];
    const joints: { run: number; index: number; station: number }[] = [];
    for (const step of steps) {
      solved.add(step.road);
      runs.push(step);
      const src = step.reverse ? step.road.pts.slice().reverse() : step.road.pts;
      const last = pts[pts.length - 1];
      const first = last && endKey(last[0], last[1]) === endKey(src[0][0], src[0][1]) ? 1 : 0;
      // The joint point is shared with the previous run: give this run its own height there too,
      // or the skipped first point stays at the zero the array was initialized with and the deck
      // steps down into the water at every OSM way joint.
      if (first === 1) joints.push({ run: runs.length - 1, index: step.reverse ? step.road.pts.length - 1 : 0, station: pts.length - 1 });
      for (let j = first; j < src.length; j++) {
        pts.push(src[j]);
        stationRoad.push(runs.length - 1);
        stationIndex.push(step.reverse ? step.road.pts.length - 1 - j : j);
      }
    }
    const firstStep = steps[0];
    const lastStep = steps[steps.length - 1];
    const h0 = ends.get(firstStep.road)![firstStep.reverse ? 1 : 0];
    const h1 = ends.get(lastStep.road)![lastStep.reverse ? 0 : 1];
    chains.push({ runs, pts, stationRoad, stationIndex, joints, layer: Math.max(...runs.map((r) => r.road.layer)), h0, h1 });
  }
  return chains;
}

/** Relax one chain's profile between its end heights, clamped into the clearance bounds. */
function relaxProfile(s: Float64Array, h0: number, h1: number, lower: Float64Array, upper: Float64Array): Float64Array {
  const n = s.length;
  const h = new Float64Array(n);
  const total = s[n - 1] || 1;
  for (let i = 0; i < n; i++) h[i] = h0 + (h1 - h0) * (s[i] / total);
  if (n < 3) {
    h[0] = h0;
    h[n - 1] = h1;
    return h;
  }
  const next = new Float64Array(n);
  for (let iter = 0; iter < DECK_ITERATIONS; iter++) {
    next[0] = h0;
    next[n - 1] = h1;
    for (let i = 1; i < n - 1; i++) {
      const smooth = (h[i - 1] + 2 * h[i] + h[i + 1]) * 0.25;
      next[i] = clamp(smooth, lower[i], upper[i]);
    }
    h.set(next);
  }
  for (let i = 1; i < n - 1; i++) h[i] = clamp(h[i], lower[i], upper[i]);
  h[0] = h0;
  h[n - 1] = h1;
  roundProfile(s, h, lower, upper);
  return h;
}

/**
 * Round the corners a clamp leaves in a relaxed profile into vertical curves (VERTICAL_RADIUS):
 * each station with a sharper grade change moves toward its neighbours' chord, at most
 * VERTICAL_SLACK past its clearance bounds. The ends stay put.
 */
function roundProfile(s: Float64Array, h: Float64Array, lower: Float64Array, upper: Float64Array) {
  const n = s.length;
  for (let pass = 0; pass < 800; pass++) {
    let moved = false;
    for (let i = 1; i < n - 1; i++) {
      const before = s[i] - s[i - 1] || 1;
      const after = s[i + 1] - s[i] || 1;
      const turn = (h[i + 1] - h[i]) / after - (h[i] - h[i - 1]) / before;
      if (Math.abs(turn) <= ((before + after) / 2) / VERTICAL_RADIUS) continue;
      const chord = h[i - 1] + ((h[i + 1] - h[i - 1]) * before) / (before + after);
      const next = clamp(h[i] + (chord - h[i]) * 0.5, lower[i] - VERTICAL_SLACK, upper[i] + VERTICAL_SLACK);
      if (Math.abs(next - h[i]) < 1e-4) continue;
      h[i] = next;
      moved = true;
    }
    if (!moved) break;
  }
}

/**
 * Forks and merges between decks: two runs leaving one node in nearly the same direction (the
 * Mount Baker tunnel splitting I-90 eastbound into its mainline and HOV bores) overlap in plan
 * for a hundred metres before their ribbons part. Each run's own profile split them at once, so
 * the overlap stood a 1.5 m step across the lanes. Both runs follow the pair's mean height while
 * their ribbons share asphalt, then ease back to their own profiles (FORK_GRADE).
 */
function alignForks(decks: RegRoad[]): { pairs: number; moved: number; at: string } {
  const runs = decks.filter((r) => r.heights.length === r.pts.length && r.pts.length >= 2);
  const byKey = new Map<string, { road: RegRoad; e: 0 | 1 }[]>();
  for (const road of runs) {
    for (const e of [0, 1] as const) {
      const [x, z] = road.pts[e === 0 ? 0 : road.pts.length - 1];
      const k = endKey(x, z);
      const list = byKey.get(k);
      if (list) list.push({ road, e });
      else byKey.set(k, [{ road, e }]);
    }
  }
  /** Stations walking away from end e: point index and distance from the node. */
  const walk = (road: RegRoad, e: 0 | 1) => {
    const n = road.pts.length;
    const out: { i: number; s: number }[] = [];
    let s = 0;
    for (let k = 0; k < n; k++) {
      const i = e === 0 ? k : n - 1 - k;
      if (k > 0) {
        const j = e === 0 ? i - 1 : i + 1;
        s += Math.hypot(road.pts[i][0] - road.pts[j][0], road.pts[i][1] - road.pts[j][1]);
      }
      out.push({ i, s });
    }
    return out;
  };
  /** Heading away from the node, read 8 m out so a kinked first segment does not decide it. */
  const heading = (road: RegRoad, e: 0 | 1): [number, number] => {
    const stations = walk(road, e);
    const node = road.pts[stations[0].i];
    const far = road.pts[(stations.find((st) => st.s >= 8) ?? stations[stations.length - 1]).i];
    const len = Math.hypot(far[0] - node[0], far[1] - node[1]) || 1;
    return [(far[0] - node[0]) / len, (far[1] - node[1]) / len];
  };
  /** Distance from (x, z) to a run's centreline and the run's height there. */
  const nearest = (road: RegRoad, x: number, z: number) => {
    let d = Infinity;
    let h = road.heights[0];
    for (let i = 1; i < road.pts.length; i++) {
      const [ax, az] = road.pts[i - 1];
      const vx = road.pts[i][0] - ax;
      const vz = road.pts[i][1] - az;
      const t = clamp(((x - ax) * vx + (z - az) * vz) / (vx * vx + vz * vz || 1), 0, 1);
      const di = Math.hypot(x - ax - vx * t, z - az - vz * t);
      if (di < d) {
        d = di;
        h = road.heights[i - 1] + (road.heights[i] - road.heights[i - 1]) * t;
      }
    }
    return { d, h };
  };
  /** One branch's new heights: the pair's mean while the ribbons overlap, then an ease back. */
  const plan = (road: RegRoad, e: 0 | 1, other: RegRoad) => {
    const stations = walk(road, e);
    const share = (road.width + other.width) / 2;
    const out: { i: number; h: number }[] = [];
    let edge = -1;
    for (const { i, s } of stations) {
      const o = nearest(other, road.pts[i][0], road.pts[i][1]);
      if (o.d >= share) break;
      out.push({ i, h: (road.heights[i] + o.h) / 2 });
      edge = s;
    }
    if (out.length < 2) return { out: [], moved: 0 };
    const offset = out[out.length - 1].h - road.heights[out[out.length - 1].i];
    const total = stations[stations.length - 1].s;
    const blend = Math.min(Math.max(20, Math.abs(offset) / FORK_GRADE), Math.max(0, total - edge));
    for (const { i, s } of stations) {
      if (s <= edge) continue;
      if (s >= edge + blend) break;
      out.push({ i, h: road.heights[i] + offset * (1 - smoothstep(edge, edge + blend, s)) });
    }
    return { out, moved: Math.max(...out.map((p) => Math.abs(p.h - road.heights[p.i]))) };
  };
  let pairs = 0;
  let moved = 0;
  let at = '';
  for (const group of byKey.values()) {
    for (let p = 0; p < group.length; p++) {
      for (let q = p + 1; q < group.length; q++) {
        const a = group[p];
        const b = group[q];
        if (a.road === b.road) continue;
        const [ax, az] = heading(a.road, a.e);
        const [bx, bz] = heading(b.road, b.e);
        if (ax * bx + az * bz < FORK_ANGLE) continue;
        // Both plans read the heights as they stand, then both are laid.
        const pa = plan(a.road, a.e, b.road);
        const pb = plan(b.road, b.e, a.road);
        if (!pa.out.length && !pb.out.length) continue;
        for (const { i, h } of pa.out) a.road.heights[i] = h;
        for (const { i, h } of pb.out) b.road.heights[i] = h;
        pairs++;
        const worst = Math.max(pa.moved, pb.moved);
        if (worst > moved) {
          moved = worst;
          const [x, z] = a.road.pts[a.e === 0 ? 0 : a.road.pts.length - 1];
          at = `${Math.round(x)},${Math.round(z)} (${a.road.label || a.road.way.id} / ${b.road.label || b.road.way.id})`;
        }
      }
    }
  }
  return { pairs, moved, at };
}

/**
 * Joint healing: OSM share nodes between ways, so the solved decks must share one height there.
 * A height step at a node is a curb the car can trip over (or fall off); blend both runs toward
 * one height over 25 m and report how many joints needed it.
 */
function harmonizeJoints(roads: RegRoad[]): number {
  const groups = new Map<string, { road: RegRoad; e: 0 | 1 }[]>();
  for (const road of roads) {
    if (road.heights.length !== road.pts.length) continue;
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : road.pts.length - 1;
      const k = endKey(road.pts[i][0], road.pts[i][1]);
      const list = groups.get(k);
      if (list) list.push({ road, e });
      else groups.set(k, [{ road, e }]);
    }
  }
  let fixed = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const heights = group.map(({ road, e }) => road.heights[e === 0 ? 0 : road.heights.length - 1]);
    const lo = Math.min(...heights);
    const hi = Math.max(...heights);
    if (hi - lo <= 0.3) continue;
    fixed++;
    const target = heights.reduce((a, b) => a + b, 0) / heights.length;
    for (const { road, e } of group) {
      const i = e === 0 ? 0 : road.pts.length - 1;
      const delta = target - road.heights[i];
      if (Math.abs(delta) < 0.01) continue;
      const along = cumulative(e === 0 ? road.pts : road.pts.slice().reverse());
      const total = along[along.length - 1] || 1;
      for (let j = 0; j < road.pts.length; j++) {
        const d = along[e === 0 ? j : road.pts.length - 1 - j];
        road.heights[j] += delta * (1 - smoothstep(0, Math.min(25, total), d));
      }
    }
  }
  return fixed;
}

/** How many shared road nodes still have a height step above 0.3 m. */
function countJointSteps(roads: RegRoad[]): number {
  const groups = new Map<string, number[]>();
  for (const road of roads) {
    if (road.heights.length !== road.pts.length) continue;
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : road.pts.length - 1;
      const k = endKey(road.pts[i][0], road.pts[i][1]);
      const list = groups.get(k);
      const h = road.heights[i];
      if (list) list.push(h);
      else groups.set(k, [h]);
    }
  }
  let steps = 0;
  for (const heights of groups.values()) if (heights.length > 1 && Math.max(...heights) - Math.min(...heights) > 0.3) steps++;
  return steps;
}

/** Remove any barricade whose board lies across another road's live lane. */
function removeCrossLaneBarricades(roads: RegRoad[]): number {
  let removed = 0;
  for (const road of roads) {
    for (const e of [0, 1] as const) {
      if (!road.barricade[e]) continue;
      const i = e === 0 ? 0 : road.pts.length - 1;
      const j = e === 0 ? Math.min(1, road.pts.length - 1) : Math.max(0, road.pts.length - 2);
      const [x, z] = road.pts[i];
      const [ox, oz] = road.pts[j];
      const len = Math.hypot(x - ox, z - oz) || 1;
      const nx = -(z - oz) / len;
      const nz = (x - ox) / len;
      const half = road.width / 2 + 0.3;
      let crosses = false;
      for (const other of roads) {
        if (other === road) continue;
        for (const o of [-half, 0, half]) {
          const px = x + nx * o;
          const pz = z + nz * o;
          for (let q = 1; q < other.pts.length && !crosses; q++) {
            const [ax, az] = other.pts[q - 1];
            const [bx, bz] = other.pts[q];
            const vx = bx - ax;
            const vz = bz - az;
            const len2 = vx * vx + vz * vz || 1;
            const t = clamp(((px - ax) * vx + (pz - az) * vz) / len2, 0, 1);
            if (Math.hypot(px - (ax + vx * t), pz - (az + vz * t)) < other.width / 2) crosses = true;
          }
        }
        if (crosses) break;
      }
      if (crosses) {
        road.barricade[e] = false;
        removed++;
      }
    }
  }
  return removed;
}

/**
 * A parapet where a street bridge deck's edge hangs over another, lower deck: never a 9 m drop
 * between lanes. Freeways and ramps are skipped: their continuous jersey barrier already guards
 * the edge, and the extra per-station rails this function used to draw were the row of separate
 * concrete fins the driver saw between the carriageways.
 */
function protectLowerNeighbourEdges(roads: RegRoad[], index: RoadIndex, walls: Soup): number {
  const ends: { x: number; z: number; road: number }[] = [];
  roads.forEach((road, i) => {
    for (const [x, z] of [road.pts[0], road.pts[road.pts.length - 1]]) ends.push({ x, z, road: i });
  });
  let protectedStations = 0;
  roads.forEach((road, roadIndex) => {
    if (!road.bridge || road.floating || road.tunnel || !road.heights.length) return;
    if (road.kind !== 'street') return;
    walls.kind = 'rail';
    walls.road = roadIndex;
    const offset = road.width / 2 + 0.05;
    for (const side of [1, -1] as const) {
      let run: WallStation[] = [];
      const flush = () => {
        if (run.length > 1) {
          sweepWall(walls, run, offset);
          protectedStations += run.length;
        }
        run = [];
      };
      for (let i = 1; i < road.pts.length; i++) {
        const [x, z] = road.pts[i];
        const h = road.heights[i];
        const [nx, nz] = stationNormal(road, i);
        const px = x + nx * offset * side;
        const pz = z + nz * offset * side;
        const neighbours = index.near(px, pz, roadIndex, road.width / 2 + 14);
        // A parapet is for a structural drop, not for two decks 0.3 m apart side by side.
        const lower = neighbours.some((o) => o.h < h - 2.5 && o.distance < road.width / 2 + o.half + 2.5);
        // Never put the parapet where another road's shoulder is right beside it: at a split
        // that is a wall across traffic, and a parapet squeezed against a parallel street reads
        // as a fence between decks rather than a drop guard.
        const blocked = neighbours.some((o) => o.distance < o.half + 0.8 && Math.abs(o.h - h) < 3);
        // A lower carriageway alongside: a merge mouth at a shared end is not a drop.
        const shared = ends.some((e) => e.road !== roadIndex && Math.hypot(px - e.x, pz - e.z) < 10);
        if (lower && !blocked && !shared) run.push({ x, z, h, nx: nx * side, nz: nz * side });
        else flush();
      }
      flush();
    }
  });
  return protectedStations;
}

/** How far (m) a lid's freeway profile reaches back into the open road before a portal. */
const LID_REACH = 45;

/** Stations `from`..`to` of an open road a lid profile lowered: the ground under them is cut. */
interface Lowered {
  road: RegRoad;
  from: number;
  to: number;
}

/**
 * Shallow (layer > -2) tunnels are a freeway under a lid (SR 520 through Medina, I-90 on Mercer
 * Island). 3DEP strips the lid, so the streets over it sit on the trench floor a metre or two
 * above the freeway, and the taxi drove into them. The freeway ducks under every road that
 * crosses it with a deck's clearance, in one profile through the lid's ways end to end and up to
 * LID_REACH back into the open road before each portal (to its first junction), leaving the
 * approach on a vertical curve: a straight dip from the pinned portal stood 15-20% crests at the
 * Medina lid entrances, and the taxi flew 0.2-0.45 s off each. Returns the open-road stations
 * it lowered.
 */
function solveLids(lids: RegRoad[], roads: RegRoad[], ends: Map<RegRoad, [number, number]>, index: RoadIndex): Lowered[] {
  const atKey = new Map<string, { road: RegRoad; e: 0 | 1 }[]>();
  for (const road of roads) {
    for (const e of [0, 1] as const) {
      const k = endKey(...road.pts[e === 0 ? 0 : road.pts.length - 1]);
      const list = atKey.get(k);
      if (list) list.push({ road, e });
      else atKey.set(k, [{ road, e }]);
    }
  }
  const isLid = new Set(lids);
  const solved = (road: RegRoad) => road.heights.length === road.pts.length;
  const done = new Set<RegRoad>();
  const lowered: Lowered[] = [];
  const lastOf = (road: RegRoad, e: 0 | 1) => (e === 0 ? 0 : road.pts.length - 1);
  /** The lid way continuing `road` past its end `e`, when that joint joins nothing else. */
  const nextLid = (road: RegRoad, e: 0 | 1, skip: Set<RegRoad>) => {
    const list = atKey.get(endKey(...road.pts[lastOf(road, e)])) ?? [];
    const other = list.length === 2 ? list.find((x) => x.road !== road) : undefined;
    return other && isLid.has(other.road) && !skip.has(other.road) ? other : undefined;
  };
  /** Rise per metre toward station `at` of a solved road, over up to 12 m walked from it by `step`. */
  const gradeInto = (road: RegRoad, at: number, step: 1 | -1): number | undefined => {
    let j = at;
    let run = 0;
    while (run < 12 && j + step >= 0 && j + step < road.pts.length) {
      run += dist2(...road.pts[j], ...road.pts[j + step]);
      j += step;
    }
    return run > 1 ? (road.heights[at] - road.heights[j]) / run : undefined;
  };
  /** The grade traffic arrives at station `at` of `road` with, from beyond it (`step` points away from the lid). */
  const approach = (road: RegRoad, at: number, step: 1 | -1, skip: Set<RegRoad>): number => {
    const own = !skip.has(road) && solved(road) ? gradeInto(road, at, step) : undefined;
    if (own !== undefined) return own;
    for (const o of atKey.get(endKey(...road.pts[at])) ?? []) {
      if (o.road === road || skip.has(o.road) || !solved(o.road)) continue;
      const g = gradeInto(o.road, lastOf(o.road, o.e), o.e === 0 ? 1 : -1);
      if (g !== undefined) return g;
    }
    return 0;
  };
  /**
   * The open road beyond a chain end, walked outward to LID_REACH or its first junction: its
   * station indices from the portal out (the last is the new pin), or undefined where the portal
   * is itself a junction or the road beyond is a deck.
   */
  const reachOut = (road: RegRoad, e: 0 | 1) => {
    const list = atKey.get(endKey(...road.pts[lastOf(road, e)])) ?? [];
    const o = list.length === 2 ? list.find((x) => x.road !== road) : undefined;
    if (!o || o.road.bridge || o.road.tunnel || !solved(o.road) || lowered.some((l) => l.road === o.road)) return undefined;
    const step: 1 | -1 = o.e === 0 ? 1 : -1;
    const idx = [lastOf(o.road, o.e)];
    let run = 0;
    for (let i = idx[0]; run < LID_REACH && i + step >= 0 && i + step < o.road.pts.length; ) {
      run += dist2(...o.road.pts[i], ...o.road.pts[i + step]);
      i += step;
      idx.push(i);
      if ((atKey.get(endKey(...o.road.pts[i])) ?? []).some((x) => x.road !== o.road)) break;
    }
    return idx.length > 1 ? { road: o.road, idx, step } : undefined;
  };
  /** Height `d` m in from a pin at `h` entered at grade `g`: a vertical curve, then DECK_GRADE down. */
  const endCurve = (h: number, g: number, d: number) => {
    const bend = (g + DECK_GRADE) * VERTICAL_RADIUS;
    if (d <= bend) return h + g * d - (d * d) / (2 * VERTICAL_RADIUS);
    return h + g * bend - (bend * bend) / (2 * VERTICAL_RADIUS) - DECK_GRADE * (d - bend);
  };

  for (const seed of lids) {
    if (done.has(seed)) continue;
    // Walk back to the chain's first way, then lay the ways head to tail.
    let head = seed;
    let out: 0 | 1 = 0;
    const walked = new Set([seed]);
    for (let n = nextLid(head, out, walked); n; n = nextLid(head, out, walked)) {
      walked.add(n.road);
      head = n.road;
      out = n.e === 0 ? 1 : 0;
    }
    const runs: { road: RegRoad; entry: 0 | 1 }[] = [];
    for (let step: { road: RegRoad; e: 0 | 1 } | undefined = { road: head, e: out }; step; ) {
      runs.push({ road: step.road, entry: step.e });
      done.add(step.road);
      step = nextLid(step.road, step.e === 0 ? 1 : 0, done);
    }
    const chainRoads = new Set(runs.map((r) => r.road));
    // Stations: the open road reached into before the first portal, the lid ways, the open road after.
    const first = runs[0];
    const last = runs[runs.length - 1];
    const exitOf = (r: { road: RegRoad; entry: 0 | 1 }): 0 | 1 => (r.entry === 0 ? 1 : 0);
    const before = reachOut(first.road, first.entry);
    if (before) lowered.push({ road: before.road, from: Math.min(...before.idx), to: Math.max(...before.idx) });
    const after = reachOut(last.road, exitOf(last));
    if (after) lowered.push({ road: after.road, from: Math.min(...after.idx), to: Math.max(...after.idx) });
    const pts: [number, number][] = [];
    const at: { road: RegRoad; i: number }[][] = [];
    const original: number[] = [];
    if (before) {
      for (let q = before.idx.length - 1; q >= 1; q--) {
        pts.push(before.road.pts[before.idx[q]]);
        at.push([{ road: before.road, i: before.idx[q] }]);
        original.push(before.road.heights[before.idx[q]]);
      }
    }
    for (const { road, entry } of runs) {
      road.heights = road.pts.map(() => 0);
      for (let q = 0; q < road.pts.length; q++) {
        const i = entry === 0 ? q : road.pts.length - 1 - q;
        if (q === 0 && road !== first.road) {
          at[at.length - 1].push({ road, i });
          continue;
        }
        pts.push(road.pts[i]);
        at.push([{ road, i }]);
        original.push(NaN);
      }
    }
    // The portals: the open road's end there takes the lid's height.
    if (before) at[before.idx.length - 1].push({ road: before.road, i: before.idx[0] });
    if (after) {
      at[at.length - 1].push({ road: after.road, i: after.idx[0] });
      for (let q = 1; q < after.idx.length; q++) {
        pts.push(after.road.pts[after.idx[q]]);
        at.push([{ road: after.road, i: after.idx[q] }]);
        original.push(after.road.heights[after.idx[q]]);
      }
    }
    const hA = before ? before.road.heights[before.idx[before.idx.length - 1]] : ends.get(first.road)![first.entry];
    const hB = after ? after.road.heights[after.idx[after.idx.length - 1]] : ends.get(last.road)![exitOf(last)];
    const gIn = before
      ? approach(before.road, before.idx[before.idx.length - 1], before.step, chainRoads)
      : approach(first.road, lastOf(first.road, first.entry), first.entry === 0 ? -1 : 1, chainRoads);
    const gOut = after
      ? approach(after.road, after.idx[after.idx.length - 1], after.step, chainRoads)
      : approach(last.road, lastOf(last.road, exitOf(last)), exitOf(last) === 0 ? -1 : 1, chainRoads);

    const s = cumulative(pts);
    const n = s.length;
    const total = s[n - 1] || 1;
    const dirs = dirsOf(pts);
    const lower = new Float64Array(n).fill(-Infinity);
    const upper = new Float64Array(n).fill(Infinity);
    for (let i = 1; i < n - 1; i++) {
      // The open road only ever goes down into the cut; the lid clears every road over it.
      if (!Number.isNaN(original[i])) upper[i] = original[i];
      const base = hA + (hB - hA) * (s[i] / total);
      for (const other of index.underpasses(pts[i][0], pts[i][1], -1, dirs[i], at[i][0].road.width / 2)) {
        if (other.h > base - 0.7) upper[i] = Math.min(upper[i], other.h - CLEARANCE);
      }
    }
    // No point is lower than the curve off each pin allows (entered at the approach grade), nor
    // steeper than DECK_GRADE from either pin. A curve gives way to whatever it cannot reach at
    // DECK_GRADE (a clearance, or the other pin), and DECK_GRADE beats clearance (a ramp crossing
    // 14 m in from the Evergreen Point portal asked for a cliff in the freeway).
    const gA = clamp(gIn, -DECK_GRADE, DECK_GRADE);
    const gB = clamp(gOut, -DECK_GRADE, DECK_GRADE);
    const cap = Float64Array.from(upper);
    cap[0] = hA;
    cap[n - 1] = hB;
    for (let i = 1; i < n; i++) cap[i] = Math.min(cap[i], cap[i - 1] + DECK_GRADE * (s[i] - s[i - 1]));
    for (let i = n - 2; i >= 0; i--) cap[i] = Math.min(cap[i], cap[i + 1] + DECK_GRADE * (s[i + 1] - s[i]));
    for (let i = 1; i < n - 1; i++) {
      const steepest = Math.max(hA - DECK_GRADE * s[i], hB - DECK_GRADE * (total - s[i]));
      const curve = Math.max(endCurve(hA, gA, s[i]), endCurve(hB, gB, total - s[i]));
      lower[i] = Math.max(steepest, Math.min(curve, cap[i]));
      upper[i] = Math.max(upper[i], lower[i]);
    }
    const h = relaxProfile(s, hA, hB, lower, upper);
    h.forEach((y, q) => {
      for (const { road, i } of at[q]) road.heights[i] = y;
    });
    for (const road of chainRoads) index.add(road, roads.indexOf(road));
  }
  return lowered;
}

/**
 * The floating spans' heights, fixed: SR 520's west approach is the core's deck at AREA's edge;
 * the region pins its floating span to that endpoint. The 2016 deck rides 20 ft above the lake
 * (WSDOT), so if the core deck is not already at that level, ease down to it over
 * SR520_WEST_BLEND metres: the seam never steps, and the whole floating run still reads as one
 * level from the shore.
 */
function floatingHeights(floating: RegRoad[]): Map<RegRoad, number[]> {
  let sr520West: { x: number; h: number } | null = null;
  for (const road of floating) {
    if (!isSr520Bridge(road)) continue;
    for (const e of [0, 1] as const) {
      if (!road.joinCore[e] || road.pin[e] === undefined) continue;
      const x = (e === 0 ? road.pts[0] : road.pts[road.pts.length - 1])[0];
      // A core deck pinned below the lake is the core's cliff, not a height to continue: start
      // at the real floating freeboard and let the audit show the core seam step until it is
      // fixed on the core side.
      const h = road.pin[e]! < LAKE_LEVEL ? LAKE_LEVEL + SR520_FREEBOARD : road.pin[e]!;
      if (!sr520West || x < sr520West.x) sr520West = { x, h };
    }
  }
  const heightAt = (road: RegRoad, x: number): number => {
    if (!isSr520Bridge(road)) return LAKE_LEVEL + FLOAT_FREEBOARD;
    if (!sr520West) return LAKE_LEVEL + SR520_FREEBOARD;
    return THREE.MathUtils.lerp(sr520West.h, LAKE_LEVEL + SR520_FREEBOARD, smoothstep(0, SR520_WEST_BLEND, x - sr520West.x));
  };
  return new Map(floating.map((road) => [road, road.pts.map(([x]) => heightAt(road, x))]));
}

/** Solve every bridge and tunnel: end heights, chain profiles, clearance and layer stacking. */
function solveDecks(grid: RegionGrid, roads: RegRoad[]): number {
  const ground = roads.filter((r) => !r.bridge && !r.tunnel);
  const floating = roads.filter((r) => r.floating);
  const floatingKeys = new Map<string, number>();
  const floated = floatingHeights(floating);
  for (const road of floating) {
    road.heights = floated.get(road)!;
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : road.pts.length - 1;
      floatingKeys.set(endKey(road.pts[i][0], road.pts[i][1]), road.heights[i]);
    }
  }
  for (const road of ground) {
    if (!road.heights.length) continue;
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : road.pts.length - 1;
      const fh = floatingKeys.get(endKey(road.pts[i][0], road.pts[i][1]));
      if (fh !== undefined) road.pin[e] = fh;
    }
  }
  blendPins(ground);
  const fixed = new Map<string, number>();
  const pin = (x: number, z: number, h: number) => fixed.set(endKey(x, z), h);
  for (const road of ground) {
    if (!road.heights.length) continue;
    pin(road.pts[0][0], road.pts[0][1], road.heights[0]);
    pin(road.pts[road.pts.length - 1][0], road.pts[road.pts.length - 1][1], road.heights[road.heights.length - 1]);
  }
  // Core pin heights and the floating deck end keys.
  for (const road of roads) {
    for (const e of [0, 1] as const) {
      if (road.pin[e] !== undefined) {
        const i = e === 0 ? 0 : road.pts.length - 1;
        pin(road.pts[i][0], road.pts[i][1], road.pin[e]!);
      }
    }
  }
  for (const [k, h] of floatingKeys) fixed.set(k, h);
  // Ground roads are the first clearance surface a deck has to clear.
  const allIndex = new RoadIndex();
  ground.forEach((road, i) => allIndex.add(road, i));
  // Every deck/tunnel end gets a starting height: the pinned core/ground height, else the
  // ground under it. solveEnds then equalizes shared unpinned ends up the ladder of OSM ways.
  // A joint only tunnel runs share is inside the hill: the ground there is the ridge above the
  // bore, which stood I-90's Mount Baker joints 9-12 m over its portals (a 27% climb 35 m in
  // from the west portal, and the taxi left the road at its crest). Those joints are free. So is
  // a joint only bridge runs share, a branch in mid-air: the ground under the I-90 approaches'
  // merge is the lakeshore, which held it 24 m below the portal 188 m away.
  const decks = roads.filter((r) => (r.bridge || r.tunnel) && !r.floating);
  const atKey = new Map<string, RegRoad[]>();
  for (const road of decks) {
    for (const [x, z] of [road.pts[0], road.pts[road.pts.length - 1]]) {
      const k = endKey(x, z);
      const list = atKey.get(k);
      if (list) list.push(road);
      else atKey.set(k, [road]);
    }
  }
  const inAir = (k: string) => {
    const runs = atKey.get(k) ?? [];
    return runs.length >= 2 && (runs.every((r) => r.tunnel) || runs.every((r) => !r.tunnel));
  };
  const airJoints = [...atKey.keys()].filter((k) => !fixed.has(k) && inAir(k) && !atKey.get(k)!.every((r) => r.tunnel));
  console.log(`region deck joints in mid-air (free): ${airJoints.length}${airJoints.length ? ` @ ${airJoints.map((k) => k.split(',').map((v) => Math.round(Number(v))).join(',')).join('; ')}` : ''}`);
  const ends = solveEnds(decks, (x, z) => sampleRegion(grid, x, z), (k) => fixed.get(k) ?? (inAir(k) ? undefined : groundAtKey(k)));
  function groundAtKey(k: string): number {
    const [xs, zs] = k.split(',');
    return sampleRegion(grid, Number(xs), Number(zs));
  }
  const tunnels = decks.filter((r) => r.tunnel);
  const bridges = decks.filter((r) => !r.tunnel);
  // Tunnels first: their portal heights come from the ground roads they join, and no deck
  // clearance applies inside a bore. Shallow ones are lids (solveLids); solveDecks then opens
  // their trench.
  for (const road of tunnels) {
    if (road.layer > -2) continue;
    const [h0, h1] = ends.get(road)!;
    const s = cumulative(road.pts);
    road.heights = [...relaxProfile(s, h0, h1, new Float64Array(s.length).fill(-Infinity), new Float64Array(s.length).fill(Infinity))];
    allIndex.add(road, roads.indexOf(road));
  }
  const lowered = solveLids(tunnels.filter((r) => r.layer > -2), roads, ends, allIndex);
  // Chains span layer changes: OSM tags the express lanes layer 1 and 2 on the same deck, and
  // grouping by layer broke that deck into three pieces with a 6 m dip between them. Process
  // chains highest first so a lower deck can duck under the one above it.
  const chains = deckChains(bridges, ends).sort((a, b) => b.layer - a.layer);
  {
    for (const chain of chains) {
      const currentLayer = chain.layer;
      const s = cumulative(chain.pts);
      const n = s.length;
      const lower = new Float64Array(n).fill(-Infinity);
      const upper = new Float64Array(n).fill(Infinity);
      const dirs = dirsOf(chain.pts);
      const total = s[n - 1] || 1;
      for (let i = 1; i < n - 1; i++) {
        const [x, z] = chain.pts[i];
        const base = chain.h0 + (chain.h1 - chain.h0) * (s[i] / total);
        const cap = Math.min(chain.h0 + DECK_GRADE * s[i], chain.h1 + DECK_GRADE * (total - s[i]));
        for (const other of allIndex.underpasses(x, z, -1, dirs[i], 0.5)) {
          if (other.h < base - 0.7) {
            lower[i] = Math.max(lower[i], Math.min(other.h + CLEARANCE, cap));
          } else if (other.layer > currentLayer && other.h > base + 1.5) {
            // A higher deck whose plan overlaps this one: stay below it by a full structure.
            upper[i] = Math.min(upper[i], other.h - LAYER_CLEARANCE);
          }
        }
        const owner = chain.runs[chain.stationRoad[i]].road;
        const ship = owner.name.includes('Ship Canal Bridge');
        let floor = ship && currentLayer >= 3 ? SHIP_CANAL_CLEARANCE : 2.4;
        // SR 520's east high-rise carries the east navigation channel's 70 ft (21.3 m)
        // clearance from the channel to the Medina landing: WSDOT FEIS, Navigable Waterways
        // Discipline Report Addendum (May 2011), east channel maximum overhead clearance.
        if (isSr520Bridge(owner) && x >= SR520_CHANNEL_X) floor = Math.max(floor, SR520_EAST_CLEARANCE + SR520_EAST_STRUCTURE);
        if (grid.water[cellIndex(x, z)]) lower[i] = Math.max(lower[i], LAKE_LEVEL + floor);
        if (lower[i] > upper[i]) upper[i] = Infinity;
      }
      const h = relaxProfile(s, chain.h0, chain.h1, lower, upper);
      chain.runs.forEach((step, runIndex) => {
        const road = step.road;
        road.heights = road.heights.length === road.pts.length ? road.heights : road.pts.map(() => 0);
        for (let i = 0; i < n; i++) {
          if (chain.stationRoad[i] !== runIndex) continue;
          road.heights[chain.stationIndex[i]] = h[i];
        }
        for (const joint of chain.joints) if (joint.run === runIndex) road.heights[joint.index] = h[joint.station];
        allIndex.add(road, roads.indexOf(road));
      });
    }
  }
  // A run a branch or loop left out of the chain solve would otherwise be a deck at sea level.
  for (const road of bridges) {
    if (road.heights.length === road.pts.length && road.heights.every((h) => Number.isFinite(h)) && !road.heights.every((h) => h === 0)) continue;
    const [h0, h1] = ends.get(road) ?? [sampleRegion(grid, road.pts[0][0], road.pts[0][1]), sampleRegion(grid, road.pts[road.pts.length - 1][0], road.pts[road.pts.length - 1][1])];
    const s = cumulative(road.pts);
    const lower = new Float64Array(s.length).fill(-Infinity);
    for (let i = 0; i < road.pts.length; i++) if (grid.water[cellIndex(road.pts[i][0], road.pts[i][1])]) lower[i] = LAKE_LEVEL + 2.4;
    road.heights = [...relaxProfile(s, h0, h1, lower, new Float64Array(s.length).fill(Infinity))];
    allIndex.add(road, roads.indexOf(road));
  }
  // The Ship Canal express lanes run one deck below the mainline. OSM draws the two carriageways
  // side by side, so a plan-overlap clearance test cannot see the stack; relate them by layer.
  const shipMain = bridges.filter((r) => r.name.includes('Ship Canal Bridge') && r.layer >= 3);
  // The two ends of the express deck as a whole, so interior OSM way joints stay stacked
  // instead of each little run climbing back toward the mainline.
  const expressRuns = bridges.filter((r) => r.name.includes('Ship Canal Bridge') && r.layer < 3);
  let expressEndA: [number, number] | null = null;
  let expressEndB: [number, number] | null = null;
  for (const road of expressRuns) {
    for (const [x, z] of [road.pts[0], road.pts[road.pts.length - 1]]) {
      if (!expressEndA || z > expressEndA[1]) expressEndA = [x, z];
      if (!expressEndB || z < expressEndB[1]) expressEndB = [x, z];
    }
  }
  for (const road of bridges) {
    if (!road.name.includes('Ship Canal Bridge') || road.layer >= 3 || !shipMain.length) continue;
    const s = cumulative(road.pts);
    const upper = new Float64Array(s.length).fill(Infinity);
    for (let i = 0; i < road.pts.length; i++) {
      let nearest = Infinity;
      for (const main of shipMain) {
        for (let j = 0; j < main.pts.length; j += 2) {
          const d = dist2(road.pts[i][0], road.pts[i][1], main.pts[j][0], main.pts[j][1]);
          if (d < nearest) nearest = d;
          if (d < 45) upper[i] = Math.min(upper[i], main.heights[j] - SHIP_CANAL_STACK);
        }
      }
      if (nearest > 90) upper[i] = Infinity;
    }
    if (upper.some((u) => Number.isFinite(u))) {
      const loose = new Float64Array(s.length).fill(-Infinity);
      road.heights = [...relaxProfile(s, road.heights[0], road.heights[road.heights.length - 1], loose, upper)];
    }
    // A hard stack clamp: at the abutments the lower deck may come up to two meters below the
    // mainline so it can merge, but by 70 m in it is a full structure below and stays there.
    const clamped = road.heights.slice();
    for (let i = 0; i < road.pts.length; i++) {
      let mainNear = NaN;
      let nearest = Infinity;
      for (const main of shipMain) {
        for (let j = 0; j < main.pts.length; j += 2) {
          const d = dist2(road.pts[i][0], road.pts[i][1], main.pts[j][0], main.pts[j][1]);
          if (d < nearest) {
            nearest = d;
            mainNear = main.heights[j];
          }
        }
      }
      if (nearest > 60 || !Number.isFinite(mainNear)) continue;
      const endD = Math.min(
        expressEndA ? dist2(road.pts[i][0], road.pts[i][1], expressEndA[0], expressEndA[1]) : Infinity,
        expressEndB ? dist2(road.pts[i][0], road.pts[i][1], expressEndB[0], expressEndB[1]) : Infinity,
      );
      const merge = smoothstep(0, 70, endD);
      const target = mainNear - (2 + (SHIP_CANAL_STACK - 2) * merge);
      if (target > LAKE_LEVEL + 2) clamped[i] = Math.min(clamped[i], target);
    }
    road.heights = clamped;
  }
  const forks = alignForks(decks);
  console.log(`region forks: ${forks.pairs} deck forks share their asphalt until the ribbons part, largest move ${forks.moved.toFixed(2)} m${forks.at ? ` @ ${forks.at}` : ''}`);
  // Heal shared-node steps after every profile (including the express stack) has settled.
  const healed = harmonizeJoints(roads);
  // Ends of decks that meet nothing pinned: keep the solved profile's end heights as pins for
  // any later clearance query.
  for (const road of decks) {
    if (!road.heights.length) road.heights = road.pts.map(() => sampleRegion(grid, road.pts[0][0], road.pts[0][1]));
  }
  cutUnderDecks(grid, [...bridges, ...tunnels.filter((r) => r.layer > -2)], lowered);
  return healed;
}

/**
 * Ground under a deck is cut away, easing back to natural ground beside it; so is the ground
 * over a shallow tunnel, whose freeway now runs in an open trench under its lid streets, and
 * under the open road a lid profile lowered into that trench.
 */
function cutUnderDecks(grid: RegionGrid, decks: RegRoad[], lowered: Lowered[]) {
  const cuts = decks
    .filter((road) => !road.floating)
    .map((road) => ({ road, from: 0, to: road.pts.length - 1, cut: DECK_CUT }))
    .concat(lowered.map((l) => ({ ...l, cut: STREET_LIFT })));
  for (const { road, from, to, cut } of cuts) {
    const half = road.width / 2;
    const reach = half + 2 + DECK_CUT_BLEND;
    for (let i = from + 1; i <= to; i++) {
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      const ha = road.heights[i - 1];
      const hb = road.heights[i];
      eachRegionCell([ax, az], [bx, bz], reach, (k, t, d) => {
        if (grid.water[k]) return;
        const deckY = THREE.MathUtils.lerp(ha, hb, t) - cut;
        if (d <= half + 2) grid.h[k] = Math.min(grid.h[k], deckY);
        else {
          const f = smoothstep(0, DECK_CUT_BLEND, d - (half + 2));
          grid.h[k] = Math.min(grid.h[k], THREE.MathUtils.lerp(deckY, grid.h[k], f));
        }
      });
    }
  }
}

/**
 * ROAD_SOLVER=1: every region road's heights from the one network solve (heights-roads.ts), the
 * core's ends and the floating spans fixed, then the ground carved to them: the ground roads'
 * cells follow their roads (solveGroundRoads) and the ground under decks and lids is cut.
 */
function solveRegionNetwork(grid: RegionGrid, roads: RegRoad[]) {
  const fixed = new Map<RegRoad, Float64Array>();
  for (const [road, h] of floatingHeights(roads.filter((r) => r.floating))) fixed.set(road, Float64Array.from(h));
  for (const road of roads) {
    for (const e of [0, 1] as const) {
      const pin = road.pin[e];
      if (pin === undefined) continue;
      const h = fixed.get(road) ?? new Float64Array(road.pts.length).fill(NaN);
      h[e === 0 ? 0 : road.pts.length - 1] = pin;
      fixed.set(road, h);
    }
  }
  const floors = new Map<RegRoad, DeckFloor>();
  for (const road of roads) {
    if (!road.bridge || road.floating) continue;
    const ship = road.name.includes('Ship Canal Bridge') && road.layer >= 3;
    const floor = Float64Array.from(road.pts, ([x, z]) => {
      if (!grid.water[cellIndex(x, z)]) return -Infinity;
      // SR 520's east high-rise carries the east navigation channel's 70 ft (21.3 m) clearance
      // from the channel to the Medina landing: WSDOT FEIS, Navigable Waterways Discipline Report
      // Addendum (May 2011), east channel maximum overhead clearance.
      const channel = isSr520Bridge(road) && x >= SR520_CHANNEL_X ? SR520_EAST_CLEARANCE + SR520_EAST_STRUCTURE : 0;
      return LAKE_LEVEL + Math.max(ship ? SHIP_CANAL_CLEARANCE : 2.4, channel);
    });
    floors.set(road, { floor, grade: DECK_GRADE });
  }
  const solve = solveRoadHeights(roads, { ground: (x, z) => sampleRegion(grid, x, z), floors, fixed, quay: 2.6 });
  console.log(
    `region road heights: one solve over ${solve.profiles} roads, ${solve.stations} stations, ${solve.joins} shared points, ${solve.hard} clearances and landings, ${solve.soft} shared levels; ` +
      `${solve.iterations} iterations, worst violation ${solve.primal.toFixed(3)} m${solve.converged ? '' : ' (not converged)'}, ${(solve.ms / 1000).toFixed(1)} s`,
  );
  for (const line of solve.violations) console.log(`region road heights: limit not held: ${line}`);
  solveGroundRoads(grid, roads, true);
  cutUnderDecks(grid, roads.filter((r) => r.bridge || (r.tunnel && r.layer > -2)), []);
}

/** Decide which run ends need a barricade, once their heights are known. */
function markBarricades(roads: RegRoad[]) {
  for (const road of roads) {
    for (const e of [0, 1] as const) {
      if (road.force[e] !== undefined) {
        road.barricade[e] = road.force[e]!;
        continue;
      }
      if (road.joinCore[e]) {
        road.barricade[e] = false;
        continue;
      }
      const i = e === 0 ? 0 : road.pts.length - 1;
      const [x, z] = road.pts[i];
      const h = road.heights[i];
      let joined = false;
      for (const other of roads) {
        if (other === road) continue;
        const j0 = other.pts.length - 1;
        for (const j of [0, j0]) {
          if (dist2(x, z, other.pts[j][0], other.pts[j][1]) > JUNCTION_MERGE) continue;
          if (Math.abs(h - other.heights[j]) > JUNCTION_HEIGHT) continue;
          joined = true;
          break;
        }
        if (!joined) {
          // A ramp can end in the middle of a way (a gore node OSM did not split on).
          for (let j = 1; j < other.pts.length && !joined; j++) {
            const [ax, az] = other.pts[j - 1];
            const [bx, bz] = other.pts[j];
            const vx = bx - ax;
            const vz = bz - az;
            const len2 = vx * vx + vz * vz || 1;
            const t = clamp(((x - ax) * vx + (z - az) * vz) / len2, 0, 1);
            if (Math.hypot(x - (ax + vx * t), z - (az + vz * t)) > 6) continue;
            const oh = THREE.MathUtils.lerp(other.heights[j - 1], other.heights[j], t);
            if (Math.abs(h - oh) <= JUNCTION_HEIGHT) joined = true;
          }
        }
        if (joined) break;
      }
      // A run end that lands on another roadway is a merge, not a service-area edge; a board
      // there would lie partly across live lanes. Suppress the barricade even if heights differ.
      if (!joined) {
        for (const other of roads) {
          if (other === road) continue;
          for (let j = 1; j < other.pts.length && !joined; j++) {
            const [ax, az] = other.pts[j - 1];
            const [bx, bz] = other.pts[j];
            const vx = bx - ax;
            const vz = bz - az;
            const len2 = vx * vx + vz * vz || 1;
            const t = clamp(((x - ax) * vx + (z - az) * vz) / len2, 0, 1);
            if (Math.hypot(x - (ax + vx * t), z - (az + vz * t)) < other.width / 2 + 3.5) joined = true;
          }
          if (joined) break;
        }
      }
      road.barricade[e] = !joined;
    }
  }
}

// ---------- core joins ----------
/** Snap region runs into the core to the exact core road endpoint and height they continue as. */
function joinCore(roads: RegRoad[], core: Road[]): number {
  interface End { x: number; z: number; h: number; dx: number; dz: number }
  const endsByWay = new Map<number, End[]>();
  const coreEnds: End[] = [];
  for (const road of core) {
    if (!road.heights.length || road.pts.length < 2) continue;
    for (const end of [0, road.pts.length - 1] as const) {
      const [x, z] = road.pts[end];
      const [ax, az] = road.pts[end === 0 ? 1 : end - 1];
      const len = dist2(x, z, ax, az) || 1;
      const entry = { x, z, h: road.heights[end], dx: (x - ax) / len, dz: (z - az) / len };
      coreEnds.push(entry);
      const list = endsByWay.get(road.way.id);
      if (list) list.push(entry);
      else endsByWay.set(road.way.id, [entry]);
    }
  }
  let joined = 0;
  // Region run ends shared by another region run: a joint of the region's own network.
  const endUses = new Map<string, number>();
  for (const road of roads) {
    for (const [x, z] of [road.pts[0], road.pts[road.pts.length - 1]]) endUses.set(endKey(x, z), (endUses.get(endKey(x, z)) ?? 0) + 1);
  }
  for (const road of roads) {
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : road.pts.length - 1;
      const j = e === 0 ? Math.min(1, road.pts.length - 1) : Math.max(0, road.pts.length - 2);
      const [x, z] = road.pts[i];
      // The core clips its roads a few meters inside its terrain grid, so a region run can stop
      // short of AREA entirely. Look for its core continuation in a band around the boundary,
      // or at I-90's cut west of the Mount Baker portals; the region's own joints inside
      // REGION_I90 are not core joins.
      if (!atCoreSeam(x, z, 45)) continue;
      const rd = dist2(x, z, road.pts[j][0], road.pts[j][1]) || 1;
      const rdx = (x - road.pts[j][0]) / rd;
      const rdz = (z - road.pts[j][1]) / rd;
      // Same OSM way first: OSM splits at every interchange, but a way that does cross the
      // boundary is the exact continuation. A run kept to CORE_JOIN_DEPTH inside AREA can start on
      // the core piece's own first point (the I-5 ramp to S Lander St), and snapping to that end
      // spliced the run to a straight chord. The join is the end that faces the run and lies ahead
      // of it or on it; failing that, the nearest.
      const sameWay = (ok: (c: End) => boolean) => {
        let found: End | null = null;
        let bestD = 45;
        for (const c of endsByWay.get(road.way.id) ?? []) {
          const d = dist2(x, z, c.x, c.z);
          if (d < bestD && ok(c)) {
            bestD = d;
            found = c;
          }
        }
        return found;
      };
      let best = sameWay((c) => rdx * c.dx + rdz * c.dz <= -0.2
        && ((c.x - x) * rdx + (c.z - z) * rdz >= -0.5 || road.pts.some(([px, pz]) => dist2(px, pz, c.x, c.z) < 2.5)))
        ?? sameWay(() => true);
      if (!best) {
        // Otherwise join geometrically: the nearest core end that points the other way, so the
        // region road carries on from the core's clipped endpoint instead of beginning 40 m
        // short of it with a barricade in sight of downtown.
        let bestScore = Infinity;
        for (const c of coreEnds) {
          const d = dist2(x, z, c.x, c.z);
          if (d > 80) continue;
          if (rdx * c.dx + rdz * c.dz > -0.2) continue;
          if ((c.x - x) * rdx + (c.z - z) * rdz < -0.3 * d) continue;
          const score = d + (1 + (rdx * c.dx + rdz * c.dz)) * 20;
          if (score < bestScore) {
            bestScore = score;
            best = c;
          }
        }
      }
      if (best) {
        road.pts[i] = [best.x, best.z];
        // The clipped run can stop a few metres short of the core endpoint. Snapping its end to
        // the core can leave the next region point behind the new end, so the first surface quad
        // folds back over itself (a hairline crevice exactly at the seam). Drop those points:
        // every remaining point must lie ahead of the core endpoint along its outward direction.
        while (road.pts.length > 2) {
          const k = e === 0 ? 1 : road.pts.length - 2;
          const [px, pz] = road.pts[k];
          const ahead = (px - best.x) * best.dx + (pz - best.z) * best.dz;
          if (ahead >= 0.5) break;
          road.pts.splice(k, 1);
        }
        road.pin[e] = best.h;
        road.joinCore[e] = true;
        joined++;
      } else if ((endUses.get(endKey(x, z)) ?? 0) < 2) {
        // No core road here: close this end with a barricade instead of running into AREA.
        road.joinCore[e] = false;
        road.force[e] = true;
      }
      // Otherwise the end is a joint between region runs just outside AREA (S McClellan St
      // runs 18 m south of the city's S Lander St edge): the street carries on, no barricade.
    }
  }
  return joined;
}

// ---------- geometry ----------
interface RegionLayer {
  name: string;
  soup: Soup;
  range: number;
  receiveShadow: boolean;
  /** true: every tile collides; false: none; function: per tile bounds. */
  collide: boolean | ((minX: number, minZ: number, maxX: number, maxZ: number) => boolean);
}

interface RegionSign {
  x: number;
  y: number;
  z: number;
  yaw: number;
  lines: string[];
  kind: 'overhead' | 'closed';
}

interface RegionLamp { x: number; y: number; z: number; r: number }

const MARK_LIFT = 0.03;

/** Paint a strip between lateral offsets on a road, with an optional dash pattern. */
function paintStrip(soup: Soup, road: RegRoad, o0: number, o1: number, color: THREE.Color, dash?: { on: number; period: number }) {
  const st = road.pts.map(([x, z], i) => {
    const [ax, az] = road.pts[Math.max(0, i - 1)];
    const [bx, bz] = road.pts[Math.min(road.pts.length - 1, i + 1)];
    const len = Math.hypot(bx - ax, bz - az) || 1;
    return { x, z, nx: -(bz - az) / len, nz: (bx - ax) / len, h: road.heights[i] };
  });
  let along = 0;
  for (let i = 1; i < st.length; i++) {
    const a = st[i - 1];
    const b = st[i];
    const seg = Math.hypot(b.x - a.x, b.z - a.z);
    if (dash && along % dash.period >= dash.on) {
      along += seg;
      continue;
    }
    along += seg;
    soup.quadUp(
      soup.vert(a.x + a.nx * o0, a.h + MARK_LIFT, a.z + a.nz * o0, color),
      soup.vert(b.x + b.nx * o0, b.h + MARK_LIFT, b.z + b.nz * o0, color),
      soup.vert(b.x + b.nx * o1, b.h + MARK_LIFT, b.z + b.nz * o1, color),
      soup.vert(a.x + a.nx * o1, a.h + MARK_LIFT, a.z + a.nz * o1, color),
    );
  }
}

function addRoadSurface(road: RegRoad, top: Soup, marks: Soup, structures: Soup, roadIndex: number, grid: RegionGrid) {
  if (!road.heights.length) return;
  top.kind = 'deck';
  top.road = roadIndex;
  const half = road.width / 2;
  const st = road.pts.map(([x, z], i) => {
    const [nx, nz] = stationNormal(road, i);
    return { x, z, nx, nz, h: road.heights[i] };
  });
  const bridge = road.bridge || road.tunnel;
  for (let i = 1; i < st.length; i++) {
    const a = st[i - 1];
    const b = st[i];
    // Roadway top.
    flatQuad(
      top,
      [a.x - a.nx * half, a.h, a.z - a.nz * half],
      [b.x - b.nx * half, b.h, b.z - b.nz * half],
      [b.x + b.nx * half, b.h, b.z + b.nz * half],
      [a.x + a.nx * half, a.h, a.z + a.nz * half],
      ASPHALT,
    );
    // A street over a shallow tunnel's open trench has lost its ground: it is a lid slab too.
    if (bridge || sampleRegion(grid, (a.x + b.x) / 2, (a.z + b.z) / 2) < Math.min(a.h, b.h) - 1) {
      // Fascia and underside: a deck is a slab, not a painted strip floating in the air.
      const depth = road.floating ? 1.1 : 1.4;
      for (const side of [1, -1] as const) {
        const ax = a.x + a.nx * half * side;
        const az = a.z + a.nz * half * side;
        const bx = b.x + b.nx * half * side;
        const bz = b.z + b.nz * half * side;
        structures.quad(
          structures.vert(ax, a.h, az, CONCRETE), structures.vert(bx, b.h, bz, CONCRETE),
          structures.vert(bx, b.h - depth, bz, CONCRETE_DARK), structures.vert(ax, a.h - depth, az, CONCRETE_DARK),
        );
      }
      // Underside, visible from the water.
      const ax = a.x;
      const az = a.z;
      const bx = b.x;
      const bz = b.z;
      structures.quad(
        structures.vert(ax - a.nx * half, a.h - 1.4, az - a.nz * half, CONCRETE_DARK),
        structures.vert(ax + a.nx * half, a.h - 1.4, az + a.nz * half, CONCRETE_DARK),
        structures.vert(bx + b.nx * half, b.h - 1.4, bz + b.nz * half, CONCRETE_DARK),
        structures.vert(bx - b.nx * half, b.h - 1.4, bz - b.nz * half, CONCRETE_DARK),
      );
    } else {
      // Ground roads get a gravel shoulder so the 8 m ground mesh does not show at the edge.
      const inner = half;
      const outer = half + 2.2;
      for (const side of [1, -1] as const) {
        const ax = a.x + a.nx * inner * side;
        const az = a.z + a.nz * inner * side;
        const bx = b.x + b.nx * inner * side;
        const bz = b.z + b.nz * inner * side;
        const axo = a.x + a.nx * outer * side;
        const azo = a.z + a.nz * outer * side;
        const bxo = b.x + b.nx * outer * side;
        const bzo = b.z + b.nz * outer * side;
        structures.quad(
          structures.vert(ax, a.h - 0.05, az, CONCRETE_DARK), structures.vert(bx, b.h - 0.05, bz, CONCRETE_DARK),
          structures.vert(bxo, b.h - 0.12, bzo, CONCRETE_DARK), structures.vert(axo, a.h - 0.12, azo, CONCRETE_DARK),
        );
      }
    }
  }

  // Markings. Freeways and ramps: dashed lane lines and solid edge lines; streets: the same
  // grammar at city scale, with a double yellow down a two-way street. The reversible express
  // lanes are tagged oneway=reversible, not yes; painting them as a two-way road put a double
  // yellow down the middle of I-5 and made the carriageway read as a surface street between
  // the mainlines.
  const lanes = parseInt(road.way.tags.lanes ?? '', 10);
  const yellow = !road.oneway && road.kind === 'street';
  if (yellow && half > 3) {
    paintStrip(marks, road, -0.24, -0.1, YELLOW);
    paintStrip(marks, road, 0.1, 0.24, YELLOW);
  }
  const travel = Math.min(road.width - 1, (Number.isFinite(lanes) ? lanes : road.kind === 'street' ? 2 : 2) * 3.3);
  const nLanes = Number.isFinite(lanes) ? lanes : road.kind === 'street' ? 2 : 2;
  const perSide = yellow ? Math.max(1, Math.floor(nLanes / 2)) : nLanes;
  for (let k = 1; k < perSide; k++) {
    const o = -travel / 2 + (k * travel) / perSide + (yellow ? travel / 2 : 0);
    if (yellow) {
      paintStrip(marks, road, o - 0.07, o + 0.07, WHITE, { on: 3, period: 12 });
      paintStrip(marks, road, -o - 0.07, -o + 0.07, WHITE, { on: 3, period: 12 });
    } else {
      paintStrip(marks, road, o - 0.07, o + 0.07, WHITE, { on: 3, period: 12 });
    }
  }
  if (half > 2.6) {
    paintStrip(marks, road, -half + 0.35, -half + 0.5, WHITE);
    paintStrip(marks, road, half - 0.5, half - 0.35, WHITE);
  }

  // Barriers are laid after every deck exists: see addBarriers.
}

/**
 * Continuous jersey walls along both edges of a freeway or ramp. The lane sweep runs again
 * after this pass; a span it finds inside another road's lane is banned and the wall is laid
 * again around the opening, so an overlapping carriageway at a merge can never carry a wall.
 */
function addBarriers(road: RegRoad, self: number, walls: Soup, index: RoadIndex, ends: { x: number; z: number; r: number; h: number; road: number }[], bans: BarrierBan[]) {
  if (road.kind === 'street' || road.tunnel || !road.heights.length) return;
  walls.kind = 'barrier';
  walls.road = self;
  for (const side of [1, -1] as const) {
    const ban = bans.find((b) => b.side === side)?.stations ?? null;
    for (const run of barrierRuns(road, index, self, ends, side, ban)) sweepWall(walls, run, road.width / 2 + 0.05);
  }
}

/** Striped barricade across a run end, plus its ROAD CLOSED panel. */
function addBarricade(road: RegRoad, e: 0 | 1, walls: Soup, signs: RegionSign[]) {
  walls.kind = 'barricade';
  walls.road = -1;
  const i = e === 0 ? 0 : road.pts.length - 1;
  const j = e === 0 ? Math.min(1, road.pts.length - 1) : Math.max(0, road.pts.length - 2);
  const [x, z] = road.pts[i];
  const [ox, oz] = road.pts[j];
  const len = Math.hypot(x - ox, z - oz) || 1;
  const dx = (x - ox) / len;
  const dz = (z - oz) / len;
  const nx = -dz;
  const nz = dx;
  const h = road.heights[i] ?? LAKE_LEVEL;
  const half = road.width / 2 + 0.3;
  // Board high enough that a car meets it, across the full roadway.
  const board = (y0: number, y1: number, colorA: THREE.Color, colorB: THREE.Color) => {
    const strips = Math.max(4, Math.round((half * 2) / 0.9));
    for (let s = 0; s < strips; s++) {
      const o0 = -half + ((s * 2 * half) / strips);
      const o1 = -half + (((s + 1) * 2 * half) / strips);
      const color = s % 2 ? colorA : colorB;
      const p = (o: number, y: number) => walls.vert(x + nx * o, y, z + nz * o, color);
      walls.quad(p(o0, y0), p(o1, y0), p(o1, y1), p(o0, y1));
    }
  };
  board(h + 0.35, h + 1.35, ORANGE, WHITE);
  // Two legs standing on the road.
  for (const side of [1, -1] as const) {
    const px = x + nx * (half - 0.5) * side;
    const pz = z + nz * (half - 0.5) * side;
    walls.quad(
      walls.vert(px - dx * 0.08, h, pz - dz * 0.08, CONCRETE_DARK),
      walls.vert(px + dx * 0.08, h, pz + dz * 0.08, CONCRETE_DARK),
      walls.vert(px + dx * 0.08, h + 0.45, pz + dz * 0.08, CONCRETE_DARK),
      walls.vert(px - dx * 0.08, h + 0.45, pz - dz * 0.08, CONCRETE_DARK),
    );
  }
  signs.push({ x, y: h + 1.1, z, yaw: Math.atan2(dx, dz), lines: ['ROAD CLOSED'], kind: 'closed' });
}

/** Piers under a deck that stands clear of its ground or water. */
function addPiers(road: RegRoad, structures: Soup, index: RoadIndex, grid: RegionGrid) {
  if (!road.bridge || road.floating) return;
  const half = road.width / 2;
  const along = cumulative(road.pts);
  const total = along[along.length - 1];
  for (let s = 30; s < total - 30; s += 34) {
    let i = 1;
    while (i < road.pts.length - 1 && along[i] < s) i++;
    const [x, z] = road.pts[i];
    const [nx, nz] = stationNormal(road, i);
    const y = road.heights[i] - 1.4;
    for (const o of road.width >= 9 ? [-(half - 1.6), half - 1.6] : [0]) {
      const px = x + nx * o;
      const pz = z + nz * o;
      if (index.hits(px, pz, -1).length) continue;
      const g = sampleRegion(grid, px, pz);
      if (y - g < 2.5) continue;
      const w = 1.4;
      const c = CONCRETE;
      const p = (sx: number, sy: number, sz: number) => structures.vert(sx, sy, sz, c);
      structures.quad(p(px - w, g - 0.5, pz - w), p(px + w, g - 0.5, pz - w), p(px + w, y, pz - w), p(px - w, y, pz - w));
      structures.quad(p(px + w, g - 0.5, pz + w), p(px - w, g - 0.5, pz + w), p(px - w, y, pz + w), p(px + w, y, pz + w));
      structures.quad(p(px - w, g - 0.5, pz + w), p(px - w, g - 0.5, pz - w), p(px - w, y, pz - w), p(px - w, y, pz + w));
      structures.quad(p(px + w, g - 0.5, pz - w), p(px + w, g - 0.5, pz + w), p(px + w, y, pz + w), p(px + w, y, pz - w));
    }
    // Cap beam under the deck, spanning the full width.
    worldBox(structures, x, z, nx, nz, half + 0.6, 0.5, y - 0.6, y, CONCRETE_DARK);
  }
}

/** A square-section steel member between two points. */
function beam(m: Soup, a: [number, number, number], b: [number, number, number], r: number, color: THREE.Color) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const dz = b[2] - a[2];
  const len = Math.hypot(dx, dy, dz) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const uz = dz / len;
  // A perpendicular that is never degenerate: use the world up unless the member is vertical.
  let sx = -uz;
  let sy = 0;
  let sz = ux;
  if (Math.hypot(sx, sz) < 1e-3) {
    sx = 1;
    sz = 0;
  }
  const sn = Math.hypot(sx, sy, sz);
  sx /= sn;
  sy /= sn;
  sz /= sn;
  const tx = uy * sz - uz * sy;
  const ty = uz * sx - ux * sz;
  const tz = ux * sy - uy * sx;
  const corner = (p: [number, number, number], i: number, j: number) => m.vert(
    p[0] + sx * r * i + tx * r * j,
    p[1] + sy * r * i + ty * r * j,
    p[2] + sz * r * i + tz * r * j,
    color,
  );
  const quads: [number, number][] = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  for (let k = 0; k < 4; k++) {
    const [i0, j0] = quads[k];
    const [i1, j1] = quads[(k + 1) % 4];
    m.quad(corner(a, i0, j0), corner(b, i0, j0), corner(b, i1, j1), corner(a, i1, j1));
  }
}

/** Warren truss along the Ship Canal Bridge's sides. */
function addTruss(road: RegRoad, structures: Soup) {
  if (!road.name.includes('Ship Canal Bridge') || !road.bridge) return;
  const half = road.width / 2 + 0.55;
  const along = cumulative(road.pts);
  const total = along[along.length - 1];
  const PANEL = 12;
  const height = road.ref.includes('Express') ? 4.6 : 6.4;
  for (const side of [1, -1] as const) {
    let prevBase: [number, number, number] | null = null;
    let prevTop: [number, number, number] | null = null;
    for (let s = 0; s <= total; s += PANEL) {
      let i = 1;
      while (i < road.pts.length - 1 && along[i] < s) i++;
      const [x, z] = road.pts[i];
      const [nx, nz] = stationNormal(road, i);
      const y = road.heights[i];
      const base: [number, number, number] = [x + nx * half * side, y + 0.1, z + nz * half * side];
      const top: [number, number, number] = [base[0], y + height, base[2]];
      beam(structures, base, top, 0.15, STEEL_DARK);
      if (prevBase && prevTop) {
        // Top chord and one diagonal per panel: a Warren truss reads at a glance.
        beam(structures, prevTop, top, 0.13, STEEL);
        beam(structures, prevBase, top, 0.11, STEEL);
      }
      prevBase = base;
      prevTop = top;
    }
  }
}


/** The I-90 lid park near 20th Ave S: a green deck over the covered freeway, open at each end. */
function addI90Lid(osm: RegOsm, roads: RegRoad[], structures: Soup, walls: Soup) {
  walls.kind = 'lid';
  walls.road = -1;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  let found = false;
  for (const way of osm.ways) {
    if (way.tags.man_made !== 'bridge' || way.pts.length < 3) continue;
    const xs = way.pts.map((p) => p[0]);
    const zs = way.pts.map((p) => p[1]);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    const cz = (Math.min(...zs) + Math.max(...zs)) / 2;
    if (cx < 1880 || cx > 2090 || cz < 2430 || cz > 2590) continue;
    found = true;
    minX = Math.min(minX, ...xs);
    maxX = Math.max(maxX, ...xs);
    minZ = Math.min(minZ, ...zs);
    maxZ = Math.max(maxZ, ...zs);
  }
  if (!found) return;
  let freeway = LAKE_LEVEL;
  let best = Infinity;
  for (const road of roads) {
    if (!/^I 90$/.test((road.ref || '').replace(/-/g, ' ')) || !road.heights.length) continue;
    for (let i = 0; i < road.pts.length; i++) {
      const d = dist2(road.pts[i][0], road.pts[i][1], (minX + maxX) / 2, (minZ + maxZ) / 2);
      if (d < best) {
        best = d;
        freeway = road.heights[i];
      }
    }
  }
  const top = freeway + 6.8;
  const mx = (minX + maxX) / 2;
  const mz = (minZ + maxZ) / 2;
  const hx = (maxX - minX) / 2;
  const hz = (maxZ - minZ) / 2;
  worldBox(structures, mx, mz, 1, 0, hx, hz, top - 1.0, top, CONCRETE_DARK);
  flatQuad(
    structures,
    [minX, top + 0.02, minZ], [maxX, top + 0.02, minZ], [maxX, top + 0.02, maxZ], [minX, top + 0.02, maxZ],
    GREEN_GROUND,
  );
  // Side walls would cross Rainier Ave S and the streets the lid overlaps; the slab and end
  // headers carry the structure without walling off live roads underneath.
  for (const xEdge of [minX, maxX]) {
    // A header over the freeway mouth: the car passes under it with 4 m to spare.
    worldBox(walls, xEdge, mz, 0, 1, hz, 0.7, top - 2.6, top, CONCRETE_DARK);
  }
}

/** A box in world space, for pier caps, pontoon hulls and portal wing walls. */
function worldBox(m: Soup, cx: number, cz: number, ux: number, uz: number, hu: number, hv: number, y0: number, y1: number, color: THREE.Color) {
  const p = (u: number, v: number, y: number) => m.vert(cx + ux * u - uz * v, y, cz + uz * u + ux * v, color);
  m.quad(p(-hu, -hv, y0), p(hu, -hv, y0), p(hu, -hv, y1), p(-hu, -hv, y1));
  m.quad(p(hu, hv, y0), p(-hu, hv, y0), p(-hu, hv, y1), p(hu, hv, y1));
  m.quad(p(-hu, hv, y0), p(-hu, -hv, y0), p(-hu, -hv, y1), p(-hu, hv, y1));
  m.quad(p(hu, -hv, y0), p(hu, hv, y0), p(hu, hv, y1), p(hu, -hv, y1));
  m.quad(p(-hu, -hv, y1), p(hu, -hv, y1), p(hu, hv, y1), p(-hu, hv, y1));
}

/** The north carriageway of a divided bridge: at the same station the other carriageway is
 *  south of it. SR 520's path, median fill and pontoons are emitted once, from this deck. */
function sr520NorthDeck(roads: RegRoad[]): Set<RegRoad> {
  const bridges = roads.filter(isSr520Bridge);
  const out = new Set<RegRoad>();
  for (const road of bridges) {
    const [mx, mz] = roadMid(road);
    let bestDx = Infinity;
    let north = false;
    for (const other of bridges) {
      if (other === road) continue;
      for (const [ox, oz] of other.pts) {
        const dx = Math.abs(ox - mx);
        // Skip points on this carriageway (OSM ways share endpoints); only the twin matters.
        if (dx > 24 || Math.abs(oz - mz) < 5 || Math.abs(oz - mz) > 80 || dx >= bestDx) continue;
        bestDx = dx;
        north = oz > mz;
      }
    }
    if (north) out.add(road);
  }
  return out;
}

/** Fill the 3.9 m median between SR 520's carriageways with a concrete slab: the real structure
 *  is one 116 ft deck, not two ribbons with a slot of lake between them. */
function addSr520Median(road: RegRoad, structures: Soup) {
  if (!isSr520Bridge(road) || !road.heights.length) return;
  const half = road.width / 2;
  const [, nz] = stationNormal(road, Math.floor(road.pts.length / 2));
  const inner = nz >= 0 ? 1 : -1;
  const reach = half + SR520_MEDIAN + 0.6;
  structures.kind = 'sr520-median';
  structures.road = -1;
  for (let i = 1; i < road.pts.length; i++) {
    const [ax, az] = road.pts[i - 1];
    const [bx, bz] = road.pts[i];
    const [anx, anz] = stationNormal(road, i - 1);
    const [bnx, bnz] = stationNormal(road, i);
    const ha = road.heights[i - 1];
    const hb = road.heights[i];
    const a0: [number, number, number] = [ax + anx * half * inner, ha, az + anz * half * inner];
    const a1: [number, number, number] = [ax + anx * reach * inner, ha, az + anz * reach * inner];
    const b0: [number, number, number] = [bx + bnx * half * inner, hb, bz + bnz * half * inner];
    const b1: [number, number, number] = [bx + bnx * reach * inner, hb, bz + bnz * reach * inner];
    flatQuad(structures, a0, b0, b1, a1, CONCRETE);
    // Fascia on the far edge: the slab is 1.1 m thick like the deck it joins.
    structures.quad(
      structures.vert(a1[0], a1[1] + 0.01, a1[2], CONCRETE),
      structures.vert(b1[0], b1[1] + 0.01, b1[2], CONCRETE),
      structures.vert(b1[0], b1[1] - 1.1, b1[2], CONCRETE_DARK),
      structures.vert(a1[0], a1[1] - 1.1, a1[2], CONCRETE_DARK),
    );
  }
}

/** SR 520's 14 ft shared-use path on the north side, with its railing (WSDOT booklet). */
function addSr520Path(road: RegRoad, structures: Soup) {
  if (!isSr520Bridge(road) || !road.heights.length) return;
  const half = road.width / 2;
  // The path deck is part of the same slab: start it at the roadway edge, so the jersey wall
  // stands on concrete and there is no slot between the traffic deck and the path.
  const inner = half;
  const outer = half + 1.0 + SR520_PATH;
  const [, nz] = stationNormal(road, Math.floor(road.pts.length / 2));
  const side = nz > 0 ? -1 : 1;
  structures.kind = 'sr520-path';
  structures.road = -1;
  for (let i = 1; i < road.pts.length; i++) {
    const [ax, az] = road.pts[i - 1];
    const [bx, bz] = road.pts[i];
    const [anx, anz] = stationNormal(road, i - 1);
    const [bnx, bnz] = stationNormal(road, i);
    const ha = road.heights[i - 1] + 0.02;
    const hb = road.heights[i] + 0.02;
    flatQuad(
      structures,
      [ax + anx * inner * side, ha, az + anz * inner * side],
      [bx + bnx * inner * side, hb, bz + bnz * inner * side],
      [bx + bnx * outer * side, hb, bz + bnz * outer * side],
      [ax + anx * outer * side, ha, az + anz * outer * side],
      CONCRETE,
    );
    // Outer fascia, visible from the water.
    structures.quad(
      structures.vert(ax + anx * outer * side, ha, az + anz * outer * side, CONCRETE),
      structures.vert(bx + bnx * outer * side, hb, bz + bnz * outer * side, CONCRETE),
      structures.vert(bx + bnx * outer * side, hb - 0.6, bz + bnz * outer * side, CONCRETE_DARK),
      structures.vert(ax + anx * outer * side, ha - 0.6, az + anz * outer * side, CONCRETE_DARK),
    );
  }
  // Railing: posts every 8 m with a top and mid rail, open to the lake view as the real one is.
  const along = cumulative(road.pts);
  const total = along[along.length - 1];
  const station = (s: number) => {
    let i = 1;
    while (i < road.pts.length - 1 && along[i] < s) i++;
    const [nx2, nz2] = stationNormal(road, i);
    return [road.pts[i][0] + nx2 * outer * side, road.heights[i], road.pts[i][1] + nz2 * outer * side] as [number, number, number];
  };
  let prev: [number, number, number] | null = null;
  for (let s = 0; s <= total; s += 8) {
    const p = station(s);
    beam(structures, p, [p[0], p[1] + 1.1, p[2]], 0.05, STEEL);
    if (prev) {
      beam(structures, [prev[0], prev[1] + 1.05, prev[2]], [p[0], p[1] + 1.05, p[2]], 0.035, STEEL);
      beam(structures, [prev[0], prev[1] + 0.55, prev[2]], [p[0], p[1] + 0.55, p[2]], 0.03, STEEL);
    }
    prev = p;
  }
}

/** SR 520's pontoons: 21 longitudinal 360 ft (110 m) pontoons at 112 m spacing, wider
 *  supplemental stability pontoons at the waterline, and the columns that lift the deck 20 ft
 *  above them (WSDOT booklet: 21 longitudinal, 54 supplemental, 77 total). */
function addSr520Pontoons(roads: RegRoad[], north: Set<RegRoad>, structures: Soup) {
  const list = roads.filter((r) => north.has(r) && r.floating && isSr520Bridge(r));
  list.sort((a, b) => roadMid(a)[0] - roadMid(b)[0]);
  const pts: [number, number][] = [];
  const heights: number[] = [];
  for (const road of list) {
    const reverse = road.pts[0][0] > road.pts[road.pts.length - 1][0];
    for (let k = 0; k < road.pts.length; k++) {
      const i = reverse ? road.pts.length - 1 - k : k;
      const p = road.pts[i];
      const last = pts[pts.length - 1];
      if (last && dist2(last[0], last[1], p[0], p[1]) < 0.5) continue;
      pts.push(p);
      heights.push(road.heights[i]);
    }
  }
  if (pts.length < 2) return;
  const along = cumulative(pts);
  const total = along[along.length - 1];
  // The chain is the north carriageway's centreline; the full deck (both carriageways and the
  // path) is centred south of it. Pontoons and column rows use that centreline so the 195 ft
  // base sticks out symmetrically under the 116 ft deck.
  const half = (list[0]?.width ?? 12.9) / 2;
  structures.kind = 'sr520-pontoon';
  structures.road = -1;
  for (let s = SR520_PONTOON / 2; s < total; s += SR520_PONTOON) {
    let i = 1;
    while (i < pts.length - 1 && along[i] < s) i++;
    const [x, z] = pts[i];
    const h = heights[i];
    const [nx, nz] = stationNormal({ pts }, i);
    const inside = nz >= 0 ? 1 : -1;
    const cx = x + nx * inside * (half + (SR520_MEDIAN - 1.0 - SR520_PATH) / 2);
    const cz = z + nz * inside * (half + (SR520_MEDIAN - 1.0 - SR520_PATH) / 2);
    // Longitudinal pontoon (360 x 75 ft) and the 195 ft-wide stability base.
    worldBox(structures, cx, cz, nz, -nx, 55, 11.5, LAKE_LEVEL - 7.0, LAKE_LEVEL + 1.1, PONTOON);
    worldBox(structures, cx, cz, nz, -nx, 15, 29.5, LAKE_LEVEL - 2.2, LAKE_LEVEL + 0.9, PONTOON);
    // The deck rides on columns above the pontoon ("a bridge on top of a bridge").
    for (const o of [-12, -4, 4, 12]) {
      worldBox(structures, cx + nx * o, cz + nz * o, nz, -nx, 0.7, 0.7, LAKE_LEVEL + 0.9, h - 1.3, CONCRETE);
    }
  }
}

/** Four sentinels: two towers at each end of the floating span, 43 ft above the deck. */
function addSr520Sentinels(roads: RegRoad[], north: Set<RegRoad>, structures: Soup, glow: Soup) {
  let west: { road: RegRoad; i: number } | null = null;
  let east: { road: RegRoad; i: number } | null = null;
  for (const road of roads) {
    if (!north.has(road) || !road.floating || !isSr520Bridge(road) || !road.heights.length) continue;
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : road.pts.length - 1;
      const x = road.pts[i][0];
      if (!west || x < west.road.pts[west.i][0]) west = { road, i };
      if (Math.abs(x - SR520_EAST_X) < 6) east = { road, i };
    }
  }
  for (const at of [west, east]) {
    if (!at) continue;
    const [x, z] = at.road.pts[at.i];
    const y = at.road.heights[at.i];
    const [nx, nz] = stationNormal(at.road, at.i);
    const inside = nz >= 0 ? 1 : -1;
    for (const o of [inside * (at.road.width / 2 + SR520_MEDIAN), -inside * (at.road.width / 2 + 1.0 + SR520_PATH)]) {
      worldBox(structures, x + nx * o, z + nz * o, nz, -nx, 0.45, 0.45, y, y + SR520_SENTINEL, STEEL);
      worldBox(glow, x + nx * o, z + nz * o, nz, -nx, 1.1, 0.35, y + SR520_SENTINEL, y + SR520_SENTINEL + 1.0, WHITE);
    }
  }
}

/** Floating bridge: continuous concrete pontoons at the waterline, under the deck. */
function addPontoons(road: RegRoad, structures: Soup) {
  // SR 520's pontoons are laid once across both carriageways: addSr520Pontoons.
  if (!road.floating || isSr520Bridge(road)) return;
  const along = cumulative(road.pts);
  const total = along[along.length - 1];
  const half = road.width / 2 + 0.7;
  for (let s = 0; s < total; s += 18) {
    let i = 1;
    while (i < road.pts.length - 1 && along[i] < s + 9) i++;
    const [x, z] = road.pts[i];
    const [nx, nz] = stationNormal(road, i);
    // Pontoon top just at the deck underside; the freeboard is what a car sees from the shore.
    worldBox(structures, x, z, nz, -nx, 9, half, LAKE_LEVEL - 1.4, LAKE_LEVEL + FLOAT_FREEBOARD - 0.55, PONTOON);
    // Waterline lip: a pale band where the lake laps the concrete.
    flatQuad(
      structures,
      [x - nx * (half + 0.05) - nz * 8.8, LAKE_LEVEL + FLOAT_FREEBOARD - 0.6, z - nz * (half + 0.05) + nx * 8.8],
      [x - nx * (half + 0.05) + nz * 8.8, LAKE_LEVEL + FLOAT_FREEBOARD - 0.6, z - nz * (half + 0.05) - nx * 8.8],
      [x - nx * (half + 0.05) + nz * 8.8, LAKE_LEVEL + FLOAT_FREEBOARD - 1.15, z - nz * (half + 0.05) - nx * 8.8],
      [x - nx * (half + 0.05) - nz * 8.8, LAKE_LEVEL + FLOAT_FREEBOARD - 1.15, z - nz * (half + 0.05) + nx * 8.8],
      WATERLINE,
    );
  }
}

// ---------- tunnels ----------
/** A tunnel mouth where a bore's end meets a road on the surface. */
interface Mouth { road: RegRoad; index: number; e: 0 | 1; x: number; z: number; dx: number; dz: number; half: number }

function tunnelMouths(roads: RegRoad[]): Mouth[] {
  const mouths: Mouth[] = [];
  for (const road of roads) {
    // Shallow layer -1 link tunnels are depressed ramps under a lid, not bores. Building a tube
    // and headwall there put a concrete portal across the mainline where the ramp rejoins it.
    if (!road.tunnel || road.layer > -2) continue;
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : road.pts.length - 1;
      const j = e === 0 ? Math.min(1, road.pts.length - 1) : Math.max(0, road.pts.length - 2);
      const [x, z] = road.pts[i];
      // A mouth is where the bore ends at a road that is not in the bore.
      const joinsGround = roads.some((o) => o !== road && !o.tunnel && o.pts.some(([ox, oz]) => dist2(x, z, ox, oz) < 8));
      if (!joinsGround) continue;
      // An interior joint between OSM tunnel ways is not a portal. Only an end where no other
      // bore continues within 20 m gets a headwall, otherwise a mid-bore wall crosses traffic.
      const continues = roads.some((o) => o !== road && o.tunnel && o.layer <= -2
        && (dist2(x, z, o.pts[0][0], o.pts[0][1]) < 20 || dist2(x, z, o.pts[o.pts.length - 1][0], o.pts[o.pts.length - 1][1]) < 20));
      if (continues) continue;
      const len = dist2(x, z, road.pts[j][0], road.pts[j][1]) || 1;
      // Direction into the bore.
      const dx = e === 0 ? (x - road.pts[j][0]) / len : (road.pts[j][0] - x) / len;
      const dz = e === 0 ? (z - road.pts[j][1]) / len : (road.pts[j][1] - z) / len;
      mouths.push({ road, index: roads.indexOf(road), e, x, z, dx, dz, half: road.width / 2 });
    }
  }
  return mouths;
}

/**
 * One bore's shell: ceiling, side walls, cove lights. Where two bores fork (Mount Baker, I-90
 * eastbound) their ribbons overlap, and a wall standing inside the other bore's roadway was drawn
 * across its lanes (the taxi passes through it: the shell is visual only). Such wall stretches
 * are left out; the shared ceiling still closes the bore.
 */
function addTunnel(road: RegRoad, walls: Soup, glow: Soup, bores: RegRoad[]) {
  const half = road.width / 2 + 0.9;
  const ceilingY = 5.7;
  const st = road.pts.map(([x, z], i) => {
    const [nx, nz] = stationNormal(road, i);
    return { x, z, nx, nz, h: road.heights[i] };
  });
  const box = (r: RegRoad) => {
    const xs = r.pts.map((p) => p[0]);
    const zs = r.pts.map((p) => p[1]);
    return [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)];
  };
  const own = box(road);
  const neighbours = bores.filter((o) => {
    if (o === road || !o.heights.length) return false;
    const b = box(o);
    return b[0] < own[2] + 20 && b[2] > own[0] - 20 && b[1] < own[3] + 20 && b[3] > own[1] - 20;
  });
  /** Is a wall foot at (x, z, h) inside another bore's roadway at about its level? Past the
   *  other bore's own ends it is the next OSM way of the same tube, not a neighbour. */
  const inOtherBore = (x: number, z: number, h: number) => neighbours.some((o) => {
    for (let i = 1; i < o.pts.length; i++) {
      const [px, pz] = o.pts[i - 1];
      const vx = o.pts[i][0] - px;
      const vz = o.pts[i][1] - pz;
      const along = ((x - px) * vx + (z - pz) * vz) / (vx * vx + vz * vz || 1);
      if ((i === 1 && along < 0) || (i === o.pts.length - 1 && along > 1)) continue;
      const t = clamp(along, 0, 1);
      if (Math.hypot(x - px - vx * t, z - pz - vz * t) >= o.width / 2) continue;
      if (Math.abs(o.heights[i - 1] + (o.heights[i] - o.heights[i - 1]) * t - h) < 3) return true;
    }
    return false;
  });
  for (let i = 1; i < st.length; i++) {
    const a = st[i - 1];
    const b = st[i];
    // Ceiling.
    flatQuad(
      walls,
      [a.x - a.nx * half, a.h + ceilingY, a.z - a.nz * half],
      [b.x - b.nx * half, b.h + ceilingY, b.z - b.nz * half],
      [b.x + b.nx * half, b.h + ceilingY, b.z + b.nz * half],
      [a.x + a.nx * half, a.h + ceilingY, a.z + a.nz * half],
      TUNNEL_CEILING,
    );
    for (const side of [1, -1] as const) {
      const ax = a.x + a.nx * half * side;
      const az = a.z + a.nz * half * side;
      const bx = b.x + b.nx * half * side;
      const bz = b.z + b.nz * half * side;
      if (inOtherBore(ax, az, a.h) || inOtherBore(bx, bz, b.h)) continue;
      walls.quad(
        walls.vert(ax, a.h - 0.4, az, TUNNEL_WALL), walls.vert(bx, b.h - 0.4, bz, TUNNEL_WALL),
        walls.vert(bx, b.h + ceilingY, bz, TUNNEL_WALL), walls.vert(ax, a.h + ceilingY, az, TUNNEL_WALL),
      );
      // Lit cove strips at the ceiling edge and at shoulder height.
      glow.quad(
        glow.vert(ax, a.h + ceilingY - 0.06, az, TUNNEL_LIGHT), glow.vert(bx, b.h + ceilingY - 0.06, bz, TUNNEL_LIGHT),
        glow.vert(bx, b.h + ceilingY - 0.28, bz, TUNNEL_LIGHT), glow.vert(ax, a.h + ceilingY - 0.28, az, TUNNEL_LIGHT),
      );
    }
    // Lights down the bore.
    if (i % 6 === 0) {
      glow.quad(
        glow.vert(a.x + a.nx * 0.9, a.h + ceilingY - 0.04, a.z + a.nz * 0.9, TUNNEL_LIGHT),
        glow.vert(a.x - a.nx * 0.9, a.h + ceilingY - 0.04, a.z - a.nz * 0.9, TUNNEL_LIGHT),
        glow.vert(b.x - b.nx * 0.9, b.h + ceilingY - 0.04, b.z - b.nz * 0.9, TUNNEL_LIGHT),
        glow.vert(b.x + b.nx * 0.9, b.h + ceilingY - 0.04, b.z + b.nz * 0.9, TUNNEL_LIGHT),
      );
    }
  }
}

function addPortal(mouth: Mouth, walls: Soup, grid: RegionGrid) {
  const { road, e } = mouth;
  walls.kind = 'portal';
  walls.road = mouth.index;
  const i = e === 0 ? 0 : road.pts.length - 1;
  const h = road.heights[i];
  const half = road.width / 2 + 0.9;
  const face = 1.2;
  // Ground over the bore just inside the mouth, across the headwall.
  let cover = 0;
  for (let s = -1; s <= 1; s += 0.25) {
    cover = Math.max(cover, sampleRegion(grid, mouth.x + mouth.dx * 6 - mouth.dz * s * half, mouth.z + mouth.dz * 6 + mouth.dx * s * half));
  }
  const top = Math.max(cover, h + 5.7) + 0.9;
  const ux = mouth.dx;
  const uz = mouth.dz;
  const f = -face;
  const openHalf = half - 0.35;
  const y0 = h - 1;
  const y1 = h + 5.55;
  // Side walls, lintel and a parapet band. The opening is the bore.
  const section = (u0: number, u1: number, v0: number, v1: number, ya: number, yb: number) => {
    const p = (u: number, v: number, y: number) => walls.vert(mouth.x + ux * u - uz * v, y, mouth.z + uz * u + ux * v, CONCRETE);
    walls.quad(p(u0, v0, ya), p(u1, v0, ya), p(u1, v0, yb), p(u0, v0, yb));
    walls.quad(p(u0, v1, ya), p(u0, v0, ya), p(u0, v0, yb), p(u0, v1, yb));
    walls.quad(p(u1, v0, ya), p(u1, v1, ya), p(u1, v1, yb), p(u1, v0, yb));
    walls.quad(p(u0, v1, yb), p(u0, v0, yb), p(u1, v0, yb), p(u1, v1, yb));
  };
  const reach = half + 3.5;
  for (const side of [1, -1] as const) {
    const v0 = side > 0 ? openHalf : -reach;
    const v1 = side > 0 ? reach : -openHalf;
    section(f, 1.6, v0, v1, y0, top);
  }
  section(f, 1.6, -openHalf, openHalf, y1, top);
  // No reveal across the mouth: these portals are driven through, and a dark face 1.5 m inside
  // the opening would stop the car dead on the threshold.
}

// ---------- exit signs and lamps ----------
interface Junction { x: number; z: number; ref: string; dest: string }

function addSigns(roads: RegRoad[], osm: RegOsm, signs: RegionSign[]) {
  // Overhead signs at the junctions OSM numbers, with the ramp's destination underneath.
  const junctions: Junction[] = [];
  for (const [id, tags] of osm.nodeTags) {
    if (tags.highway !== 'motorway_junction') continue;
    const p = osm.nodes.get(id);
    if (!p) continue;
    junctions.push({ x: p[0], z: p[1], ref: tags.ref ?? '', dest: tags.destination ?? tags['destination:ref'] ?? '' });
  }
  const placed = new Set<string>();
  for (const j of junctions) {
    if (!j.ref) continue;
    // The mainline point nearest the junction, and the ramp's destination near it.
    let best: { road: RegRoad; i: number; d: number } | null = null;
    let dest = j.dest;
    for (const road of roads) {
      if (road.kind !== 'freeway' || !road.heights.length) continue;
      for (let i = 0; i < road.pts.length; i += 2) {
        const d = dist2(j.x, j.z, road.pts[i][0], road.pts[i][1]);
        if (!best || d < best.d) best = { road, i, d };
      }
    }
    if (!best || best.d > 120) continue;
    for (const road of roads) {
      if (road.kind !== 'ramp' || !road.dest) continue;
      if (dist2(road.pts[0][0], road.pts[0][1], j.x, j.z) < 180 || dist2(road.pts[road.pts.length - 1][0], road.pts[road.pts.length - 1][1], j.x, j.z) < 180) {
        dest = road.dest;
        break;
      }
    }
    const [x, z] = best.road.pts[best.i];
    const y = best.road.heights[best.i];
    const key = `${j.ref}:${Math.round(x / 100)}:${Math.round(z / 100)}`;
    if (placed.has(key)) continue;
    placed.add(key);
    const [nx, nz] = stationNormal(best.road, best.i);
    // The sign sits on the right of travel; the yaw faces oncoming traffic.
    const [dx, dz] = (() => {
      const [ax, az] = best.road.pts[Math.max(0, best.i - 1)];
      const [bx, bz] = best.road.pts[Math.min(best.road.pts.length - 1, best.i + 1)];
      const len = Math.hypot(bx - ax, bz - az) || 1;
      return [(bx - ax) / len, (bz - az) / len];
    })();
    signs.push({
      x: x + nx * (best.road.width / 2 + 1.2),
      y: y + 6.1,
      z: z + nz * (best.road.width / 2 + 1.2),
      yaw: Math.atan2(dx, dz),
      lines: [`EXIT ${j.ref}`, ...(dest ? [dest.replace(/\b\w/g, (m) => m.toUpperCase())] : [])],
      kind: 'overhead',
    });
  }
  void signs;
}

function addLamps(roads: RegRoad[], lamps: RegionLamp[]) {
  for (const road of roads) {
    if (road.kind === 'street' || !road.heights.length) continue;
    const along = cumulative(road.pts);
    const total = along[along.length - 1];
    let side = 1;
    for (let s = 26; s < total - 12; s += 58) {
      let i = 1;
      while (i < road.pts.length - 1 && along[i] < s) i++;
      const [nx, nz] = stationNormal(road, i);
      // The pole stands on the asphalt just inside the jersey wall, not 1.6 m past the deck
      // edge (where it had nothing under it); the arm leans over the roadway from either side.
      const half = road.width / 2 - 0.35;
      const x = road.pts[i][0] + nx * half * side;
      const z = road.pts[i][1] + nz * half * side;
      lamps.push({ x, y: road.heights[i], z, r: Math.atan2(-nx * side, -nz * side) });
      side = -side;
    }
  }
}

// ---------- ground mesh ----------
/** Distance from a point to the nearest ground-road centerline segment, capped for speed. */
function makeRoadDistance(roads: RegRoad[]): (x: number, z: number) => number {
  const CELLS = 120;
  const cells = new Map<string, { x1: number; z1: number; x2: number; z2: number }[]>();
  for (const road of roads) {
    if (road.kind === 'street' && !road.bridge) {
      // still a road: include
    }
    for (let i = 1; i < road.pts.length; i++) {
      const [x1, z1] = road.pts[i - 1];
      const [x2, z2] = road.pts[i];
      const key = `${Math.floor(x1 / CELLS)},${Math.floor(z1 / CELLS)}`;
      const list = cells.get(key);
      const seg = { x1, z1, x2, z2 };
      if (list) list.push(seg);
      else cells.set(key, [seg]);
    }
  }
  return (x: number, z: number) => {
    const cx = Math.floor(x / CELLS);
    const cz = Math.floor(z / CELLS);
    let best = Infinity;
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const s of cells.get(`${cx + dx},${cz + dz}`) ?? []) {
          const vx = s.x2 - s.x1;
          const vz = s.z2 - s.z1;
          const len2 = vx * vx + vz * vz || 1;
          const t = clamp(((x - s.x1) * vx + (z - s.z1) * vz) / len2, 0, 1);
          const d = Math.hypot(x - (s.x1 + vx * t), z - (s.z1 + vz * t));
          if (d < best) best = d;
        }
      }
    }
    return best;
  };
}


// ---------- ground colour ----------
const CORE_GROUND_COLORS = [URBAN_GROUND, GREEN_GROUND, SEABED_COLOR];

type FarLatLon = { lat: number; lon: number };
interface FarElement {
  type: string;
  id: number;
  tags?: Tags;
  geometry?: FarLatLon[];
  members?: { type: string; role: string; geometry?: FarLatLon[] }[];
}

/** A coarse 0..1 raster over the region, used for parks and building density. */
class MaskRaster {
  readonly w = Math.ceil((REG_X1 - REG_X0) / 30);
  readonly h = Math.ceil((REG_Z1 - REG_Z0) / 30);
  readonly data = new Float32Array(this.w * this.h);

  /** Even-odd fill of closed rings, adding `value` to covered cells. */
  fill(rings: Ring[], value = 1) {
    for (const ring of rings) {
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const [, z] of ring) {
        minZ = Math.min(minZ, z);
        maxZ = Math.max(maxZ, z);
      }
      const r0 = Math.max(0, Math.floor((minZ - REG_Z0) / 30));
      const r1 = Math.min(this.h - 1, Math.ceil((maxZ - REG_Z0) / 30));
      const xs: number[] = [];
      for (let r = r0; r <= r1; r++) {
        const z = REG_Z0 + (r + 0.5) * 30;
        xs.length = 0;
        for (let i = 0; i < ring.length; i++) {
          const [xi, zi] = ring[i];
          const [xj, zj] = ring[(i + 1) % ring.length];
          if (zi > z !== zj > z) xs.push(xi + ((z - zi) / (zj - zi)) * (xj - xi));
        }
        xs.sort((a, b) => a - b);
        for (let k = 0; k + 1 < xs.length; k += 2) {
          const c0 = Math.max(0, Math.ceil((xs[k] - REG_X0) / 30 - 0.5));
          const c1 = Math.min(this.w - 1, Math.floor((xs[k + 1] - REG_X0) / 30 - 0.5));
          for (let c = c0; c <= c1; c++) this.data[r * this.w + c] += value;
        }
      }
    }
  }

  at(x: number, z: number): number {
    const c = Math.floor((x - REG_X0) / 30);
    const r = Math.floor((z - REG_Z0) / 30);
    return c < 0 || r < 0 || c >= this.w || r >= this.h ? 0 : this.data[r * this.w + c];
  }

  mean(x: number, z: number, radius: number): number {
    const c0 = Math.max(0, Math.floor((x - radius - REG_X0) / 30));
    const c1 = Math.min(this.w - 1, Math.floor((x + radius - REG_X0) / 30));
    const r0 = Math.max(0, Math.floor((z - radius - REG_Z0) / 30));
    const r1 = Math.min(this.h - 1, Math.floor((z + radius - REG_Z0) / 30));
    let sum = 0;
    let n = 0;
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++, n++) sum += this.data[r * this.w + c];
    return n ? sum / n : 0;
  }
}

const projectLine = (g: FarLatLon[]): [number, number][] => g.map((p) => project(p.lon, p.lat));

/** Parks and woods from the far-field OSM extract, as a raster over the region. */
async function loadGreenMask(): Promise<MaskRaster | null> {
  let elements: FarElement[];
  try {
    elements = (JSON.parse(await readFile(new URL('far-osm.json', CACHE_DIR), 'utf8')) as { elements: FarElement[] }).elements;
  } catch {
    return null;
  }
  const mask = new MaskRaster();
  const green = (t: Tags) =>
    /^(park|garden|playground|pitch|nature_reserve|common)$/.test(t.leisure ?? '') ||
    /^(grass|recreation_ground|cemetery|forest|meadow|village_green)$/.test(t.landuse ?? '') ||
    /^(wood|scrub|grassland|heath)$/.test(t.natural ?? '');
  for (const e of elements) {
    if (!e.tags || !green(e.tags)) continue;
    if (e.type === 'way') {
      const g = e.geometry;
      if (!g || g.length < 4) continue;
      if (g[0].lat !== g[g.length - 1].lat || g[0].lon !== g[g.length - 1].lon) continue;
      mask.fill([projectLine(g).slice(0, -1)]);
    } else if (e.type === 'relation') {
      const lines = (e.members ?? [])
        .filter((m) => m.type === 'way' && m.geometry)
        .map((m) => projectLine(m.geometry!));
      const rings = joinLines(lines);
      if (rings.length) mask.fill(rings);
    }
  }
  return mask;
}

/** How much of each 30 m cell is covered by far-field building footprints. */
async function loadBuildingDensity(): Promise<MaskRaster | null> {
  let elements: FarElement[];
  try {
    elements = (JSON.parse(await readFile(new URL('far-buildings.json', CACHE_DIR), 'utf8')) as { elements: FarElement[] }).elements;
  } catch {
    return null;
  }
  const density = new MaskRaster();
  for (const e of elements) {
    if (e.type !== 'way' || !e.geometry || !e.tags?.building) continue;
    const ring = projectLine(e.geometry);
    if (ring.length < 3) continue;
    let a = 0;
    let cx = 0;
    let cz = 0;
    for (let i = 0; i < ring.length; i++) {
      const [x1, z1] = ring[i];
      const [x2, z2] = ring[(i + 1) % ring.length];
      a += x1 * z2 - x2 * z1;
      cx += x1;
      cz += z1;
    }
    a = Math.abs(a / 2);
    const c = Math.floor((cx / ring.length - REG_X0) / 30);
    const r = Math.floor((cz / ring.length - REG_Z0) / 30);
    if (c < 0 || r < 0 || c >= density.w || r >= density.h) continue;
    density.data[r * density.w + c] += a / 900;
  }
  return density;
}

/** Ground tint with the far field's palette: urban blocks, leafy houses, green parks/belts. */
async function makeGroundTint(
  osmWays: RegWay[],
  roads: RegRoad[],
  coreGround: Uint8Array,
): Promise<(x: number, z: number, h: number, slope: number) => THREE.Color> {
  const [green, density] = await Promise.all([loadGreenMask(), loadBuildingDensity()]);
  const selectedDistance = makeRoadDistance(roads);
  // Every street in the region extract, not just the drivable set, says where the city is.
  const cellSize = 150;
  const streetCells = new Map<string, { x1: number; z1: number; x2: number; z2: number }[]>();
  for (const way of osmWays) {
    if (!way.tags.highway) continue;
    for (let i = 1; i < way.pts.length; i++) {
      const [x1, z1] = way.pts[i - 1];
      const [x2, z2] = way.pts[i];
      if (!insideRegion(x1, z1) && !insideRegion(x2, z2)) continue;
      const key = `${Math.floor(x1 / cellSize)},${Math.floor(z1 / cellSize)}`;
      const list = streetCells.get(key);
      const seg = { x1, z1, x2, z2 };
      if (list) list.push(seg);
      else streetCells.set(key, [seg]);
    }
  }
  const distance = (x: number, z: number) => {
    const cx = Math.floor(x / cellSize);
    const cz = Math.floor(z / cellSize);
    let best = Infinity;
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const s of streetCells.get(`${cx + dx},${cz + dz}`) ?? []) {
          const vx = s.x2 - s.x1;
          const vz = s.z2 - s.z1;
          const len2 = vx * vx + vz * vz || 1;
          const t = clamp(((x - s.x1) * vx + (z - s.z1) * vz) / len2, 0, 1);
          const d = Math.hypot(x - (s.x1 + vx * t), z - (s.z1 + vz * t));
          if (d < best) best = d;
        }
      }
    }
    return Math.min(best, selectedDistance(x, z));
  };
  const out = new THREE.Color();
  return (x, z, h, slope) => {
    if (h <= SEABED + 0.3) return out.copy(SEABED_COLOR);
    // Match the core exactly at its edge, then ease into the region's own classification.
    if (x > X0 - 12 && x < X1 + 12 && z > Z0 - 12 && z < Z1 + 12) {
      const c = clamp(Math.round((clamp(x, X0, X1) - X0) / CELL), 0, COLS - 1);
      const r = clamp(Math.round((clamp(z, Z0, Z1) - Z0) / CELL), 0, ROWS - 1);
      return out.copy(CORE_GROUND_COLORS[coreGround[r * COLS + c]] ?? URBAN_GROUND);
    }
    const park = green ? (green.at(x, z) > 0 ? 1 : 0) : 0;
    const belt = smoothstep(0.34, 0.5, slope);
    const leafy = park + belt * (1 - park);
    const built = density
      ? smoothstep(0.12, 0.35, density.mean(x, z, 45))
      : 1 - smoothstep(40, 260, distance(x, z));
    return out.copy(LEAFY_GROUND).lerp(URBAN_GROUND, built).lerp(GREEN_GROUND, leafy);
  };
}

/** One ground tile, clipped to the rectangle it lies in, at a step chosen by how close the roads are, with a skirt. */
function addGroundTile(soup: Soup, grid: RegionGrid, x0: number, z0: number, x1: number, z1: number, step: number, mouths: Mouth[], tintAt: (x: number, z: number, h: number, slope: number) => THREE.Color, roadDist: (x: number, z: number) => number, boreLift: (x: number, z: number, h: number) => number) {
  const nx = Math.max(1, Math.round((x1 - x0) / step));
  const nz = Math.max(1, Math.round((z1 - z0) / step));
  const verts: number[][] = [];
  for (let r = 0; r <= nz; r++) {
    for (let c = 0; c <= nx; c++) {
      const x = x0 + (c * (x1 - x0)) / nx;
      const z = z0 + (r * (z1 - z0)) / nz;
      let h = sampleRegion(grid, x, z);
      // Ground mesh vertices are coarser than the 4 m carve grid; beside a road a triangle can
      // bridge up into the live lane as an invisible ramp. Anchor the corridor to the lowest
      // nearby street cell so the ground always sits under the asphalt.
      if (roadDist(x, z) < 18) {
        const nearLow = Math.min(
          h,
          sampleRegion(grid, x + 4, z),
          sampleRegion(grid, x - 4, z),
          sampleRegion(grid, x, z + 4),
          sampleRegion(grid, x, z - 4),
        );
        h = Math.min(h, nearLow - 0.15);
      }
      h = boreLift(x, z, h);
      const slope = Math.hypot(sampleRegion(grid, x + 6, z) - sampleRegion(grid, x - 6, z), sampleRegion(grid, x, z + 6) - sampleRegion(grid, x, z - 6)) / 12;
      const color = tintAt(x, z, h, slope);
      const v = soup.vert(x, h, z, color);
      verts.push([v, h, color.getHex()]);
    }
  }
  const at = (r: number, c: number) => verts[r * (nx + 1) + c];
  for (let r = 0; r < nz; r++) {
    for (let c = 0; c < nx; c++) {
      const xA = x0 + (c * (x1 - x0)) / nx;
      const zA = z0 + (r * (z1 - z0)) / nz;
      const xB = x0 + ((c + 1) * (x1 - x0)) / nx;
      const zB = z0 + ((r + 1) * (z1 - z0)) / nz;
      // The core's own terrain covers AREA: never draw region ground inside it. The core rim
      // strip bridges the one-cell gap at the edge.
      if (insideCore(xA, zA) || insideCore(xB, zA) || insideCore(xA, zB) || insideCore(xB, zB)) continue;
      // A tunnel mouth is a hole in the ground surface: the portal headwall and the tube close it.
      if (mouths.some((m) => mouthHole(m, xA, zA) || mouthHole(m, xB, zA) || mouthHole(m, xA, zB) || mouthHole(m, xB, zB))) continue;
      const a = at(r, c)[0];
      const b = at(r, c + 1)[0];
      const d = at(r + 1, c)[0];
      const e = at(r + 1, c + 1)[0];
      soup.quadUp(a, b, e, d);
    }
  }
  // Skirt: hides the crack where a coarser neighbour's cells do not line up.
  const ring: number[] = [];
  for (let c = 0; c <= nx; c++) ring.push(c);
  for (let r = 1; r <= nz; r++) ring.push(r * (nx + 1) + nx);
  for (let c = nx - 1; c >= 0; c--) ring.push(nz * (nx + 1) + c);
  for (let r = nz - 1; r > 0; r--) ring.push(r * (nx + 1));
  // `ring` holds indices into this tile's `verts` table; the soup wants its global vertex
  // numbers. Using the local indices here would stitch the tile to the first vertices in the
  // layer — one long ramp from the region's north edge across the whole map.
  const ringVerts: number[] = [];
  const skirt: number[] = [];
  for (const idx of ring) {
    const [v, h, hex] = verts[idx];
    ringVerts.push(v);
    // Same tint as the surface and a short drop: a dark skirt painted a seam around every tile.
    skirt.push(soup.vert(soup.pos[v * 3], h - 1.6, soup.pos[v * 3 + 2], new THREE.Color(hex)));
  }
  for (let i = 0; i < ringVerts.length; i++) {
    const j = (i + 1) % ringVerts.length;
    soup.quad(ringVerts[i], skirt[i], skirt[j], ringVerts[j]);
    soup.quad(ringVerts[i], ringVerts[j], skirt[j], skirt[i]);
  }
}

/** Is a point in the rectangle a tunnel mouth cuts out of the ground surface? */
function mouthHole(mouth: Mouth, x: number, z: number): boolean {
  const rx = x - mouth.x;
  const rz = z - mouth.z;
  const along = rx * mouth.dx + rz * mouth.dz;
  const lateral = Math.abs(-rx * mouth.dz + rz * mouth.dx);
  return along > -14 && along < 26 && lateral < mouth.half + 16;
}


/**
 * The floor of a portal's open cut: one ground-coloured quad under the roadway, a cell wider
 * than the hole the ground tiles leave. Without it the hole shows the lake plane 30 m below.
 */
function addMouthFloor(soup: Soup, m: Mouth, tintAt: (x: number, z: number, h: number, slope: number) => THREE.Color) {
  // The roadway climbs or falls up to ~7% toward the portal, so a flat floor must sit below it
  // for the whole pad (4 m covers 40 m at 7%) or it lies over the asphalt beside the mouth.
  const h = m.road.heights[m.e === 0 ? 0 : m.road.heights.length - 1] - 4;
  // Ground tiles step up to 40 m away from roads and skip every cell touching the hole, so the
  // cut can be a whole cell bigger than the mouth rectangle: the floor reaches past the biggest.
  const pad = 30;
  const corner = (along: number, lateral: number) => {
    const x = m.x + m.dx * along - m.dz * lateral;
    const z = m.z + m.dz * along + m.dx * lateral;
    return soup.vert(x, h, z, tintAt(x, z, h, 0));
  };
  const l = m.half + 16 + pad;
  soup.quadUp(corner(-14 - pad, -l), corner(26 + pad, -l), corner(26 + pad, l), corner(-14 - pad, l));
}

/** Earth over a bore's shell roof (m), and how far past the shell the cover feathers out (m). */
const BORE_COVER = 0.6;
const BORE_FEATHER = 9;
/** Full lift reaches this far past the shell edge: the ground mesh steps 10 m near roads, and a
 *  triangle between a lifted and an unlifted vertex dips below the roof (dashes of shell show). */
const BORE_SOLID = 11.5;

/**
 * Ground height over the tunnel bores. 3DEP is bare earth: it strips lids and cuts, so the DEM over
 * I-90's lids is the trench floor and the shell roof would poke through it. The ground mesh is
 * raised to a thin cover over every bore's roof and feathers back to natural ground; the portal
 * rectangles stay open (mouthHole) and get a floor (addMouthFloor). Replaces carveTunnelGround,
 * which deleted all ground over every bore and left the shell roofs exposed above a lake-blue hole.
 */
function makeBoreLift(roads: RegRoad[], mouths: Mouth[]): (x: number, z: number, h: number) => number {
  const CELL = 20;
  const cells = new Map<string, { x: number; z: number; roof: number; half: number }[]>();
  for (const road of roads) {
    if (!road.tunnel || road.layer > -2 || !road.heights.length) continue;
    const half = road.width / 2 + 0.9;
    for (let i = 0; i < road.pts.length; i++) {
      const [x, z] = road.pts[i];
      const k = `${Math.floor(x / CELL)},${Math.floor(z / CELL)}`;
      const item = { x, z, roof: road.heights[i] + 5.7, half };
      const list = cells.get(k);
      if (list) list.push(item);
      else cells.set(k, [item]);
    }
  }
  // Each portal's plane: the unit direction into the bore, taken from the road itself (a Mouth's
  // own dx/dz flips sign between a way's two ends).
  const ends = mouths.map((m) => {
    const last = m.road.pts.length - 1;
    const [jx, jz] = m.road.pts[m.e === 0 ? Math.min(1, last) : Math.max(0, last - 1)];
    const len = Math.hypot(jx - m.x, jz - m.z) || 1;
    return { x: m.x, z: m.z, ix: (jx - m.x) / len, iz: (jz - m.z) / len, half: m.half };
  });
  return (x, z, h) => {
    let best = h;
    const cx = Math.floor(x / CELL);
    const cz = Math.floor(z / CELL);
    for (let gx = cx - 1; gx <= cx + 1; gx++) {
      for (let gz = cz - 1; gz <= cz + 1; gz++) {
        for (const p of cells.get(`${gx},${gz}`) ?? []) {
          const d = Math.hypot(x - p.x, z - p.z);
          const solid = p.half + BORE_SOLID;
          if (d >= solid + BORE_FEATHER) continue;
          const w = d <= solid ? 1 : 1 - (d - solid) / BORE_FEATHER;
          best = Math.max(best, h + (p.roof + BORE_COVER - h) * w);
        }
      }
    }
    // The lift reaches past a bore's end: outside the portal plane the road is open and its
    // approach must stay clear, so a mouth's outer side keeps the natural ground.
    if (best > h) {
      for (const m of ends) {
        if (Math.abs(x - m.x) > 70 || Math.abs(z - m.z) > 70) continue;
        const lateral = Math.abs(-(x - m.x) * m.iz + (z - m.z) * m.ix);
        if (lateral < m.half + BORE_SOLID + BORE_FEATHER && (x - m.x) * m.ix + (z - m.z) * m.iz < 0) return h;
      }
    }
    return best;
  };
}


/** Re-home tunnel shell triangles into the visual-only structures layer: the bore stays lit and
 *  concrete, but a Rapier tile-edge artefact inside a 10 m bore can never wall off traffic. */
function moveVisualKind(src: Soup, dst: Soup, kind: string): number {
  const keep: number[] = [];
  let moved = 0;
  const c = new THREE.Color();
  for (let t = 0; t < src.idx.length; t += 3) {
    if (src.triKinds[t / 3] !== kind) {
      keep.push(src.idx[t], src.idx[t + 1], src.idx[t + 2]);
      continue;
    }
    const ids: number[] = [];
    for (let k = 0; k < 3; k++) {
      const v = src.idx[t + k];
      const r = src.col[v * 3] / 255, g = src.col[v * 3 + 1] / 255, b = src.col[v * 3 + 2] / 255;
      c.setRGB(r, g, b);
      ids.push(dst.vert(src.pos[v * 3], src.pos[v * 3 + 1], src.pos[v * 3 + 2], c));
    }
    dst.tri(ids[0], ids[1], ids[2]);
    moved++;
  }
  src.idx.length = 0;
  for (const i of keep) src.idx.push(i);
  return moved;
}

/** Core rim: region ground above; the core's terrain edge below; a stitched fan, no seam. */
function addCoreRim(soup: Soup, grid: RegionGrid, coreTerrain: Float32Array, coreGround: Uint8Array, tintAt: (x: number, z: number, h: number, slope: number) => THREE.Color) {
  const edges: { ax: number; az: number; bx: number; bz: number; nx: number; nz: number }[] = [
    { ax: X0, az: Z0, bx: X1, bz: Z0, nx: 0, nz: -1 },
    { ax: X1, az: Z0, bx: X1, bz: Z1, nx: 1, nz: 0 },
    { ax: X1, az: Z1, bx: X0, bz: Z1, nx: 0, nz: 1 },
    { ax: X0, az: Z1, bx: X0, bz: Z0, nx: -1, nz: 0 },
  ];
  const groundColor = new THREE.Color();
  for (const edge of edges) {
    const len = Math.hypot(edge.bx - edge.ax, edge.bz - edge.az);
    const n = Math.round(len / CELL);
    const outer: number[] = [];
    const inner: number[] = [];
    for (let i = 0; i <= n; i++) {
      const f = i / n;
      const x = edge.ax + (edge.bx - edge.ax) * f;
      const z = edge.az + (edge.bz - edge.az) * f;
      const h = sampleCore(coreTerrain, x, z);
      const c = clamp(Math.round((clamp(x, X0, X1) - X0) / CELL), 0, COLS - 1);
      const r = clamp(Math.round((clamp(z, Z0, Z1) - Z0) / CELL), 0, ROWS - 1);
      inner.push(soup.vert(x, h, z, groundColor.copy(CORE_GROUND_COLORS[coreGround[r * COLS + c]] ?? URBAN_GROUND)));
      const ox = x + edge.nx * 14;
      const oz = z + edge.nz * 14;
      const oh = sampleRegion(grid, ox, oz);
      // A whisker above the region tiles so the overlap band has one winner, not z-fighting.
      outer.push(soup.vert(ox, oh + 0.05, oz, tintAt(ox, oz, oh, 0)));
    }
    for (let i = 0; i + 1 < inner.length; i++) {
      soup.quadUp(inner[i], inner[i + 1], outer[i + 1], outer[i]);
    }
  }
}

// ---------- the SR 520 bridge audit ----------
/**
 * One line per build for SR 520: the real 20 ft floating deck against the built one, the seam
 * step at AREA's edge, the step at every deck joint (OSM way joints, the floating/high-rise
 * transition and the Medina landing), hole coverage in the drivable width, and trenches within
 * 6 m of a deck end. This is the regression guard the bridges brief asks for.
 */
function auditSr520(roads: RegRoad[], top: Soup, grid: RegionGrid): string {
  const sr = roads.filter((r) => isSr520Bridge(r) && r.heights.length === r.pts.length);
  if (!sr.length) return 'SR 520 Evergreen Point: not built';
  const ways = [...new Set(sr.map((r) => r.way.id))].sort((a, b) => a - b);
  const floating = sr.filter((r) => r.floating);
  const highrise = sr.filter((r) => !r.floating);
  const lengthOf = (list: RegRoad[]) => list.reduce((sum, r) => sum + cumulative(r.pts)[r.pts.length - 1], 0) / 2;
  // Deck height at the floating span's middle (real 20 ft = 6.1 m above the lake).
  let built = NaN;
  let best = Infinity;
  const midX = (SR520_WEST_X + SR520_EAST_X) / 2;
  for (const road of floating) {
    for (let i = 0; i < road.pts.length; i++) {
      const d = Math.abs(road.pts[i][0] - midX);
      if (d < best) { best = d; built = road.heights[i]; }
    }
  }
  // Seam: a joined end must still sit at the core height it was pinned to.
  let seam = 0;
  for (const road of sr) {
    for (const e of [0, 1] as const) {
      if (!road.joinCore[e] || road.pin[e] === undefined) continue;
      seam = Math.max(seam, Math.abs(road.heights[e === 0 ? 0 : road.heights.length - 1] - road.pin[e]!));
    }
  }
  // Joint steps at every shared SR 520 deck node.
  const groups = new Map<string, number[]>();
  for (const road of sr) {
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : road.pts.length - 1;
      const k = endKey(road.pts[i][0], road.pts[i][1]);
      const list = groups.get(k);
      if (list) list.push(road.heights[i]);
      else groups.set(k, [road.heights[i]]);
    }
  }
  let jointMax = 0;
  let jointOver = 0;
  for (const hs of groups.values()) {
    if (hs.length < 2) continue;
    const d = Math.max(...hs) - Math.min(...hs);
    jointMax = Math.max(jointMax, d);
    if (d > 0.1) jointOver++;
  }
  // Holes: every station across the drivable width must be covered by a top-layer triangle at
  // the solved height. Bucket the deck triangles so the check stays linear.
  const srSet = new Set(sr);
  const buckets = new Map<string, number[]>();
  const vp = top.pos;
  for (let t = 0; t < top.triKinds.length; t++) {
    if (top.triKinds[t] !== 'deck') continue;
    const owner = roads[top.triRoads[t]];
    if (!owner || !srSet.has(owner)) continue;
    const ia = top.idx[t * 3] * 3;
    const ib = top.idx[t * 3 + 1] * 3;
    const ic = top.idx[t * 3 + 2] * 3;
    const cx = (vp[ia] + vp[ib] + vp[ic]) / 3;
    const cz = (vp[ia + 2] + vp[ib + 2] + vp[ic + 2]) / 3;
    const key = `${Math.floor(cx / 40)},${Math.floor(cz / 40)}`;
    const list = buckets.get(key);
    if (list) list.push(t); else buckets.set(key, [t]);
  }
  let samples = 0;
  let holes = 0;
  let holeAt: string | undefined;
  for (const road of sr) {
    const half = road.width / 2;
    const along = cumulative(road.pts);
    for (let s = 1; s < along[along.length - 1] - 1; s += 5) {
      let i = 1;
      while (i < road.pts.length - 1 && along[i] < s) i++;
      const seg = along[i] - along[i - 1] || 1;
      const t = clamp((s - along[i - 1]) / seg, 0, 1);
      const x = THREE.MathUtils.lerp(road.pts[i - 1][0], road.pts[i][0], t);
      const z = THREE.MathUtils.lerp(road.pts[i - 1][1], road.pts[i][1], t);
      const y = THREE.MathUtils.lerp(road.heights[i - 1], road.heights[i], t);
      const [nx, nz] = stationNormal(road, i);
      const gx0 = Math.floor(x / 40);
      const gz0 = Math.floor(z / 40);
      const tris: number[] = [];
      // A 3 m deck quad can straddle a 40 m bucket edge; look at the neighbours too.
      for (let gx = gx0 - 1; gx <= gx0 + 1; gx++) {
        for (let gz = gz0 - 1; gz <= gz0 + 1; gz++) {
          const list = buckets.get(`${gx},${gz}`);
          if (list) for (const t of list) tris.push(t);
        }
      }
      for (const o of [-half + 0.4, 0, half - 0.4]) {
        samples++;
        const px = x + nx * o;
        const pz = z + nz * o;
        let covered = false;
        for (const tri of tris) {
          const ia = top.idx[tri * 3] * 3;
          const ib = top.idx[tri * 3 + 1] * 3;
          const ic = top.idx[tri * 3 + 2] * 3;
          const x1 = vp[ia], z1 = vp[ia + 2];
          const x2 = vp[ib], z2 = vp[ib + 2];
          const x3 = vp[ic], z3 = vp[ic + 2];
          const den = (z2 - z3) * (x1 - x3) + (x3 - x2) * (z1 - z3);
          if (Math.abs(den) < 1e-9) continue;
          const l1 = ((z2 - z3) * (px - x3) + (x3 - x2) * (pz - z3)) / den;
          const l2 = ((z3 - z1) * (px - x3) + (x1 - x3) * (pz - z3)) / den;
          const l3 = 1 - l1 - l2;
          if (l1 < -0.01 || l2 < -0.01 || l3 < -0.01) continue;
          const ty = l1 * vp[ia + 1] + l2 * vp[ib + 1] + l3 * vp[ic + 1];
          if (Math.abs(ty - y) <= 0.35) { covered = true; break; }
        }
        if (!covered) {
          holes++;
          holeAt ??= `${Math.round(px)},${Math.round(pz)}`;
        }
      }
    }
  }
  // Trenches: ground more than 2 m below a deck end within 6 m of it, outside water.
  const endKeys = new Set<string>();
  let trenches = 0;
  let trenchAt: string | undefined;
  for (const road of sr) {
    for (const e of [0, 1] as const) {
      // The seam end sits over the lake on the core's side; the core audit covers its terrain.
      if (road.joinCore[e]) continue;
      const i = e === 0 ? 0 : road.pts.length - 1;
      const [x, z] = road.pts[i];
      const k = endKey(x, z);
      if (endKeys.has(k)) continue;
      endKeys.add(k);
      if (grid.water[cellIndex(x, z)]) continue;
      for (let a = 0; a < 8; a++) {
        for (const r of [3, 6]) {
          const px = x + Math.cos((a * Math.PI) / 4) * r;
          const pz = z + Math.sin((a * Math.PI) / 4) * r;
          if (grid.water[cellIndex(px, pz)]) continue;
          if (road.heights[i] - sampleRegion(grid, px, pz) > 2) {
            trenches++;
            trenchAt ??= `${Math.round(x)},${Math.round(z)}`;
          }
        }
      }
    }
  }
  let wet = 0;
  let total = 0;
  for (const road of floating) {
    for (const [x, z] of road.pts) {
      total++;
      if (grid.water[cellIndex(x, z)]) wet++;
    }
  }
  let clearance = Infinity;
  for (const road of highrise) {
    for (let i = 0; i < road.pts.length; i++) {
      const [x, z] = road.pts[i];
      if (x < SR520_CHANNEL_X || !grid.water[cellIndex(x, z)]) continue;
      clearance = Math.min(clearance, road.heights[i] - LAKE_LEVEL - SR520_EAST_STRUCTURE);
    }
  }
  const clear = Number.isFinite(clearance) ? `${clearance.toFixed(1)} m` : 'n/a';
  return `SR 520 Evergreen Point: ways ${ways.join(',')} floating ${(lengthOf(floating) / 1000).toFixed(2)} km (real 2.35), `
    + `deck ${built.toFixed(2)}/${(LAKE_LEVEL + SR520_FREEBOARD).toFixed(2)} m (built/real), east clear ${clear} (real ${SR520_EAST_CLEARANCE}), `
    + `seam ${seam.toFixed(2)} m, joints ${jointMax.toFixed(2)} m max (${jointOver} over 0.1), holes ${holes}/${samples}${holeAt ? ` (first ${holeAt})` : ''}, `
    + `trenches ${trenches}${trenchAt ? ` (first ${trenchAt})` : ''}, water ${total ? Math.round((wet / total) * 100) : 0}%`;
}

// ---------- packing ----------
const TILE = 300;

/** Sort a soup's triangles into 300 m tiles: one buffer set plus a tile table. */
function packLayer(name: string, soup: Soup, range: number, receiveShadow: boolean, collide: RegionLayer['collide']): { layer: RegionLayer & { pos: Float32Array; col: Uint8Array; idx: Uint32Array; tiles: Float32Array }; collideTiles: number[] } {
  const p = soup.pos;
  const byTile = new Map<string, number[]>();
  for (let t = 0; t < soup.idx.length; t += 3) {
    const [a, b, c] = [soup.idx[t] * 3, soup.idx[t + 1] * 3, soup.idx[t + 2] * 3];
    const key = `${Math.floor((p[a] + p[b] + p[c]) / 3 / TILE)},${Math.floor((p[a + 2] + p[b + 2] + p[c + 2]) / 3 / TILE)}`;
    const list = byTile.get(key);
    if (list) list.push(t);
    else byTile.set(key, [t]);
  }
  const idx = new Uint32Array(soup.idx.length);
  const tiles: number[] = [];
  const collideTiles: number[] = [];
  let at = 0;
  let tileIndex = 0;
  for (const tris of byTile.values()) {
    const start = at;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (const t of tris) {
      for (let k = 0; k < 3; k++) {
        const v = soup.idx[t + k];
        idx[at++] = v;
        for (let d = 0; d < 3; d++) {
          min[d] = Math.min(min[d], p[v * 3 + d]);
          max[d] = Math.max(max[d], p[v * 3 + d]);
        }
      }
    }
    tiles.push(start, at - start, min[0], min[1], min[2], max[0], max[1], max[2], range);
    const hit = typeof collide === 'boolean' ? collide : collide(min[0], min[2], max[0], max[2]);
    if (hit) collideTiles.push(tileIndex);
    tileIndex++;
  }
  return {
    layer: {
      name,
      soup,
      range,
      receiveShadow,
      collide,
      pos: new Float32Array(p),
      col: new Uint8Array(soup.col),
      idx,
      tiles: new Float32Array(tiles),
    },
    collideTiles,
  };
}

// ---------- the build ----------
export interface RegionBuild {
  layers: (RegionLayer & { pos: Float32Array; col: Uint8Array; idx: Uint32Array; tiles: Float32Array })[];
  collideTiles: number[][];
  lakes: Ring[];
  lakeLevel: number;
  lamps: RegionLamp[];
  signs: RegionSign[];
  streets: StreetNetwork;
  /** Ground height at a point, after water and road carving: far buildings stand on it. */
  groundAt(x: number, z: number): number;
  /** Is a point inside REGION and outside the core grid? */
  inside(x: number, z: number): boolean;
  /** Is a point within `radius` of a drivable region road? */
  nearRoad(x: number, z: number, radius: number): boolean;
  /** Ground tint at a point, for stitching the far field's underlap to the region. */
  colorAt(x: number, z: number, h: number): THREE.Color;
  summary: string;
  roads: RegRoad[];
  debug: { roads: number; km: number; bridges: number; tunnels: number; barricaded: number; joined: number; nearCoreEnds: number };
}

/** `solver`: every road height from the one network solve (ROAD_SOLVER=1, scripts/lib/heights-roads.ts). */
export async function buildRegion(coreTerrain: Float32Array, coreRoads: Road[], coreLakes: Ring[], coreGround: Uint8Array, solver = false): Promise<RegionBuild> {
  const t0 = performance.now();
  const [osm, dem] = await Promise.all([loadRegionOsm(), loadRegionDem()]);
  const water = regionLakes(osm, dem, coreLakes);
  // Core lakes carry Lake Union and now Lake Washington; the region's own surfaces are the
  // remaining lakes, and every feature's inner rings are island holes.
  const lakeRings = [...coreLakes, ...water.features.flatMap((f) => f.outer)];
  const grid = buildRegionGrid(dem, coreTerrain, lakeRings, water.holes);


  const roads = selectRoads(osm, coreRoads);
  // The floating span is the part of the named floating bridges whose whole run sits over the
  // lake mask. I-90's approach viaducts share the names but descend from the tunnel portals out
  // over the lake to I90_FLOAT_WEST_X, so they stay ordinary bridges pinned to the floating level
  // at their lake end. SR 520 is split at the east transition, so only the true floating span
  // (west of it) rides the lake.
  for (const road of roads) {
    if (!road.bridge) continue;
    const i90 = /Murrow|Hadley/.test(road.name);
    const sr520 = isSr520Bridge(road);
    if (!i90 && !sr520) continue;
    let wet = 0;
    for (const [x, z] of road.pts) if (grid.water[cellIndex(x, z)]) wet++;
    if (wet < road.pts.length * 0.85) continue;
    if (sr520 && roadMid(road)[0] > SR520_EAST_X - 0.5) continue;
    if (i90 && roadMid(road)[0] < I90_FLOAT_WEST_X) continue;
    road.floating = true;
  }
  const joined = joinCore(roads, coreRoads);
  let jointsHealed = 0;
  if (solver) solveRegionNetwork(grid, roads);
  else {
    solveGroundRoads(grid, roads);
    blendPins(roads);
    // Ground road profiles are pinned at their own endpoints; solveDecks fills deck and tunnel
    // profiles and cuts the ground out beneath every deck.
    jointsHealed = solveDecks(grid, roads);
  }
  const jointsRemaining = countJointSteps(roads);
  markBarricades(roads);
  const removedBarricades = removeCrossLaneBarricades(roads);
  // An end this close to AREA that could not find its core continuation will strand the player
  // at a barricade in sight of the city; say so rather than leaving it to be discovered.
  for (const road of roads) {
    for (const e of [0, 1] as const) {
      const [x, z] = road.pts[e === 0 ? 0 : road.pts.length - 1];
      if (!atCoreSeam(x, z, 40)) continue;
      if (!road.joinCore[e] && road.barricade[e]) console.log(`region core edge unresolved: ${road.label || road.name || road.way.tags.highway} way ${road.way.id} ${e ? 'end' : 'start'} at ${Math.round(x)},${Math.round(z)}`);
    }
  }
  // fill any heights that the solve skipped (a road with a single point, or an ended run)
  for (const road of roads) if (road.heights.length !== road.pts.length) road.heights = road.pts.map(([x, z]) => sampleRegion(grid, x, z));

  const top = new Soup();
  const marks = new Soup();
  const structures = new Soup();
  const walls = new Soup();
  const glow = new Soup();
  const ground = new Soup();
  const signs: RegionSign[] = [];
  const lamps: RegionLamp[] = [];
  const mouths = tunnelMouths(roads);
  // OSM splits the long bores into short ways, so the joins-ground heuristic misses the real
  // Mount Baker headwalls. Place them at the two extremes of the named tunnel run.
  for (const road of roads) {
    if (!road.tunnel || !/Mount Baker Ridge Tunnel/.test(road.name)) continue;
    for (const e of [0, 1] as const) {
      const i = e === 0 ? 0 : road.pts.length - 1;
      const [x, z] = road.pts[i];
      if (x > 2400 && x < 3300) continue;
      if (mouths.some((m) => dist2(m.x, m.z, x, z) < 12)) continue;
      // An end another named bore way also ends at is an interior OSM joint, not a portal.
      if (roads.some((o) => o !== road && o.tunnel && /Mount Baker Ridge Tunnel/.test(o.name) && [o.pts[0], o.pts[o.pts.length - 1]].some(([ox, oz]) => dist2(ox, oz, x, z) < 12))) continue;
      const j = e === 0 ? Math.min(1, road.pts.length - 1) : Math.max(0, road.pts.length - 2);
      const len = dist2(x, z, road.pts[j][0], road.pts[j][1]) || 1;
      mouths.push({
        road, index: roads.indexOf(road), e, x, z,
        dx: e === 0 ? (x - road.pts[j][0]) / len : (road.pts[j][0] - x) / len,
        dz: e === 0 ? (z - road.pts[j][1]) / len : (road.pts[j][1] - z) / len,
        half: road.width / 2,
      });
    }
  }

  // Road surfaces, barriers and markings. Barriers test the finished road index so ramps leave
  // their merge gap open; the index has every deck by now.
  const fullIndex = new RoadIndex();
  roads.forEach((road, i) => fullIndex.add(road, i));
  const roadEnds: { x: number; z: number; r: number; h: number; road: number }[] = [];
  roads.forEach((road, i) => {
    for (const e of [0, 1] as const) {
      const k = e === 0 ? 0 : road.pts.length - 1;
      roadEnds.push({ x: road.pts[k][0], z: road.pts[k][1], r: road.width / 2, h: road.heights[k] ?? 0, road: i });
    }
  });
  const protectedEdgeStations = protectLowerNeighbourEdges(roads, fullIndex, walls);
  const sr520North = sr520NorthDeck(roads);
  const bores = roads.filter((r) => r.tunnel && r.layer <= -2);
  roads.forEach((road, roadIndex) => {
    addRoadSurface(road, top, marks, structures, roadIndex, grid);
    addBarriers(road, roadIndex, walls, fullIndex, roadEnds, []);
    addPiers(road, structures, fullIndex, grid);
    addTruss(road, structures);
    addPontoons(road, structures);
    if (sr520North.has(road)) {
      addSr520Median(road, structures);
      addSr520Path(road, structures);
    }
    if (road.tunnel && road.layer <= -2) { walls.kind = 'tunnel'; walls.road = roadIndex; addTunnel(road, walls, glow, bores); }
    if (road.kind !== 'street') addLamps([road], lamps);
    for (const e of [0, 1] as const) if (road.barricade[e]) addBarricade(road, e, walls, signs);
  });
  addSr520Pontoons(roads, sr520North, structures);
  addSr520Sentinels(roads, sr520North, structures, glow);
  for (const mouth of mouths) addPortal(mouth, walls, grid);
  addI90Lid(osm, roads, structures, walls);
  addSigns(roads, osm, signs);

  // Ground: 150 m tiles, fine near roads, coarser away, with skirts and the core rim.
  const nearRoad = makeRoadDistance(roads);
  const boreLift = makeBoreLift(roads, mouths);
  const tintAt = await makeGroundTint(osm.ways, roads, coreGround);
  const groundAt = (x: number, z: number) => sampleRegion(grid, x, z);
  for (let tz = REG_Z0; tz < REG_Z1; tz += 150) {
    for (let tx = REG_X0; tx < REG_X1; tx += 150) {
      const mx = tx + 75;
      const mz = tz + 75;
      if (insideCorePad(mx, mz, 40)) continue;
      const d = nearRoad(mx, mz);
      const nearCore = tx < X1 + 60 && tx + 150 > X0 - 60 && tz < Z1 + 60 && tz + 150 > Z0 - 60;
      const step = nearCore || d < 55 ? 10 : d < 230 ? 20 : 40;
      // A tile on a rectangle's edge is cut to the rectangle; one on a border between two is
      // emitted as a piece of each. The far field draws everything outside the union.
      for (const r of REG_RECTS) {
        const x0 = Math.max(r.x0, tx);
        const x1 = Math.min(r.x1, tx + 150);
        const z0 = Math.max(r.z0, tz);
        const z1 = Math.min(r.z1, tz + 150);
        if (x1 - x0 < 1 || z1 - z0 < 1) continue;
        addGroundTile(ground, grid, x0, z0, x1, z1, step, mouths, tintAt, nearRoad, boreLift);
      }
    }
  }
  addCoreRim(ground, grid, coreTerrain, coreGround, tintAt);
  for (const mouth of mouths) addMouthFloor(ground, mouth, tintAt);

  // Ground colliders only under tiles a road actually crosses: the car cannot leave the roads
  // anywhere else (barriers and barricades close every run end).
  const groundCollide = (minX: number, minZ: number, maxX: number, maxZ: number) => {
    const cx = (minX + maxX) / 2;
    const cz = (minZ + maxZ) / 2;
    if (mouths.some((m) => dist2(cx, cz, m.x, m.z) < 70)) return false;
    return nearRoad(cx, cz) < 250;
  };
  // The bore shell is drawn from the structures layer; wall-tile colliders near a tunnel are
  // turned off because a trimesh tile boundary inside a 10 m tube can otherwise form a phantom
  // cross-wall. Barriers outside the bore keep their colliders.
  const tunnelBoxes = roads
    .filter((r) => r.tunnel && r.layer <= -2)
    .map((r) => {
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (const [x, z] of r.pts) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
      const pad = r.width / 2 + 4;
      return { x0: x0 - pad, x1: x1 + pad, z0: z0 - pad, z1: z1 + pad };
    });
  const tileTouchesTunnel = (x0: number, z0: number, x1: number, z1: number) =>
    tunnelBoxes.some((b) => x1 >= b.x0 && x0 <= b.x1 && z1 >= b.z0 && z0 <= b.z1);
  // The lane sweep is the acceptance gate: any barrier triangle it finds in a live lane is
  // banned, the barrier layer is laid again around the opening, and the sweep runs again. This
  // is what turns an overlapping carriageway at a merge from a wall across a lane into a mouth.
  const barrierBans = new Map<number, BarrierBan[]>();
  let laneAudit = auditLaneClearance(roads, walls);
  for (let pass = 0; pass < 3 && laneAudit.offenders.length; pass++) {
    const tried = laneAudit.offenders.length;
    for (const hit of laneAudit.offenders) {
      const road = roads[hit.road];
      if (!road) continue;
      let best = 0;
      let bestD = Infinity;
      for (let i = 0; i < road.pts.length; i++) {
        const d = dist2(road.pts[i][0], road.pts[i][1], hit.x, hit.z);
        if (d < bestD) { bestD = d; best = i; }
      }
      const [nx, nz] = stationNormal(road, best);
      const side: 1 | -1 = (hit.x - road.pts[best][0]) * nx + (hit.z - road.pts[best][1]) * nz >= 0 ? 1 : -1;
      const list = barrierBans.get(hit.road) ?? [];
      let ban = list.find((b) => b.side === side);
      if (!ban) {
        ban = { side, stations: new Uint8Array(road.pts.length) };
        list.push(ban);
        barrierBans.set(hit.road, list);
      }
      // A barrier span is one 6 m segment: ban the stations within 10 m of the offending
      // triangle so the rebuilt wall ends clear of the lane, not on its edge.
      for (let i = Math.max(0, best - 2); i <= Math.min(road.pts.length - 1, best + 2); i++) {
        if (dist2(road.pts[i][0], road.pts[i][1], hit.x, hit.z) < 10) ban.stations[i] = 1;
      }
    }
    removeTrianglesByKind(walls, 'barrier');
    roads.forEach((road, i) => addBarriers(road, i, walls, fullIndex, roadEnds, barrierBans.get(i) ?? []));
    laneAudit = auditLaneClearance(roads, walls);
    console.log(`region barrier sweep pass ${pass + 1}: ${tried} lane tris reopened, ${laneAudit.offenders.length} left`);
  }
  console.log(`region lane audit: ${Object.entries(laneAudit.counts).map(([k, v]) => `${k} ${v}`).join(', ') || 'clear'}${laneAudit.samples.length ? ` — ${laneAudit.samples.join(' | ')}` : ''}`);
  console.log(auditSr520(roads, top, grid));
  const tunnelMoved = moveVisualKind(walls, structures, 'tunnel');
  console.log(`region tunnel shell visualised: ${tunnelMoved} tris`);
  const layers = [
    packLayer('ground', ground, 2800, true, groundCollide),
    packLayer('roads', top, 2600, true, true),
    packLayer('marks', marks, 2600, false, false),
    packLayer('structures', structures, 2600, true, false),
    packLayer('walls', walls, 2600, true, (x0, z0, x1, z1) => !tileTouchesTunnel(x0, z0, x1, z1)),
    packLayer('glow', glow, 1800, false, false),
  ];

  // Region street network: names for the HUD, wide simplification for cheap map JSON. Ranks are
  // 1 so traffic (which needs k >= 2) stays on the core streets until the phase-4 freeway pass.
  const streets = exportRegionStreets(roads);
  let km = 0;
  for (const road of roads) km += cumulative(road.pts)[road.pts.length - 1];
  const barricaded = roads.reduce((n, r) => n + (r.barricade[0] ? 1 : 0) + (r.barricade[1] ? 1 : 0), 0);
  const nearCoreEnds = roads.reduce((n, r) => {
    let c = n;
    for (const e of [0, 1] as const) {
      const [x, z] = r.pts[e === 0 ? 0 : r.pts.length - 1];
      if (atCoreSeam(x, z, 40)) c++;
    }
    return c;
  }, 0);
  const lakeNames = water.features.map((f) => f.name || 'unnamed').join(', ');
  const summary = `region: ${roads.length} roads (${(km / 1000).toFixed(1)} km, ${roads.filter((r) => r.bridge).length} bridges, `
    + `${roads.filter((r) => r.tunnel).length} tunnels, ${roads.filter((r) => r.floating).length} floating), ${barricaded} barricades, `
    + `${joined} joins to the core (${nearCoreEnds} road ends near the boundary), `
    + `joint steps ${jointsHealed} fixed / ${jointsRemaining} remaining, ${removedBarricades} cross-lane barricades removed, `
    + `${protectedEdgeStations} lower-neighbour edge rails, `
    + `${water.features.length} lakes (${lakeNames}), ${signs.length} signs, ${lamps.length} lamps, `
    + `${(ground.triCount / 1000).toFixed(0)}k ground tris, ${(top.triCount / 1000).toFixed(0)}k road tris, ${(walls.triCount / 1000).toFixed(0)}k wall tris `
    + `in ${((performance.now() - t0) / 1000).toFixed(1)}s`;

  return {
    layers: layers.map((l) => l.layer),
    collideTiles: layers.map((l) => l.collideTiles),
    lakes: water.features.flatMap((f) => f.outer),
    lakeLevel: water.lakeLevel,
    lamps,
    signs,
    streets,
    groundAt,
    inside: (x, z) => insideRegion(x, z) && !insideCore(x, z),
    nearRoad: (x, z, radius) => nearRoad(x, z) <= radius,
    colorAt: (x, z, h) => tintAt(x, z, h, 0),
    summary,
    roads,
    debug: {
      roads: roads.length,
      km,
      bridges: roads.filter((r) => r.bridge).length,
      tunnels: roads.filter((r) => r.tunnel).length,
      barricaded,
      joined,
      nearCoreEnds,
    },
  };
}

// ---------- street network export ----------
const ABBREV: [RegExp, string][] = [
  [/\bNorth\b/g, 'N'], [/\bSouth\b/g, 'S'], [/\bEast\b/g, 'E'], [/\bWest\b/g, 'W'],
  [/\bStreet\b/g, 'St'], [/\bAvenue\b/g, 'Ave'], [/\bPlace\b/g, 'Pl'], [/\bBoulevard\b/g, 'Blvd'],
  [/\bDrive\b/g, 'Dr'], [/\bRoad\b/g, 'Rd'], [/\bNortheast\b/g, 'NE'], [/\bNorthwest\b/g, 'NW'],
  [/\bSoutheast\b/g, 'SE'], [/\bSouthwest\b/g, 'SW'], [/\bMemorial\b/g, 'Mem'],
];
const signText = (name: string) => ABBREV.reduce((s, [re, sub]) => s.replace(re, sub), name);

function exportRegionStreets(roads: RegRoad[]): StreetNetwork {
  const names: string[] = [];
  const index = new Map<string, number>();
  const out: StreetNetwork['roads'] = [];
  for (const road of roads) {
    const raw = road.kind === 'street' ? road.name : road.label || road.name;
    const label = raw ? signText(raw) : '';
    let n = -1;
    if (label) {
      if (!index.has(label)) {
        index.set(label, names.length);
        names.push(label);
      }
      n = index.get(label)!;
    }
    const p: number[] = [];
    for (let i = 0; i < road.pts.length; i++) {
      if (i > 0 && i + 1 < road.pts.length) {
        const [ax, az] = road.pts[i - 1];
        const [bx, bz] = road.pts[i + 1];
        const len = Math.hypot(bx - ax, bz - az) || 1;
        const d = Math.abs((bx - ax) * (az - road.pts[i][1]) - (ax - road.pts[i][0]) * (bz - az)) / len;
        if (d < 1.2 && i % 3 !== 0) continue;
      }
      p.push(Math.round(road.pts[i][0] * 10) / 10, Math.round(road.pts[i][1] * 10) / 10);
    }
    out.push({ n, k: 1, w: Math.round(road.width * 10) / 10, b: road.bridge ? 1 : 0, o: road.oneway ? 1 : 0, h: road.highway, p });
  }
  return { names, roads: out };
}

