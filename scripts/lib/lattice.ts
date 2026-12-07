/**
 * The district lattice: fixed 2 km squares (DISTRICT_SIZE) laid from the north-west corner of the
 * metro rectangle, Discovery Park to Redmond and SeaTac. Today's map uses the squares it covers;
 * a map that grows keeps every square's address, so a district's id is a pure function of game
 * metres and stays stable across data vintages and rebuilds.
 */
import { DISTRICT_SIZE, STREAM_TILE } from '../../src/streamconfig.ts';
import { BUILD_CELL, CORE_AREA, MAP_AREAS, type CellId, type Rect } from '../area.ts';
import { project } from './mapdata.ts';

/** The metro rectangle the lattice covers: SeaTac's south runway to Golden Gardens, Discovery Park to Microsoft. */
export const METRO = {
  south: 47.425,
  west: -122.44,
  north: 47.705,
  east: -122.1,
};

/**
 * Game-metre origin and size of the lattice. It is snapped to the stream-tile grid (whose origin
 * is world 0), so a district holds exactly 4 x 4 whole stream tiles.
 */
const [westX, northZ] = project(METRO.west, METRO.north);
const [eastX, southZ] = project(METRO.east, METRO.south);
export const METRO_X0 = Math.floor(westX / STREAM_TILE) * STREAM_TILE;
export const METRO_Z0 = Math.floor(northZ / STREAM_TILE) * STREAM_TILE;
export const METRO_COLS = Math.ceil((eastX - METRO_X0) / DISTRICT_SIZE);
export const METRO_ROWS = Math.ceil((southZ - METRO_Z0) / DISTRICT_SIZE);
if (DISTRICT_SIZE % STREAM_TILE) throw new Error('lattice: the district size must be a multiple of the stream tile');

/** The lattice square holding (x, z); past the lattice's edge, the edge's square. */
export const cellOf = (x: number, z: number): { i: number; j: number } => ({
  i: Math.max(0, Math.min(METRO_COLS - 1, Math.floor((x - METRO_X0) / DISTRICT_SIZE))),
  j: Math.max(0, Math.min(METRO_ROWS - 1, Math.floor((z - METRO_Z0) / DISTRICT_SIZE))),
});

/** A lattice square's id: its district id (`d<i>_<j>`, the same squares' street tables). */
export const cellId = (i: number, j: number): CellId => `d${i}_${j}`;

/** The square an id names, in game metres. */
export function cellRect(id: CellId): Rect & { i: number; j: number } {
  const m = /^d(\d+)_(\d+)$/.exec(id);
  if (!m) throw new Error(`lattice: "${id}" is not a square id (d<i>_<j>)`);
  const i = Number(m[1]);
  const j = Number(m[2]);
  if (i >= METRO_COLS || j >= METRO_ROWS) throw new Error(`lattice: ${id} lies outside the ${METRO_COLS}x${METRO_ROWS} lattice`);
  const x0 = METRO_X0 + i * DISTRICT_SIZE;
  const z0 = METRO_Z0 + j * DISTRICT_SIZE;
  return { i, j, x0, z0, x1: x0 + DISTRICT_SIZE, z1: z0 + DISTRICT_SIZE };
}

/**
 * Context a square's build reads beyond its own sides. Streets, the building styler's
 * neighbourhood statistics and the water and terrain masks all look sideways: 300 m covers two
 * blocks of street continuity and the tree/lawn fields' 128 m kernel with margin.
 */
export const HALO_M = 300;

/**
 * The lattice a square's grid origin sits on, counted from the core's grid origin. Several rasters
 * are binned from the grid origin rather than from world 0: the tile crops and the overview rasters
 * on the 16 m coarse lattice, city.ts's residential-land statistics in 24 m cells and the
 * mapped-tree clearance in 14 m cells. A grid whose origin is off any of them bins differently
 * from its neighbour and from the core (12k ground cells flipped lawn/urban in d3_2 with an
 * 8 m-only lattice), so the origin sits on lcm(16, 24, 14) = 336 m.
 */
export const GRID_LATTICE = 336;

/**
 * The terrain grid a square's build runs on: `rect` grown by `halo`, its origin moved out onto
 * GRID_LATTICE counted from `anchor` (the core's grid origin) and its far edges onto the 8 m
 * coarse lattice, so every square and the core bin and crop a given point identically.
 */
export function cellGrid(rect: Rect, anchor: { x: number; z: number }, halo = HALO_M): Rect {
  const down = (v: number, a: number) => a + Math.floor((v - a) / GRID_LATTICE) * GRID_LATTICE;
  const up = (v: number, a: number) => a + Math.ceil((v - a) / 8) * 8;
  return { x0: down(rect.x0 - halo, anchor.x), z0: down(rect.z0 - halo, anchor.z), x1: up(rect.x1 + halo, anchor.x), z1: up(rect.z1 + halo, anchor.z) };
}

/** The square this process builds (scripts/area.ts BUILD_CELL), or null: the core. */
export const OWNER: Rect | null = BUILD_CELL?.owner ?? null;

/**
 * The core's stream tiles: every 500 m tile wholly inside CORE_AREA, as [i0, i1) x [j0, j1) tile
 * indices. A joined map keeps the core's build of these whatever squares are listed, so the core is
 * never rebuilt from a square's inputs; a listed square owns the rest of its square, the tiles
 * CORE_AREA's edge cuts included.
 */
const [coreWest, coreNorth] = project(CORE_AREA.west, CORE_AREA.north);
const [coreEast, coreSouth] = project(CORE_AREA.east, CORE_AREA.south);
export const CORE_TILES = {
  i0: Math.ceil(coreWest / STREAM_TILE),
  j0: Math.ceil(coreNorth / STREAM_TILE),
  i1: Math.floor(coreEast / STREAM_TILE),
  j1: Math.floor(coreSouth / STREAM_TILE),
};

/** Whether (x, z) lies in one of the core's own tiles (CORE_TILES). */
export const inCoreTile = (x: number, z: number) => {
  const i = Math.floor(x / STREAM_TILE);
  const j = Math.floor(z / STREAM_TILE);
  return i >= CORE_TILES.i0 && i < CORE_TILES.i1 && j >= CORE_TILES.j0 && j < CORE_TILES.j1;
};

/** The listed squares (scripts/area.ts MAP_AREAS) in game metres. */
const LISTED = MAP_AREAS.filter((a): a is CellId => a !== 'core').map((id) => ({ id, rect: cellRect(id) }));

/** The listed square that owns (x, z), or null where the core does: its square, less the core's own tiles. */
export const squareAt = (x: number, z: number): CellId | null =>
  inCoreTile(x, z) ? null : (LISTED.find(({ rect: r }) => x >= r.x0 && x < r.x1 && z >= r.z0 && z < r.z1)?.id ?? null);

/**
 * Whether this build writes what stands at (x, z): a lattice square's build, its square less the
 * core's own tiles; the core's, everywhere no listed square owns (everywhere on a core-only map).
 */
export const owns = (x: number, z: number) =>
  OWNER ? x >= OWNER.x0 && x < OWNER.x1 && z >= OWNER.z0 && z < OWNER.z1 && !inCoreTile(x, z) : squareAt(x, z) === null;

/** The stretches of this square's sides with no map beyond (CellPlan.edges); none for the core, whose open sides are its grid's own. */
export const OPEN_EDGES: readonly [number, number, number, number][] = BUILD_CELL?.edges ?? [];

/**
 * The height quantization (m) of a lattice square's tiles, which carry it in their header, and of a
 * joined map's coarse overview: Uint16 heights on this range (7.6 mm steps). The core's tiles keep
 * their own range, so a joined map does not change them. Golden Gardens' beach to the Eastside
 * ridges is -5..150 m; the margin covers the seabed and Cougar Mountain.
 */
export const JOINED_HEIGHT_RANGE = { y0: -50, y1: 450 };

/**
 * The share of each tree bucket (fixed, yard, canopy, general) a square keeps: the core's own, as
 * `TREE_KEEP_LOG=1 pnpm map:build` printed them on 2026-11-30 (30409/21357/13702/18892 candidates
 * against the 25k/20.5k/52k whole-map budgets). A square cannot derive them from its own count.
 */
export const CELL_TREE_KEEP = [0.822125, 0.959873, 0.471099, 0.004711] as const;

/**
 * Where a square's build puts the taxi (it has no Pike Place corner): the drivable centreline point
 * nearest the square's centre, facing along the street. A joined map spawns at the core's.
 */
export function cellSpawn(owner: Rect, lines: [number, number][][]): { x: number; z: number; yaw: number } {
  const cx = (owner.x0 + owner.x1) / 2;
  const cz = (owner.z0 + owner.z1) / 2;
  let best = { x: cx, z: cz, yaw: 0 };
  let distance = Infinity;
  for (const pts of lines) {
    for (let i = 1; i < pts.length; i++) {
      const d = Math.hypot(pts[i][0] - cx, pts[i][1] - cz);
      if (d < distance) {
        distance = d;
        best = { x: pts[i][0], z: pts[i][1], yaw: Math.atan2(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) };
      }
    }
  }
  return best;
}
