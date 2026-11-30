/**
 * The metro build's geography: one rectangle from Discovery Park to Redmond and SeaTac, cut into
 * named rollout districts and fixed 2 km build cells.
 *
 * Why cells: the game streams 500 m tiles, but a rebuild unit must be big enough to hold whole
 * streets and blocks and small enough that editing one OSM building does not rebuild Bellevue.
 * A 2 km cell with a 300 m context halo is ~18 s of build at core density, so an incremental
 * rebuild touches one cell. Cells are addressed from METRO's north-west corner on a fixed lattice
 * (not from neighbourhood outlines) so the partition is stable across data vintages: the cell index
 * is a pure function of game metres, and every district/cell boundary is a straight line
 * independent of OSM edits.
 */
import { project } from './mapdata.ts';

/** The playable metro: SeaTac's south runway to Golden Gardens, Discovery Park to Microsoft. */
export const METRO = {
  south: 47.425,
  west: -122.44,
  north: 47.705,
  east: -122.1,
};

/** Build-cell size: the incremental rebuild unit. 208 cells cover METRO (13 x 16). */
export const CELL_M = 2000;
/**
 * Context reach each cell reads beyond its own bounds. Streets, building-height neighbourhood
 * statistics and water/terrain masks all need neighbours: 300 m covers two city blocks of street
 * continuity and the tree/lawn fields' 128 m kernel with margin.
 */
export const HALO_M = 300;
/**
 * Bridge decks and freeway corridors are shared structures, not per-cell geometry: a district build
 * may read this far past its edge to meet a deck end flush (see structures.ts). Ownership of the
 * deck itself stays with the corridor that defines it, so no cell emits half a bridge.
 */
export const CORRIDOR_HALO_M = 800;

/**
 * Game-metre bounds of METRO. The lattice is snapped to the 500 m stream-tile grid (the runtime's
 * tile origin is world 0) so a 2 km cell contains exactly 4x4 whole stream tiles and an
 * incremental rebuild can never strand half a tile. The snap only ever grows coverage outward.
 */
const [westX, northZ] = project(METRO.west, METRO.north);
const [eastX, southZ] = project(METRO.east, METRO.south);
export const STREAM_TILE_M = 500;
export const METRO_X0 = Math.floor(westX / STREAM_TILE_M) * STREAM_TILE_M;
export const METRO_Z0 = Math.floor(northZ / STREAM_TILE_M) * STREAM_TILE_M;
export const METRO_COLS = Math.ceil((eastX - METRO_X0) / CELL_M);
export const METRO_ROWS = Math.ceil((southZ - METRO_Z0) / CELL_M);
/** Covered bounds: the cell lattice rounded out past METRO; districts clip their data to METRO. */
export const METRO_X1 = METRO_X0 + METRO_COLS * CELL_M;
export const METRO_Z1 = METRO_Z0 + METRO_ROWS * CELL_M;
if (CELL_M % STREAM_TILE_M) throw new Error('cell size must be a multiple of the stream tile');

/** A cell's column/row in the lattice and its game-metre rectangle. */
export interface Cell {
  i: number;
  j: number;
  x0: number;
  z0: number;
  x1: number;
  z1: number;
}

export const cellAt = (i: number, j: number): Cell => ({
  i,
  j,
  x0: METRO_X0 + i * CELL_M,
  z0: METRO_Z0 + j * CELL_M,
  x1: METRO_X0 + (i + 1) * CELL_M,
  z1: METRO_Z0 + (j + 1) * CELL_M,
});

export const cellOf = (x: number, z: number): { i: number; j: number } => ({
  i: Math.max(0, Math.min(METRO_COLS - 1, Math.floor((x - METRO_X0) / CELL_M))),
  j: Math.max(0, Math.min(METRO_ROWS - 1, Math.floor((z - METRO_Z0) / CELL_M))),
});

/**
 * Which cell emits a primitive: the cell containing its anchor (a triangle's centroid, a tree's
 * trunk). Neighbouring cells build overlapping halos but only the owner writes, so a seam is one
 * straight line no matter which cells are rebuilt or in what order.
 */
export const ownerOf = (x: number, z: number) => cellOf(x, z);

/** A rollout district: a named, auditable group of cells, not a build unit. */
export interface District {
  id: string;
  name: string;
  phase: number;
  bounds: { south: number; west: number; north: number; east: number };
  /** Landmarks the fidelity bar names, with the primary source the build must match. */
  landmarks: { name: string; lon: number; lat: number; source: string }[];
  /** Audits that must read clean for this district before its tiles ship. */
  audits: string[];
}

/**
 * The rollout order the owner asked for, north-west first. Phases are ordered: a later phase may
 * reuse an earlier phase's streets and decks but no phase may be a prerequisite of an earlier one.
 * Bounds overlap at shared corridors (a bridge belongs to both banks conceptually); geometry
 * ownership still comes from the cell lattice, so overlap costs nothing.
 */
export const DISTRICTS: District[] = [
  {
    id: 'ballard',
    name: 'Ballard, the Locks and Golden Gardens',
    phase: 1,
    bounds: { south: 47.649, west: -122.4115, north: 47.705, east: -122.34 },
    landmarks: [
      { name: 'Hiram M. Chittenden Locks (large + small lock, spillway)', lon: -122.3973, lat: 47.6656, source: 'USACE Seattle District / Wikipedia "Ballard Locks"' },
      { name: 'Fish ladder viewing windows', lon: -122.3977, lat: 47.6652, source: 'USACE visitor info' },
      { name: 'Golden Gardens bathhouse and beach', lon: -122.4037, lat: 47.6917, source: 'Seattle Parks and Recreation' },
      { name: 'Shilshole Bay Marina', lon: -122.4094, lat: 47.6790, source: 'Port of Seattle' },
      { name: 'Ballard Avenue historic district', lon: -122.3861, lat: 47.6685, source: 'Seattle landmark district' },
    ],
    audits: ['street grades within the Ballard bluff range', 'lock gates/chambers clear of the drive surface', 'no floating docks or moored hulls', 'building heights from OSM + Overture coverage report'],
  },
  {
    id: 'magnolia',
    name: 'Magnolia and Discovery Park',
    phase: 1,
    bounds: { south: 47.615, west: -122.44, north: 47.705, east: -122.375 },
    landmarks: [
      { name: 'West Point Lighthouse (Discovery Park)', lon: -122.4356, lat: 47.6612, source: 'USCG Light List / NPS listing' },
      { name: 'Fort Lawton historic district', lon: -122.4105, lat: 47.6577, source: 'National Register of Historic Places' },
      { name: 'Discovery Park Loop Trail bluffs', lon: -122.4060, lat: 47.6570, source: 'Seattle Parks and Recreation trail map' },
      { name: 'Magnolia Boulevard viewpoint', lon: -122.4060, lat: 47.6350, source: 'Seattle Parks' },
    ],
    audits: ['bluff grades on Magnolia Boulevard', 'lighthouse/footings above the tideline', 'no trees in the water or on the beach', 'building-height coverage for the village'],
  },
  {
    id: 'north',
    name: 'Fremont, Wallingford, U District, Sand Point and Magnuson',
    phase: 2,
    bounds: { south: 47.649, west: -122.375, north: 47.705, east: -122.24 },
    landmarks: [
      { name: 'Magnuson Park hangars (Building 27 etc.)', lon: -122.2610, lat: 47.6830, source: 'Seattle Parks / Historic Seattle' },
      { name: 'Sound Garden (NOAA Western Regional Center)', lon: -122.2610, lat: 47.6845, source: 'NOAA / Seattle Public Art' },
      { name: 'Sand Point/Kite Hill', lon: -122.2555, lat: 47.6795, source: 'Seattle Parks' },
      { name: 'Fremont Troll and Fremont Bridge', lon: -122.3475, lat: 47.6515, source: 'SDOT bridge records / Wikipedia' },
      { name: 'University of Washington Quad and Drumheller Fountain', lon: -122.3080, lat: 47.6540, source: 'UW campus map' },
      { name: 'Gas Works Park', lon: -122.3345, lat: 47.6455, source: 'Seattle Parks' },
    ],
    audits: ['bridge/crevice audit on Fremont Bridge and University Bridge', 'street grades on the U District slope', 'no floating hangars or Sound Garden pipes', 'building-height coverage on the Ave'],
  },
  {
    id: 'westseattle',
    name: 'West Seattle: the bridge, Alki and Lincoln Park',
    phase: 3,
    bounds: { south: 47.49, west: -122.44, north: 47.615, east: -122.33 },
    landmarks: [
      { name: 'West Seattle Bridge (high-level, 42 m clearance)', lon: -122.3612, lat: 47.5715, source: 'SDOT bridge page / Wikipedia' },
      { name: 'Alki Beach and Alki Point Lighthouse', lon: -122.4090, lat: 47.5775, source: 'Seattle Parks / USCG' },
      { name: 'Lincoln Park and Colman Pool', lon: -122.4000, lat: 47.5301, source: 'Seattle Parks' },
      { name: 'Fauntleroy ferry dock', lon: -122.3935, lat: 47.5230, source: 'WSF terminal' },
      { name: 'Junction (California Ave SW)', lon: -122.3870, lat: 47.5610, source: 'Seattle neighborhood map' },
    ],
    audits: ['West Seattle Bridge deck meets SR 99 and Fauntleroy Way flush', 'no crevices at the Spokane Street/SoDo junction', 'street grades on the West Seattle hill', 'beach/waterline and floating-object audit'],
  },
  {
    id: 'south',
    name: 'SoDo, Georgetown, Boeing Field and SeaTac',
    phase: 4,
    bounds: { south: 47.425, west: -122.38, north: 47.615, east: -122.24 },
    landmarks: [
      { name: 'SeaTac terminal, A/B/C/D concourses and control tower', lon: -122.3088, lat: 47.4502, source: 'Port of Seattle / FAA airport diagram' },
      { name: 'SeaTac runways 16L/34R, 16C/34C, 16R/34L', lon: -122.3020, lat: 47.4400, source: 'FAA Airport Diagram KSEA' },
      { name: 'Boeing Field (King County International) and Museum of Flight', lon: -122.3020, lat: 47.5300, source: 'King County / FAA diagram' },
      { name: 'Georgetown Airport Way and Oxbow', lon: -122.3210, lat: 47.5480, source: 'Seattle historic district' },
      { name: 'First Avenue South Bridge (bascule)', lon: -122.3340, lat: 47.5390, source: 'SDOT / Wikipedia' },
      { name: 'T-Mobile Park and Lumen Field', lon: -122.3330, lat: 47.5910, source: 'stadium district' },
    ],
    audits: ['runway/taxiway surface steps and lane clearance', 'I-5/SR 99/509 merge geometry at freeway speed', 'no buildings on runways or in the Duwamish', 'SeaTac terminal/tower heights match the real skyline'],
  },
  {
    id: 'eastside',
    name: 'I-90, Bellevue, SR 520 and Redmond/Microsoft',
    phase: 5,
    bounds: { south: 47.50, west: -122.24, north: 47.705, east: -122.10 },
    landmarks: [
      { name: 'I-90 floating bridge (Lacey V. Murrow / Homer Hadley)', lon: -122.2720, lat: 47.5890, source: 'WSDOT / Wikipedia' },
      { name: 'Mercer Island and East Channel Bridge', lon: -122.2300, lat: 47.5750, source: 'WSDOT' },
      { name: 'Bellevue downtown towers and Bellevue Square', lon: -122.2015, lat: 47.6101, source: 'City of Bellevue / Wikipedia list of tallest buildings' },
      { name: 'SR 520 floating bridge and Evergreen Point', lon: -122.2555, lat: 47.6403, source: 'WSDOT SR 520 program' },
      { name: 'Microsoft West Campus and main campus', lon: -122.1284, lat: 47.6396, source: 'Microsoft campus map' },
      { name: 'Redmond Town Center and downtown', lon: -122.1215, lat: 47.6740, source: 'City of Redmond' },
      { name: 'Kirkland waterfront and Moss Bay', lon: -122.2050, lat: 47.6750, source: 'City of Kirkland' },
    ],
    audits: ['SR 520/I-90 expansion-joint steps at 100 mph', 'I-405/Bellevue lane clearance', 'no floating spans where the OSM way is on water', 'Bellevue/Redmond building-height coverage and tower silhouettes'],
  },
];

/** A district's cells: every cell whose centre lies in its rectangular bounds. */
export function districtCells(d: District): Cell[] {
  const cells: Cell[] = [];
  for (let j = 0; j < METRO_ROWS; j++) {
    for (let i = 0; i < METRO_COLS; i++) {
      const c = cellAt(i, j);
      const x = (c.x0 + c.x1) / 2;
      const z = (c.z0 + c.z1) / 2;
      if (z < d.bounds.north && z > d.bounds.south && x > d.bounds.west && x < d.bounds.east) cells.push(c);
    }
  }
  return cells;
}
