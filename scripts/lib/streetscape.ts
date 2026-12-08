/**
 * The street-level rules: everything the City's inventories and OSM say stands on Seattle's
 * sidewalks (scripts/lib/streetdata.ts), placed where it stands, city-wide, by one rule per
 * category. Street trees by species and trunk size, streetlights by pole height, bike racks by
 * model and capacity, benches, tables and leaning rails, litter cans, pay stations, Metro stops and
 * shelters, mailboxes, bollards, planters, cabinets, wayfinding boards, clocks, pedestrian signal
 * posts, building doors at OSM entrances, curb-ramp warning pads, and the crosswalk marking type at
 * each junction approach. Every placement keeps out of the roadway and out of buildings: a point
 * the data puts inside our (modelled) roadway is pushed back onto the sidewalk along the nearest
 * street's normal, and one inside a building footprint is dropped.
 */
import * as THREE from 'three';
import { StreetProp } from '../../src/streetprops.ts';
import type { SurveyedTree } from './city.ts';
import { crosswalkKind, osmCrosswalk, PED_LIGHT_FT, rackKind, rampKind, type FeatureLog } from './fidelity.ts';
import { CELL, COLS, pointInRing, ROWS, sampleGrid, X0, Z0, type MeshData, type OsmData, type OsmWay, type Tags } from './mapdata.ts';
import { Prop } from './parktypes.ts';
import { speciesOf } from './species.ts';
import type { StreetData } from './streetdata.ts';
import type { Post, Road, SegmentIndex } from './streets.ts';

/** A crosswalk's paint (scripts/lib/streets.ts buildStreetMesh): SDOT's marking types, or none. */
export type CrosswalkStyle = 'ladder' | 'parallel' | 'brick' | 'rainbow' | 'none';

export interface Streetscape {
  trees: SurveyedTree[];
  /** Cobra heads and davits on the taller City Light poles; r points the arm over the street. */
  lamps: Post[];
  /** Public litter and recycling cans. */
  bins: Post[];
  /** src/streetprops.ts kits: [kind, x, y, z, yaw, variant] per prop. */
  props: number[];
  /** Benches and tables as park kits: [kind, x, y, z, yaw, length] per prop. */
  seats: number[];
  log: string[];
}

/** Metres from the curb to the middle of what stands at the curb's edge of the walk. */
const CURB_SETBACK = { tree: 0.9, post: 0.5, rack: 0.9, seat: 1.2, shelter: 2.0 } as const;
/** A street tree's crown base (m): this at least, plus this per inch of trunk diameter, to at most this. */
const TREE_BASE = 3;
const TREE_BASE_PER_IN = 0.1;
const TREE_BASE_MAX = 6;
/** A crown reaching over the roadway starts at least this high (SDOT's 14 ft). */
const ROADWAY_CLEARANCE = 4.3;
/** A data point this far behind the curb is a plaza, a forecourt or private ground: it keeps its spot. */
const DEEP = 12;
/** A crosswalk point this close to a painted approach's centre is that crosswalk (m). */
const CROSSWALK_REACH = 9;

const hash01 = (n: number) => {
  let h = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};
const seedOf = (x: number, z: number) => Math.round(x * 10) * 73856093 ^ Math.round(z * 10) * 19349663;

/** The ground-level roads by a 16 m grid: the nearest one's edge distance, normal and direction. */
class Curbs {
  private readonly cells = new Map<string, number[]>();
  private readonly segs: { ax: number; az: number; bx: number; bz: number; half: number }[] = [];

  constructor(roads: Road[]) {
    for (const road of roads) {
      if (road.bridge) continue;
      for (let i = 1; i < road.pts.length; i++) {
        const [ax, az] = road.pts[i - 1];
        const [bx, bz] = road.pts[i];
        const id = this.segs.push({ ax, az, bx, bz, half: road.width / 2 }) - 1;
        const pad = road.width / 2;
        for (let cz = Math.floor((Math.min(az, bz) - pad) / 16); cz <= Math.floor((Math.max(az, bz) + pad) / 16); cz++) {
          for (let cx = Math.floor((Math.min(ax, bx) - pad) / 16); cx <= Math.floor((Math.max(ax, bx) + pad) / 16); cx++) {
            const key = `${cx},${cz}`;
            const list = this.cells.get(key);
            if (list) list.push(id);
            else this.cells.set(key, [id]);
          }
        }
      }
    }
  }

  /**
   * The nearest roadway edge within 40 m: `d` metres outside it (negative inside), the unit normal
   * from the road toward the point and the road's direction there; null with no road near.
   */
  nearest(x: number, z: number): { d: number; nx: number; nz: number; dx: number; dz: number; half: number } | null {
    let best: { d: number; nx: number; nz: number; dx: number; dz: number; half: number } | null = null;
    const cx = Math.floor(x / 16), cz = Math.floor(z / 16);
    for (let oz = -3; oz <= 3; oz++) {
      for (let ox = -3; ox <= 3; ox++) {
        for (const id of this.cells.get(`${cx + ox},${cz + oz}`) ?? []) {
          const s = this.segs[id];
          const vx = s.bx - s.ax, vz = s.bz - s.az;
          const len = Math.hypot(vx, vz) || 1;
          const t = THREE.MathUtils.clamp(((x - s.ax) * vx + (z - s.az) * vz) / (len * len), 0, 1);
          const px = s.ax + vx * t, pz = s.az + vz * t;
          const dist = Math.hypot(x - px, z - pz);
          const d = dist - s.half;
          if (best && d >= best.d) continue;
          // On the centreline the normal is the road's left; anywhere else it points at the point.
          const nx = dist > 1e-3 ? (x - px) / dist : -vz / len;
          const nz = dist > 1e-3 ? (z - pz) / dist : vx / len;
          best = { d, nx, nz, dx: vx / len, dz: vz / len, half: s.half };
        }
      }
    }
    return best && best.d < 40 ? best : null;
  }
}

/**
 * How far inside a roadway's edge (m) an item may stand before it counts as in the lane: negative,
 * outside it. world:check flags 0.5 m inside the shipped centreline, which the export simplifies
 * within 0.75 m (streets.ts exportStreets), so the guard keeps that much clear of our own edge.
 */
const LANE_DEPTH = -0.3;
/** An item at a roadway's level: its foot within this of the road surface (world-props.ts LEVEL). */
const ROAD_LEVEL = 1.5;
/** The shipped surface height is the route graph's, interpolated between its nodes: allow this much more (m). */
const LEVEL_SLACK = 1;
/** A deck's structure under its road surface (city.ts DECK_DEPTH): an item standing under a deck must clear it. */
const DECK_DEPTH = 2.5;
/** How tall an item stands (m): a pedestrian lantern is the tallest kit but the cobra head (src/streetprops.ts). */
const ITEM_TALL = 4.7;
/** A cobra head's pole and arm (src/scenerykit.ts Group.Lamp). */
const COBRA_TALL = 9;

/**
 * Every roadway, decks included, with its surface height: Curbs pushes items off the ground-level
 * streets, but a data point on a bridge, an overpass or a span over a covered freeway lands on the
 * ground under it, which can be another road's lanes (I-5 under the James St overpass) or just
 * under a low deck (the NE 45th St viaduct), and the highway region's roads (scripts/lib/highways.ts)
 * are no curbs at all. Such an item is dropped, never stood in a lane.
 */
type Roadway = Pick<Road, 'pts' | 'width' | 'heights'>;
class Roadways {
  private readonly cells = new Map<string, number[]>();
  private readonly segs: { road: Roadway; i: number }[] = [];

  constructor(roads: Roadway[], private readonly terrain: Float32Array) {
    for (const road of roads) {
      const pad = road.width / 2 - LANE_DEPTH;
      for (let i = 1; i < road.pts.length; i++) {
        const [ax, az] = road.pts[i - 1];
        const [bx, bz] = road.pts[i];
        const id = this.segs.push({ road, i }) - 1;
        for (let cz = Math.floor((Math.min(az, bz) - pad) / 16); cz <= Math.floor((Math.max(az, bz) + pad) / 16); cz++) {
          for (let cx = Math.floor((Math.min(ax, bx) - pad) / 16); cx <= Math.floor((Math.max(ax, bx) + pad) / 16); cx++) {
            const list = this.cells.get(`${cx},${cz}`);
            if (list) list.push(id);
            else this.cells.set(`${cx},${cz}`, [id]);
          }
        }
      }
    }
  }

  /**
   * Whether an item `tall` m high at (x, y, z) stands more than LANE_DEPTH inside some roadway whose
   * surface is at its level or over it lower than its top plus the deck's structure (it would stand
   * in the lanes, or through the deck).
   */
  inLane(x: number, y: number, z: number, tall = ITEM_TALL): boolean {
    for (const id of this.cells.get(`${Math.floor(x / 16)},${Math.floor(z / 16)}`) ?? []) {
      const { road, i } = this.segs[id];
      const [ax, az] = road.pts[i - 1];
      const [bx, bz] = road.pts[i];
      const vx = bx - ax, vz = bz - az;
      const t = THREE.MathUtils.clamp(((x - ax) * vx + (z - az) * vz) / (vx * vx + vz * vz || 1), 0, 1);
      if (road.width / 2 - Math.hypot(x - ax - vx * t, z - az - vz * t) <= LANE_DEPTH) continue;
      const h = road.heights.length === road.pts.length
        ? road.heights[i - 1] + (road.heights[i] - road.heights[i - 1]) * t
        : sampleGrid(this.terrain, x, z);
      if (h - y >= -(ROAD_LEVEL + LEVEL_SLACK) && h - y <= tall + DECK_DEPTH) return true;
    }
    return false;
  }
}

export interface StreetscapeInput {
  data: StreetData;
  osm: OsmData;
  byId: Map<number, OsmWay>;
  roads: Road[];
  /** The highway region's roads (scripts/lib/highways.ts) that reach into the core: no item stands in their lanes either. */
  regionRoads: Roadway[];
  index: SegmentIndex;
  terrain: Float32Array;
  /** Building footprints, undilated (city.ts footprintRaster). */
  footprints: Uint8Array;
  /** Benches and tables the park pass already placed: [kind, x, y, z, yaw, size] per prop. */
  parkProps: number[];
  /** Ramp pads are painted here (the street marks). */
  marks: MeshData;
  features: FeatureLog;
  /** Historic districts (scripts/data/hero): their pedestrian lanterns take the district's globes. */
  historic: [number, number][][];
  /** The hero records' kits (scripts/lib/hero.ts), [kind, x, y, z, yaw, variant] each: kept out of the lanes like the rest. */
  heroProps: number[];
  /**
   * Whether this build places what the data puts at (x, z) (scripts/lib/lattice.ts `owns`). Every
   * item is decided by its data point, not by where the curb pushed it: two builds whose curbs push
   * one item differently near a square's edge would otherwise both draw it. An owned item pushed
   * across the edge is dropped by build-map's own placed-point filter (never drawn twice).
   */
  owns: (x: number, z: number) => boolean;
}

/** Place every street-level category the data has. */
export function buildStreetscape(input: StreetscapeInput): Streetscape {
  const { data, osm, roads, index, terrain, footprints, features } = input;
  const curbs = new Curbs(roads);
  const roadways = new Roadways([...roads, ...input.regionRoads], terrain);
  const log: string[] = [];
  const inBuilding = (x: number, z: number) => {
    const c = Math.round((x - X0) / CELL), r = Math.round((z - Z0) / CELL);
    return c < 0 || r < 0 || c >= COLS || r >= ROWS || footprints[r * COLS + c] === 1;
  };
  /**
   * Where a curbside item stands: the data point, or pushed back to `setback` behind the nearest
   * curb when the data puts it closer (our street widths are modelled, the inventory surveyed);
   * `face` is the yaw that points the kit's front (+z) at the street. Null when no spot clears
   * every roadway (decks included) and building, or when another build owns the data point.
   */
  const spot = (x: number, z: number, setback: number, tall = ITEM_TALL) => {
    if (!input.owns(x, z)) return null;
    const n = curbs.nearest(x, z);
    let px = x, pz = z;
    let face = 0, along = 0;
    if (n) {
      if (n.d < setback) {
        px = x + n.nx * (setback - n.d);
        pz = z + n.nz * (setback - n.d);
      }
      face = Math.atan2(-n.nx, -n.nz);
      along = Math.atan2(n.dx, n.dz);
    }
    // Pushed off one street, it must not have landed in another (a corner's cross street).
    const after = curbs.nearest(px, pz);
    const clear = Math.min(setback, 0.4) - 0.05;
    if ((after && after.d < clear) || index.clearance(px, pz, -1) < clear || inBuilding(px, pz)) return null;
    const y = sampleGrid(terrain, px, pz);
    if (roadways.inLane(px, y, pz, tall)) return null;
    return { x: px, z: pz, y, face, along, deep: !n || n.d > DEEP, curb: n ? Math.max(n.d, setback) : Infinity };
  };
  const props: number[] = [];
  const counts = new Map<string, number>();
  const put = (cat: string, kind: StreetProp, x: number, z: number, y: number, r: number, variant: number, label: string) => {
    if (roadways.inLane(x, y, z)) return;
    props.push(kind, x, y, z, r, variant);
    features.add(cat, label, x, z);
    counts.set(cat, (counts.get(cat) ?? 0) + 1);
  };
  const osmNodes = (test: (t: Tags) => boolean) => osmPoints(osm, data, test);
  /** Points already used, by a 2 m grid per category: a second source's copy of the same item is skipped. */
  const taken = new Map<string, Set<string>>();
  const near = (cat: string, x: number, z: number, r: number) => {
    const set = taken.get(cat);
    if (!set) return false;
    const reach = Math.ceil(r / 2);
    const cx = Math.floor(x / 2), cz = Math.floor(z / 2);
    for (let dz = -reach; dz <= reach; dz++) for (let dx = -reach; dx <= reach; dx++) if (set.has(`${cx + dx},${cz + dz}`)) return true;
    return false;
  };
  const take = (cat: string, x: number, z: number) => {
    let set = taken.get(cat);
    if (!set) taken.set(cat, (set = new Set()));
    set.add(`${Math.floor(x / 2)},${Math.floor(z / 2)}`);
  };

  // ---- street trees: species shape and colour, trunk diameter for size, grate or planting strip ----
  const trees: SurveyedTree[] = [];
  for (const row of data.city.trees) {
    const at = spot(row.x, row.z, CURB_SETBACK.tree);
    if (!at) continue;
    const name = String(row.a.SCIENTIFIC_NAME ?? '');
    const genus = name.split(/\s+/)[0] ?? '';
    const sp = speciesOf({ genus, species: name, ...(row.a.COMMON_NAME ? { name: String(row.a.COMMON_NAME) } : {}) });
    const conifer = sp?.conifer ?? false;
    const dbh = Math.max(1, Number(row.a.DIAM) || 6);
    const shape = crownShape(name);
    const measured = Number(row.a.TREEHEIGHT) > 0 ? Number(row.a.TREEHEIGHT) * 0.3048 : 0;
    const height = measured || THREE.MathUtils.clamp((conifer ? 4 : 3.2) + (conifer ? 0.6 : 0.5) * dbh, 3.2, conifer ? 32 : 26) * shape.tall;
    const width = THREE.MathUtils.clamp(1.4 + 0.42 * dbh, 1.8, 17) * shape.wide;
    // Kit sizes: a broadleaf crown is 6.26 s wide and 6.9 s tall; a fir 3.8 s wide and 8.2 + 7 s tall.
    const s = THREE.MathUtils.clamp(conifer ? width / 3.8 : width / 6.26, 0.3, 2.6);
    const v = THREE.MathUtils.clamp(height / (conifer ? 8.2 + 7 * s : 6.9 * s), 0.5, 3);
    const grate = row.a.SPACETYPE === 'GRATE' ? at.along : undefined;
    // Pruned for clearance (SDOT: 8 ft over the sidewalk, 14 ft over the roadway; mature trees are
    // limbed up higher): the crown starts higher the thicker the trunk. A crown reaching over the
    // roadway starts above a truck, or, on a tree too short to lift that far, keeps to the sidewalk.
    let b = THREE.MathUtils.clamp(TREE_BASE + TREE_BASE_PER_IN * dbh, TREE_BASE, TREE_BASE_MAX);
    let w = 1;
    const reach = (conifer ? 1.9 : 3.24) * s;
    if (reach > at.curb) {
      if (height >= 2 * ROADWAY_CLEARANCE) b = Math.max(b, ROADWAY_CLEARANCE);
      else w = Math.max(0.35, at.curb / reach);
    }
    trees.push({ x: at.x, z: at.z, seed: seedOf(row.x, row.z), conifer, style: sp?.style ?? 0, s, w, v, b, ...(grate === undefined ? {} : { grate }) });
  }
  log.push(`street trees: ${trees.length} of ${data.city.trees.length} surveyed placed`);

  // ---- streetlights: City Light poles, tall ones cobra heads, short ones pedestrian lanterns ----
  // A pole with no recorded height is a metal streetlight (downtown's underground-fed poles): a
  // lantern where they stand close together lighting a walk, a cobra head where they are spaced
  // out along a street. Inside a historic district (hero records) lanterns take its own globes.
  const lamps: Post[] = [];
  const lightGrid = new Map<string, { x: number; z: number }[]>();
  for (const row of data.city.lights) {
    const key = `${Math.floor(row.x / 25)},${Math.floor(row.z / 25)}`;
    const list = lightGrid.get(key);
    if (list) list.push(row);
    else lightGrid.set(key, [row]);
  }
  /** Five or more other poles within 25 m: a lit walk, not a street's spaced-out cobra heads. */
  const crowded = (x: number, z: number) => {
    let n = 0;
    const cx = Math.floor(x / 25), cz = Math.floor(z / 25);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) for (const p of lightGrid.get(`${cx + dx},${cz + dz}`) ?? []) if (Math.hypot(p.x - x, p.z - z) < 25) n++;
    }
    return n - 1 >= 5;
  };
  const lanternStyle = (x: number, z: number) => (input.historic.some((ring) => pointInRing(x, z, ring)) ? 1 : 0);
  for (const row of data.city.lights) {
    const ft = Number(row.a.HEIGHT) || 0;
    const ped = ft > 0 ? ft < PED_LIGHT_FT : crowded(row.x, row.z);
    const at = spot(row.x, row.z, CURB_SETBACK.post, ped ? ITEM_TALL : COBRA_TALL);
    if (!at) continue;
    take('lights', at.x, at.z);
    if (ped) put('lights', StreetProp.PedLamp, at.x, at.z, at.y, at.face, lanternStyle(at.x, at.z), 'pedestrian');
    // Alley and back-lot poles light where they stand; only a curbside pole reaches over a street.
    else lamps.push({ x: at.x, y: at.y, z: at.z, r: at.face });
  }
  for (const n of osmNodes((t) => t.highway === 'street_lamp')) {
    if (near('lights', n.x, n.z, 6)) continue;
    const at = spot(n.x, n.z, CURB_SETBACK.post);
    if (!at) continue;
    take('lights', at.x, at.z);
    put('lights', StreetProp.PedLamp, at.x, at.z, at.y, at.face, lanternStyle(at.x, at.z), 'pedestrian');
  }
  log.push(`streetlights: ${lamps.length} cobra heads, ${counts.get('lights') ?? 0} pedestrian lanterns`);

  // ---- litter cans (SPU, then OSM baskets) ----
  const bins: Post[] = [];
  const bin = (x: number, z: number, seed: number) => {
    if (near('bins', x, z, 3)) return;
    const at = spot(x, z, CURB_SETBACK.post);
    if (!at) return;
    take('bins', at.x, at.z);
    bins.push({ x: at.x, y: at.y, z: at.z, r: hash01(seed) * 9 });
  };
  for (const row of data.city.cans) bin(row.x, row.z, seedOf(row.x, row.z));
  for (const n of osmNodes((t) => t.amenity === 'waste_basket')) bin(n.x, n.z, n.id);

  // ---- benches, tables, leaning rails: SDOT's, then OSM's that the park pass did not place ----
  const seats: number[] = [];
  for (let i = 0; i < input.parkProps.length; i += 6) {
    const [kind, x, , z] = input.parkProps.slice(i, i + 6);
    if (kind === Prop.Bench || kind === Prop.Table) take('benches', x, z);
  }
  const seat = (x: number, z: number, category: string, length: number) => {
    if (near('benches', x, z, 2)) return;
    const at = spot(x, z, CURB_SETBACK.seat);
    if (!at) return;
    take('benches', at.x, at.z);
    if (category === 'rail') put('benches', StreetProp.Rail, at.x, at.z, at.y, at.face, 0, 'rail');
    // A street bench turns its back to the walk's inner edge and looks at the street.
    else seats.push(category === 'table' ? Prop.Table : Prop.Bench, at.x, at.y, at.z, at.face, length);
  };
  for (const row of data.city.furnishings) {
    const cat = String(row.a.CATEGORY ?? '').replace('STF-', '').toLowerCase();
    seat(row.x, row.z, cat === 'table' || cat === 'rail' ? cat : 'bench', THREE.MathUtils.clamp((Number(row.a.LENGTH) || 6) * 0.3048, 1.2, 3.6));
  }
  for (const n of osmNodes((t) => t.amenity === 'bench')) seat(n.x, n.z, 'bench', 1.8);

  // ---- bike racks: SDOT's by capacity (two bikes a hoop), then OSM stands ----
  const rack = (x: number, z: number, capacity: number, label: string) => {
    if (near('racks', x, z, 4)) return;
    const at = spot(x, z, CURB_SETBACK.rack);
    if (!at) return;
    take('racks', at.x, at.z);
    put('racks', StreetProp.Rack, at.x, at.z, at.y, at.face, THREE.MathUtils.clamp(Math.round(capacity / 2), 1, 4), label);
  };
  for (const row of data.city.racks) rack(row.x, row.z, Number(row.a.RACK_CAPACITY) || 2, rackKind(row.a.MODEL_TYPE));
  for (const n of osmNodes((t) => t.amenity === 'bicycle_parking' && !/^(building|lockers|shed)$/.test(t.bicycle_parking ?? '') && t.covered !== 'yes' && t.access !== 'private')) {
    rack(n.x, n.z, parseInt(n.tags.capacity ?? '2', 10) || 2, `osm ${n.tags.bicycle_parking ?? 'stands'}`);
  }

  // ---- pay stations, mailboxes, cabinets, boards, clocks, bollards, planters ----
  for (const row of data.city.payStations) {
    const at = spot(row.x, row.z, CURB_SETBACK.post);
    if (at) put('payStations', StreetProp.PayStation, at.x, at.z, at.y, at.face, 0, String(row.a.MODEL ?? 'pay station'));
  }
  const simple: [string, StreetProp, (t: Tags) => boolean, number, boolean][] = [
    ['postBoxes', StreetProp.Mailbox, (t) => t.amenity === 'post_box', CURB_SETBACK.post, true],
    ['cabinets', StreetProp.Cabinet, (t) => t.man_made === 'street_cabinet', CURB_SETBACK.post, true],
    ['info', StreetProp.InfoBoard, (t) => t.tourism === 'information' && /^(board|map)$/.test(t.information ?? ''), CURB_SETBACK.seat, true],
    ['clocks', StreetProp.Clock, (t) => t.amenity === 'clock' && /^(pole|ground)$/.test(t.support ?? ''), CURB_SETBACK.post, true],
    // Bollards and planters close what they stand in: never pushed, and dropped when our street claims the spot.
    ['bollards', StreetProp.Bollard, (t) => t.barrier === 'bollard', 0.3, false],
    ['planters', StreetProp.Planter, (t) => t.barrier === 'planter', 0.6, false],
  ];
  for (const [cat, kind, test, setback, push] of simple) {
    for (const n of osmNodes(test)) {
      if (!push && index.clearance(n.x, n.z, -1) < setback) continue;
      const at = spot(n.x, n.z, setback);
      if (at) put(cat, kind, at.x, at.z, at.y, at.face, 0, n.tags.bollard ?? n.tags.information ?? cat);
    }
  }
  for (const e of data.osm) {
    // Planter strips mapped as ways: a planter every 2.5 m along them.
    if (e.type !== 'way' || e.tags.barrier !== 'planter' || !e.path) continue;
    for (let i = 1; i < e.path.length; i++) {
      const [ax, az] = e.path[i - 1], [bx, bz] = e.path[i];
      const len = Math.hypot(bx - ax, bz - az);
      for (let d = 1.25; d < len; d += 2.5) {
        const x = ax + ((bx - ax) * d) / len, z = az + ((bz - az) * d) / len;
        if (index.clearance(x, z, -1) < 0.6) continue;
        const at = spot(x, z, 0.6);
        if (at) put('planters', StreetProp.Planter, at.x, at.z, at.y, Math.atan2(bz - az, -(bx - ax)), 0, 'planter row');
      }
    }
  }

  // ---- Metro stops: the flag at the curb, a shelter behind it where the stop has one ----
  for (const row of data.city.stops) {
    const at = spot(row.x, row.z, CURB_SETBACK.post);
    if (!at) continue;
    put('stops', StreetProp.StopSign, at.x, at.z, at.y, at.along, 0, Number(row.a.NUM_SHELTERS) > 0 ? 'stop with shelter' : 'stop');
    if (!(Number(row.a.NUM_SHELTERS) > 0)) continue;
    const n = curbs.nearest(at.x, at.z);
    if (!n) continue;
    // Three metres down the curb from the flag, set back so its glass clears the walk's inner edge.
    const sx = at.x + n.dx * 3 + n.nx * (CURB_SETBACK.shelter - CURB_SETBACK.post);
    const sz = at.z + n.dz * 3 + n.nz * (CURB_SETBACK.shelter - CURB_SETBACK.post);
    const back = [sx + n.nx * 0.9, sz + n.nz * 0.9];
    const shelter = spot(sx, sz, CURB_SETBACK.shelter);
    if (!shelter || inBuilding(back[0], back[1]) || index.clearance(back[0], back[1], -1) < 2.4) continue;
    put('shelters', StreetProp.Shelter, shelter.x, shelter.z, shelter.y, shelter.face, 0, 'shelter');
  }

  // ---- pedestrian signal posts at the corners of signals that have pedestrian heads ----
  const signalNodes = osmNodes((t) => t.highway === 'traffic_signals');
  for (const row of data.city.signals) {
    if (row.a.PEDSIGNALYN !== 'Y') continue;
    // The intersection: the OSM signal node nearest the assembly (they mark the same crossing).
    let best: { x: number; z: number } | null = null;
    for (const s of signalNodes) if (Math.hypot(s.x - row.x, s.z - row.z) < 30 && (!best || Math.hypot(s.x - row.x, s.z - row.z) < Math.hypot(best.x - row.x, best.z - row.z))) best = s;
    const c = best ?? row;
    if (!input.owns(c.x, c.z)) continue;
    if (near('pedSignals', c.x, c.z, 20)) continue;
    take('pedSignals', c.x, c.z);
    const arms = junctionArms(curbs, c.x, c.z);
    if (!arms) continue;
    const [a, b] = arms;
    for (const sa of [1, -1]) {
      for (const sb of [1, -1]) {
        const x = c.x + a.dx * (b.half + 1.4) * sa + b.dx * (a.half + 1.4) * sb;
        const z = c.z + a.dz * (b.half + 1.4) * sa + b.dz * (a.half + 1.4) * sb;
        if (index.clearance(x, z, -1) < 0.5 || inBuilding(x, z)) continue;
        // Heads face the people waiting across each street: back along each arm toward the junction.
        const f: [number, number] = [-a.dx * sa, -a.dz * sa];
        const g: [number, number] = [-b.dx * sb, -b.dz * sb];
        // The kit's heads face +z and +x; +x of yaw r is (cos r, -sin r).
        let r = Math.atan2(f[0], f[1]);
        if (Math.cos(r) * g[0] - Math.sin(r) * g[1] < 0) r = Math.atan2(g[0], g[1]);
        put('pedSignals', StreetProp.PedSignal, x, z, sampleGrid(terrain, x, z), r, 0, 'pedestrian heads');
      }
    }
  }

  // ---- doors at OSM entrances, on the wall of the building whose outline holds the node ----
  const entrances = data.osm.filter((e) => e.type === 'node' && e.tags.entrance && !/^(garage|emergency|no|staircase)$/.test(e.tags.entrance));
  const wanted = new Map(entrances.map((e) => [e.id, e]));
  for (const way of osm.ways) {
    if (!way.tags.building || way.nodes.length < 4) continue;
    const ring = way.nodes.slice(0, -1);
    for (let i = 0; i < ring.length; i++) {
      const e = wanted.get(ring[i]);
      if (!e) continue;
      wanted.delete(ring[i]);
      if (!input.owns(e.x, e.z)) continue;
      const prev = osm.nodes.get(ring[(i + ring.length - 1) % ring.length]);
      const next = osm.nodes.get(ring[(i + 1) % ring.length]);
      if (!prev || !next) continue;
      const wx = next[0] - prev[0], wz = next[1] - prev[1];
      const len = Math.hypot(wx, wz) || 1;
      // Outward: whichever side of the wall a step off it leaves the outline.
      const pts = ring.map((id) => osm.nodes.get(id)).filter((p): p is [number, number] => !!p);
      const flip = pointInRing(e.x + (wz / len) * 0.5, e.z - (wx / len) * 0.5, pts) ? -1 : 1;
      const ox = (flip * wz) / len, oz = (-flip * wx) / len;
      const x = e.x + ox * 0.08, z = e.z + oz * 0.08;
      if (index.clearance(x, z, -1) < 0.3) continue;
      const y = sampleGrid(terrain, e.x + ox * 1.2, e.z + oz * 1.2);
      const double = e.tags.entrance === 'main' || /double|2/.test(e.tags.door ?? '') || parseFloat(e.tags.width ?? '0') >= 1.6;
      put('entrances', StreetProp.Door, x, z, y, Math.atan2(ox, oz), double ? 1 : 0, e.tags.entrance!);
    }
  }

  // ---- curb ramps: the detectable-warning pad at the foot of each ramp, flush with the walk ----
  const PADS: Record<string, THREE.Color> = { 'yellow pad': new THREE.Color('#d6b12a'), 'white pad': new THREE.Color('#e4e2da'), 'black pad': new THREE.Color('#2a2b2d'), 'brown pad': new THREE.Color('#6b4a33') };
  let pads = 0;
  for (const row of data.city.ramps) {
    const kind = rampKind(row);
    const color = PADS[kind];
    if (!color) continue;
    const n = curbs.nearest(row.x, row.z);
    if (!n || n.d > 6 || n.d < -4) continue;
    // The pad's centre 0.35 m behind the curb line, 1.2 m along it and 0.6 m deep.
    const cx = row.x + n.nx * (0.35 - n.d), cz = row.z + n.nz * (0.35 - n.d);
    if (index.clearance(cx, cz, -1) < 0.1 || inBuilding(cx, cz)) continue;
    const y = sampleGrid(terrain, cx, cz) + 0.03;
    const ax = n.dx * 0.6, az = n.dz * 0.6, bx = n.nx * 0.3, bz = n.nz * 0.3;
    const m = input.marks;
    m.quad(m.vert(cx - ax - bx, y, cz - az - bz, color), m.vert(cx + ax - bx, y, cz + az - bz, color), m.vert(cx + ax + bx, y, cz + az + bz, color), m.vert(cx - ax + bx, y, cz - az + bz, color));
    features.add('ramps', kind, cx, cz);
    pads++;
  }

  let heroDropped = 0;
  for (let i = 0; i + 5 < input.heroProps.length; i += 6) {
    const [, x, y, z] = input.heroProps.slice(i, i + 4);
    if (roadways.inLane(x, y, z)) heroDropped++;
    else props.push(...input.heroProps.slice(i, i + 6));
  }
  if (heroDropped) log.push(`hero kits: ${heroDropped} in a lane, dropped`);
  log.push(`street furniture: ${[...counts].map(([k, n]) => `${k} ${n}`).join(', ')}; bins ${bins.length}; seats ${seats.length / 6}; ramp pads ${pads}`);
  return { trees, lamps, bins, props, seats, log };
}

/** OSM nodes (the core download and the street supplement) whose tags pass the test. */
function osmPoints(osm: OsmData, data: StreetData, test: (t: Tags) => boolean): { id: number; x: number; z: number; tags: Tags }[] {
  const out: { id: number; x: number; z: number; tags: Tags }[] = [];
  for (const [id, tags] of osm.nodeTags) {
    const p = osm.nodes.get(id);
    if (p && test(tags)) out.push({ id, x: p[0], z: p[1], tags });
  }
  for (const e of data.osm) if (e.type === 'node' && !osm.nodeTags.has(e.id) && test(e.tags)) out.push({ id: e.id, x: e.x, z: e.z, tags: e.tags });
  return out;
}

/**
 * The marking a crosswalk centred at a point gets: the nearest SDOT marked crosswalk's type
 * (ladder, parallel lines, brick, rainbow), else an OSM crossing node's markings, else none:
 * neither source marks most of Seattle's residential corners, and they are unpainted.
 */
export function crosswalkStyles(data: StreetData, osm: OsmData): (x: number, z: number) => CrosswalkStyle {
  const marked: { x: number; z: number; style: CrosswalkStyle }[] = data.city.crosswalks.map((row) => {
    const kind = crosswalkKind(row);
    return { x: row.x, z: row.z, style: kind === 'parallel' || kind === 'brick' || kind === 'rainbow' ? kind : 'ladder' };
  });
  const sdotCount = marked.length;
  for (const n of osmPoints(osm, data, (t) => t.highway === 'crossing')) {
    const style = osmCrosswalk(n.tags);
    if (style) marked.push({ x: n.x, z: n.z, style });
  }
  const grid = new Map<string, number[]>();
  marked.forEach((m, i) => {
    const key = `${Math.floor(m.x / 16)},${Math.floor(m.z / 16)}`;
    const list = grid.get(key);
    if (list) list.push(i);
    else grid.set(key, [i]);
  });
  return (x, z) => {
    let best: { style: CrosswalkStyle; d: number; sdot: boolean } | null = null;
    const cx = Math.floor(x / 16), cz = Math.floor(z / 16);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const i of grid.get(`${cx + dx},${cz + dz}`) ?? []) {
          const m = marked[i];
          const d = Math.hypot(m.x - x, m.z - z);
          // The City's inventory outranks an OSM crossing node on the same crosswalk.
          const sdot = i < sdotCount;
          if (d < CROSSWALK_REACH && (!best || (sdot && !best.sdot) || (sdot === best.sdot && d < best.d))) best = { style: m.style, d, sdot };
        }
      }
    }
    return best?.style ?? 'none';
  };
}

/**
 * Crown proportions by cultivar and genus, as multipliers on the size the trunk predicts:
 * columnar and fastigiate cultivars are narrow and tall, elms and zelkovas vase-shaped (wide
 * top), cherries and dogwoods low and spreading.
 */
function crownShape(name: string): { wide: number; tall: number } {
  const n = name.toLowerCase();
  if (/column|fastig|sentry|armstrong|slender|frans fontaine|crimson spire|princeton sentry|bowhall|scarlet sentinel|green column|skyrocket|spire|pillar|upright/.test(n)) return { wide: 0.5, tall: 1.1 };
  if (/chanticleer|redspire|capital|cleveland/.test(n)) return { wide: 0.7, tall: 1.05 };
  const genus = n.split(/\s+/)[0];
  if (/^(ulmus|zelkova)$/.test(genus)) return { wide: 1.15, tall: 1.05 };
  if (/^(prunus|malus|cornus|cercis|styrax|parrotia|acer)$/.test(genus) && /palmatum|griseum|campestre|ginnala|kousa|serrulata|sargentii|yedoensis|cerasifera|subhirtella|florida|canadensis|persica|japonicus/.test(n)) return { wide: 1.1, tall: 0.85 };
  if (/^(platanus|quercus|fagus|aesculus|liriodendron)$/.test(genus)) return { wide: 1.1, tall: 1.05 };
  return { wide: 1, tall: 1 };
}

/** The two streets meeting at a point: unit directions and half widths of the two widest, roughly crossing. */
function junctionArms(curbs: Curbs, x: number, z: number): [{ dx: number; dz: number; half: number }, { dx: number; dz: number; half: number }] | null {
  // Sample the roads around the point: the nearest centreline direction in 8 directions, 12 m out.
  const found: { dx: number; dz: number; half: number }[] = [];
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2;
    const n = curbs.nearest(x + Math.cos(a) * 12, z + Math.sin(a) * 12);
    if (!n || n.d > 0) continue;
    if (found.some((f) => Math.abs(f.dx * n.dx + f.dz * n.dz) > 0.8)) continue;
    found.push({ dx: n.dx, dz: n.dz, half: n.half });
  }
  if (found.length < 2) return null;
  return [found[0], found[1]];
}
