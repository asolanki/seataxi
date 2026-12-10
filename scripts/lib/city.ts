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
import { BuildingUse, RoofKind, type BuildingRecord } from './buildingdata.ts';
import { houseRidge, roofFromPhoto, wallFromRecord } from './buildinglook.ts';
import {
  CELL, COLS, hash01, MeshData, mulberry32, pointInRing, project, ringBounds, ROWS, sampleGrid, SEABED, signedArea, wayRing, X0, Z0,
  type OsmData, type OsmRelation, type OsmWay, type Ring, type Tags,
} from './mapdata.ts';
import { ARENA, blockText, inArea, LANDMARK_CLEARINGS, LANDMARK_WAYS, MASSINGS, SPHERES, type Massing } from './landmarks.ts';
import { downtownStructures, TOWER_WAYS, type Piece, type PieceFacade } from './downtown.ts';
import { poiSigns } from './routes.ts';
import { speciesOf } from './species.ts';
import { treeShape } from './scenery.ts';
import { drawFacade, recordedWall, type FacadeAssignment, type FacadeGround } from './facades.ts';
import { alongStart, type Road } from './streets.ts';
import { CELL_TREE_KEEP, OWNER } from './lattice.ts';

/** Hand-built massings by the OSM way they stand in for. */
const MASSING = new Map(MASSINGS.map((m) => [m.way, m]));

// ---------- districts ----------
/** `pier`: anything standing over the bay, whatever neighborhood it faces. */
type District = 'market' | 'waterfront' | 'pier' | 'pioneer' | 'downtown' | 'slu' | 'belltown' | 'capitol' | 'firsthill' | 'central' | 'east' | 'university' | 'center';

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
  // North Capitol Hill: Volunteer Park, Lake View Cemetery, the top of 15th and Broadway.
  // Without this seed the new north strip took its labels and palette from Eastlake, which
  // starts at the lake two kilometres away.
  { d: 'capitol', x: 1480, z: -2180, maxR: 1100 },
  { d: 'firsthill', x: 720, z: 430 },
  // The Central District: 23rd/Union, 23rd/Cherry (Garfield) and the Yesler slope at Pratt Park.
  // The centers sit east of Miller Park so Capitol Hill keeps the blocks north of Madison.
  { d: 'central', x: 2310, z: 80 },
  { d: 'central', x: 2450, z: 620 },
  { d: 'central', x: 2320, z: 1120 },
  // The long east slope from 23rd Ave to Lake Washington: Madison Valley's cafés, the
  // Arboretum's south woods, Madrona's 34th Ave strip, Leschi and Madison Park. These blocks
  // are older and greener than the Central District's, and they had no palette of their own.
  // Capped so the palette starts at MLK, not five blocks west of it.
  { d: 'east', x: 2980, z: -1200, maxR: 700 },
  { d: 'east', x: 3420, z: 120, maxR: 700 },
  { d: 'east', x: 3480, z: 1020, maxR: 700 },
  { d: 'east', x: 4040, z: -2420, maxR: 700 },
  // Seattle University's red-brick quad, capped so First Hill's hospitals keep their own palette.
  { d: 'university', x: 1250, z: 500, maxR: 300 },
  { d: 'center', x: -1290, z: -900 },
];

/** brickShare: odds an untagged low-rise is brick (default 12% per brick colour). */
interface Palette { walls: string[]; brick: string[]; brickShare?: number; glass: number; awnings: string[] | null }

const DISTRICT_STYLE: Record<District, Palette> = {
  // Pike Place: cream and white stucco with red and green awnings.
  market: { walls: ['#ece4cf', '#e2d7bd', '#f1ede3', '#d9cdb2', '#c9cfba'], brick: ['#a5614a', '#94523e'], glass: 0.05, awnings: ['#b0302b', '#3f6e4a', '#b0302b'] },
  waterfront: { walls: ['#7d3f34', '#8f4a3a', '#6a5a4c', '#a05a44', '#c9c0ae'], brick: ['#8f4a3a'], glass: 0.15, awnings: null },
  // Pier sheds (54–57, the Aquarium): painted timber in white, pale grey and sea green, never brick.
  pier: { walls: ['#e8e4d8', '#d9dad3', '#c3cfc6', '#b4c3bb', '#e2dccb'], brick: ['#8f4a3a'], brickShare: 0, glass: 0.05, awnings: null },
  pioneer: { walls: ['#9c5a44', '#a9694f', '#8b4a38', '#b07a5a', '#c8b48f'], brick: ['#9c5a44', '#8b4a38', '#a9694f'], glass: 0.08, awnings: ['#2f3a40', '#5d2622', '#3f5a3a'] },
  downtown: { walls: ['#8d9aa3', '#6f8797', '#5d7b8c', '#a9b3b8', '#c4c1b8', '#4d5a66'], brick: ['#9c6650'], glass: 0.65, awnings: null },
  slu: { walls: ['#7d8f98', '#9aa8ad', '#5f7482', '#b6bcb8', '#6d7d86'], brick: ['#a0634c'], glass: 0.55, awnings: null },
  belltown: { walls: ['#b79a86', '#6f7f8a', '#c2b6a4', '#9fa7a3', '#8f4a3a'], brick: ['#9c5a44', '#8f4a3a'], glass: 0.35, awnings: ['#2f3a40', '#7a2a2a', '#2f4f7a'] },
  capitol: { walls: ['#cbb79a', '#d8cbb2', '#b8c0bd', '#e2dccb', '#9aa7a2'], brick: ['#9c5a44', '#b07a5a', '#8b4a38', '#7a4a3c'], glass: 0.12, awnings: ['#2f3a40', '#7a2a2a', '#3f6e4a', '#2f4f7a', '#8a6a2a'] },
  // The Central District is older houses and small apartment blocks: painted shingle in
  // greens, blues and creams, with the brick churches and 1960s apartments between them.
  central: { walls: ['#cfc5ab', '#bfc8bd', '#a8b6b8', '#ded1b6', '#c3a58e', '#9fae9c', '#d8c8a8', '#b89a86'], brick: ['#8c5a46', '#a06a4f', '#7a4a3c'], brickShare: 0.24, glass: 0.05, awnings: ['#2f3a40', '#7a2a2a', '#3f6e4a', '#8a6a2a'] },
  // Madison Valley, Madrona, Leschi: painted clapboard and shingle under big trees, with a
  // brick commercial block on 34th and the Madison Valley cafés. Cooler and greener than the
  // Central District's stock, and nearly all low-rise.
  east: { walls: ['#c3c8b4', '#a9b8b0', '#cfc5a8', '#b8c3c8', '#d8cdb6', '#a88f7c', '#8f9e8c'], brick: ['#8c5a46', '#a06a4f', '#7a4a3c'], brickShare: 0.16, glass: 0.05, awnings: ['#2f3a40', '#7a2a2a', '#3f6e4a', '#2f4f7a', '#8a6a2a'] },
  // Seattle University's campus is red brick collegiate gothic and mid-century brick; it read
  // as First Hill's grey concrete until its own capped palette.
  university: { walls: ['#b8846a', '#c9a68a', '#a86a52', '#d8c8b0', '#9c7a62'], brick: ['#9c4f3a', '#8a4432', '#a85c44', '#7c3e30'], brickShare: 0.55, glass: 0.08, awnings: null },
  firsthill: { walls: ['#c4b8a4', '#b9c2c2', '#9aa39c', '#d8d0c0'], brick: ['#a9684f', '#8a5a46'], glass: 0.25, awnings: null },
  center: { walls: ['#c9c2b2', '#a8b0ae', '#8f9a9c', '#d6cdb8', '#7d8a8e'], brick: ['#9c6650'], glass: 0.4, awnings: null },
};

const DISTRICT_LABEL: Record<District, string> = {
  market: 'Pike Place Market', waterfront: 'Waterfront', pier: 'Waterfront', pioneer: 'Pioneer Square', downtown: 'Downtown',
  slu: 'Denny Triangle', belltown: 'Belltown', capitol: 'Capitol Hill', firsthill: 'First Hill', central: 'Central District', east: 'Madrona', university: 'Seattle University', center: 'Seattle Center',
};

/**
 * Neighborhood seeds for the HUD: the core's are the same nearest-center rule the building
 * styles use. They have no range of their own (the lookup caps them), so the region's names and
 * the water between them are their own seeds; "Seattle" is the broad fallback so no drivable
 * point is left unnamed.
 */
export const NEIGHBORHOODS = [
  // The east palette's centers are styling anchors only; its named seeds below are the HUD
  // names, so a Madison Valley address never reads "Madrona" from a shared coordinate.
  ...DISTRICT_CENTERS.filter((c) => c.d !== 'east').map((c) => ({ name: DISTRICT_LABEL[c.d], x: c.x, z: c.z, maxR: c.maxR })),
  { name: 'Lake Union', x: 0, z: -1900, maxR: 900 },
  { name: 'Eastlake', x: 544, z: -3303, maxR: 1100 },
  // North of the Ship Canal. The new area reads as its own places: Fremont and Wallingford on
  // their commercial spines, the U District and the campus, Montlake below the cut, the park on
  // the lake's north shore. Laurelhurst's centre (x 4230) is 50 m outside AREA's east edge, so
  // it is deliberately not a seed; the east edge stays Union Bay water.
  { name: 'Fremont', x: -1217, z: -4187, maxR: 950 },
  { name: 'Wallingford', x: -44, z: -5189, maxR: 1050 },
  { name: 'U District', x: 1544, z: -5393, maxR: 1500 },
  { name: 'University of Washington', x: 1930, z: -4748, maxR: 800 },
  { name: 'Montlake', x: 2302, z: -3181, maxR: 750 },
  { name: 'Gas Works Park', x: -86, z: -3636, maxR: 380 },
  { name: 'Lake Union north shore', x: 446, z: -3748, maxR: 650 },
  { name: 'Union Bay', x: 3130, z: -4248, maxR: 900 },
  // The park, its cemetery and Roanoke Park are their own places to a local, not "Eastlake".
  // The east slope keeps its own names: a Madison Valley address is not "Central District",
  // and the Arboretum, Madrona and Leschi are distinct places to a local.
  { name: 'Madison Valley', x: 2980, z: -1200, maxR: 780 },
  { name: 'Washington Park Arboretum', x: 3250, z: -2400, maxR: 950 },
  { name: 'Madrona', x: 3420, z: 100, maxR: 720 },
  { name: 'Leschi', x: 3480, z: 1000, maxR: 700 },
  { name: 'Madison Park', x: 4040, z: -2420, maxR: 600 },
  { name: 'Volunteer Park', x: 1320, z: -2020, maxR: 560 },
  { name: 'Lake View Cemetery', x: 1413, z: -2432, maxR: 360 },
  { name: 'Roanoke Park', x: 1068, z: -2724, maxR: 280 },
  // The Ship Canal Bridge crosses the Roanoke/Portage Bay end of the lake.
  { name: 'Portage Bay', x: 900, z: -3400, maxR: 1300 },
  { name: 'U District', x: 1500, z: -5200, maxR: 1800 },
  { name: 'Judkins Park', x: 2260, z: 2500, maxR: 1300 },
  { name: 'Mount Baker', x: 2700, z: 2500, maxR: 1300 },
  { name: 'Lake Washington', x: 5200, z: 2600, maxR: 2300 },
  { name: 'Mercer Island', x: 7300, z: 2900, maxR: 3000 },
  // South of Pioneer Square, inside AREA since it reached S Lander St: the International District
  // round Hing Hay Park, Little Saigon at 12th and Jackson, the stadiums, SoDo's warehouse grid,
  // and North Beacon Hill along Beacon Ave S (its seed moved up the hill from Rainier Ave S).
  { name: 'Chinatown-International District', x: 650, z: 1590, maxR: 550 },
  { name: 'Little Saigon', x: 1260, z: 1530, maxR: 380 },
  { name: 'Stadium District', x: 130, z: 2150, maxR: 450 },
  { name: 'SoDo', x: -60, z: 3100, maxR: 1100 },
  { name: 'Beacon Hill', x: 1500, z: 2800, maxR: 1300 },
  { name: 'Seattle', x: 500, z: 200, maxR: 20000 },
];

export const districtAt = (x: number, z: number): District => {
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
/**
 * `data`: the footprint's measured record (lidar, NAIP, assessor), when buildings.bin has one.
 * `facade`: its facade zone's key and record (facades.ts), inside a facade zone.
 */
export interface Footprint { outer: Ring; holes: Ring[]; tags: Tags; id: number; data?: BuildingRecord; facade?: FacadeAssignment }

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
    // `building:part=no` (MoPOP's outline) says it is not a part.
    if (w.tags['building:part'] && w.tags['building:part'] !== 'no') parts.push({ outer: ring, holes: [], tags: w.tags, id: w.id });
    else if (w.tags.building && w.tags.building !== 'no') outlines.push({ outer: ring, holes: [], tags: w.tags, id: w.id });
  }
  for (const rel of relations) {
    if (!rel.tags.building && !rel.tags['building:part']) continue;
    const holes = relationRings(rel, byId, nodes, 'inner');
    for (const outer of relationRings(rel, byId, nodes, 'outer')) {
      const f: Footprint = { outer, holes: holes.filter((h) => pointInRing(h[0][0], h[0][1], outer)), tags: rel.tags, id: rel.id };
      (rel.tags['building:part'] ? parts : outlines).push(f);
    }
  }
  fitPartsToOutlines(outlines, parts);
  return { outlines, parts };
}

/** A part vertex this close (m) to its outline's ring counts as on it. */
const PART_ON_OUTLINE = 0.5;
/**
 * Part vertices this far (m) at most past their outline are mapping slop, brought back onto it; a
 * part reaching farther (a wing, a skybridge drawn past the outline) leaves its building as mapped.
 */
const PART_SNAP = 3.5;

/** The point of a ring's edges nearest (x, z), and its distance. */
function nearestOnRing(x: number, z: number, ring: Ring): { p: [number, number]; d: number } {
  let best: { p: [number, number]; d: number } = { p: ring[0], d: Infinity };
  for (let i = 0; i < ring.length; i++) {
    const [ax, az] = ring[i];
    const [bx, bz] = ring[(i + 1) % ring.length];
    const vx = bx - ax;
    const vz = bz - az;
    const t = THREE.MathUtils.clamp(((x - ax) * vx + (z - az) * vz) / (vx * vx + vz * vz || 1), 0, 1);
    const p: [number, number] = [ax + vx * t, az + vz * t];
    const d = Math.hypot(p[0] - x, p[1] - z);
    if (d < best.d) best = { p, d };
  }
  return best;
}

/**
 * Simple 3D Buildings: parts lie within their building's outline. Where a part's vertices stray a
 * little past it (the Augusta's parts reach 2.9 m past an outline drawn clear of NE 40th Alley,
 * standing a wall in the alley's lane), they come back onto the outline. Every part of a building
 * moves or none does, so stacked parts keep resting on each other. Its outline is the one holding
 * most of its vertices.
 */
function fitPartsToOutlines(outlines: Footprint[], parts: Footprint[]) {
  const bounds = outlines.map((o) => ringBounds(o.outer));
  const fits = new Map<Footprint, { part: Footprint; strays: boolean }[]>();
  const wild = new Set<Footprint>();
  for (const part of parts) {
    const b = ringBounds(part.outer);
    let owner: Footprint | undefined;
    let ownerIn = 0;
    let ownerArea = Infinity;
    for (let i = 0; i < outlines.length; i++) {
      const ob = bounds[i];
      if (b.maxX < ob.minX || b.minX > ob.maxX || b.maxZ < ob.minZ || b.minZ > ob.maxZ) continue;
      const ring = outlines[i].outer;
      const inside = part.outer.filter(([x, z]) => pointInRing(x, z, ring) || nearestOnRing(x, z, ring).d < PART_ON_OUTLINE).length;
      if (inside * 2 <= part.outer.length || inside < ownerIn) continue;
      const area = Math.abs(signedArea(ring));
      if (inside === ownerIn && area >= ownerArea) continue;
      owner = outlines[i];
      ownerIn = inside;
      ownerArea = area;
    }
    if (!owner) continue;
    let reach = 0;
    for (const [x, z] of part.outer) if (!pointInRing(x, z, owner.outer)) reach = Math.max(reach, nearestOnRing(x, z, owner.outer).d);
    if (reach > PART_SNAP) wild.add(owner);
    const list = fits.get(owner) ?? [];
    list.push({ part, strays: reach > PART_ON_OUTLINE });
    fits.set(owner, list);
  }
  for (const [owner, list] of fits) {
    if (wild.has(owner)) continue;
    for (const { part, strays } of list) {
      if (!strays) continue;
      const ring: Ring = [];
      for (const [x, z] of part.outer) {
        const p: [number, number] = pointInRing(x, z, owner.outer) ? [x, z] : nearestOnRing(x, z, owner.outer).p;
        const last = ring[ring.length - 1];
        if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 0.05) ring.push(p);
      }
      if (ring.length > 3 && Math.hypot(ring[0][0] - ring[ring.length - 1][0], ring[0][1] - ring[ring.length - 1][1]) <= 0.05) ring.pop();
      // A part mostly outside its outline is not slop: it keeps its ring.
      if (ring.length >= 3 && Math.abs(signedArea(ring)) > 0.5 * Math.abs(signedArea(part.outer))) part.outer = ring;
    }
  }
}

// ---------- residential land ----------
/**
 * Seattle's house blocks carry almost no OSM landuse=residential (the playable core has two
 * polygons), so the residential ground has to be read off what is built there. A block of
 * small house footprints away from shops is a house block; a cluster of shop nodes makes a
 * storefront strip; a campus or downtown fills its blocks with big non-house footprints and
 * reads not residential. The mix is accumulated on a 24 m grid over the whole map, box-blurred,
 * and sampled by the ground classifier (for yard lawns) and the building styler (for siding).
 *
 * The blur is what makes it a *block* rule: one corner store does not turn its street's houses
 * into shops, and one large apartment block does not erase the lawns of the houses around it.
 */
const LAND_CELL = 24;
/** House-mix blur radius (coarse cells): ~48 m, the block around the point; a 90 m radius let
 * First Hill and Pike/Pine borrow the houses behind them and grow lawns in the shopfronts. */
const LAND_BLUR = 2;
/** Shop blur radius: ~24 m, the frontage either side of a shop node. */
const SHOP_BLUR = 1;
/** A block needs this many house-like footprints before it reads residential. */
const LAND_MIN_HOUSES = 2;
/** House share of the block's footprint area; civic and commercial stock counts against it. */
const LAND_HOUSE_SHARE = 0.5;
/** Footprint ceiling (m²) for an untagged building on a house block to be a house. Queen Anne's
 * big old homes on Highland Drive run 400–500 m² and are mapped `building=yes`. */
const HOUSE_FOOTPRINT = 450;
/** Shop credit (m²) for one mapped shop node. 34th Ave's converted-house shops are nodes only,
 * so a handful in a 24 m window have to clear the threshold; a lone corner café must not. */
const SHOP_NODE_CREDIT = 300;
/** Shop intensity (m²-equivalent within 24 m) above which a frontage is commercial. Five shop
 * nodes in a window clear it; one corner café (300–600) does not turn its block into retail. */
export const SHOPFRONT_AREA = 1500;

const HOUSE_STYLE_TYPES = /^(house|detached|semidetached_house|terrace|bungalow|cabin|farmhouse|houseboat|static_caravan)$/;
const RESIDENTIAL_TYPES = /^(apartments|residential|dormitory)$/;
/** Garages and sheds in back yards count as residential land, but they are not houses. */
const YARD_TYPES = /^(garage|garages|shed|carport|hut|greenhouse)$/;
const COMMERCIAL_TYPES = /^(retail|commercial|office|hotel|supermarket|kiosk|mall)$/;
/** Building types that are a shop by themselves, even before any shop node is mapped. */
const SHOP_TYPES = /^(retail|commercial|supermarket|kiosk|mall)$/;
/** Amenities that draw a shopfront: a café or a bank, not a school or a church. */
const SHOP_AMENITY = /^(restaurant|cafe|bar|pub|fast_food|food_court|ice_cream|bank|atm|pharmacy|marketplace|fuel|bakery|butcher|deli|greengrocer|convenience|department_store|clothes|shoes|books|gift|florist|hardware|electronics|mobile_phone|furniture|jewelry|sports|toys|music|art|antiques|pet|beauty|hairdresser|laundry|dry_cleaning|travel_agency|post_office|bureau_de_change|money_transfer|car_rental|bicycle_rental|internet_cafe|nightclub|theatre|cinema|vending_machine)$/;
const shopUse = (t: Tags) => !!(t.shop || t.office || t.tourism || t.craft || SHOP_AMENITY.test(t.amenity ?? ''));

/** What the block around a point is built of, sampled by the ground and building passes. */
export interface ResidentialLand {
  /** 0..1 house dominance within ~48 m: 1 is a block of houses, 0 is downtown or a campus. */
  score(x: number, z: number): number;
  /** Shop intensity (m²-equivalent) within ~24 m; above SHOPFRONT_AREA the frontage is retail. */
  shops(x: number, z: number): number;
  /** OSM landuse=residential polygon. */
  zoned(x: number, z: number): boolean;
  /** A mapped driveway or parking aisle is paved through here (2 m terrain cells). */
  paved(x: number, z: number): boolean;
}

export function residentialLand(osm: OsmData, outlines: Footprint[]): ResidentialLand {
  const cols = Math.ceil((COLS * CELL) / LAND_CELL);
  const rows = Math.ceil((ROWS * CELL) / LAND_CELL);
  const n = cols * rows;
  const index = (x: number, z: number) => {
    const c = Math.floor((x - X0) / LAND_CELL);
    const r = Math.floor((z - Z0) / LAND_CELL);
    return c >= 0 && r >= 0 && c < cols && r < rows ? r * cols + c : -1;
  };

  // Each footprint's area goes to the coarse cell holding its centre. A block-scale rule needs
  // no better than that; parts are skipped so a skyscraper is not counted four times.
  const houseArea = new Float32Array(n);
  const otherArea = new Float32Array(n);
  const houseCount = new Float32Array(n);
  const shopArea = new Float32Array(n);
  for (const f of outlines) {
    const area = Math.abs(signedArea(f.outer));
    if (area < 6) continue;
    const type = (f.tags.building ?? '').toLowerCase();
    if (type === 'roof' || type === 'carport') continue;
    const [x, z] = centroid(f.outer);
    const k = index(x, z);
    if (k < 0) continue;
    const commercial = commercialUse(f.tags) || COMMERCIAL_TYPES.test(type);
    const house = !commercial && (HOUSE_STYLE_TYPES.test(type) || (type === '' || type === 'yes') && area <= HOUSE_FOOTPRINT);
    const residential = house || (!commercial && RESIDENTIAL_TYPES.test(type)) || YARD_TYPES.test(type);
    if (commercial) shopArea[k] += area;
    else if (residential) { houseArea[k] += area; houseCount[k] += 1; }
    else otherArea[k] += area;
  }
  for (const [id, tags] of osm.nodeTags) {
    if (!shopUse(tags)) continue;
    const p = osm.nodes.get(id);
    if (!p) continue;
    const k = index(p[0], p[1]);
    if (k >= 0) shopArea[k] += SHOP_NODE_CREDIT;
  }
  const blur = (src: Float32Array, radius: number): Float32Array => {
    const out = new Float32Array(n);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        let sum = 0;
        for (let dr = -radius; dr <= radius; dr++) {
          const r2 = r + dr;
          if (r2 < 0 || r2 >= rows) continue;
          for (let dc = -radius; dc <= radius; dc++) {
            const c2 = c + dc;
            if (c2 >= 0 && c2 < cols) sum += src[r2 * cols + c2];
          }
        }
        out[r * cols + c] = sum;
      }
    }
    return out;
  };
  const house = blur(houseArea, LAND_BLUR);
  const other = blur(otherArea, LAND_BLUR);
  const count = blur(houseCount, LAND_BLUR);
  const shops = blur(shopArea, SHOP_BLUR);

  // OSM's rare residential zoning polygons veto nothing and are trusted as residential ground.
  const zonedMask = new Uint8Array(n);
  const fillZoned = (ring: Ring) => {
    const b = ringBounds(ring);
    for (let r = Math.max(0, Math.floor((b.minZ - Z0) / LAND_CELL)); r <= Math.min(rows - 1, Math.ceil((b.maxZ - Z0) / LAND_CELL)); r++) {
      for (let c = Math.max(0, Math.floor((b.minX - X0) / LAND_CELL)); c <= Math.min(cols - 1, Math.ceil((b.maxX - X0) / LAND_CELL)); c++) {
        const k = r * cols + c;
        if (!zonedMask[k] && pointInRing(X0 + (c + 0.5) * LAND_CELL, Z0 + (r + 0.5) * LAND_CELL, ring)) zonedMask[k] = 1;
      }
    }
  };
  const byId = new Map(osm.ways.map((w) => [w.id, w]));
  for (const w of osm.ways) {
    if (w.tags.landuse !== 'residential') continue;
    const ring = wayRing(w, osm.nodes);
    if (ring) fillZoned(ring);
  }
  for (const rel of osm.relations) {
    if (rel.tags.landuse !== 'residential') continue;
    for (const ring of relationRings(rel, byId, osm.nodes, 'outer')) fillZoned(ring);
  }

  // Driveways and parking aisles from OSM: the yards' paved cuts. They are not roads (the
  // street builder skips them), so the lawn pass would otherwise grow grass over every driveway.
  const pavedMask = new Uint8Array(COLS * ROWS);
  const markPaved = (pts: [number, number][]) => {
    for (let i = 1; i < pts.length; i++) {
      const [ax, az] = pts[i - 1];
      const [bx, bz] = pts[i];
      const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 1.2));
      for (let k = 0; k <= steps; k++) {
        const c = Math.round((ax + ((bx - ax) * k) / steps - X0) / CELL);
        const r = Math.round((az + ((bz - az) * k) / steps - Z0) / CELL);
        if (c >= 0 && r >= 0 && c < COLS && r < ROWS) pavedMask[r * COLS + c] = 1;
      }
    }
  };
  for (const w of osm.ways) {
    if (w.tags.highway !== 'service' || !/^(driveway|parking_aisle|drive-through)$/.test(w.tags.service ?? '')) continue;
    markPaved(w.nodes.map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p));
  }

  return {
    score(x, z) {
      const k = index(x, z);
      if (k < 0 || count[k] < LAND_MIN_HOUSES) return 0;
      const h = house[k];
      return Math.min(1, h / (h + other[k] * 1.6 + 1));
    },
    shops(x, z) {
      const k = index(x, z);
      return k < 0 ? 0 : shops[k];
    },
    zoned(x, z) {
      const k = index(x, z);
      return k >= 0 && zonedMask[k] === 1;
    },
    paved(x, z) {
      const c = Math.round((x - X0) / CELL);
      const r = Math.round((z - Z0) / CELL);
      return c >= 0 && r >= 0 && c < COLS && r < ROWS && pavedMask[r * COLS + c] === 1;
    },
  };
}

/** True for the house stock: tagged houses and untagged small footprints on a house block. */
export function houseAt(f: Footprint, area: number, land: ResidentialLand): boolean {
  const type = (f.tags.building ?? '').toLowerCase();
  if (commercialUse(f.tags) || COMMERCIAL_TYPES.test(type)) return false;
  const [x, z] = centroid(f.outer);
  // A shop strip is still a shop strip: its old houses keep a storefront, not siding.
  if (land.shops(x, z) > SHOPFRONT_AREA) return false;
  if (HOUSE_STYLE_TYPES.test(type)) return true;
  // building=residential is mostly small apartment houses here; the big ones are apartments.
  if (type === 'residential') return area <= 400;
  return (type === '' || type === 'yes') && area <= HOUSE_FOOTPRINT && land.score(x, z) >= LAND_HOUSE_SHARE;
}

// ---------- heights & style ----------
/**
 * Storey height for heights derived from building:levels. Tagged heights over tagged levels in the
 * cache have a median of 3.56–3.84 m per storey for 6+ storeys; the +1 below covers the taller
 * ground floor and the roof slab.
 */
const LEVEL = 3.6;

function parseMeters(v: string | undefined): number | null {
  if (!v) return null;
  const feet = v.match(/^([\d.]+)\s*(ft|')/);
  if (feet) return parseFloat(feet[1]) * 0.3048;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

// ---------- roof shapes ----------
/** Roof shapes with their own geometry; anything else (flat, many, sawtooth, ...) is a flat roof. */
type RoofShape = 'flat' | 'gabled' | 'hipped' | 'pyramidal' | 'skillion' | 'dome' | 'round' | 'gambrel' | 'mansard';

const ROOF_SHAPES: Record<string, RoofShape> = {
  gabled: 'gabled', saltbox: 'gabled', hipped: 'hipped', 'half-hipped': 'hipped', side_hipped: 'hipped',
  pyramidal: 'pyramidal', skillion: 'skillion', lean_to: 'skillion', dome: 'dome', onion: 'dome',
  round: 'round', gambrel: 'gambrel', mansard: 'mansard',
};

/**
 * Where a pitched roof runs: the ridge along (rx, rz), slopes falling across it along (nx, nz),
 * (cx, cz) the center of the footprint's box in that frame, A and B its half-length and half-width.
 */
interface RoofFrame { cx: number; cz: number; rx: number; rz: number; nx: number; nz: number; A: number; B: number }

interface Roof { shape: RoofShape; /** Meters from the eaves to the top. */ height: number; frame: RoofFrame }

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];

/** roof:direction in degrees (0 north, 90 east), numeric or compass letters. */
function parseBearing(v: string | undefined): number | null {
  if (!v) return null;
  const k = COMPASS.indexOf(v.trim().toUpperCase());
  if (k >= 0) return k * 22.5;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

/** Unit vector toward a compass bearing in map space (+x east, +z south). */
const bearingVec = (deg: number): [number, number] => [Math.sin((deg * Math.PI) / 180), -Math.cos((deg * Math.PI) / 180)];

/** The ring's box along ridge (rx, rz) and across (nx, nz). */
function frameAlong(ring: Ring, rx: number, rz: number, nx: number, nz: number): RoofFrame {
  let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
  for (const [x, z] of ring) {
    const a = x * rx + z * rz;
    const b = x * nx + z * nz;
    a0 = Math.min(a0, a); a1 = Math.max(a1, a);
    b0 = Math.min(b0, b); b1 = Math.max(b1, b);
  }
  const am = (a0 + a1) / 2;
  const bm = (b0 + b1) / 2;
  return { cx: rx * am + nx * bm, cz: rz * am + nz * bm, rx, rz, nx, nz, A: (a1 - a0) / 2, B: (b1 - b0) / 2 };
}

/** Minimum-area box around the ring, ridge along its long side. */
function boxFrame(ring: Ring): RoofFrame {
  let best: RoofFrame | null = null;
  for (let i = 0; i < ring.length; i++) {
    const [ax, az] = ring[i];
    const [bx, bz] = ring[(i + 1) % ring.length];
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 0.01) continue;
    const f = frameAlong(ring, (bx - ax) / len, (bz - az) / len, -(bz - az) / len, (bx - ax) / len);
    if (!best || f.A * f.B < best.A * best.B) best = f;
  }
  best ??= frameAlong(ring, 1, 0, 0, 1);
  return best.A >= best.B ? best : frameAlong(ring, best.nx, best.nz, best.rx, best.rz);
}

/** Simple 3D Buildings: the ridge runs along the long side unless roof:orientation=across; roof:direction is the way the slope faces. */
export function roofFrame(ring: Ring, t: Tags): RoofFrame {
  const bearing = parseBearing(t['roof:direction']);
  if (bearing !== null) {
    const [nx, nz] = bearingVec(bearing);
    return frameAlong(ring, -nz, nx, nx, nz);
  }
  const f = boxFrame(ring);
  return t['roof:orientation'] === 'across' ? frameAlong(ring, f.nx, f.nz, f.rx, f.rz) : f;
}

/** A roof height for a shape tagged without roof:height or roof:levels, from the span it covers. */
function defaultRoofHeight(shape: RoofShape, f: RoofFrame): number {
  switch (shape) {
    case 'gabled': case 'hipped': case 'gambrel': return Math.min(f.B * 0.6, 8); // ~31° pitch
    case 'pyramidal': return Math.min(Math.min(f.A, f.B) * 0.8, 14);
    case 'dome': return Math.min(f.A, f.B);
    case 'round': return f.B * 0.5;
    case 'skillion': return Math.min(f.B * 0.25, 4);
    case 'mansard': return Math.min(f.B * 0.5, 4);
    default: return 0;
  }
}

/** Small houses untagged for roof shape still get a pitched roof (most of Seattle's are). */
const HOUSE = /^(house|detached|semidetached_house|garage|shed|hut|bungalow|cabin)$/;
/**
 * Churches are drawn as halls, not houses: their naves are tall and their roofs steep. Many are
 * mapped only as `building=yes` + `amenity=place_of_worship`, so the amenity counts too.
 */
const CHURCH = /^(church|chapel|cathedral|mosque|synagogue|temple|religious)$/;
/** An inferred house roof rises at ~31° up to this. */
const HOUSE_ROOF_MAX = 3.2;
/** Districts whose untagged small buildings are houses rather than storefronts. */
const HOUSE_DISTRICTS: readonly District[] = ['capitol', 'firsthill', 'central', 'east', 'center'];
/** A pier shed's inferred gable rises at ~17° up to this. */
const PIER_ROOF_MAX = 5;

/** Where a building's height came from, for the build log. */
export type HeightSource = 'tagged' | 'lidar' | 'assessor' | 'estimated';

interface Heights { top: number; base: number; estimated: boolean; roof: Roof; source: HeightSource }

/** A footprint's measured record (buildingdata.ts) and the ground its heights stand on. */
export interface Measured { data: BuildingRecord; ref: number }

/** The roof frame for a measured shape: gables and hips along their ridge, a skillion falling toward its bearing. */
function measuredFrame(ring: Ring, kind: RoofKind, bearing: number): RoofFrame {
  const [dx, dz] = bearingVec(bearing);
  if (kind === RoofKind.Skillion) return frameAlong(ring, -dz, dx, dx, dz);
  const f = frameAlong(ring, dx, dz, -dz, dx);
  // A hip's ridge runs along the long side; the bearing is quantized, so keep it that way.
  return kind === RoofKind.Hip && f.A < f.B ? frameAlong(ring, -dz, dx, dx, dz) : f;
}

const MEASURED_SHAPE: Partial<Record<RoofKind, RoofShape>> = {
  [RoofKind.Flat]: 'flat', [RoofKind.Gable]: 'gabled', [RoofKind.Hip]: 'hipped', [RoofKind.Skillion]: 'skillion',
};

/**
 * Heights per Simple 3D Buildings: `height` includes the roof, `building:levels` doesn't (the roof sits
 * on top of them). The roof is `roof:height`, else `roof:levels` storeys, else a pitch for its shape.
 *
 * A measured record (lidar, assessor) ranks below a hand-checked look and an explicit `height` tag,
 * above `building:levels` (house levels tagged in OSM stand ~3 m taller than the lidar sees). The
 * lidar roof elevation is measured against the game's own ground under the building, so a house
 * on a slope keeps its real ridge line; a pitched roof's top is its ridge, a flat roof's the
 * median roof surface (penthouses and plant rooms stand on it). A measured roof shape, bearing and
 * rise replace the guessed ones.
 */
export function buildingHeight(f: Footprint, area: number, district: District, frame: RoofFrame, house: boolean, measured: Measured | null = null): Heights {
  const t = f.tags;
  // A hand-checked look stands in for the tags OSM leaves out (Sutton Place has no height at all).
  const look = BUILDING_LOOKS[f.id];
  const minLevel = parseFloat(t['building:min_level'] ?? '') || 0;
  const levelTag = look?.levels ?? parseFloat(t['building:levels'] ?? '');
  // building:levels counts from the ground; a part that tags fewer levels than its min_level
  // means the levels above it (Hillclimb Court: min_level 4, levels 3).
  const levels = levelTag > 0 ? (levelTag <= minLevel ? minLevel + levelTag : levelTag) : null;
  const height = parseMeters(t.height);
  // Storeys under min_level scale with the tagged height, so a crown tagged `height=129.5
  // building:levels=41 building:min_level=40` starts at 126 m, not 40 × 3.6 = 144 m above its top.
  const perLevel = height !== null && levels ? height / levels : LEVEL;
  const minHeight = parseMeters(t.min_height) ?? minLevel * perLevel;
  let tagged = height ?? (levels ? levels * LEVEL + 1 : null);
  if (height === null && tagged !== null && tagged <= minHeight) tagged = minHeight + Math.max(1, (levels ?? 0) - minLevel) * LEVEL;
  const type = t.building ?? t['building:part'] ?? '';
  const canopy = type === 'roof' || type === 'carport';
  // A `building=yes` with a shop or amenity is a storefront or a hall, not a house: the house
  // massing and pitched-roof guesses below would turn Madrona's 34th Ave block into cottages.
  const commercial = commercialUse(t);

  const data = measured?.data;
  const lidar = data && Number.isFinite(data.top) && Number.isFinite(data.ground) && height === null && !look?.levels && !canopy && minHeight === 0 ? data : null;
  const lidarShape = lidar ? MEASURED_SHAPE[lidar.roof] : undefined;
  let walls: number;
  let estimated = false;
  let source: HeightSource = 'tagged';
  // Height that already includes the roof (a tagged height, lidar, an assessor house) rather than walls under it.
  let includesRoof = height !== null || canopy;
  if (canopy) walls = Math.max(tagged ?? 0, 6);
  else if (lidar) {
    const pitched = lidarShape !== undefined && lidarShape !== 'flat';
    const roofZ = pitched || area < 150 ? lidar.top : lidar.level;
    const above = roofZ - lidar.ground;
    // Against the game's ground; where the game's ground stands above the lidar's by more than a
    // third of the height (a fill, a coarse cell), the lidar's height above its ground. Where it
    // lies below (a pier or boathouse over the lake bed, a cut beside it) the measured roof
    // elevation stands: the walls reach down to the game's ground anyway.
    const onRef = roofZ - measured!.ref;
    walls = onRef > above * 0.67 ? onRef : above;
    source = 'lidar';
    includesRoof = true;
  } else if (tagged !== null) walls = tagged;
  else if (data && data.storeys > 0) {
    source = 'assessor';
    if (data.use === BuildingUse.Residential) {
      walls = houseRidge(data.storeys);
      includesRoof = true;
    } else walls = data.storeys * LEVEL + 1;
  } else {
    estimated = true;
    source = 'estimated';
    const guess =
      // Houses: 1-storey bungalows to 2.5-storey foursquares, the stock of Queen Anne, Madrona
      // and the Central District. The old flat two storeys made a whole block read as one.
      house ? (hash01(f.id + 43) < 0.18 ? 1 : hash01(f.id + 43) < 0.8 ? 2 : 2.5)
      : type === 'house' || type === 'detached' || type === 'shed' || type === 'garage' || type === 'hut' ? 2
      : type === 'apartments' || type === 'residential' || type === 'dormitory' ? 5
      : type === 'office' ? (district === 'downtown' || district === 'slu' ? 12 : 5)
      : type === 'commercial' || type === 'retail' ? (area > 2500 ? 6 : 3)
      : type === 'hotel' ? 10
      // Hospital campuses are mid-rise even when OSM leaves the height off: Swedish Cherry Hill's
      // James Tower and Center Building fill a city block at 8 storeys, the newer towers 7, and
      // the small professional buildings 5. A 3-storey guess reads as a clinic, not a hospital.
      : type === 'hospital' ? (area > 4000 ? 8 : area > 1500 ? 7 : 5)
      // A church nave is a tall hall; most are 3–4 storeys to the eaves plus a steep roof.
      : CHURCH.test(type) || t.amenity === 'place_of_worship' ? (area > 800 ? 4 : 3)
      // Small `building=yes` stock in the house districts is mostly 1–2 storey houses, not the
      // 3-storey block the generic area guess gives them.
      : (type === 'yes' || type === '') && !commercial && HOUSE_DISTRICTS.includes(district) && area < 170 ? (hash01(f.id + 31) < 0.55 ? 1 : 2)
      : type === 'parking' || type === 'garage' ? 4
      : area > 4000 ? (district === 'downtown' || district === 'slu' ? 10 : 4)
      : area > 1200 ? 3
      : 2;
    walls = guess * LEVEL + 1;
  }

  const shapeTag = (t['roof:shape'] ?? '').toLowerCase();
  let shape: RoofShape = ROOF_SHAPES[shapeTag] ?? 'flat';
  let roofHeight: number;
  if (!shapeTag && lidarShape) {
    shape = lidarShape;
    frame = measuredFrame(f.outer, lidar!.roof, lidar!.bearing);
    roofHeight = lidar!.rise;
  } else if (!shapeTag && (CHURCH.test(type) || t.amenity === 'place_of_worship') && walls - minHeight < 30 && f.holes.length === 0) {
    // A cross-shaped or wide plan under one ridge looks like a barn, so big churches get a
    // hipped roof; a small chapel keeps the steep gable.
    shape = area > 700 || f.outer.length > 9 ? 'hipped' : 'gabled';
    roofHeight = Math.min(frame.B * (shape === 'hipped' ? 0.55 : 0.7), 9);
  } else if (!shapeTag && (HOUSE.test(type) || house) && walls - minHeight < 12 && f.holes.length === 0 && hash01(f.id) > 0.12) {
    // Most of Seattle's house stock is a gable over a ridge with a hipped share; a fifth of the
    // new infill is flat-roofed, so the block is not a row of identical cottages.
    shape = hash01(f.id + 17) < 0.3 ? 'hipped' : 'gabled';
    roofHeight = Math.min(frame.B * 0.6, HOUSE_ROOF_MAX);
  } else if (!shapeTag && (type === 'yes' || type === '') && !commercial && HOUSE_DISTRICTS.includes(district) && area < 240
    && walls - minHeight < 12 && f.holes.length === 0 && hash01(f.id) > 0.2) {
    // Most `building=yes` stock in these districts is a house or a garage. Inferred pitches keep
    // the residential blocks from reading as rows of flat cubes; tagged commercial stays flat.
    shape = hash01(f.id + 17) < 0.35 ? 'hipped' : 'gabled';
    roofHeight = Math.min(frame.B * 0.6, HOUSE_ROOF_MAX);
  } else if (!shapeTag && district === 'pier' && walls - minHeight < 20 && f.holes.length === 0) {
    // The historic pier sheds carry long, shallow gables down the pier.
    shape = 'gabled';
    roofHeight = Math.min(frame.B * 0.3, PIER_ROOF_MAX);
  } else {
    const roofLevels = parseFloat(t['roof:levels'] ?? '');
    roofHeight = parseMeters(t['roof:height']) ?? (roofLevels > 0 ? roofLevels * LEVEL : defaultRoofHeight(shape, frame));
  }
  // A pitched roof over a courtyard has no sensible single ridge: those stay flat.
  if (f.holes.length) shape = 'flat';

  let top = walls;
  if (shape !== 'flat') {
    // A tagged or measured height already includes the roof; levels (and guesses) carry it on top.
    if (includesRoof) roofHeight = Math.min(roofHeight, Math.max(0, walls - minHeight - (canopy ? CANOPY_SLAB : 1)));
    else top += roofHeight;
    if (roofHeight < 0.3) shape = 'flat';
  }
  const roof: Roof = { shape, height: shape === 'flat' ? 0 : roofHeight, frame };
  // Canopies (building=roof) are a slab overhead, not a solid block: cars drive under them.
  if (canopy) return { top, base: Math.max(minHeight, top - roof.height - CANOPY_SLAB), estimated: tagged === null, roof, source };
  return { top, base: minHeight, estimated, roof, source };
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
  Diagrid = 7, // glass skin behind a diamond steel net (Central Library)
  Tiled = 8, // fine mosaic cladding (Sutton Place's lavender tile) under a ribbon window grid
  House = 9, // painted lap siding, punched sash windows and a door (Seattle's house blocks)
  Neon = 10, // lit signage and lanterns: the colour itself glows (Public Market sign, tower lanterns)
  Lit = 11, // a sculpture's baked light: u = daylight lift, v = night floodlight, both x1000 (the Fremont Troll)
  ShopGlass = 12, // a storefront kit's glazing: frame, mullions, transom and door; lit inside at night (storefrontkit.ts)
  Lettering = 13, // sign lettering, traced sign art and sign board faces: a field's texels in u/v, flags in the high bits (storefrontkit.ts)
  Recorded = 14, // a facade record's wall band: material and window grid packed per band (facades.ts)
}

/**
 * Buildings OSM under-describes, keyed by the OSM way or relation id that carries the footprint:
 * the real storey count, wall colour and facade kind. An entry's own comment must cite where its
 * numbers and description come from.
 */
interface BuildingLook {
  /** Storeys above ground, in the same 3.6 m convention as `building:levels`. */
  levels?: number;
  /** Wall colour, `#rrggbb`. */
  wall?: string;
  /** Facade kind for the walls (the roof, parapet and rooftop kit keep their usual kinds). */
  facade?: Facade;
  /** Source for the dimensions and the description. */
  source: string;
}

const BUILDING_LOOKS: Record<number, BuildingLook> = {
  // Sutton Place ("the Purple Palace"), 1221 Minor Ave on First Hill: Donald N. McDonald's 1960
  // ten-storey slab, "an International Style composition of glass, aluminum and tile" clad in
  // variegated lavender mosaic with a ribbon-window grid. OSM carries the address and the
  // footprint but no height, so the extruder guessed five storeys of brown brick.
  // Height in the game comes from the levels convention (10 x 3.6 m + roof slab). The tile is a
  // light variegated lavender (#cbb2cb sits between the photo's shaded #a69fa3 and its lit
  // highlights) so the shaded Minor Avenue frontage still reads purple, not steel blue.
  3185544: {
    levels: 10,
    wall: '#cbb2cb',
    facade: Facade.Tiled,
    source: 'https://historylink.tours/stop/sutton-place-apartments/',
  },
  // The Bullitt Center, 1501 E Madison at 15th Ave E: the six-storey "greenest commercial
  // building in the world" (Living Building Challenge, 2013). Its south and west walls are a
  // full-height glass curtain wall behind exterior blinds; OSM carries the six levels but no
  // material, so the district's odds painted the city's most famous glass box brick red.
  // https://en.wikipedia.org/wiki/Bullitt_Center: six storeys, heavy-timber frame, glass skin.
  264999617: {
    levels: 6,
    wall: '#7f949e',
    facade: Facade.Curtain,
    source: 'https://en.wikipedia.org/wiki/Bullitt_Center',
  },
  // Smith Tower's 22-storey base (506 Second Ave): "clad in granite at the base, and the rest in
  // gleaming white terra cotta", the same terracotta as the hand-built tower above it
  // (downtown.ts). OSM's #d2cfd2 read as grey concrete next to it.
  52781661: {
    wall: '#e6e2d6',
    facade: Facade.Punched,
    source: 'https://en.wikipedia.org/wiki/Smith_Tower',
  },
  // Rainier Tower (Minoru Yamasaki, 1977), the tower over the tapered pedestal (MASSINGS):
  // "aluminum mullions and recessed, dark-colored spandrels"; it reads silver-white from the
  // street (NAIP's roof is near-white too), not the district's blue glass.
  686348090: {
    wall: '#c9cdcd',
    facade: Facade.Curtain,
    source: 'https://en.wikipedia.org/wiki/Rainier_Tower',
  },
};

interface Style { wall: THREE.Color; roof: THREE.Color; seed: number; facade: Facade; awning: THREE.Color | null }

function pick<T>(list: T[], seed: number): T {
  return list[Math.floor(seed * list.length) % list.length];
}

/** An OSM colour value (#rgb, #rrggbb or a CSS name such as `light_grey`), or null. */
function parseColour(v: string | undefined): THREE.Color | null {
  const s = (v ?? '').split(';')[0].trim().toLowerCase().replace(/[\s_-]/g, '');
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(s) || s in THREE.Color.NAMES) return new THREE.Color(s);
  return null;
}

/** Wall colours for tagged building:material, sampled from Seattle examples of each (glass and brick have their own palettes). */
const MATERIAL_WALL: Record<string, string> = {
  concrete: '#b9b3a6', stone: '#c8bca6', sandstone: '#c8b48f', limestone: '#d6ccb5', marble: '#e4e0d6', granite: '#8e8a86',
  metal: '#a3abb0', steel: '#a3abb0', aluminium: '#c2c7ca', wood: '#8a6a4a', timber_framing: '#8a6a4a',
  plaster: '#e2dccb', stucco: '#e2dccb', render: '#e2dccb', pebbledash: '#cfc8b8', cement_block: '#b3ada2',
};
const GLASS_WALLS = ['#5f7686', '#6d8797', '#4f6676', '#7f949e', '#56707e'];
/** Hospital walls are pale concrete and precast panel, not the district's painted stock. */
const HOSPITAL_WALLS = ['#cfc9bb', '#c2c4bd', '#b6b9b1', '#d7d0c2', '#b9b4a8'];
/** Queen Anne's south-slope apartment blocks are 1920s brick and stucco, not Seattle Center grey. */
const APARTMENT_WALLS = ['#b8ae9c', '#c9bda9', '#a98a70', '#9c6f58', '#d6cbb6', '#b3a68f', '#c4b39c'];
const ROOF_MATERIAL: Record<string, string> = { glass: '#7f949e', grass: '#5d7a45', copper: '#5f8f7a', asphalt_shingle: '#4a4744' };
/**
 * Painted house stock: Seattle's clapboard and shingle houses are grey, sage, navy, cream and
 * rust, not the district palettes' shop colours. The west sides (Queen Anne, Madrona, the CD)
 * keep their paint in the same few families; the palette mixes them deterministically by way id.
 */
const HOUSE_WALLS = [
  '#b9bcb2', '#a8ada4', '#8f9a91', '#6f8078', '#7f8f7a', '#5f6f62', // greys and sage
  '#3f5566', '#4a5f70', '#5b6d7a', '#2f4657', // navy and slate blue
  '#e8e2d2', '#dcd5c2', '#cfc3ab', '#e2dccb', // cream and buff
  '#a86f52', '#8a4a3a', '#9c5a44', '#b5825f', // rust and brick red
  '#d8cfb8', '#c4c8b6', '#adbaa8', // straw green
];
/** House roofs are asphalt shingle, tar and moss: much darker than the walls they sit on. */
const HOUSE_ROOF = new THREE.Color('#3f3c38');

/** A shop, office or public amenity: a storefront, not a house. Churches are halls, not shops. */
const commercialUse = (t: Tags) => !!(t.shop || t.office || t.tourism || t.craft || (t.amenity && t.amenity !== 'place_of_worship'));

function styleFor(f: Footprint, height: number, district: District, signed: boolean, house: boolean, storefront: boolean): Style {
  const palette = DISTRICT_STYLE[district];
  const t = f.tags;
  const seed = hash01(f.id);
  const type = t.building ?? t['building:part'] ?? '';
  const tagged = parseColour(t['building:colour'] ?? t.colour);
  // metal_plates, metal_sheet, ... read as metal.
  const material = (t['building:material'] ?? t['building:facade:material'] ?? '').split(';')[0].trim().toLowerCase().replace(/^metal_.*/, 'metal');

  // Only untagged buildings draw their material from the district's odds.
  const tower = height > 45;
  const hospital = type === 'hospital' || t.amenity === 'hospital' || t.healthcare === 'hospital';
  const apartment = RESIDENTIAL_TYPES.test(type) || type === 'dormitory';
  const glassy = material === 'glass' || material === 'mirror' || (!material && !hospital && !house && tower && seed < palette.glass + (height > 90 ? 0.25 : 0));
  const brick = material === 'brick' || (!material && !glassy && !tower && !hospital && !house && seed > 1 - (palette.brickShare ?? palette.brick.length * 0.12));
  // Clad low-rises (MoPOP's steel skin, sheds) and anything tagged windowless show no window grid.
  const windowless = (!tower && (material === 'metal' || material === 'steel' || material === 'aluminium'))
    || t.windows === 'no' || t.window === 'no' || t['building:windows'] === 'no';

  // The assessor's year and brick share pick the wall where OSM names no colour or material.
  const era = tagged || material || hospital || glassy ? null : wallFromRecord(f.data, house, hash01(f.id + 5));

  let wall: THREE.Color;
  if (tagged) wall = tagged;
  else if (hospital) wall = new THREE.Color(pick(HOSPITAL_WALLS, seed));
  else if (era) wall = era;
  else if (apartment && !house && district === 'center' && height < 30) wall = new THREE.Color(pick(APARTMENT_WALLS, hash01(f.id + 7)));
  else if (glassy) wall = new THREE.Color(pick(GLASS_WALLS, seed));
  else if (brick) wall = new THREE.Color(pick(palette.brick, hash01(f.id + 3)));
  else if (material in MATERIAL_WALL) wall = new THREE.Color(MATERIAL_WALL[material]);
  else if (house) wall = new THREE.Color(pick(HOUSE_WALLS, hash01(f.id + 5)));
  else {
    wall = new THREE.Color(pick(palette.walls, seed));
    // Tall towers in a low-rise palette still read as towers: cool them toward stone.
    if (tower) wall.lerp(new THREE.Color('#8f9aa2'), 0.45);
  }
  // Painted stock fades in the rain: a touch of value and hue jitter per house.
  wall.offsetHSL((seed - 0.5) * (house ? 0.03 : 0.02), 0, (seed - 0.5) * (house ? 0.09 : 0.05));
  // A hand-checked look (BUILDING_LOOKS) sets the wall outright, after the district jitter.
  const look = BUILDING_LOOKS[f.id];
  if (look?.wall) wall = new THREE.Color(look.wall);

  // Roof: tagged colour, tagged material, the roof as NAIP photographed it, else a shade of the wall.
  const roofMaterial = ROOF_MATERIAL[(t['roof:material'] ?? '').toLowerCase()];
  const roof = parseColour(t['roof:colour'])
    ?? (roofMaterial ? new THREE.Color(roofMaterial) : null)
    ?? (f.data?.colour ? roofFromPhoto(f.data.colour, house) : null)
    ?? wall.clone().lerp(house ? HOUSE_ROOF : ROOF_DARK, house ? 0.85 : 0.6);

  // Storefronts only where OSM says people shop: a mapped shop/amenity in the building, a
  // shop POI at its door, or the shop strip the block context found. Everything else is a
  // house (siding, punched sashes) or an apartment/institution (plain punched windows);
  // the old rule gave every low-rise in an awning district a shopfront band.
  const facade = look?.facade ?? (
    type === 'parking' || type === 'garage' || t.amenity === 'parking' ? Facade.Garage
    : windowless ? Facade.Plain
    : hospital ? Facade.Punched
    : glassy ? Facade.Curtain
    : signed || commercialUse(t) || storefront || SHOP_TYPES.test(type) ? Facade.Storefront
    : house ? Facade.House
    : Facade.Punched);

  const awning = facade === Facade.Storefront && palette.awnings && height < 40
    && (signed || hash01(f.id + 11) < 0.7) ? new THREE.Color(pick(palette.awnings, hash01(f.id + 5))) : null;
  return { wall, roof, seed, facade, awning };
}

// ---------- extrusion ----------
const orient = (ring: Ring, wantNegative: boolean) => (signedArea(ring) < 0 === wantNegative ? ring : ring.slice().reverse());

/** Facade attribute w: kind in the low 4 bits, wall top (m above street, or parapet height) above. */
const facadeW = (kind: Facade, wallHeight: number) => kind + 16 * Math.round(wallHeight);

export interface StreetProbe {
  /** Meters between (x, z) and the nearest road edge (negative: on the road). */
  clearance(x: number, z: number, way: number): number;
}

/**
 * A stretch of street centerline under a footprint, padded by one sample each side so it crosses the walls.
 * `walk`: its sidewalk width each side. `cover`: the road is a freeway, or tagged covered or as a
 * tunnel (building passages too), so the building over it is that road's tunnel (portal faces, a
 * lit soffit: see tunnelShell); `freeway`: a motorway or trunk, which runs in a cut.
 */
export interface StreetRun { pts: { x: number; z: number; h: number }[]; half: number; walk: number; way: number; cover: boolean; freeway: boolean }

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
      const { tags } = road.way;
      const freeway = /^(motorway|trunk)(_link)?$/.test(tags.highway ?? '');
      // A freeway, or a road tagged covered or as a tunnel: the building over it is its tunnel.
      const cover = freeway || (!!tags.tunnel && tags.tunnel !== 'no') || (!!tags.covered && tags.covered !== 'no');
      idx.sort((a, b) => a - b);
      let start = 0;
      for (let k = 1; k <= idx.length; k++) {
        if (k < idx.length && idx[k] === idx[k - 1] + 1) continue;
        const lo = Math.max(0, idx[start] - 1);
        const hi = Math.min(road.pts.length - 1, idx[k - 1] + 1);
        const pts = [];
        for (let i = lo; i <= hi; i++) pts.push({ x: road.pts[i][0], z: road.pts[i][1], h: road.heights[i] });
        runs.push({ pts, half: road.width / 2, walk: road.sidewalk, way: road.way.id, cover, freeway });
        start = k;
      }
    }
    return runs;
  }
}

/** A wall trimmed out of a roadway stands this far (m) outside its edge, or outside its sidewalk's walked band. */
const ROADWAY_CLEAR = 0.3;
/** The band of a sidewalk past the kerb that walkers keep to (src/streetlife.ts WALK_EDGE_MIN): a trimmed wall stands behind it. */
const WALK_EDGE_MIN = 1.7;
/** Where an edge runs into a roadway it is cut into pieces this long (m), so the wall bends around the road's edge. */
const TRIM_STEP = 1;
/** A trim that would take more than this share of a footprint is the road's or the outline's mapping fault: the footprint stays whole. */
const TRIM_MAX_SHARE = 0.4;
/** Points of a trimmed ring this close to the line through their neighbours (m) are dropped. */
const TRIM_TOLERANCE = 0.05;

/**
 * Footprints cut back out of the drivable roadways beside them: OSM outlines and centrelines
 * disagree by metres (Loew Hall stood 3.7 m into Jefferson Rd NE), and the wall stood in the lane.
 * A footprint with a wall point inside a roadway has every point within its reach (the half width,
 * the sidewalk's walked band where it has one, and ROADWAY_CLEAR, around the centreline as built)
 * moved straight out to that reach, edges running into it cut into TRIM_STEP pieces first; so the
 * wall stands behind the walk, not on it. A road whose centreline enters the footprint runs
 * through it (a building passage, a tunnel, a building over the street: StreetPoints.under) and
 * keeps it whole, as do bridges, raised parts (min_height) and canopies, which stand over the
 * street. A building:part is trimmed only with the outline it stands in (or with none): a part cut
 * back under a whole outline would leave that outline uncovered and drawn over its parts
 * (planSolids). Mutates `outer`; returns how many footprints were trimmed and how many kept whole
 * past TRIM_MAX_SHARE.
 */
export function trimToRoadways(outlines: Footprint[], parts: Footprint[], roads: Road[]): { trimmed: number; kept: number } {
  interface Seg { road: Road; ax: number; az: number; bx: number; bz: number; half: number; r: number }
  const SIZE = 32;
  const cell = (v: number) => Math.floor(v / SIZE);
  const grid = new Map<string, Seg[]>();
  for (const road of roads) {
    if (road.bridge || road.rank < 1 || road.way.tags.highway === 'pedestrian') continue;
    const half = road.width / 2;
    const r = half + (road.sidewalk > 0 ? WALK_EDGE_MIN : 0) + ROADWAY_CLEAR;
    for (let i = 1; i < road.pts.length; i++) {
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      const seg: Seg = { road, ax, az, bx, bz, half, r };
      for (let cz = cell(Math.min(az, bz) - r); cz <= cell(Math.max(az, bz) + r); cz++) {
        for (let cx = cell(Math.min(ax, bx) - r); cx <= cell(Math.max(ax, bx) + r); cx++) {
          const list = grid.get(`${cx},${cz}`);
          if (list) list.push(seg);
          else grid.set(`${cx},${cz}`, [seg]);
        }
      }
    }
  }
  // Each part's outline: the smallest whose ring holds the part's centroid, found before any trim.
  const OUTLINE_CELL = 64;
  const byCell = new Map<string, Footprint[]>();
  for (const o of outlines) {
    const b = ringBounds(o.outer);
    for (let cz = Math.floor(b.minZ / OUTLINE_CELL); cz <= Math.floor(b.maxZ / OUTLINE_CELL); cz++) {
      for (let cx = Math.floor(b.minX / OUTLINE_CELL); cx <= Math.floor(b.maxX / OUTLINE_CELL); cx++) {
        const list = byCell.get(`${cx},${cz}`);
        if (list) list.push(o);
        else byCell.set(`${cx},${cz}`, [o]);
      }
    }
  }
  const outlineOf = new Map<Footprint, Footprint>();
  for (const p of parts) {
    const [px, pz] = centroid(p.outer);
    let best: Footprint | null = null;
    for (const o of byCell.get(`${Math.floor(px / OUTLINE_CELL)},${Math.floor(pz / OUTLINE_CELL)}`) ?? []) {
      if (pointInRing(px, pz, o.outer) && (!best || Math.abs(signedArea(o.outer)) < Math.abs(signedArea(best.outer)))) best = o;
    }
    if (best) outlineOf.set(p, best);
  }
  const cut = new Set<Footprint>();
  let trimmed = 0;
  let kept = 0;
  for (const f of [...outlines, ...parts]) {
    const host = outlineOf.get(f);
    if (host && !cut.has(host)) continue;
    const t = f.tags;
    if (t.building === 'roof' || t.building === 'carport' || (parseFloat(t.min_height ?? '') || 0) > 0 || (parseFloat(t['building:min_level'] ?? '') || 0) > 0) continue;
    const ring = f.outer;
    const b = ringBounds(ring);
    const near = new Set<Seg>();
    for (let cz = cell(b.minZ); cz <= cell(b.maxZ); cz++) {
      for (let cx = cell(b.minX); cx <= cell(b.maxX); cx++) for (const s of grid.get(`${cx},${cz}`) ?? []) near.add(s);
    }
    if (!near.size) continue;
    // Roads running into the footprint keep it whole; the rest trim it where they come within reach.
    const through = new Set<Road>();
    for (const s of near) {
      if (through.has(s.road)) continue;
      if (pointInRing(s.ax, s.az, ring) || pointInRing(s.bx, s.bz, ring)) { through.add(s.road); continue; }
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        if (segmentsCross(s.ax, s.az, s.bx, s.bz, ring[j][0], ring[j][1], ring[i][0], ring[i][1])) { through.add(s.road); break; }
      }
    }
    const segs = [...near].filter((s) => !through.has(s.road));
    if (!segs.length) continue;
    const reach = (ax: number, az: number, bx: number, bz: number) => segs.some((s) =>
      Math.min(offSegment(ax, az, s), offSegment(bx, bz, s), offSegment(s.ax, s.az, { ax, az, bx, bz }), offSegment(s.bx, s.bz, { ax, az, bx, bz })) < s.r);
    // Densify the edges that come within reach; `fixed` marks the outline's own corners.
    const pts: { x: number; z: number; fixed: boolean; moved: boolean }[] = [];
    for (let i = 0; i < ring.length; i++) {
      const [ax, az] = ring[i];
      const [bx, bz] = ring[(i + 1) % ring.length];
      pts.push({ x: ax, z: az, fixed: true, moved: false });
      if (!reach(ax, az, bx, bz)) continue;
      const n = Math.ceil(Math.hypot(bx - ax, bz - az) / TRIM_STEP);
      for (let k = 1; k < n; k++) pts.push({ x: ax + ((bx - ax) * k) / n, z: az + ((bz - az) * k) / n, fixed: false, moved: false });
    }
    if (!pts.some((p) => segs.some((s) => offSegment(p.x, p.z, s) < s.half))) continue;
    // Out to the nearest reach; a corner where two roads meet settles over a few passes.
    let any = false;
    for (let pass = 0; pass < 3; pass++) {
      for (const p of pts) {
        for (const s of segs) {
          const dx = s.bx - s.ax, dz = s.bz - s.az;
          const len2 = dx * dx + dz * dz;
          const u = len2 > 0 ? Math.max(0, Math.min(1, ((p.x - s.ax) * dx + (p.z - s.az) * dz) / len2)) : 0;
          const qx = s.ax + dx * u, qz = s.az + dz * u;
          const d = Math.hypot(p.x - qx, p.z - qz);
          if (d >= s.r - 1e-6 || d < 1e-6) continue;
          p.x = qx + ((p.x - qx) * s.r) / d;
          p.z = qz + ((p.z - qz) * s.r) / d;
          p.moved = any = true;
        }
      }
    }
    if (!any) continue;
    const out = simplifyTrim(pts.filter((p) => p.fixed || p.moved));
    const before = signedArea(ring);
    const after = signedArea(out);
    const valid = out.length >= 3 && Math.sign(after) === Math.sign(before) && Math.abs(after) >= Math.abs(before) * (1 - TRIM_MAX_SHARE) &&
      isSimple(out) && f.holes.every((h) => h.every(([x, z]) => pointInRing(x, z, out)));
    if (!valid) { kept++; continue; }
    f.outer = out;
    cut.add(f);
    trimmed++;
  }
  return { trimmed, kept };
}

/** Distance from (x, z) to segment a-b. */
function offSegment(x: number, z: number, s: { ax: number; az: number; bx: number; bz: number }): number {
  const dx = s.bx - s.ax, dz = s.bz - s.az;
  const len2 = dx * dx + dz * dz;
  const u = len2 > 0 ? Math.max(0, Math.min(1, ((x - s.ax) * dx + (z - s.az) * dz) / len2)) : 0;
  return Math.hypot(x - s.ax - dx * u, z - s.az - dz * u);
}

/** Whether segments a-b and c-d cross or touch. */
function segmentsCross(ax: number, az: number, bx: number, bz: number, cx: number, cz: number, dx: number, dz: number): boolean {
  const o = (px: number, pz: number, qx: number, qz: number, rx: number, rz: number) => (qx - px) * (rz - pz) - (qz - pz) * (rx - px);
  const d1 = o(cx, cz, dx, dz, ax, az), d2 = o(cx, cz, dx, dz, bx, bz);
  const d3 = o(ax, az, bx, bz, cx, cz), d4 = o(ax, az, bx, bz, dx, dz);
  return ((d1 > 0) !== (d2 > 0) || d1 === 0 || d2 === 0) && ((d3 > 0) !== (d4 > 0) || d3 === 0 || d4 === 0) &&
    Math.max(ax, bx) >= Math.min(cx, dx) && Math.max(cx, dx) >= Math.min(ax, bx) && Math.max(az, bz) >= Math.min(cz, dz) && Math.max(cz, dz) >= Math.min(az, bz);
}

/** A trimmed ring without repeated points or points within TRIM_TOLERANCE of the line through their neighbours (the outline's moved corners included). */
function simplifyTrim(pts: { x: number; z: number; fixed: boolean; moved: boolean }[]): Ring {
  let ring = pts;
  for (let changed = true; changed && ring.length > 3;) {
    changed = false;
    const keep: typeof pts = [];
    for (let i = 0; i < ring.length; i++) {
      const a = keep.length ? keep[keep.length - 1] : ring[(i + ring.length - 1) % ring.length];
      const p = ring[i];
      const c = ring[(i + 1) % ring.length];
      const len = Math.hypot(c.x - a.x, c.z - a.z);
      const off = len > 1e-9 ? Math.abs((c.x - a.x) * (p.z - a.z) - (c.z - a.z) * (p.x - a.x)) / len : Math.hypot(p.x - a.x, p.z - a.z);
      // Unmoved outline corners stay as mapped; anything the trim touched or made goes when it adds no shape.
      if ((p.moved || !p.fixed) && off < TRIM_TOLERANCE) { changed = true; continue; }
      keep.push(p);
    }
    ring = keep;
  }
  return ring.map((p) => [p.x, p.z] as [number, number]);
}

/** No two non-adjacent edges of the ring cross. */
function isSimple(ring: Ring): boolean {
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const [ax, az] = ring[i], [bx, bz] = ring[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const [cx, cz] = ring[j], [dx, dz] = ring[(j + 1) % n];
      if (segmentsCross(ax, az, bx, bz, cx, cz, dx, dz)) return false;
    }
  }
  return true;
}

/** Clear height kept under any building a street runs beneath. */
const PASSAGE_CLEARANCE = 6;
/** Wall within this many meters of a passage street's roadway stays open down to the street. */
const PASSAGE_MARGIN = 1;
/** Wall pieces along an edge, when deciding where a passage opens. */
const PASSAGE_STEP = 1;
/**
 * A building over a covered road (a freeway, a tunnel, a building passage) is that road's tunnel:
 * its wall within this many meters of the roadway is the portal face, bare concrete up to the
 * passage ceiling.
 */
const PORTAL_REACH = 4;
/** The portal faces and retaining walls: the concrete of the core's tunnel headwalls (structures.ts). */
const PORTAL_CONCRETE = new THREE.Color('#b3ada2');
/** The concrete facing stands this far (m) off the wall it covers, clear of its depth. */
const PORTAL_FACING = 0.06;
/** Inside the tunnel: a darker soffit over the lanes, concrete walls, and warm rows of lights (the real I-5 under the Convention Center). */
const TUNNEL_SOFFIT = new THREE.Color('#6f6b64');
const TUNNEL_WALL = new THREE.Color('#99948a');
const TUNNEL_LAMP = new THREE.Color('#ffc679');
/** Tunnel shell stations along the road, the lights' spacing along a row, and about one row per this width of roadway (m). */
const TUNNEL_STEP = 2;
const TUNNEL_LAMP_SPACING = 7;
const TUNNEL_LAMP_ROW = 7;
/** Tunnel walls reach this far below the road and the ground at their foot. */
const TUNNEL_WALL_SINK = 3;
/** Walls reach this far below the lowest ground under the footprint (coarse terrain LODs sag). */
const GROUND_SINK = 1.5;
/** Parts must cover this share of their outline, or the outline is drawn too (with the parts on it). */
const OUTLINE_COVERAGE = 0.9;
/**
 * Outline left uncovered within this many meters of a part counts as covered: an outline traced a
 * little wider than its parts (Rainier Tower's) is not a missing wing to fill with a block.
 */
const PART_SLIVER = 3;
/** An outline drawn under its parts sits this far inside and below them, so the parts' faces win. */
const OUTLINE_INSET = 0.25;
/** Most a building:part steps in from its footprint and up from its top (see extrude). */
const PART_SEPARATION = 0.08;
/** Levels-only parts stretch to their outline's lidar roof when it stands this far over the tallest: meters, and a share of the height. */
const PART_STRETCH = { min: 6, share: 0.15 };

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
  source: HeightSource;
  /** Raised off the ground: min_height, canopies, skybridges over a street. */
  overhead: boolean;
  /** Streets passing under a grounded solid, and the ceiling over them. */
  passage: StreetRun[] | null;
  ceiling: number;
  /** Drawn although it has parts: inset, capped flat, no rooftop kit. */
  underParts: boolean;
  roof: Roof;
  /** The building's tallest solid: the only one that gets a rooftop penthouse. */
  summit: boolean;
  /** House-like: painted siding, punched sashes, a stoop; never a storefront band. */
  house: boolean;
  /** Shop frontage: OSM has a shop here, or the block is a shop strip. */
  storefront: boolean;
  /**
   * The storefront host it stands for: its own id, or for a part of an outline drawn only through
   * its parts (they cover it), the outline's id, which is what the shops along its walls front.
   */
  host: number;
  /** A canopy (building=roof, carport): a slab overhead on posts (canopyPosts). */
  canopy: boolean;
}

const segmentDistance = (x: number, z: number, [ax, az]: [number, number], [bx, bz]: [number, number]) => {
  const vx = bx - ax;
  const vz = bz - az;
  const t = THREE.MathUtils.clamp(((x - ax) * vx + (z - az) * vz) / (vx * vx + vz * vz || 1), 0, 1);
  return Math.hypot(x - ax - vx * t, z - az - vz * t);
};
const nearRing = (x: number, z: number, ring: Ring, d: number) => ring.some((p, i) => segmentDistance(x, z, p, ring[(i + 1) % ring.length]) < d);

const centroid = (ring: Ring): [number, number] => [ring.reduce((s, p) => s + p[0], 0) / ring.length, ring.reduce((s, p) => s + p[1], 0) / ring.length];
const insideFootprint = (x: number, z: number, f: Footprint) => pointInRing(x, z, f.outer) && !f.holes.some((h) => pointInRing(x, z, h));

/** Share of the outline's area under any of its parts (or a sliver beside one), sampled on a grid. */
function partCoverage(o: Footprint, parts: Footprint[], area: number): number {
  const b = ringBounds(o.outer);
  const step = THREE.MathUtils.clamp(Math.sqrt(area) / 16, 0.5, 3);
  let n = 0;
  let hit = 0;
  for (let z = b.minZ + step / 2; z < b.maxZ; z += step) {
    for (let x = b.minX + step / 2; x < b.maxX; x += step) {
      if (!insideFootprint(x, z, o)) continue;
      n++;
      if (parts.some((p) => insideFootprint(x, z, p) || nearRing(x, z, p.outer, PART_SLIVER))) hit++;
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

/** A canopy's slab under its roof (m). */
const CANOPY_SLAB = 0.6;
/** A canopy's posts: this far in from its edge (m), this thick (m), at most this far apart along it (m). */
const POST_INSET = 0.8;
const POST_SIZE = 0.35;
const POST_SPAN = 15;
/** An outline corner turns more than this (radians): a canopy post stands there. */
const POST_CORNER = 0.35;
const POST_COLOUR = new THREE.Color('#9a9ea0');

/**
 * The posts a canopy slab stands on, from the ground up to its underside: one in from each corner
 * of its outline and more along any side longer than POST_SPAN (a round canopy gets them every
 * POST_SPAN around). None in a roadway (a canopy over a street spans it) or where the ground
 * already meets the slab. Structural walls, so they collide and world:check reads the slab as held.
 */
function canopyPosts(mesh: MeshData, s: Solid, outer: Ring, terrain: Float32Array, streets: StreetProbe) {
  const ring = inset(outer, POST_INSET);
  const n = ring.length;
  const turn = (i: number) => {
    const [px, pz] = ring[(i + n - 1) % n], [x, z] = ring[i], [qx, qz] = ring[(i + 1) % n];
    const d = Math.atan2(qz - z, qx - x) - Math.atan2(z - pz, x - px);
    return Math.abs(Math.atan2(Math.sin(d), Math.cos(d)));
  };
  let corners = ring.map((_, i) => i).filter((i) => turn(i) > POST_CORNER);
  if (corners.length < 3) corners = ring.map((_, i) => i);
  const at: [number, number, number][] = [];
  for (let c = 0; c < corners.length; c++) {
    // The path from this corner to the next, its posts evenly spaced along it.
    const path: Ring = [];
    for (let i = corners[c]; ; i = (i + 1) % n) {
      path.push(ring[i]);
      if (path.length > 1 && i === corners[(c + 1) % corners.length]) break;
    }
    const lengths = path.slice(1).map(([x, z], i) => Math.hypot(x - path[i][0], z - path[i][1]));
    const total = lengths.reduce((a, b) => a + b, 0);
    const count = Math.max(1, Math.ceil(total / POST_SPAN));
    for (let k = 0; k < count; k++) {
      let along = (total * k) / count;
      let i = 0;
      while (i < lengths.length - 1 && along > lengths[i]) along -= lengths[i++];
      const [ax, az] = path[i], [bx, bz] = path[i + 1];
      const t = lengths[i] > 0 ? along / lengths[i] : 0;
      at.push([ax + (bx - ax) * t, az + (bz - az) * t, Math.atan2(bz - az, bx - ax)]);
    }
  }
  const h = POST_SIZE / 2;
  for (const [x, z, yaw] of at) {
    if (!pointInRing(x, z, outer) || streets.clearance(x, z, -1) < h) continue;
    const c = Math.cos(yaw), sn = Math.sin(yaw);
    const foot: Ring = [[-h, -h], [h, -h], [h, h], [-h, h]].map(([dx, dz]) => [x + dx * c - dz * sn, z + dx * sn + dz * c]);
    const ground = Math.min(...foot.map(([px, pz]) => sampleGrid(terrain, px, pz)));
    if (ground > s.bottom - 1) continue;
    const bottom = ground - GROUND_SINK;
    const w = facadeW(Facade.Parapet, s.bottom - ground);
    const r = orient(foot, true);
    for (let i = 0; i < 4; i++) {
      const [ax, az] = r[i];
      const [bx, bz] = r[(i + 1) % 4];
      mesh.quad(
        mesh.vert(ax, bottom, az, POST_COLOUR, 0, 0, 0, w), mesh.vert(bx, bottom, bz, POST_COLOUR, 0, 0, 0, w),
        mesh.vert(bx, s.bottom, bz, POST_COLOUR, 0, s.bottom - bottom, 0, w), mesh.vert(ax, s.bottom, az, POST_COLOUR, 0, s.bottom - bottom, 0, w),
      );
    }
  }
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
  land: ResidentialLand,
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

  type Draft = Omit<Solid, 'bottom' | 'top' | 'overhead' | 'passage' | 'summit' | 'host'> & { minHeight: number; canopy: boolean; spans: boolean; streets: StreetRun[] | null };
  const drafts: Draft[] = [];
  const refs = new Map<Footprint, number>();
  const draft = (f: Footprint, underParts: boolean) => {
    const area = Math.abs(signedArea(f.outer));
    // Slivers are dropped, except tagged parts: spires and lanterns are a meter across.
    if (area < (f.tags['building:part'] && f.tags.height ? 0.25 : 6)) return null;
    // Reaching out over the bay (the seabed is under part of it), or a named pier shed: a pier building.
    const pier = lowestGround(f, terrain) <= SEABED + 0.5 || /^pier \d+\b/i.test(f.tags.name ?? '');
    const district = pier ? 'pier' : districtAt(...centroid(f.outer));
    // Parts take the house/storefront context of the outline they stand in, so an apartment or a
    // shop does not grow a siding-clad wing just because its roof part is small.
    const owner = parentOf.get(f) ?? f;
    const house = !pier && houseAt(owner, Math.abs(signedArea(owner.outer)), land);
    const [ox, oz] = centroid(owner.outer);
    const storefront = !pier && land.shops(ox, oz) > SHOPFRONT_AREA;
    const parent = parentOf.get(f);
    const ref = refs.get(parent ?? f) ?? meanGround((parent ?? f).outer);
    refs.set(parent ?? f, ref);
    // An outline drawn under its parts is a plain slab: the parts carry the building's heights.
    const h = buildingHeight(f, area, district, roofFrame(f.outer, f.tags), house, f.data && !underParts ? { data: f.data, ref } : null);
    const massing = MASSING.get(f.id);
    if (massing) h.top = massing.roof !== undefined ? massing.roof - ref : massing.sections[massing.sections.length - 1].y;
    if (h.top < 2.2) return null;
    const streets = streetPoints.under(f.outer);
    const ceiling = streets ? Math.max(...streets.flatMap((r) => r.pts.map((p) => p.h))) + PASSAGE_CLEARANCE : -Infinity;
    // Too low to keep a street running under it clear.
    if (ref + h.top <= ceiling + 0.6) return null;
    const type = f.tags.building ?? f.tags['building:part'] ?? '';
    const d: Draft = {
      f, district, area, ref, height: h.top, minHeight: h.base, estimated: h.estimated, source: h.source, underParts, streets, ceiling,
      canopy: type === 'roof' || type === 'carport',
      spans: type === 'bridge' || f.tags['building:part'] === 'bridge' || parseInt(f.tags.layer ?? '0', 10) >= 1,
      roof: underParts ? { ...h.roof, shape: 'flat', height: 0 } : h.roof,
      house, storefront,
    };
    drafts.push(d);
    return d;
  };
  const partDrafts = new Map<Footprint, Draft>();
  for (const p of parts) {
    const parent = parentOf.get(p);
    // A hand-built landmark or massing stands for the whole building, parts included; a
    // hand-built tower (downtown.ts) stands for just the parts it names.
    if (excluded(p) || (parent && (excluded(parent) || MASSING.get(parent.id)?.replacesParts))) continue;
    const d = draft(p, false);
    if (d) partDrafts.set(p, d);
  }
  /** Parts drawn in place of an outline they cover: the outline's id (Solid.host). */
  const standsFor = new Map<Footprint, number>();
  // Parts tagged with levels only (or nothing) under a measured outline: where the lidar's roof
  // stands well above the tallest of them, the levels undercount or the parts are guesses, so they
  // all stretch, bases with them, until the tallest meets it. Parts with a tagged height keep it.
  // A canopy part (a roof slab) standing at or over the tallest part's roof never sets the stretch
  // but rises by the tallest's rise, keeping its gap: the Justice Center's 12-level roof canopy
  // stayed put while its tower grew through it. Lower canopies (City Hall's over its steps) stay.
  for (const [o, kids] of children) {
    const data = o.data;
    if (!data || !Number.isFinite(data.top) || !Number.isFinite(data.ground) || !Number.isFinite(data.level)) continue;
    const drafted = kids.map((k) => partDrafts.get(k)).filter((d): d is Draft => !!d && !d.canopy);
    if (!drafted.length || kids.some(excluded) || drafted.some((d) => d.f.tags.height || d.f.tags.min_height || MASSING.has(d.f.id))) continue;
    const tallest = drafted.reduce((a, b) => (b.height > a.height ? b : a));
    // A tallest part over most of the outline carries the median roof; a slimmer one the highest.
    const roofZ = tallest.area >= 0.5 * Math.abs(signedArea(o.outer)) ? data.level : data.top;
    const above = roofZ - data.ground;
    const onRef = roofZ - tallest.ref;
    const target = onRef > above * 0.67 ? onRef : above;
    if (target - tallest.height <= Math.max(PART_STRETCH.min, PART_STRETCH.share * target)) continue;
    const k = target / tallest.height;
    for (const kid of kids) {
      const c = partDrafts.get(kid);
      if (!c?.canopy || c.f.tags.height || c.f.tags.min_height || c.ref + c.height < tallest.ref + tallest.height) continue;
      c.height += target - tallest.height;
      c.minHeight += target - tallest.height;
    }
    for (const d of drafted) {
      d.height *= k;
      d.minHeight *= k;
      d.source = 'lidar';
      d.estimated = false;
    }
  }
  for (const o of outlines) {
    if (excluded(o)) continue;
    const kids = MASSING.get(o.id)?.replacesParts ? undefined : children.get(o);
    if (kids && partCoverage(o, kids, Math.abs(signedArea(o.outer))) >= OUTLINE_COVERAGE) {
      for (const k of kids) standsFor.set(k, o.id);
      continue;
    }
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
  /**
   * What holds the draft's base up, at its centroid or any corner: the highest roof at or under the
   * base (`roof`, null if none), and whether some volume runs up through the base level instead
   * (a core the part wraps).
   */
  const restingOn = (d: Draft) => {
    const base = d.ref + d.minHeight;
    const [cx, cz] = centroid(d.f.outer);
    // Corners pulled a little inside, so a corner on a shared wall tests the volume it belongs to.
    const probes: [number, number][] = [[cx, cz], ...d.f.outer.map(([x, z]): [number, number] => {
      const len = Math.hypot(cx - x, cz - z) || 1;
      const t = Math.min(0.5, len / 2) / len;
      return [x + (cx - x) * t, z + (cz - z) * t];
    })];
    let roof: number | null = null;
    let through = false;
    for (const [x, z] of probes) {
      for (const q of buckets.get(`${Math.floor(x / size)},${Math.floor(z / size)}`) ?? []) {
        if (q === d || q.ref + q.minHeight >= base - 0.5 || !insideFootprint(x, z, q.f)) continue;
        const top = q.ref + q.height;
        if (top <= base + 0.5) roof = Math.max(roof ?? -Infinity, Math.min(base, top));
        else through = true;
      }
    }
    return { roof, through };
  };

  const solids: Solid[] = [];
  for (const d of drafts) {
    const { streets, ceiling } = d;
    // Outlines keep their min_height as tagged, as do canopies, bridges and anything over a street.
    // A raised part comes down onto the highest roof under it (stacked sections whose tags leave a
    // storey's gap between them close it, even where a core runs up through both), stays where a
    // core alone holds it, and comes down to the ground when nothing is under it.
    let base = d.minHeight > 0 ? d.ref + d.minHeight : null;
    if (base !== null && !d.canopy && !d.spans && !streets && d.f.tags['building:part']) {
      const { roof, through } = restingOn(d);
      base = roof !== null ? roof : through ? base : null;
    }
    const overhead = base !== null || (d.spans && streets !== null);
    const top = d.ref + d.height - (d.underParts ? OUTLINE_INSET : 0);
    // Overhead: keep any street under it clear. Grounded: down to the lowest ground under it, and
    // where a street runs under, the walls open over it and a ceiling closes the passage.
    const bottom = overhead ? Math.max(base ?? -Infinity, ceiling) : lowestGround(d.f, terrain) - GROUND_SINK;
    // No thicker than a canopy's slab: a sliver, or squeezed out under a street's clearance. A
    // canopy is exactly a slab thick, on its posts (canopyPosts): compared with a centimetre's slack,
    // so the rounding of its ground height never decides whether it stands.
    if (d.canopy ? top - bottom < CANOPY_SLAB - 0.01 : top - bottom <= CANOPY_SLAB + 1e-6) continue;
    solids.push({
      f: d.f, district: d.district, area: d.area, ref: d.ref, height: d.height, bottom, top, estimated: d.estimated, source: d.source,
      overhead, passage: overhead ? null : streets, ceiling, underParts: d.underParts, roof: d.roof, summit: true,
      house: d.house, storefront: d.storefront, host: standsFor.get(d.f) ?? d.f.id, canopy: d.canopy,
    });
  }
  // Only a building's tallest solid is its summit: setbacks and podiums carry no penthouse.
  const buildingTop = new Map<Footprint, number>();
  const buildingOf = (s: Solid) => parentOf.get(s.f) ?? s.f;
  for (const s of solids) buildingTop.set(buildingOf(s), Math.max(buildingTop.get(buildingOf(s)) ?? -Infinity, s.top));
  for (const s of solids) s.summit = s.top >= buildingTop.get(buildingOf(s))! - 0.5;
  return solids;
}

/** A named shop's door: its building gets a painted storefront sign and a shopfront facade. */
export interface StorefrontSign { text: string; x: number; z: number }

export function buildBuildings(
  outlines: Footprint[],
  parts: Footprint[],
  terrain: Float32Array,
  streets: StreetProbe,
  streetPoints: StreetPoints,
  land: ResidentialLand,
  excluded: (f: Footprint) => boolean,
  signs: StorefrontSign[] = [],
  /** Outlines whose shopfronts the storefront kit draws: no generic awnings of their own. */
  storefrontHosts: Set<number> = new Set(),
  /** Wall colours (sRGB hex) from storefront look records, for outlines one business fronts. */
  wallColours: Map<number, string> = new Map(),
): {
  mesh: MeshData; total: number; estimated: number; lifted: number; houses: number; storefronts: number; sources: Record<HeightSource, number>; audit: BuildingAudit[];
  /** Each drawn outline's roof height, whether it bridges a street (no shopfront), and the streets passing under it (none over them). */
  hosts: Map<number, { top: number; skip: boolean; passage?: StreetRun[] }>;
  /** Recorded facades' storefront bands (facades.ts), by footprint: the storefront kit hangs signs and awnings on them. */
  grounds: Map<number, FacadeGround>;
  /** Solids over a covered road (tunnelShell), with their passage ceiling: nothing tall stands under them. */
  portals: { id: number; name: string; x: number; z: number; outer: Ring; holes: Ring[]; ceiling: number }[];
} {
  const mesh = new MeshData('building');
  // Hand-built landmarks stand in for their OSM outlines (and so all their parts), the towers for their parts.
  const solids = planSolids(outlines, parts, terrain, streetPoints, (f) => excluded(f) || LANDMARK_WAYS.has(f.id) || TOWER_WAYS.has(f.id), land);
  // Attach each sign to the smallest footprint that contains its door, preferring the outline
  // over a building:part (a part may cover only the ground floor the shop sits in). A big host
  // (the Market arcade, a Broadway block) may carry two boards, never more: the second sign
  // still lands by its own door, so the wall stays legible instead of tiled with shop names.
  const signed = new Map<number, StorefrontSign[]>();
  for (const sign of signs) {
    let host: Footprint | null = null;
    for (const f of [...outlines, ...parts]) {
      if (!pointInRing(sign.x, sign.z, f.outer)) continue;
      if (!host || Math.abs(signedArea(f.outer)) < Math.abs(signedArea(host.outer))) host = f;
    }
    // Ada's hand-geocoded door is 70 cm outside its building (its OSM shop node is gone). A board
    // on the nearest wall of a footprint that close is the right answer.
    if (!host) {
      let nearest = Infinity;
      for (const f of outlines) {
        for (const [x, z] of f.outer) {
          const d = Math.hypot(x - sign.x, z - sign.z);
          if (d < nearest) { nearest = d; host = f; }
        }
      }
      if (nearest > 2.5) continue;
    }
    if (!host) continue;
    const list = signed.get(host.id) ?? [];
    if (list.length < 2) list.push(sign);
    signed.set(host.id, list);
  }
  let houses = 0;
  let storefronts = 0;
  const sources: Record<HeightSource, number> = { tagged: 0, lidar: 0, assessor: 0, estimated: 0 };
  const audit: BuildingAudit[] = [];
  const hosts = new Map<number, { top: number; skip: boolean; passage?: StreetRun[] }>();
  const grounds = new Map<number, FacadeGround>();
  for (const s of solids) {
    const style = styleFor(s.f, s.height, s.district, !!signed.get(s.f.id)?.length || storefrontHosts.has(s.host), s.house, s.storefront);
    const recorded = wallColours.get(s.host);
    if (recorded) style.wall = new THREE.Color(recorded);
    // A facade record (facades.ts) is the building as photographed: its wall, its own storefronts.
    const look = s.f.facade?.record;
    if (look) Object.assign(style, { wall: new THREE.Color(look.wall.colour), facade: Facade.Recorded, awning: null });
    const facade = extrude(mesh, s, terrain, streets, style, signed.get(s.f.id), storefrontHosts.has(s.host), grounds);
    // Outlines, and parts tagged buildings themselves (a storefront host when no outline holds them: frontageHosts).
    if (!s.f.tags['building:part'] || (s.f.tags.building && s.f.tags.building !== 'no')) {
      const was = hosts.get(s.f.id);
      hosts.set(s.f.id, { top: Math.max(s.top, was?.top ?? -Infinity), skip: s.overhead, passage: s.passage ? [...(was?.passage ?? []), ...s.passage] : was?.passage });
    }
    // An outline drawn through its parts hosts its shops on its grounded parts' walls.
    if (s.host !== s.f.id && !s.overhead) {
      const was = hosts.get(s.host);
      hosts.set(s.host, { top: Math.max(s.top, was?.top ?? -Infinity), skip: !!was?.skip, passage: s.passage ? [...(was?.passage ?? []), ...s.passage] : was?.passage });
    }
    if (facade === Facade.House) houses++;
    else if (facade === Facade.Storefront) storefronts++;
    sources[s.source]++;
    const t = s.f.tags;
    if (t['addr:housenumber'] && !t['building:part']) {
      const { frame } = s.roof;
      audit.push({
        address: `${t['addr:housenumber']} ${t['addr:street'] ?? ''}`.trim(), id: s.f.id, centroid: centroid(s.f.outer),
        height: Math.round(s.height * 10) / 10, roof: s.roof.shape, rise: Math.round(s.roof.height * 10) / 10,
        ridge: Math.round(((Math.atan2(frame.rx, -frame.rz) * 180) / Math.PI + 360) % 180),
        wall: `#${style.wall.getHexString(THREE.SRGBColorSpace)}`, roofColour: `#${style.roof.getHexString(THREE.SRGBColorSpace)}`,
        source: s.source, house: s.house, year: s.f.data?.year ?? 0,
      });
    }
  }
  // The hand-built glass landmarks stand only in a build whose bounds hold their site; a lattice
  // square's build elsewhere skips them. Inside the bounds a missing OSM part still throws: that
  // is a broken fetch, not a smaller map.
  if (inArea(...project(...SPHERES.site))) amazonSpheres(mesh, parts, terrain);
  if (inArea(...project(...ARENA.site))) climatePledgeArena(mesh, parts, terrain);
  downtownLandmarks(mesh, outlines, parts, terrain);
  return {
    mesh,
    total: solids.length,
    estimated: solids.filter((s) => s.estimated).length,
    lifted: solids.filter((s) => s.ceiling > -Infinity).length,
    houses,
    storefronts,
    sources,
    audit,
    hosts,
    grounds,
    portals: solids.filter((s) => s.passage?.some((r) => r.cover)).map((s) => {
      const [x, z] = centroid(s.f.outer);
      return { id: s.f.id, name: s.f.tags.name ?? '', x, z, outer: s.f.outer, holes: s.f.holes, ceiling: s.ceiling };
    }),
  };
}

/** What the build drew for an addressed building: for checking a block against the real one. */
export interface BuildingAudit {
  address: string;
  id: number;
  centroid: [number, number];
  /** Meters above the building's ground; the roof's shape, rise and ridge bearing (0-179°). */
  height: number;
  roof: string;
  rise: number;
  ridge: number;
  wall: string;
  roofColour: string;
  source: HeightSource;
  house: boolean;
  year: number;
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
export function passageLintel(x: number, z: number, runs: StreetRun[]): number | null {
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

/** How far (m) a point stands off a run's roadway edge (negative: over the roadway), and the road's height abreast of it. */
function offRun(x: number, z: number, run: StreetRun): { d: number; h: number } {
  let d = Infinity;
  let h = 0;
  for (let i = 1; i < run.pts.length; i++) {
    const a = run.pts[i - 1];
    const b = run.pts[i];
    const vx = b.x - a.x;
    const vz = b.z - a.z;
    const t = THREE.MathUtils.clamp(((x - a.x) * vx + (z - a.z) * vz) / (vx * vx + vz * vz || 1), 0, 1);
    const e = Math.hypot(x - (a.x + vx * t), z - (a.z + vz * t)) - run.half;
    if (e < d) {
      d = e;
      h = a.h + (b.h - a.h) * t;
    }
  }
  return { d, h };
}

/**
 * The tunnel a covered road runs through under a building (I-5 under the Convention Center): a
 * concrete soffit over its roadway and sidewalks at the passage lintel (road + PASSAGE_CLEARANCE)
 * with rows of lights, and, on a freeway, walls at its edges from below the road up to the
 * building's passage ceiling, so no cut bank or daylight shows from the lanes. Clipped to the footprint. A wall is left out where it
 * would stand on another roadway (lanes merging, carriageways side by side), and the whole shell
 * where another road under the building passes within the clearance. Visual only, like the
 * region's bores (highways.ts addTunnel).
 */
function tunnelShell(mesh: MeshData, s: Solid, covers: StreetRun[], outer: Ring, holes: Ring[], terrain: Float32Array, streets: StreetProbe) {
  type Station = { x: number; z: number; h: number };
  const inside = (x: number, z: number) => pointInRing(x, z, outer) && !holes.some((r) => pointInRing(x, z, r));
  /** Where the run crosses the footprint's edge between a station inside and one outside. */
  const crossing = (a: Station, b: Station): Station => {
    let lo = 0;
    let hi = 1;
    for (let k = 0; k < 8; k++) {
      const t = (lo + hi) / 2;
      if (inside(a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t)) lo = t;
      else hi = t;
    }
    return { x: a.x + (b.x - a.x) * lo, z: a.z + (b.z - a.z) * lo, h: a.h + (b.h - a.h) * lo };
  };
  const soffitKind = facadeW(Facade.Plain, 0);
  const wallKind = facadeW(Facade.Parapet, 0);
  const lampKind = facadeW(Facade.Neon, 0);
  const others = s.passage!;
  for (const run of covers) {
    // The soffit spans its sidewalks too. Only a freeway gets walls: it runs in a cut whose banks
    // they hide, where a street or an alley through a building runs on the building's floor.
    const half = run.half + Math.max(PASSAGE_MARGIN, run.walk + 0.5);
    const walled = run.freeway;
    const stations: Station[] = [];
    for (let i = 1; i < run.pts.length; i++) {
      const a = run.pts[i - 1];
      const b = run.pts[i];
      const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / TUNNEL_STEP));
      for (let k = i === 1 ? 0 : 1; k <= n; k++) stations.push({ x: a.x + ((b.x - a.x) * k) / n, z: a.z + ((b.z - a.z) * k) / n, h: a.h + ((b.h - a.h) * k) / n });
    }
    const pieces: Station[][] = [];
    let piece: Station[] | null = null;
    for (let i = 0; i < stations.length; i++) {
      const p = stations[i];
      if (inside(p.x, p.z)) {
        if (!piece) {
          piece = i > 0 ? [crossing(p, stations[i - 1])] : [];
          pieces.push(piece);
        }
        piece.push(p);
      } else if (piece) {
        piece.push(crossing(stations[i - 1], p));
        piece = null;
      }
    }
    const rows = Math.max(1, Math.round((run.half * 2) / TUNNEL_LAMP_ROW));
    for (const pts of pieces) {
      if (pts.length < 2) continue;
      const normal = (i: number): [number, number] => {
        const a = pts[Math.max(0, i - 1)];
        const b = pts[Math.min(pts.length - 1, i + 1)];
        const len = Math.hypot(b.x - a.x, b.z - a.z) || 1;
        return [-(b.z - a.z) / len, (b.x - a.x) / len];
      };
      let along = 0;
      let nextLamp = TUNNEL_LAMP_SPACING / 2;
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1];
        const b = pts[i];
        const len = Math.hypot(b.x - a.x, b.z - a.z);
        along += len;
        const [mx, mz] = [(a.x + b.x) / 2, (a.z + b.z) / 2];
        const low = Math.min(a.h, b.h);
        // Another road under the building passes through this stretch's clearance (a ramp over it).
        const over = others.some((o) => {
          if (o.way === run.way) return false;
          const { d, h } = offRun(mx, mz, o);
          return d < 0 && h > low + 1 && h < low + PASSAGE_CLEARANCE + 1;
        });
        if (over) {
          nextLamp = along + TUNNEL_LAMP_SPACING / 2;
          continue;
        }
        const [nax, naz] = normal(i - 1);
        const [nbx, nbz] = normal(i);
        // At the lintel the walls open to (passageLintel), so the soffit meets the portal face's top.
        const ya = Math.min(passageLintel(a.x, a.z, others) ?? a.h + PASSAGE_CLEARANCE, s.ceiling);
        const yb = Math.min(passageLintel(b.x, b.z, others) ?? b.h + PASSAGE_CLEARANCE, s.ceiling);
        mesh.quad(
          mesh.vert(a.x - nax * half, ya, a.z - naz * half, TUNNEL_SOFFIT, 0, 0, 0, soffitKind),
          mesh.vert(b.x - nbx * half, yb, b.z - nbz * half, TUNNEL_SOFFIT, 0, 0, 0, soffitKind),
          mesh.vert(b.x + nbx * half, yb, b.z + nbz * half, TUNNEL_SOFFIT, 0, 0, 0, soffitKind),
          mesh.vert(a.x + nax * half, ya, a.z + naz * half, TUNNEL_SOFFIT, 0, 0, 0, soffitKind),
        );
        for (const side of walled ? [1, -1] : []) {
          const [ax, az] = [a.x + nax * half * side, a.z + naz * half * side];
          const [bx, bz] = [b.x + nbx * half * side, b.z + nbz * half * side];
          const [wx, wz] = [(ax + bx) / 2, (az + bz) / 2];
          if (streets.clearance(wx, wz, run.way) < 0.5 || others.some((o) => o.way !== run.way && offRun(wx, wz, o).d < Math.max(PASSAGE_MARGIN, o.walk + 1))) continue;
          // Down past the road and the ground at its foot, so no cut bank shows under it.
          const fa = Math.min(a.h, sampleGrid(terrain, ax, az)) - TUNNEL_WALL_SINK;
          const fb = Math.min(b.h, sampleGrid(terrain, bx, bz)) - TUNNEL_WALL_SINK;
          mesh.quad(
            mesh.vert(ax, fa, az, TUNNEL_WALL, 0, 0, 0, wallKind), mesh.vert(bx, fb, bz, TUNNEL_WALL, 0, 0, 0, wallKind),
            mesh.vert(bx, s.ceiling, bz, TUNNEL_WALL, 0, 0, 0, wallKind), mesh.vert(ax, s.ceiling, az, TUNNEL_WALL, 0, 0, 0, wallKind),
          );
        }
        // Rows of lights down the lanes, just under the soffit.
        for (; nextLamp <= along; nextLamp += TUNNEL_LAMP_SPACING) {
          const t = len > 0 ? 1 - (along - nextLamp) / len : 0;
          const [x, z] = [a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t];
          const y = ya + (yb - ya) * t - 0.05;
          const [ux, uz] = len > 0 ? [(b.x - a.x) / len, (b.z - a.z) / len] : [-naz, nax];
          for (let r = 0; r < rows; r++) {
            const v = -run.half + ((r + 0.5) * 2 * run.half) / rows;
            const [cx, cz] = [x + nax * v, z + naz * v];
            const [la, lb] = [0.7, 0.18];
            mesh.quad(
              mesh.vert(cx - ux * la - nax * lb, y, cz - uz * la - naz * lb, TUNNEL_LAMP, 0, 0, 0, lampKind),
              mesh.vert(cx + ux * la - nax * lb, y, cz + uz * la - naz * lb, TUNNEL_LAMP, 0, 0, 0, lampKind),
              mesh.vert(cx + ux * la + nax * lb, y, cz + uz * la + naz * lb, TUNNEL_LAMP, 0, 0, 0, lampKind),
              mesh.vert(cx - ux * la + nax * lb, y, cz - uz * la + naz * lb, TUNNEL_LAMP, 0, 0, 0, lampKind),
            );
          }
        }
      }
    }
  }
}

function extrude(
  mesh: MeshData, s: Solid, terrain: Float32Array, streets: StreetProbe, style: Style, signs?: StorefrontSign[], kitFront = false,
  grounds?: Map<number, FacadeGround>,
): Facade {
  const { f, area, height, bottom, roof } = s;
  const massing = MASSING.get(f.id);
  if (massing) {
    extrudeMassing(mesh, s, massing, style, terrain);
    return style.facade;
  }
  // Overlapping parts often share walls and roof heights: each part steps in and up by its own few
  // centimeters so coincident faces of differently coloured parts never fight (MoPOP's skins).
  const separation = f.tags['building:part'] ? PART_SEPARATION * (0.25 + 0.75 * hash01(f.id + 29)) : 0;
  const top = s.top + separation;
  const outer = s.underParts ? inset(orient(f.outer, true), OUTLINE_INSET) : separation ? inset(orient(f.outer, true), separation) : orient(f.outer, true);
  const holes = f.holes.map((h) => orient(h, false));
  const [cx, cz] = centroid(outer);
  // Walls stop at the eaves; a pitched roof rises from there to the top.
  const eaves = top - roof.height;
  // A house's porches and bays stand lower, under shed roofs of their own that meet its walls
  // below the eaves, and its roof spans the main block only (houseWings).
  let split = s.house && !f.tags['building:part'] && !holes.length && !s.passage && !s.overhead && roof.shape !== 'flat' &&
    roof.shape !== 'pyramidal' && roof.shape !== 'dome' ? houseWings(outer, roof.frame) : null;
  const wings = split?.wings.map(({ ring, frame }) => {
    const ground = Math.max(s.ref, ...ring.map(([x, z]) => sampleGrid(terrain, x, z)));
    const rise = Math.min(2 * frame.B * WING_PITCH, WING_RISE);
    const high = Math.min(eaves - 0.3, ground + WING_TOP);
    return { ring, eaves: high - rise, ground, roof: { shape: 'skillion', height: rise, frame } satisfies Roof };
  });
  // Under a low eave or on the uphill side a wing would come out a kerb: that house keeps one roof.
  if (wings?.some((w) => w.eaves < w.ground + 2.2)) split = null;

  const covers = s.passage?.filter((r) => r.cover) ?? [];
  const inSolid = (x: number, z: number) => pointInRing(x, z, outer) && !holes.some((r) => pointInRing(x, z, r));
  const walls = (ring: Ring, eaves: number) => {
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
      const w = facadeW(style.facade, Math.max(0, eaves - street));
      // Over a passage the wall is cut into pieces, open below the lintel where the street passes.
      const n = s.passage ? Math.max(1, Math.ceil(len / PASSAGE_STEP)) : 1;
      const mid = (k: number): [number, number] => [ax + ((bx - ax) * (k + 0.5)) / n, az + ((bz - az) * (k + 0.5)) / n];
      const foot = (k: number) => (s.passage ? passageLintel(...mid(k), s.passage) ?? bottom : bottom);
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
          mesh.vert(qx, eaves, qz, style.wall, u1, eaves - street, style.seed, w), mesh.vert(px, eaves, pz, style.wall, u0, eaves - street, style.seed, w),
        );
        k0 = k;
        y0 = y;
      }
      u += len;
      if (!covers.length) continue;
      // Over a covered road the building is its tunnel: below the passage ceiling, the wall at the
      // road's mouth (its portal face) and wherever it stands down in the cut, below every street
      // under the building (retaining walls), is faced in bare concrete with no windows. The facing
      // stands just off the wall, outside the building, and is drawn only: the wall itself is unchanged.
      const bare = (k: number) => {
        const [x, z] = mid(k);
        const ground = sampleGrid(terrain, x, z);
        return foot(k) < s.ceiling && ground < s.ceiling && (ground < s.ceiling - PASSAGE_CLEARANCE - 1 || covers.some((r) => offRun(x, z, r).d <= PORTAL_REACH));
      };
      const [mx, mz] = mid(0);
      const [ex, ez] = [-(bz - az) / len, (bx - ax) / len];
      const out = inSolid(mx + ex * 0.3, mz + ez * 0.3) ? -PORTAL_FACING : PORTAL_FACING;
      const kind = facadeW(Facade.Parapet, 0);
      mesh.visualOnly(() => {
        let k1 = 0;
        let y1 = foot(0);
        let c1 = bare(0);
        for (let k = 1; k <= n; k++) {
          const y = k < n ? foot(k) : NaN;
          const c = k < n && bare(k);
          if (y === y1 && c === c1) continue;
          if (c1) {
            const [px, pz] = [ax + ((bx - ax) * k1) / n + ex * out, az + ((bz - az) * k1) / n + ez * out];
            const [qx, qz] = [ax + ((bx - ax) * k) / n + ex * out, az + ((bz - az) * k) / n + ez * out];
            const top = Math.min(s.ceiling, eaves);
            mesh.quad(
              mesh.vert(px, y1, pz, PORTAL_CONCRETE, 0, 0, 0, kind), mesh.vert(qx, y1, qz, PORTAL_CONCRETE, 0, 0, 0, kind),
              mesh.vert(qx, top, qz, PORTAL_CONCRETE, 0, 0, 0, kind), mesh.vert(px, top, pz, PORTAL_CONCRETE, 0, 0, 0, kind),
            );
          }
          k1 = k;
          y1 = y;
          c1 = c;
        }
      });
    }
  };
  // A facade record draws its own walls (facades.ts), unless the building bridges a street; an outline
  // drawn under its parts leaves them to its parts.
  const look = f.facade?.record && !s.passage && !s.underParts && !split && !(s.overhead && !f.tags['building:part']) ? f.facade.record : null;
  if (!look && style.facade === Facade.Recorded) style.facade = Facade.Storefront;
  if (look) {
    const parapet = roof.shape === 'flat' && !s.underParts ? (height > 45 ? 1.6 : 0.9) : 0;
    const part = !!f.tags['building:part'];
    const ground = drawFacade(look, { mesh, outer, holes, bottom, eaves, parapet, terrain, streets, seed: style.seed, part, raised: s.overhead });
    if (ground) grounds?.set(f.facade!.host ?? f.id, ground);
  } else if (split) {
    walls(split.core, eaves);
    for (const w of wings!) walls(w.ring, w.eaves);
  } else {
    for (const ring of [outer, ...holes]) walls(ring, eaves);
  }
  if (s.canopy) canopyPosts(mesh, s, outer, terrain, streets);

  // The passage ceiling: the underside of the floors above the street; over a covered road, the
  // tunnel's own soffit and walls inside it.
  if (s.passage) cap(mesh, outer, holes, s.ceiling, covers.length ? TUNNEL_SOFFIT : style.wall.clone().multiplyScalar(0.55), 0, facadeW(Facade.Plain, 0));
  if (covers.length) mesh.visualOnly(() => tunnelShell(mesh, s, covers, outer, holes, terrain, streets));

  // Awnings over street-facing ground floors (over the sidewalk, above the taxi's roof).
  const awning = style.awning;
  if (awning && !kitFront && !s.overhead && !s.passage && height > 4.5) mesh.visualOnly(() => addAwnings(mesh, outer, f.id, awning, terrain, streets));
  // A house's front stoop: one shallow concrete step where the house faces the street. Real
  // Seattle houses all have one, and it is the only geometry that reads "house" from the kerb.
  if (s.house && !s.overhead && !s.passage && !f.tags['building:part'] && height > 4) addStoop(mesh, outer, f.id, terrain, streets);
  if (signs?.length && !s.passage && height > 5) mesh.visualOnly(() => { for (const sign of signs) storefrontSign(mesh, outer, sign, terrain, streets); });

  if (roof.shape !== 'flat') {
    const overhang = s.house && !f.tags['building:part'] ? HOUSE_EAVES : 0;
    if (split) {
      const { rx, rz, nx, nz } = roof.frame;
      const core = frameAlong(split.core, rx, rz, nx, nz);
      // A hip's ridge stays along the block's long side.
      const frame = roof.shape === 'hipped' && core.A < core.B ? frameAlong(split.core, nx, nz, rx, rz) : core;
      pitchedRoof(mesh, split.core, eaves, { ...roof, frame }, style, overhang);
      for (const w of wings!) pitchedRoof(mesh, w.ring, w.eaves, w.roof, style, overhang);
    } else {
      pitchedRoof(mesh, outer, eaves, roof, style, overhang);
    }
    return style.facade;
  }
  // Flat roof with a parapet and rooftop kit. An outline drawn under its parts stays a plain slab:
  // anything on it would poke through the parts.
  cap(mesh, outer, holes, top, style.roof, style.seed, Facade.Roof);
  if (s.underParts) return style.facade;

  // Parapet: the outer wall carried past the roof line (the material is double-sided). Like the
  // rooftop kit below, it is drawn only: nothing drives on a roof.
  const parapet = height > 45 ? 1.6 : 0.9;
  const pc = style.facade === Facade.Curtain ? style.wall.clone().lerp(new THREE.Color('#c9ced1'), 0.5) : style.wall.clone().multiplyScalar(0.88);
  const pw = facadeW(Facade.Parapet, parapet);
  mesh.visualOnly(() => {
    for (let i = 0; i < outer.length; i++) {
      const [ax, az] = outer[i];
      const [bx, bz] = outer[(i + 1) % outer.length];
      mesh.quad(
        mesh.vert(ax, top, az, pc, 0, 0, 0, pw), mesh.vert(bx, top, bz, pc, 0, 0, 0, pw),
        mesh.vert(bx, top + parapet, bz, pc, 0, parapet, 0, pw), mesh.vert(ax, top + parapet, az, pc, 0, parapet, 0, pw),
      );
    }
  });

  // Rooftop kit: a mechanical penthouse on a tower whose height is a guess (a tagged height is
  // already the real roofline), HVAC units on mid-size roofs. Setbacks below the summit stay bare.
  if (!s.summit) return style.facade;
  const b = ringBounds(outer);
  const bw = b.maxX - b.minX;
  const bd = b.maxZ - b.minZ;
  const rnd = mulberry32(f.id);
  const yaw = Math.atan2(outer[1][1] - outer[0][1], outer[1][0] - outer[0][0]);
  const inside = (x: number, z: number) => pointInRing(x, z, outer) && !holes.some((h) => pointInRing(x, z, h));
  mesh.visualOnly(() => {
    if (height > 45 && !f.tags.height && inside(cx, cz)) {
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
  });
  return style.facade;
}

// ---------- pitched roofs ----------
/** A roof plane: height above the eaves = k + kx·x + kz·z. */
type Plane = [k: number, kx: number, kz: number];

const planeAt = (p: Plane, x: number, z: number) => p[0] + p[1] * x + p[2] * z;

/**
 * Planes through consecutive points of a roof profile across the frame: `pts` are (meters from the
 * frame center along the ridge 'a' or across it 'b', height). For a profile that only ever bends
 * downward the roof is the lowest plane at every point.
 */
function profilePlanes(f: RoofFrame, axis: 'a' | 'b', pts: [number, number][]): Plane[] {
  const [vx, vz] = axis === 'a' ? [f.rx, f.rz] : [f.nx, f.nz];
  const c = f.cx * vx + f.cz * vz;
  const planes: Plane[] = [];
  for (let i = 1; i < pts.length; i++) {
    const [s0, h0] = pts[i - 1];
    const [s1, h1] = pts[i];
    const m = (h1 - h0) / (s1 - s0);
    planes.push([h0 - m * (c + s0), m * vx, m * vz]);
  }
  return planes;
}

/** Mansard: the share of the half-width its steep lower slope takes. */
const MANSARD_INSET = 0.3;
/** Gambrel: where the steep lower slope breaks (share of half-width from the eaves) and how high (share of roof height). */
const GAMBREL_KNEE: [number, number] = [0.4, 0.7];
/** Facets across a barrel roof. */
const ROUND_STEPS = 8;
/** Rings up a dome. */
const DOME_STEPS = 6;

function roofPlanes({ shape, height: h, frame: f }: Roof): Plane[] {
  const { A, B } = f;
  const gable = profilePlanes(f, 'b', [[-B, 0], [0, h], [B, 0]]);
  switch (shape) {
    case 'gabled': return gable;
    case 'hipped': return [...gable, ...profilePlanes(f, 'a', [[-A, 0], [-A + B, h]]), ...profilePlanes(f, 'a', [[A - B, h], [A, 0]])];
    case 'skillion': return profilePlanes(f, 'b', [[-B, h], [B, 0]]);
    case 'round': return profilePlanes(f, 'b', Array.from({ length: ROUND_STEPS + 1 }, (_, k): [number, number] => [-B * Math.cos((Math.PI * k) / ROUND_STEPS), h * Math.sin((Math.PI * k) / ROUND_STEPS)]));
    case 'gambrel': {
      const [kb, kh] = GAMBREL_KNEE;
      return profilePlanes(f, 'b', [[-B, 0], [-B * (1 - kb), h * kh], [0, h], [B * (1 - kb), h * kh], [B, 0]]);
    }
    case 'mansard': {
      const d = B * MANSARD_INSET;
      return [
        ...profilePlanes(f, 'b', [[-B, 0], [-B + d, h]]), ...profilePlanes(f, 'b', [[B - d, h], [B, 0]]),
        ...profilePlanes(f, 'a', [[-A, 0], [-A + d, h]]), ...profilePlanes(f, 'a', [[A - d, h], [A, 0]]), [h, 0, 0],
      ];
    }
    // Pyramids and domes over footprints a fan from the center can't cover: a four-sided pyramid.
    default: return [...gable, ...profilePlanes(f, 'a', [[-A, 0], [0, h], [A, 0]])];
  }
}

/** The part of the ring where plane d is ≤ 0 (Sutherland–Hodgman against one half-plane). */
function clipBelow(ring: Ring, d: Plane): Ring {
  const out: Ring = [];
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i];
    const q = ring[(i + 1) % ring.length];
    const dp = planeAt(d, p[0], p[1]);
    const dq = planeAt(d, q[0], q[1]);
    if (dp <= 0) out.push(p);
    if ((dp < 0 && dq > 0) || (dp > 0 && dq < 0)) {
      const t = dp / (dp - dq);
      out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]);
    }
  }
  return out;
}

/** Area centroid of a ring. */
function areaCentroid(ring: Ring): [number, number] {
  let a = 0, x = 0, z = 0;
  for (let i = 0; i < ring.length; i++) {
    const [px, pz] = ring[i];
    const [qx, qz] = ring[(i + 1) % ring.length];
    const c = px * qz - qx * pz;
    a += c;
    x += (px + qx) * c;
    z += (pz + qz) * c;
  }
  return Math.abs(a) < 1e-9 ? centroid(ring) : [x / (3 * a), z / (3 * a)];
}

/**
 * A side slab of a house's box that its outline fills less than this is a wing (porch, entry,
 * bay), not house: past a gable end, where the main roof carried over it is a slice of the gable
 * standing up on a narrow box, and along an eave side, where it is the main slope carried down.
 * Lidar over wings filling half to 0.6 of their side: at a gable end, 31 of 44 sit nearer the
 * shed than the gable slice; along an eave, 9 of 14 nearer the main slope.
 */
const WING_FILL_GABLE = 0.6;
const WING_FILL_EAVE = 0.5;
/** How far a wing reaches out from the house: deeper and it is an addition that carries the roof on. */
const WING_DEPTH = 4.5;
/** Shallower steps are the outline's survey noise, not a wing. */
const WING_MIN = 0.8;
/**
 * A wing's shed roof meets the house this far above the ground: a porch roof over a raised first
 * floor. On 109 wings of 73 random lidar-measured houses, lidar's median height over each wing's
 * outer part is off the shed by 1.8 m (gable ends) and 2.2 m (eave sides) on average, against
 * 3.6 m and 2.7 m for the main roof carried over them.
 */
const WING_TOP = 4.2;
/** The shed's fall per meter out from the house (~19°), and at most this much in all. */
const WING_PITCH = 0.35;
const WING_RISE = 1.2;

interface HouseWings { core: Ring; wings: { ring: Ring; frame: RoofFrame }[] }

/**
 * A house's main block and the porches, entries and bays standing out from it. OSM draws a house
 * with its front porch or a bay in one outline, and the roof's box spans them all: the ridge
 * slides off the main block and each bay rises to the eaves under a slice of the main roof (at a
 * gable end, a narrow full-height box with half a gable on its front). The outline's box is
 * trimmed side by side along its walls: a slab 0.8-4.5 m deep that the outline fills sparsely
 * (WING_FILL_*), standing out as one boxy piece, is a wing. Null when none is.
 */
function houseWings(ring: Ring, ridge: RoofFrame): HouseWings | null {
  const f = boxFrame(ring);
  const axes: [number, number][] = [[f.rx, f.rz], [f.nx, f.nz]];
  const box = axes.map(([ux, uz]) => {
    const d = ring.map(([x, z]) => x * ux + z * uz);
    return [Math.min(...d), Math.max(...d)];
  });
  // The part of r inside the box with axis k's range replaced by [lo, hi].
  const within = (r: Ring, k: number, lo: number, hi: number) => {
    let out = r;
    for (let j = 0; j < 2; j++) {
      const [ux, uz] = axes[j];
      const [l, h] = j === k ? [lo, hi] : box[j];
      out = clipBelow(clipBelow(out, [-h, ux, uz]), [l, -ux, -uz]);
    }
    return out;
  };
  const total = Math.abs(signedArea(ring));
  let core = ring;
  const wings: HouseWings['wings'] = [];
  for (let pass = 0, trimmed = true; trimmed && pass < 3; pass++) {
    trimmed = false;
    for (let side = 0; side < 4; side++) {
      const k = side >> 1;
      const dir = side & 1 ? -1 : 1;
      const [ux, uz] = axes[k];
      const edge = box[k][dir > 0 ? 1 : 0];
      const coord = core.map(([x, z]) => x * ux + z * uz);
      // Cuts at the outline's own steps, outermost first, a hair out so walls on the line stay house.
      const cuts = [...new Set(coord)].map((c) => c + 0.02 * dir).filter((c) => {
        const depth = (edge - c) * dir;
        return depth >= WING_MIN && depth <= WING_DEPTH;
      }).sort((p, q) => (q - p) * dir);
      for (const cut of cuts) {
        const [lo, hi] = dir > 0 ? [cut, edge] : [edge, cut];
        const out = within(core, k, lo, hi);
        const area = Math.abs(signedArea(out));
        const across = box[1 - k][1] - box[1 - k][0];
        const [ox, oz] = [ux * dir, uz * dir];
        const fill = Math.abs(ox * ridge.rx + oz * ridge.rz) > 0.7 ? WING_FILL_GABLE : WING_FILL_EAVE;
        if (area > fill * (hi - lo) * across) continue;
        // One wing per side (two bays on one wall stay under the roof), and boxy: not the sliver
        // a slanted wall leaves.
        let crossings = 0;
        for (let i = 0; i < coord.length; i++) if ((coord[i] - cut) * (coord[(i + 1) % coord.length] - cut) < 0) crossings++;
        const frame = frameAlong(out, -oz, ox, ox, oz);
        if (crossings !== 2 || area < 2 || area < 0.6 * 4 * frame.A * frame.B) break;
        wings.push({ ring: out, frame });
        core = dir > 0 ? within(core, k, box[k][0], cut) : within(core, k, cut, box[k][1]);
        box[k][dir > 0 ? 1 : 0] = cut;
        trimmed = true;
        break;
      }
    }
  }
  return wings.length && Math.abs(signedArea(core)) >= 0.6 * total ? { core, wings } : null;
}

/** How far a house's roof overhangs its walls: Seattle's bungalows and foursquares carry deep eaves. */
const HOUSE_EAVES = 0.45;

/**
 * A pitched roof on walls ending at `eaves` (ring wound like the walls). Pyramids and domes rise
 * to the footprint's center when every wall can see it; every other shape is the lowest of its
 * planes, each plane drawn over the part of the footprint where it is lowest, with the walls
 * carried up to the roofline at the gable ends. With an `overhang`, the planes run on past the
 * walls by that much and dip below the wall top there (the material is double-sided, so the
 * underside reads as the soffit).
 */
function pitchedRoof(mesh: MeshData, ring: Ring, eaves: number, roof: Roof, style: Style, overhang = 0) {
  const h = roof.height;
  const roofVert = (x: number, y: number, z: number) => mesh.vert(x, y, z, style.roof, 0, 0, style.seed, Facade.Roof);
  if (roof.shape === 'pyramidal' || roof.shape === 'dome') {
    const [ax, az] = areaCentroid(ring);
    const fan = ring.every((p, i) => signedArea([p, ring[(i + 1) % ring.length], [ax, az]]) < 0);
    if (fan && roof.shape === 'pyramidal') {
      // Own vertices per face: crisp facets.
      for (let i = 0; i < ring.length; i++) {
        const [px, pz] = ring[i];
        const [qx, qz] = ring[(i + 1) % ring.length];
        mesh.tri(roofVert(px, eaves, pz), roofVert(qx, eaves, qz), roofVert(ax, eaves + h, az));
      }
      return;
    }
    if (fan) {
      // Shared vertices: smooth shading over the dome.
      const rings = Array.from({ length: DOME_STEPS + 1 }, (_, k) => {
        const t = (k / DOME_STEPS) * (Math.PI / 2);
        const s = Math.cos(t);
        return ring.map(([x, z]) => roofVert(ax + (x - ax) * s, eaves + h * Math.sin(t), az + (z - az) * s));
      });
      for (let k = 0; k < DOME_STEPS; k++) {
        for (let i = 0; i < ring.length; i++) {
          const j = (i + 1) % ring.length;
          mesh.quad(rings[k][i], rings[k][j], rings[k + 1][j], rings[k + 1][i]);
        }
      }
      return;
    }
  }

  const planes = roofPlanes(roof);
  const roofAt = (x: number, z: number) => Math.max(0, Math.min(...planes.map((p) => planeAt(p, x, z))));
  planes.forEach((p, i) => {
    let piece = overhang ? inset(ring, -overhang) : ring;
    for (let j = 0; j < planes.length && piece.length >= 3; j++) {
      if (j !== i) piece = clipBelow(piece, [p[0] - planes[j][0], p[1] - planes[j][1], p[2] - planes[j][2]]);
    }
    piece = piece.filter((q, k) => Math.hypot(q[0] - piece[(k + 1) % piece.length][0], q[1] - piece[(k + 1) % piece.length][1]) > 1e-3);
    if (piece.length < 3 || Math.abs(signedArea(piece)) < 0.01) return;
    const contour = piece.map(([x, z]) => new THREE.Vector2(x, z));
    const verts = piece.map(([x, z]) => roofVert(x, eaves + (overhang ? planeAt(p, x, z) : Math.max(0, planeAt(p, x, z))), z));
    for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(contour, [])) {
      const [pa, pb, pc] = [contour[a], contour[b], contour[c]];
      const up = (pb.y - pa.y) * (pc.x - pa.x) - (pb.x - pa.x) * (pc.y - pa.y);
      if (up >= 0) mesh.tri(verts[a], verts[b], verts[c]);
      else mesh.tri(verts[a], verts[c], verts[b]);
    }
  });

  // Gable ends: each wall carried up to the roofline above it, split where the roof creases.
  const w = facadeW(Facade.Plain, 0);
  for (let i = 0; i < ring.length; i++) {
    const [ax, az] = ring[i];
    const [bx, bz] = ring[(i + 1) % ring.length];
    const ts = [0, 1];
    for (let m = 0; m < planes.length; m++) {
      for (let n = m + 1; n < planes.length; n++) {
        const da = planeAt(planes[m], ax, az) - planeAt(planes[n], ax, az);
        const db = planeAt(planes[m], bx, bz) - planeAt(planes[n], bx, bz);
        if (da * db < 0) ts.push(da / (da - db));
      }
    }
    ts.sort((x, y) => x - y);
    for (let k = 1; k < ts.length; k++) {
      if (ts[k] - ts[k - 1] < 1e-6) continue;
      const [px, pz] = [ax + (bx - ax) * ts[k - 1], az + (bz - az) * ts[k - 1]];
      const [qx, qz] = [ax + (bx - ax) * ts[k], az + (bz - az) * ts[k]];
      const hp = roofAt(px, pz);
      const hq = roofAt(qx, qz);
      if (hp < 0.02 && hq < 0.02) continue;
      mesh.quad(
        mesh.vert(px, eaves, pz, style.wall, 0, 0, 0, w), mesh.vert(qx, eaves, qz, style.wall, 0, 0, 0, w),
        mesh.vert(qx, eaves + hq, qz, style.wall, 0, 0, 0, w), mesh.vert(px, eaves + hp, pz, style.wall, 0, 0, 0, w),
      );
    }
  }
}

// ---------- hand-built massings ----------
/**
 * A landmark whose defining shape OSM can't express (see landmarks.ts): horizontal box sections in
 * the footprint's own frame, lofted into slanted facets, with the building's facade on every face.
 */
function extrudeMassing(mesh: MeshData, s: Solid, m: Massing, style: Style, terrain: Float32Array) {
  // Frame axes: u toward the massing's bearing, v toward 90° left of it, both on the footprint's box.
  const box = boxFrame(s.f.outer);
  const [ex, ez] = bearingVec(m.bearing);
  const [lx, lz] = bearingVec(m.bearing - 90);
  const alongRidge = Math.abs(ex * box.rx + ez * box.rz) >= Math.abs(ex * box.nx + ez * box.nz);
  const [ux, uz] = alongRidge ? [box.rx, box.rz] : [box.nx, box.nz];
  const [vx, vz] = alongRidge ? [box.nx, box.nz] : [box.rx, box.rz];
  const su = ux * ex + uz * ez < 0 ? -1 : 1;
  const sv = vx * lx + vz * lz < 0 ? -1 : 1;
  const fr = frameAlong(s.f.outer, ux * su, uz * su, vx * sv, vz * sv);
  const at = (fu: number, fv: number): [number, number] => {
    const a = (fu * 2 - 1) * fr.A;
    const b = (fv * 2 - 1) * fr.B;
    return [fr.cx + fr.rx * a + fr.nx * b, fr.cz + fr.rz * a + fr.nz * b];
  };
  // Scaled so the top section meets the massing's lidar roof, where it has one (s.height, see planSolids).
  const scale = s.height / m.sections[m.sections.length - 1].y;
  let sections = m.sections.map(({ y, box: [u0, u1, v0, v1] }) => ({ y: s.ref + y * scale, ring: [at(u0, v0), at(u1, v0), at(u1, v1), at(u0, v1)] as Ring }));
  // Wound like every other wall (negative area), the first section carried down to the ground.
  if (signedArea(sections[0].ring) > 0) sections = sections.map(({ y, ring }) => ({ y, ring: ring.slice().reverse() }));
  sections.unshift({ y: s.bottom, ring: sections[0].ring });
  const top = sections[sections.length - 1].y;

  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    const [ax, az] = sections[0].ring[i];
    const [bx, bz] = sections[0].ring[j];
    const street = Math.min(sampleGrid(terrain, ax, az), sampleGrid(terrain, bx, bz));
    const w = facadeW(m.diagrid ? Facade.Diagrid : style.facade, Math.max(0, top - street));
    // u runs along the face's foot, so mullions stay vertical as the face leans in or out.
    const len = Math.hypot(bx - ax, bz - az) || 1;
    const along = ([x, z]: [number, number]) => ((x - ax) * (bx - ax) + (z - az) * (bz - az)) / len;
    for (let k = 1; k < sections.length; k++) {
      const lo = sections[k - 1];
      const hi = sections[k];
      if (hi.y - lo.y < 0.01) continue;
      mesh.quad(
        mesh.vert(lo.ring[i][0], lo.y, lo.ring[i][1], style.wall, along(lo.ring[i]), lo.y - street, style.seed, w),
        mesh.vert(lo.ring[j][0], lo.y, lo.ring[j][1], style.wall, along(lo.ring[j]), lo.y - street, style.seed, w),
        mesh.vert(hi.ring[j][0], hi.y, hi.ring[j][1], style.wall, along(hi.ring[j]), hi.y - street, style.seed, w),
        mesh.vert(hi.ring[i][0], hi.y, hi.ring[i][1], style.wall, along(hi.ring[i]), hi.y - street, style.seed, w),
      );
    }
  }
  cap(mesh, sections[sections.length - 1].ring, [], top, style.roof, style.seed, Facade.Roof);
}

// ---------- shaped glass landmarks ----------
function partById(parts: Footprint[], id: number): Footprint {
  const f = parts.find((p) => p.id === id);
  if (!f) throw new Error(`OSM building:part ${id} not found (landmarks.ts)`);
  return f;
}

/** Diamond-net period of the Diagrid facade; u wraps a dome in whole periods so the lattice closes. */
const DIAGRID_CELL = 6;

/**
 * The Amazon Spheres (landmarks.ts SPHERES): intersecting glass spheres, each cut where it meets the
 * ground, in the diamond-lattice glass facade. u runs around each sphere, v up its meridians.
 */
function amazonSpheres(mesh: MeshData, parts: Footprint[], terrain: Float32Array) {
  const feet = SPHERES.domes.map((d) => partById(parts, d.part));
  const ref = feet.reduce((s, f) => s + f.outer.reduce((t, [x, z]) => t + sampleGrid(terrain, x, z), 0) / f.outer.length, 0) / feet.length;
  const bottom = Math.min(...feet.map((f) => lowestGround(f, terrain))) - GROUND_SINK;
  const glass = new THREE.Color('#7f9ea3');
  const SEG = 64;
  const RINGS = 22;
  SPHERES.domes.forEach((d, i) => {
    const [cx, cz] = centroid(feet[i].outer);
    const cy = ref + d.height - d.radius;
    // The ground cut sits below the centre: phi runs from the top (y = cy + r) down to y = bottom.
    const phiMax = Math.acos(THREE.MathUtils.clamp((bottom - cy) / d.radius, -1, 1));
    const around = DIAGRID_CELL * Math.max(1, Math.round((2 * Math.PI * d.radius) / DIAGRID_CELL));
    const arc = d.radius * phiMax;
    const w = facadeW(Facade.Diagrid, arc);
    const rows: number[][] = [];
    for (let r = 0; r <= RINGS; r++) {
      const phi = (r / RINGS) * phiMax;
      const row: number[] = [];
      for (let s = 0; s <= SEG; s++) {
        const a = (s / SEG) * Math.PI * 2;
        row.push(mesh.vert(
          cx + Math.sin(phi) * Math.cos(a) * d.radius, cy + Math.cos(phi) * d.radius, cz + Math.sin(phi) * Math.sin(a) * d.radius,
          glass, (s / SEG) * around, arc - d.radius * phi, 0.21 + i * 0.17, w,
        ));
      }
      rows.push(row);
    }
    for (let r = 1; r <= RINGS; r++) for (let s = 0; s < SEG; s++) mesh.quad(rows[r - 1][s], rows[r - 1][s + 1], rows[r][s + 1], rows[r][s]);
  });
}

/**
 * Climate Pledge Arena (landmarks.ts ARENA): the saddle roof over its OSM roof square, on glass
 * curtain walls set in under the eaves.
 */
function climatePledgeArena(mesh: MeshData, parts: Footprint[], terrain: Float32Array) {
  const square = partById(parts, ARENA.roofPart);
  const fr = frameAlong(square.outer, 1, 0, 0, 1); // u east, v south
  const ref = square.outer.reduce((s, [x, z]) => s + sampleGrid(terrain, x, z), 0) / square.outer.length;
  const bottom = lowestGround(square, terrain) - GROUND_SINK;
  const center = (ARENA.peak + ARENA.low) / 2;
  const twist = ARENA.corner - ARENA.peak - ARENA.low + center;
  // Roof height at plan fractions u, v in [-1, 1]: peaks mid-N/S edge, lows mid-E/W edge.
  const saddle = (u: number, v: number) => ref + center + (ARENA.peak - center) * v * v + (ARENA.low - center) * u * u + twist * u * u * v * v;
  const THICK = 1.6;
  const N = 28;
  const roofTop = new THREE.Color('#c4c8c3');
  const soffit = new THREE.Color('#8e918d');
  const fascia = new THREE.Color('#eeede8');
  const frame = new THREE.Color('#a7b2b6');
  const plain = facadeW(Facade.Plain, 0);
  const top: number[][] = [];
  const under: number[][] = [];
  for (let i = 0; i <= N; i++) {
    top.push([]);
    under.push([]);
    for (let j = 0; j <= N; j++) {
      const u = (i / N) * 2 - 1;
      const v = (j / N) * 2 - 1;
      const x = fr.cx + u * fr.A;
      const z = fr.cz + v * fr.B;
      const y = saddle(u, v);
      top[i].push(mesh.vert(x, y, z, roofTop, 0, 0, 0, Facade.Roof));
      under[i].push(mesh.vert(x, y - THICK, z, soffit, 0, 0, 0, plain));
    }
  }
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      mesh.quad(top[i][j], top[i][j + 1], top[i + 1][j + 1], top[i + 1][j]);
      mesh.quad(under[i][j], under[i + 1][j], under[i + 1][j + 1], under[i][j + 1]);
    }
  }
  // The perimeter in grid steps, walked once: the roof's fascia, and the glass wall set in under it.
  const edge: [number, number][] = [];
  for (let k = 0; k < N; k++) edge.push([k, 0]);
  for (let k = 0; k < N; k++) edge.push([N, k]);
  for (let k = N; k > 0; k--) edge.push([k, N]);
  for (let k = N; k > 0; k--) edge.push([0, k]);
  const inner = 1 - ARENA.overhang;
  const wallTop = Math.max(...edge.map(([i, j]) => saddle(((i / N) * 2 - 1) * inner, ((j / N) * 2 - 1) * inner))) - THICK - ref;
  const glass = facadeW(Facade.Curtain, wallTop);
  let along = 0;
  for (let k = 0; k < edge.length; k++) {
    const [i0, j0] = edge[k];
    const [i1, j1] = edge[(k + 1) % edge.length];
    const [ax0, az0] = [fr.cx + ((i0 / N) * 2 - 1) * fr.A, fr.cz + ((j0 / N) * 2 - 1) * fr.B];
    const [bx0, bz0] = [fr.cx + ((i1 / N) * 2 - 1) * fr.A, fr.cz + ((j1 / N) * 2 - 1) * fr.B];
    const ya = saddle((i0 / N) * 2 - 1, (j0 / N) * 2 - 1);
    const yb = saddle((i1 / N) * 2 - 1, (j1 / N) * 2 - 1);
    mesh.quad(
      mesh.vert(ax0, ya, az0, fascia, 0, 0, 0, plain), mesh.vert(bx0, yb, bz0, fascia, 0, 0, 0, plain),
      mesh.vert(bx0, yb - THICK, bz0, fascia, 0, 0, 0, plain), mesh.vert(ax0, ya - THICK, az0, fascia, 0, 0, 0, plain),
    );
    const ua = ((i0 / N) * 2 - 1) * inner;
    const va = ((j0 / N) * 2 - 1) * inner;
    const ub = ((i1 / N) * 2 - 1) * inner;
    const vb = ((j1 / N) * 2 - 1) * inner;
    const [ax, az] = [fr.cx + ua * fr.A, fr.cz + va * fr.B];
    const [bx, bz] = [fr.cx + ub * fr.A, fr.cz + vb * fr.B];
    const len = Math.hypot(bx - ax, bz - az);
    const ha = saddle(ua, va) - THICK;
    const hb = saddle(ub, vb) - THICK;
    mesh.quad(
      mesh.vert(ax, bottom, az, frame, along, bottom - ref, 0.43, glass), mesh.vert(bx, bottom, bz, frame, along + len, bottom - ref, 0.43, glass),
      mesh.vert(bx, hb, bz, frame, along + len, hb - ref, 0.43, glass), mesh.vert(ax, ha, az, frame, along, ha - ref, 0.43, glass),
    );
    along += len;
  }
}

// ---------- hand-built downtown structures ----------
const PIECE_FACADE: Record<PieceFacade, Facade> = {
  punched: Facade.Punched, curtain: Facade.Curtain, plain: Facade.Plain, diagrid: Facade.Diagrid, neon: Facade.Neon,
};

/** The hand-built downtown structures (downtown.ts), each piece lofted with its facade; floors count from the structure's street. */
function downtownLandmarks(mesh: MeshData, outlines: Footprint[], parts: Footprint[], terrain: Float32Array) {
  const rings = new Map<number, Ring>([...outlines, ...parts].map((f) => [f.id, f.outer]));
  for (const t of downtownStructures((id) => rings.get(id) ?? null, (x, z) => sampleGrid(terrain, x, z))) {
    const street = Math.min(...t.base.map(([x, z]) => sampleGrid(terrain, x, z)));
    for (const p of t.pieces) loftPiece(mesh, p, street, hash01(t.way), terrain);
  }
}

function loftPiece(mesh: MeshData, p: Piece, street: number, seed: number, terrain: Float32Array) {
  const sections = p.sections.slice();
  if (p.grounded) {
    const ring = sections[0].ring;
    sections[0] = { y: Math.min(...ring.map(([x, z]) => sampleGrid(terrain, x, z))) - GROUND_SINK, ring };
  }
  const top = sections[sections.length - 1].y;
  const w = facadeW(PIECE_FACADE[p.facade], Math.max(0, top - street));
  const wall = new THREE.Color(p.wall);
  // u: meters along the first section's perimeter, so mullions run on round every face; a recorded
  // wall instead starts each face at its own fitted window bays.
  const first = sections[0].ring;
  const along = [0];
  for (let i = 0; i < first.length; i++) {
    const [ax, az] = first[i];
    const [bx, bz] = first[(i + 1) % first.length];
    along.push(along[i] + Math.hypot(bx - ax, bz - az));
  }
  const faces = first.map((_, i) => {
    if (!p.walls) return { u0: along[i], u1: along[i + 1], seed, w };
    const len = along[i + 1] - along[i];
    const r = recordedWall(len, p.walls);
    return { u0: r.u0, u1: r.u0 + len, seed: r.seed, w: r.w };
  });
  for (let k = 1; k < sections.length; k++) {
    const lo = sections[k - 1];
    const hi = sections[k];
    for (let i = 0; i < first.length; i++) {
      const j = (i + 1) % first.length;
      const f = faces[i];
      mesh.quad(
        mesh.vert(lo.ring[i][0], lo.y, lo.ring[i][1], wall, f.u0, lo.y - street, f.seed, f.w),
        mesh.vert(lo.ring[j][0], lo.y, lo.ring[j][1], wall, f.u1, lo.y - street, f.seed, f.w),
        mesh.vert(hi.ring[j][0], hi.y, hi.ring[j][1], wall, f.u1, hi.y - street, f.seed, f.w),
        mesh.vert(hi.ring[i][0], hi.y, hi.ring[i][1], wall, f.u0, hi.y - street, f.seed, f.w),
      );
    }
  }
  if (!p.roof) return;
  // Sections that pinch a corner shut repeat a point; the cap's triangulator wants each once.
  const roof = sections[sections.length - 1].ring.filter(([x, z], i, r) => {
    const [px, pz] = r[(i + r.length - 1) % r.length];
    return Math.hypot(x - px, z - pz) > 1e-3;
  });
  cap(mesh, roof, [], top, new THREE.Color(p.roof), seed, Facade.Roof);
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

const STOOP_COLOUR = new THREE.Color('#b9b3a7');
/** Stoop depth (m) from the wall, and its rise above the yard. */
const STOOP_DEPTH = 1.1;
const STOOP_RISE = 0.34;

/**
 * A house's front stoop: one shallow concrete slab on the street-facing wall. It is cheap (five
 * quads), collidable like the house, and it is what makes a painted box read as a front door
 * rather than a storefront from the kerb. Corner houses take the wall closest to the street.
 */
function addStoop(mesh: MeshData, outer: Ring, id: number, terrain: Float32Array, streets: StreetProbe) {
  let best: { x: number; z: number; dx: number; dz: number; nx: number; nz: number; len: number; d: number } | null = null;
  for (let i = 0; i < outer.length; i++) {
    const [ax, az] = outer[i];
    const [bx, bz] = outer[(i + 1) % outer.length];
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 1.6) continue;
    const dx = (bx - ax) / len;
    const dz = (bz - az) / len;
    // Outward normal for a negative-area ring (see orient()).
    const nx = -dz;
    const nz = dx;
    const d = streets.clearance((ax + bx) / 2 + nx * 1.4, (az + bz) / 2 + nz * 1.4, -1);
    if (!best || d < best.d) best = { x: (ax + bx) / 2, z: (az + bz) / 2, dx, dz, nx, nz, len, d };
  }
  // Only a wall on the street gets a stoop; a rear garden wall would just be a step to grass. And
  // never one stepping into the roadway, where a house stands at the kerb (`d` is measured 1.4 m out).
  if (!best || best.d > 3.2 || best.d < 1.4 - STOOP_DEPTH + 0.3) return;
  const width = Math.min(2.0, best.len - 1.0);
  if (width < 0.8) return;
  const shift = (hash01(id + 61) - 0.5) * (best.len - width) * 0.6;
  const cx = best.x + best.dx * shift;
  const cz = best.z + best.dz * shift;
  const g = sampleGrid(terrain, cx + best.nx * STOOP_DEPTH * 0.5, cz + best.nz * STOOP_DEPTH * 0.5);
  const w = facadeW(Facade.Plain, 0);
  const corner = (along: number, out: number, y: number) =>
    mesh.vert(cx + best!.dx * along + best!.nx * out, y, cz + best!.dz * along + best!.nz * out, STOOP_COLOUR, 0, 0, 0, w);
  const a = width / 2;
  const top = g + STOOP_RISE;
  const face = STOOP_DEPTH;
  // Top, street face and both ends; the building wall closes the back.
  mesh.quad(corner(-a, 0.02, top), corner(a, 0.02, top), corner(a, face, top), corner(-a, face, top));
  mesh.quad(corner(-a, face, g - 0.25), corner(a, face, g - 0.25), corner(a, face, top), corner(-a, face, top));
  mesh.quad(corner(-a, 0.02, g - 0.25), corner(-a, face, g - 0.25), corner(-a, face, top), corner(-a, 0.02, top));
  mesh.quad(corner(a, 0.02, g - 0.25), corner(a, face, g - 0.25), corner(a, face, top), corner(a, 0.02, top));
}

const SIGN_BOARD = new THREE.Color('#1e2427');
const SIGN_TEXT = new THREE.Color('#f2eee2');
const SIGN_BASE = 3.75;
/** Block-letter size on a shop board: 17 cm per pixel so a short name reads from the far kerb. */
const SIGN_PX = 0.17;
/**
 * A painted blade-free sign on the street wall nearest the shop's door: dark board, block
 * letters, hung just above the awning. Only the places in routes.ts POI_PLACES have one, so the
 * cost is a few thousand triangles for the whole city.
 */
function storefrontSign(mesh: MeshData, outer: Ring, sign: StorefrontSign, terrain: Float32Array, streets: StreetProbe) {
  const cols = sign.text.length * 4 - 1;
  let wall: { ax: number; az: number; len: number; dx: number; dz: number; nx: number; nz: number; d: number } | null = null;
  for (let i = 0; i < outer.length; i++) {
    const [ax, az] = outer[i];
    const [bx, bz] = outer[(i + 1) % outer.length];
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 3.2) continue;
    const dx = (bx - ax) / len;
    const dz = (bz - az) / len;
    // Outward normal for a negative-area ring (see orient()).
    const nx = -dz;
    const nz = dx;
    // Madrona's and the Market's sidewalks are 4–6 m wide; a wall is still the street wall when
    // the kerb is out past the awnings. Alleys and courtyards have no road within this reach.
    if (streets.clearance((ax + bx) / 2 + nx * 2.4, (az + bz) / 2 + nz * 2.4, -1) > 5.0) continue;
    // A board has to fit: the nearest wall is often a corner sliver that forces the letters
    // below reading size. Take the nearest street wall that fits, not the nearest wall.
    const fit = Math.min(SIGN_PX, (len - 1.2) / cols);
    if (fit < 0.085 || len - cols * fit < 0.8) continue;
    const t = THREE.MathUtils.clamp((sign.x - ax) * dx + (sign.z - az) * dz, 0, len);
    const d = Math.hypot(ax + dx * t - sign.x, az + dz * t - sign.z);
    if (!wall || d < wall.d) wall = { ax, az, len, dx, dz, nx, nz, d };
  }
  if (!wall) return;
  const px = Math.min(SIGN_PX, (wall.len - 1.2) / cols);
  const width = cols * px;
  const t = THREE.MathUtils.clamp((sign.x - wall.ax) * wall.dx + (sign.z - wall.az) * wall.dz, width / 2 + 0.35, wall.len - width / 2 - 0.35);
  const cx = wall.ax + wall.dx * t;
  const cz = wall.az + wall.dz * t;
  const nx = wall.nx;
  const nz = wall.nz;
  const g = Math.min(sampleGrid(terrain, cx, cz), sampleGrid(terrain, cx + nx, cz + nz));
  const height = 5 * px + 0.5;
  const center = new THREE.Vector3(cx + nx * 0.16, g + SIGN_BASE + height / 2, cz + nz * 0.16);
  const up = new THREE.Vector3(0, 1, 0);
  const right = new THREE.Vector3(nz, 0, -nx);
  const facing = new THREE.Vector3(nx, 0, nz);
  mesh.append(
    new THREE.BoxGeometry(width + 0.5, height, 0.16),
    new THREE.Matrix4().compose(center, new THREE.Quaternion().setFromAxisAngle(up, Math.atan2(nx, nz)), new THREE.Vector3(1, 1, 1)),
    SIGN_BOARD,
  );
  const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, up, facing));
  const origin = center.clone().addScaledVector(facing, 0.12).addScaledVector(right, -width / 2).addScaledVector(up, -2.5 * px);
  blockText(mesh, sign.text, origin, { right, up, q }, px, 0.06, SIGN_TEXT);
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
/**
 * t: 0 = broadleaf, 1 = conifer, 2 = shrub (no trunk, a bush at the ground). c: the colour class the
 * runtime paints (Leaf or Needle in species.ts); omitted for the default look. g: street trees stand
 * in a sidewalk grate, aligned to this heading. w, v: crown width and height factors over the
 * scale `s` (a surveyed tree's species shape and measured size; 1 when omitted). b: a street tree's
 * crown base (m above its foot), pruned for clearance (scripts/lib/scenery.ts treeShape).
 */
export interface Tree { x: number; y: number; z: number; s: number; t: number; r: number; g?: number; c?: number; w?: number; v?: number; b?: number }

/** A street tree from the City's inventory (scripts/lib/streetscape.ts), already sized, shaped and pruned. */
export interface SurveyedTree { x: number; z: number; seed: number; conifer: boolean; style: number; s: number; w: number; v: number; b: number; grate?: number }

/** Ground classes in map.bin, 2 bits per cell. Keep in sync with `Ground` in build-map.ts. */
const GROUND_PARK = 1;
const GROUND_LAWN = 3;

const CONIFER = /pinus|picea|abies|pseudotsuga|thuja|tsuga|sequoia|cupressus|chamaecyparis/i;

const enum Cover { None = 0, Lawn = 1, Wooded = 2, Paved = 3 }

/** Open ground where no tree is scattered: plazas, fountains, sports fields, courtyards, paved areas. */
const isPaved = (t: Tags) =>
  (t.highway === 'pedestrian' && t.area === 'yes') ||
  !!t['area:highway'] ||
  t.place === 'square' ||
  t.amenity === 'fountain' ||
  /^(pitch|playground|track|stadium|sports_centre)$/.test(t.leisure ?? '') ||
  t.man_made === 'courtyard' ||
  t.natural === 'water' ||
  (/^(paving_stones|sett|concrete|asphalt|paved|bricks)$/.test(t.surface ?? '') && (t.area === 'yes' || !!t.highway));
const isWooded = (t: Tags) => /^(wood|scrub)$/.test(t.natural ?? '') || t.landuse === 'forest';
const isLawn = (t: Tags) =>
  /^(park|garden|common)$/.test(t.leisure ?? '') || /^(grass|recreation_ground|cemetery|meadow|village_green)$/.test(t.landuse ?? '');

/** Per-cell ground cover from OSM areas; paved beats wooded beats lawn. */
function coverRaster(osm: OsmData, byId: Map<number, OsmWay>): Uint8Array {
  const cover = new Uint8Array(ROWS * COLS);
  const fill = (ring: Ring, value: Cover) => {
    const b = ringBounds(ring);
    for (let r = Math.max(0, Math.ceil((b.minZ - Z0) / CELL)); r <= Math.min(ROWS - 1, Math.floor((b.maxZ - Z0) / CELL)); r++) {
      for (let c = Math.max(0, Math.ceil((b.minX - X0) / CELL)); c <= Math.min(COLS - 1, Math.floor((b.maxX - X0) / CELL)); c++) {
        const k = r * COLS + c;
        if (cover[k] < value && pointInRing(X0 + c * CELL, Z0 + r * CELL, ring)) cover[k] = value;
      }
    }
  };
  for (const value of [Cover.Lawn, Cover.Wooded, Cover.Paved]) {
    const test = value === Cover.Paved ? isPaved : value === Cover.Wooded ? isWooded : isLawn;
    for (const w of osm.ways) {
      if (!test(w.tags)) continue;
      const ring = wayRing(w, osm.nodes);
      if (ring) fill(ring, value);
    }
    for (const rel of osm.relations) if (test(rel.tags)) for (const ring of relationRings(rel, byId, osm.nodes, 'outer')) fill(ring, value);
  }
  return cover;
}

/** Lawn scatter keeps this far from any OSM-mapped tree: a park whose trees are mapped gets only those. */
const MAPPED_TREE_CLEARANCE = 14;
/**
 * Whole-city tree budget. Instanced trees cost no extra draw call per tree (one mesh per 300 m
 * tile per silhouette), so this is a triangle/instance budget; the mapped/street trees and the
 * house-block yards spend it where a local sees canopy, and the parks and generic lawn scatter
 * take what is left. AREA grew 1.78x north of the Ship Canal; the old 30k cap dropped all 2,731
 * mapped north trees, so the budget scales with the area (52k, not 53.4k, to hold the instance
 * growth near +70% for the 120 fps budget).
 */
const MAX_TREES = 52000;
/**
 * A lattice square's build (lattice.ts OWNER) keeps a fixed fraction of each tree bucket (fixed,
 * yard, canopy, general; CELL_TREE_KEEP) instead of deriving it from its own count, and draws each
 * candidate from its own positional generator in placeTrees. Null: the core, as always.
 */
const TREE_KEEP: readonly number[] | null = OWNER ? CELL_TREE_KEEP : null;
/**
 * Mapped, street and yard trees get this much of the budget; the rest belongs to the named
 * parks. Street trees in the house blocks are denser than on the arterials, and the yards pass
 * is new: Seattle's leafiest blocks (Madrona, Queen Anne, Wallingford, the U District) read by
 * their canopy. Both caps scaled with the grown area so the new neighbourhoods are not thinned
 * to fit the old city's ceiling.
 */
const FIXED_TREE_CAP = 25000;
/** Inferred yard trees in house blocks: one canopy candidate per 8 m, capped and thinned by hash. */
const YARD_TREE_CAP = 20500;
/**
 * Named parks whose OSM outline gets a dense canopy pass rather than the generic lawn dice.
 * The east slope's parks join for the same reason as Volunteer Park: a Seattleite judges the
 * Arboretum by its canopy, and Madrona and Leschi are wooded ravines down to the lake.
 */
const DENSE_PARK = /Volunteer Park|Lake View Cemetery|Cal Anderson Park|Washington Park Arboretum|Japanese Garden|Madrona Park|Leschi Park/;
/**
 * Canopy per park, because one density does not fit all: the Arboretum is a tree collection
 * with open lawns and a 9 m candidate grid, Cal Anderson is mostly lawn, and Madrona/Leschi
 * are evergreen ravines. `scale` multiplies the lawn/wood cover dice.
 */
/** Colour classes (species.ts Leaf and Needle) a park's scattered canopy is drawn from. */
interface CanopyStyle { step: number; conifer: number; scale: number; leaf?: number[]; needle?: number[] }
const CANOPY_STYLE = (name: string): CanopyStyle => {
  // Cal Anderson: a hedge-maple arc and plane-lined edges, yellow-brown in November, few conifers.
  if (name === 'Cal Anderson Park') return { step: 7, conifer: 0.2, scale: 1, leaf: [1, 3, 3, 7, 0], needle: [0, 0, 2] };
  if (name === 'Washington Park Arboretum') return { step: 7, conifer: 0.34, scale: 1, leaf: [1, 2, 3, 4, 6, 0, 5], needle: [0, 1, 2, 3] };
  if (name === 'Japanese Garden') return { step: 8, conifer: 0.4, scale: 0.6, leaf: [2, 1, 6, 0], needle: [0, 2] };
  if (name === 'Madrona Park' || name === 'Leschi Park') return { step: 7, conifer: 0.55, scale: 1, leaf: [1, 3, 8, 0], needle: [0, 0, 2] };
  // Volunteer Park and Lake View: Olmsted conifers (spruce, cedar, sequoia) among copper beech, oak, plane and maple.
  if (name === 'Volunteer Park') return { step: 7, conifer: 0.48, scale: 1, leaf: [1, 1, 4, 4, 7, 3, 0, 0], needle: [0, 0, 0, 1, 2] };
  return { step: 7, conifer: 0.48, scale: 1, leaf: [1, 3, 4, 0], needle: [0, 0, 1, 2] };
};

/** Bucket sizes (m) for the bridge-centreline and deck-mesh probes. */
const BRIDGE_BUCKET = 32;
const DECK_BUCKET = 8;
/** A deck's structure below its road surface (slab and girders, m): a canopy must stay under this. */
const DECK_DEPTH = 2.5;
/** Off the crown's core, a surface lower than this over the foot is a barrier, curb or wall top beside the tree, not a deck over it. */
const DECK_HEADROOM = 2.5;
/** And this much air (m) between a crown and a deck's structure: the centreline's height misses a deck's crossfall and a parallel deck beside it. */
const CROWN_AIR = 1.5;
/** Freeway classes no crown may overhang at its own level: their jersey walls and fill-raised ramps stand at the roadway's edge. */
const CROWN_FREE = /^(motorway|motorway_link)$/;

/**
 * Probe for trees at or under bridge decks, by the bridges' centrelines. The street index skips
 * bridges, so without this a tree on the bank under a low approach (the Aurora Bridge over the
 * Fremont Troll) grows up through the deck, and one beside a bridge that runs at grade stands in
 * its lanes. Freeways and their ramps count at grade too: a fir by a ramp raised on fill or walled
 * off would reach over the wall into the lanes. Returns whether a deck (or freeway) passes within
 * `reach` of its edge over (x, z), from 1 m below the foot up to `y + top`.
 */
function bridgeOverhead(roads: Road[]) {
  type Seg = { ax: number; az: number; bx: number; bz: number; ha: number; hb: number; half: number };
  const cells = new Map<number, Seg[]>();
  const key = (c: number, r: number) => c * 65536 + r;
  const PAD = 7;
  for (const road of roads) {
    if (!(road.bridge || CROWN_FREE.test(road.way.tags.highway ?? '')) || road.heights.length !== road.pts.length) continue;
    const half = road.width / 2;
    for (let i = 1; i < road.pts.length; i++) {
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      const seg = { ax, az, bx, bz, ha: road.heights[i - 1], hb: road.heights[i], half };
      const pad = half + PAD;
      const c0 = Math.floor((Math.min(ax, bx) - pad) / BRIDGE_BUCKET);
      const c1 = Math.floor((Math.max(ax, bx) + pad) / BRIDGE_BUCKET);
      const r0 = Math.floor((Math.min(az, bz) - pad) / BRIDGE_BUCKET);
      const r1 = Math.floor((Math.max(az, bz) + pad) / BRIDGE_BUCKET);
      for (let c = c0; c <= c1; c++) {
        for (let r = r0; r <= r1; r++) {
          const list = cells.get(key(c, r));
          if (list) list.push(seg);
          else cells.set(key(c, r), [seg]);
        }
      }
    }
  }
  return (x: number, z: number, y: number, top: number, reach: number): boolean => {
    const list = cells.get(key(Math.floor(x / BRIDGE_BUCKET), Math.floor(z / BRIDGE_BUCKET)));
    if (!list) return false;
    for (const s of list) {
      const dx = s.bx - s.ax;
      const dz = s.bz - s.az;
      const l2 = dx * dx + dz * dz || 1;
      const t = Math.min(1, Math.max(0, ((x - s.ax) * dx + (z - s.az) * dz) / l2));
      if (Math.hypot(x - (s.ax + dx * t), z - (s.az + dz * t)) > s.half + Math.min(reach, PAD)) continue;
      const deck = s.ha + (s.hb - s.ha) * t;
      if (deck > y - 1 && deck - DECK_DEPTH - CROWN_AIR < y + top) return true;
    }
    return false;
  };
}

/** A tree's crown as src/scenery.ts draws it (scripts/lib/scenery.ts treeShape), from the foot: horizontal radius, bottom and top. */
function canopyOf(conifer: boolean, s: number, w = 1, v = 1, b?: number): { r: number; base: number; top: number } {
  const { r, base, top } = treeShape(conifer, s, w, v, b);
  return { r, base, top };
}

/**
 * Probe for trees under the built deck mesh itself (viaducts, lids, portals, spans: the shipped
 * `decks` layer scripts/check/world-props.ts tests canopies against), which the centreline probe
 * misses where a deck is wider than its OSM way or is no OSM bridge at all (a surveyed street tree
 * under I-5's viaducts). Returns whether a deck surface over the trunk, or one over the crown's
 * inner part above its bottom, comes down below the crown's top plus the deck's structure.
 */
function deckMeshOverhead(decks: MeshData) {
  const { pos, idx } = decks;
  const cells = new Map<number, number[]>();
  const key = (c: number, r: number) => (c + 32768) * 65536 + r + 32768;
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    const ny = uz * vx - ux * vz;
    // Walls and barrier faces cover no ground.
    if (Math.abs(ny) < 0.15 * Math.hypot(uy * vz - uz * vy, ny, ux * vy - uy * vx)) continue;
    const c0 = Math.floor(Math.min(pos[a], pos[b], pos[c]) / DECK_BUCKET), c1 = Math.floor(Math.max(pos[a], pos[b], pos[c]) / DECK_BUCKET);
    const r0 = Math.floor(Math.min(pos[a + 2], pos[b + 2], pos[c + 2]) / DECK_BUCKET), r1 = Math.floor(Math.max(pos[a + 2], pos[b + 2], pos[c + 2]) / DECK_BUCKET);
    for (let cc = c0; cc <= c1; cc++) {
      for (let r = r0; r <= r1; r++) {
        const list = cells.get(key(cc, r));
        if (list) list.push(i);
        else cells.set(key(cc, r), [i]);
      }
    }
  }
  /** The lowest deck surface over (x, z) above `floor`, or Infinity. */
  const lowest = (x: number, z: number, floor: number): number => {
    let best = Infinity;
    for (const i of cells.get(key(Math.floor(x / DECK_BUCKET), Math.floor(z / DECK_BUCKET))) ?? []) {
      const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
      const d = (pos[b + 2] - pos[c + 2]) * (pos[a] - pos[c]) + (pos[c] - pos[b]) * (pos[a + 2] - pos[c + 2]);
      if (d === 0) continue;
      const wa = ((pos[b + 2] - pos[c + 2]) * (x - pos[c]) + (pos[c] - pos[b]) * (z - pos[c + 2])) / d;
      const wb = ((pos[c + 2] - pos[a + 2]) * (x - pos[c]) + (pos[a] - pos[c]) * (z - pos[c + 2])) / d;
      const wc = 1 - wa - wb;
      if (wa < 0 || wb < 0 || wc < 0) continue;
      const h = wa * pos[a + 1] + wb * pos[b + 1] + wc * pos[c + 1];
      if (h > floor && h < best) best = h;
    }
    return best;
  };
  /** Crown samples (fractions of its radius): world-props.ts's core cross, where any surface above the crown's bottom counts as there, then a ring further out, where only one above DECK_HEADROOM is a deck. */
  const SAMPLES = [[0.35, 0], [-0.35, 0], [0, 0.35], [0, -0.35], ...[0, 1, 2, 3, 4, 5, 6, 7].map((k) => [Math.cos((k * Math.PI) / 4) * 0.7, Math.sin((k * Math.PI) / 4) * 0.7])];
  return (x: number, z: number, y: number, canopy: { r: number; base: number; top: number }): boolean => {
    const ceiling = y + canopy.top + DECK_DEPTH;
    if (lowest(x, z, y + 0.5) < ceiling) return true;
    return SAMPLES.some(([dx, dz], k) => lowest(x + dx * canopy.r, z + dz * canopy.r, y + (k < 4 ? canopy.base + 0.5 : Math.max(canopy.base + 0.5, DECK_HEADROOM))) < ceiling);
  };
}

/**
 * Trees: OSM-mapped trees and tree rows, street trees along named streets, and canopy scattered over
 * green ground. Woods and steep greenbelts are dense (Seattle's slopes read as evergreen), lawns get
 * a sparse scatter, and plazas, fountains and fields stay open. With the City's street-tree
 * inventory (`surveyed`), every tree in it stands where it is surveyed with its species and size,
 * an OSM tree on the same spot is the same tree, and the street-tree dice are not rolled.
 */
export function placeTrees(
  osm: OsmData,
  byId: Map<number, OsmWay>,
  roads: Road[],
  /** The built deck mesh: no canopy grows up through a bridge, viaduct or lid. */
  decks: MeshData,
  ground: Uint8Array,
  occupied: Uint8Array,
  streets: StreetProbe,
  terrain: Float32Array,
  land: ResidentialLand,
  /** Cells the park pass drew on (paths, plazas, beds, furniture): scattered canopy stays off them. */
  parkBlocked: Uint8Array,
  surveyed: SurveyedTree[] | null = null,
  /**
   * Data points of the survey's trees another build owns (scripts/lib/lattice.ts `owns`): an OSM
   * tree near one is that tree, and the owning build places it. Without this a square's edge drew a
   * tree twice: the owner placed the surveyed tree, the neighbour (which never had it) the OSM copy.
   */
  elsewhere: readonly (readonly [number, number])[] = [],
): Tree[] {
  const { nodes, nodeTags } = osm;
  const trees: Tree[] = [];
  // A lattice square's build (TREE_KEEP): each candidate draws from its own
  // generator seeded by where it stands, so whether a tree grows no longer depends on every
  // candidate scanned before it, and a square and its neighbour's halo plant the same trees.
  // The core runs one stream through the whole scan, as it always has.
  let rnd = mulberry32(424242);
  const reseed = (a: number, b: number, salt: number) => {
    if (TREE_KEEP) rnd = mulberry32(Math.imul(a, 73856093) ^ Math.imul(b, 19349663) ^ Math.imul(salt, 83492791));
  };
  // A street tree in front of a shop board hides the shop's name (Madrona Arms' board sat
  // behind a maple). Keep the 4 m in front of every sign clear; the boards are the retail read.
  // A surveyed street tree only keeps 2 m off a board: it stands there, and its crown is higher.
  const signPoints = poiSigns(osm);
  // Mapped trees and rows ignore the park pass's cells: a surveyed tree stands where it stands.
  const blocked = (x: number, z: number, surveyed = false, signReach = 4) => {
    if (signPoints.some((s) => Math.hypot(s.x - x, s.z - z) < signReach)) return true;
    const c = Math.round((x - X0) / CELL);
    const r = Math.round((z - Z0) / CELL);
    if (c < 0 || r < 0 || c >= COLS || r >= ROWS) return true;
    if (LANDMARK_CLEARINGS.some((k) => Math.hypot(x - k.x, z - k.z) < k.r)) return true;
    // Piers and houseboats are not planting beds, and a lake-edge park polygon can reach past
    // the shore: never stand a tree on the seabed, where it would grow out of the water.
    if (sampleGrid(terrain, x, z) <= SEABED + 0.5) return true;
    if (!surveyed && parkBlocked[r * COLS + c] === 1) return true;
    return occupied[r * COLS + c] === 1 || streets.clearance(x, z, -1) < 0.8;
  };
  const overBridge = bridgeOverhead(roads);
  const overDeck = deckMeshOverhead(decks);
  /** Either probe: a tree's crown (scale s, width and height factors w, v, crown base b) at (x, y, z) reaching a deck. */
  const underDeck = (x: number, z: number, y: number, conifer: boolean, s: number, w = 1, v = 1, b?: number) => {
    const canopy = canopyOf(conifer, s, w, v, b);
    const top = Math.max((conifer ? 8.2 + 7 * s : 6.9 * s - 0.4) * v, canopy.top);
    const reach = (conifer ? 1.9 : 3.3) * s * w + 0.5;
    return overBridge(x, z, y, top, reach) || overDeck(x, z, y, canopy);
  };
  /** `style`: a colour class, or per-kind class lists to draw from. `surveyed`: an OSM tree or row. */
  const push = (
    x: number, z: number, seed: number, coniferBias: number, grate?: number, size = 1, out: Tree[] = trees,
    style: number | { leaf?: number[]; needle?: number[] } = 0, surveyed = false,
  ) => {
    if (blocked(x, z, surveyed)) return;
    const h = hash01(seed);
    const y = sampleGrid(terrain, x, z);
    const s = (0.75 + hash01(seed + 3) * 0.6) * size;
    const t = h < coniferBias ? 1 : 0;
    if (underDeck(x, z, y, t === 1, s)) return;
    const list = typeof style === 'number' ? null : t === 1 ? style.needle : style.leaf;
    const c = typeof style === 'number' ? style : list?.length ? list[Math.floor(hash01(seed + 11) * list.length)] : 0;
    out.push({ x, y, z, s, t, r: hash01(seed + 7) * Math.PI * 2, g: grate, ...(c ? { c } : {}) });
  };
  const coniferBias = (tags: Tags) => (CONIFER.test(`${tags.genus ?? ''} ${tags.species ?? ''} ${tags.taxon ?? ''}`) ? 0.95 : 0.1);
  /** A surveyed tree: its tags decide conifer or broadleaf, its size and its November colour. */
  const pushMapped = (x: number, z: number, seed: number, tags: Tags) => {
    const sp = speciesOf(tags);
    push(x, z, seed, sp ? (sp.conifer ? 1 : 0) : coniferBias(tags), undefined, sp?.size ?? 1, trees, sp?.style ?? 0, true);
  };

  // Mapped trees, and a coarse grid of where they stand (for the lawn scatter).
  const MAP_CELL = MAPPED_TREE_CLEARANCE;
  const mapCols = Math.ceil((COLS * CELL) / MAP_CELL) + 1;
  const mapped = new Uint8Array(mapCols * (Math.ceil((ROWS * CELL) / MAP_CELL) + 1));
  const markMapped = (x: number, z: number) => {
    const c = Math.floor((x - X0) / MAP_CELL);
    const r = Math.floor((z - Z0) / MAP_CELL);
    if (c >= 0 && r >= 0 && c < mapCols && r * mapCols + c < mapped.length) mapped[r * mapCols + c] = 1;
  };
  const nearMapped = (x: number, z: number) => {
    const c = Math.floor((x - X0) / MAP_CELL);
    const r = Math.floor((z - Z0) / MAP_CELL);
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) if (mapped[(r + dr) * mapCols + c + dc]) return true;
    return false;
  };
  // The City's street trees, each at its surveyed spot with its species, size and planting.
  const real: Tree[] = [];
  const realCells = new Set<string>();
  const realKey = (x: number, z: number) => `${Math.floor(x / 3)},${Math.floor(z / 3)}`;
  for (const t of surveyed ?? []) {
    if (blocked(t.x, t.z, true, 2)) continue;
    const y = sampleGrid(terrain, t.x, t.z);
    if (underDeck(t.x, t.z, y, t.conifer, t.s, t.w, t.v, t.b)) continue;
    real.push({ x: t.x, y, z: t.z, s: t.s, t: t.conifer ? 1 : 0, r: hash01(t.seed + 7) * Math.PI * 2, g: t.grate, ...(t.style ? { c: t.style } : {}), w: t.w, v: t.v, b: t.b });
    realCells.add(realKey(t.x, t.z));
    markMapped(t.x, t.z);
  }
  for (const [x, z] of elsewhere) realCells.add(realKey(x, z));
  const nearReal = (x: number, z: number) => {
    const cx = Math.floor(x / 3), cz = Math.floor(z / 3);
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) if (realCells.has(`${cx + dx},${cz + dz}`)) return true;
    return false;
  };
  /** OSM trees and yard candidates a surveyed tree stands in for: they keep their share of the budget, so invented canopy does not grow into it. */
  let replaced = 0;
  for (const [id, [x, z]] of nodes) {
    const tags = nodeTags.get(id);
    if (tags?.natural !== 'tree') continue;
    // An OSM tree within a few metres of a surveyed one is the same tree (OSM imported many).
    if (nearReal(x, z)) {
      replaced++;
      continue;
    }
    pushMapped(x, z, id, tags);
    markMapped(x, z);
  }
  // Tree rows: one tree every ~8 m along the way.
  for (const w of osm.ways) {
    if (w.tags.natural !== 'tree_row') continue;
    const pts = w.nodes.map((id) => nodes.get(id)).filter((p): p is [number, number] => !!p);
    for (let i = 1; i < pts.length; i++) {
      const [ax, az] = pts[i - 1];
      const [bx, bz] = pts[i];
      const n = Math.max(1, Math.round(Math.hypot(bx - ax, bz - az) / 8));
      for (let k = i === 1 ? 0 : 1; k <= n; k++) {
        const x = ax + ((bx - ax) * k) / n;
        const z = az + ((bz - az) * k) / n;
        pushMapped(x, z, w.id * 17 + i * 101 + k, w.tags);
        markMapped(x, z);
      }
    }
  }

  // Street trees by dice, where the City's inventory is not loaded.
  for (const road of surveyed ? [] : roads) {
    if (road.bridge || road.rank < 2 || road.rank > 4 || !road.name) continue;
    // A lattice square's build counts from the way's first node and numbers stations along the whole
    // way (alongStart); today's map starts each clipped run at 0.
    const at = alongStart(road, 12);
    let travelled = at.travelled;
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
        reseed(road.way.id, (i + at.base) * 2 + (side > 0 ? 1 : 0), 1);
        // ~1 street tree per 60 m per side on the arterials: OSM splits a street into many short
        // ways and each run used to restart the metre count, so the old 1-in-3 dice planted a
        // tree at almost every way joint and spent the whole city canopy budget on curbs. House
        // blocks get roughly twice that: Seattle's residential streets are lined with maples.
        const along = (rnd() - 0.5) * 3;
        const x = bx - dz * off * side + dx * along;
        const z = bz + dx * off * side + dz * along;
        const yard = land.score(x, z) >= LAND_HOUSE_SHARE;
        if (rnd() > (yard ? 0.5 : 0.22)) continue;
        push(x, z, road.way.id * 31 + (i + at.base) * 2 + side, 0.06, Math.atan2(dx, dz), yard ? 1.1 : 1);
      }
    }
  }

  // Dense canopy in the parks and greenbelts locals judge the map by. OSM tree nodes and rows
  // above are authoritative; this fills the woods, cemetery rows and park lawns they leave
  // between. Density and conifer mix differ by place: Volunteer Park and Lake View are Seattle
  // big conifers with deciduous groups, Cal Anderson is an open lawn with a few broadleaves,
  // and the steep Capitol Hill greenbelts are nearly all evergreen.
  const cover = coverRaster(osm, byId);
  const canopy: Tree[] = [];
  // Ways (Volunteer, Cal Anderson, the Japanese Garden) and relations (Madrona, Leschi and
  // the Arboretum are multipolygons): both carry the name the canopy style keys on.
  const denseParks: { ring: Ring; name: string }[] = [];
  for (const way of osm.ways) {
    const name = way.tags.name ?? '';
    if (!name || !DENSE_PARK.test(name) || !(way.tags.leisure || way.tags.landuse)) continue;
    const ring = wayRing(way, nodes);
    if (ring) denseParks.push({ ring, name });
  }
  for (const rel of osm.relations) {
    const name = rel.tags.name ?? '';
    if (!name || !DENSE_PARK.test(name) || !(rel.tags.leisure || rel.tags.landuse)) continue;
    for (const ring of relationRings(rel, byId, nodes, 'outer')) denseParks.push({ ring, name });
  }
  for (const { ring, name } of denseParks) {
    const b = ringBounds(ring);
    const style = CANOPY_STYLE(name);
    for (let z = b.minZ; z <= b.maxZ; z += style.step) {
      for (let x = b.minX; x <= b.maxX; x += style.step) {
        const c = Math.round((x - X0) / CELL);
        const r = Math.round((z - Z0) / CELL);
        if (c < 0 || r < 0 || c >= COLS || r >= ROWS || !pointInRing(x, z, ring)) continue;
        const k = r * COLS + c;
        const keep = (cover[k] === Cover.Paved ? 0 : cover[k] === Cover.Wooded ? 0.55 : cover[k] === Cover.Lawn ? 0.22 : 0.35) * style.scale;
        reseed(Math.round(x * 4), Math.round(z * 4), 2);
        if (rnd() > keep || nearMapped(x, z)) continue;
        push(x, z, Math.round(x * 11 + z * 7 + 3), style.conifer, undefined, 1.15, canopy, style);
      }
    }
  }
  // Greenbelt slopes: ground classified as park by slope with no lawn/wood polygon over it.
  // These are the ivied Capitol Hill and Interlaken banks the freeway cuts through; a 6 m
  // candidate grid with a high conifer mix reads as a continuous evergreen wall from I-5.
  for (let r = 0; r < ROWS; r += 3) {
    for (let c = 0; c < COLS; c += 3) {
      const k = r * COLS + c;
      reseed(Math.round(X0 / CELL) + c, Math.round(Z0 / CELL) + r, 3);
      if (ground[k] !== GROUND_PARK || cover[k] !== Cover.None || rnd() > 0.3) continue;
      const x = X0 + (c + (rnd() - 0.5) * 3) * CELL;
      const z = Z0 + (r + (rnd() - 0.5) * 3) * CELL;
      if (nearMapped(x, z)) continue;
      push(x, z, Math.round(x * 13 + z * 5 + 11), 0.72, undefined, 1.12, canopy);
    }
  }

  // House-block yards: the leafy half of the city. OSM maps almost no trees there (Madrona and
  // the Central District have 0–11 nodes per 600 m against 399 on Pike/Pine), so the canopy has
  // to be inferred from the lawn ground itself: one candidate per 8 m over the yards, big
  // deciduous street trees on the curb and conifers in the garden. Buildings, driveways and the
  // parking strip are already out of the lawn class, and the dilated footprint raster catches
  // walls; the cap below thins the rest evenly across the city. With the City's inventory the
  // curb trees are surveyed: a candidate near a mapped tree is that tree, so yards keep to gardens.
  const yards: Tree[] = [];
  let yardsReplaced = 0;
  const YARD_STEP = 4; // cells: one candidate per 8 m
  for (let r = 0; r < ROWS; r += YARD_STEP) {
    for (let c = 0; c < COLS; c += YARD_STEP) {
      const k = r * COLS + c;
      reseed(Math.round(X0 / CELL) + c, Math.round(Z0 / CELL) + r, 4);
      if (ground[k] !== GROUND_LAWN || rnd() > 0.3) continue;
      const x = X0 + (c + (rnd() - 0.5) * YARD_STEP) * CELL;
      const z = Z0 + (r + (rnd() - 0.5) * YARD_STEP) * CELL;
      const at = Math.round((z - Z0) / CELL) * COLS + Math.round((x - X0) / CELL);
      if (ground[at] !== GROUND_LAWN || land.paved(x, z)) continue;
      if (surveyed && nearMapped(x, z)) {
        yardsReplaced++;
        continue;
      }
      push(x, z, Math.round(x * 19 + z * 23 + 7), 0.6, undefined, 0.9 + hash01(Math.round(x + z)) * 0.35, yards);
    }
  }

  // Generic scatter: sparse on lawns, denser in unmapped woods, none on paved or open ground.
  const general: Tree[] = [];
  const step = 4; // cells: one candidate per 8 m
  for (let r = 0; r < ROWS; r += step) {
    for (let c = 0; c < COLS; c += step) {
      const k = r * COLS + c;
      const keep = cover[k] === Cover.Paved ? 0 : cover[k] === Cover.Lawn ? 0.1 : 0.62;
      reseed(Math.round(X0 / CELL) + c, Math.round(Z0 / CELL) + r, 5);
      if (ground[k] !== GROUND_PARK || rnd() > keep) continue;
      const x = X0 + (c + (rnd() - 0.5) * step) * CELL;
      const z = Z0 + (r + (rnd() - 0.5) * step) * CELL;
      const at = Math.round((z - Z0) / CELL) * COLS + Math.round((x - X0) / CELL);
      // The jittered spot must stay on the same cover (a lawn tree never lands on the plaza next to it).
      if (cover[at] !== cover[k] || (cover[k] === Cover.Lawn && nearMapped(x, z))) continue;
      push(x, z, Math.round(x * 7 + z * 13), 0.45, undefined, 1, general);
    }
  }

  // Spend the budget in priority order: mapped/street trees, the house-block yards, then the
  // targeted park canopy, then the generic scatter. A random thinning keeps the geographic
  // spread when a bucket overflows.
  // TREE_KEEP replaces each budget's room/total with a fixed fraction: the whole-map total
  // is not something one cell can know. TREE_KEEP_LOG=1 prints today's four fractions.
  const capList = (list: Tree[], room: number, bucket: number): Tree[] => {
    const keep = TREE_KEEP ? TREE_KEEP[bucket] : list.length <= room ? 1 : room / list.length;
    if (process.env.TREE_KEEP_LOG) console.log(`trees keep: bucket ${bucket} ${keep.toFixed(6)} of ${list.length} (room ${room})`);
    if (keep >= 1) return list;
    return list.filter((t) => hash01(Math.round(t.x * 31 + t.z * 17)) < keep);
  };
  const keptFixed = capList(trees, FIXED_TREE_CAP, 0);
  const keptYard = capList(yards, YARD_TREE_CAP, 1);
  const spent = keptFixed.length + replaced + Math.min(YARD_TREE_CAP, yards.length + yardsReplaced);
  const keptCanopy = capList(canopy, Math.max(0, MAX_TREES - spent), 2);
  const keptGeneral = capList(general, Math.max(0, MAX_TREES - spent - keptCanopy.length), 3);
  return [...real, ...keptFixed, ...keptYard, ...keptCanopy, ...keptGeneral];
}
