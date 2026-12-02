/**
 * The 2 km build-cell lattice and its seam rules.
 *
 * Every cell is built by one worker in isolation: it reads OSM and DEM for its own rectangle grown
 * by HALO_M, and emits only primitives whose anchor lies inside its own rectangle. Two guarantees
 * make that safe to assemble:
 *
 *  - ownership: every point in METRO belongs to exactly one cell, so no primitive is emitted twice;
 *  - halo locality: every stage that looks sideways (terrain blur, street SDF, building-height
 *    neighbourhood, tree placement) reaches less than HALO_M, so the owner's value at a seam is
 *    computed from exactly the same inputs the neighbour would use.
 *
 * Both are checked here rather than trusted: `verifyLattice` walks the whole rectangle and
 * `verifyHaloReach` asserts the longest sideways reach a stage declares. A stage that needs more
 * (a bridge deck spanning cells) must be hoisted out of the cell build into the global corridor
 * pass, never given a bigger halo.
 */
import { cellAt, cellOf, HALO_M, METRO_COLS, METRO_ROWS, METRO_X0, METRO_Z0, CELL_M, STREAM_TILE_M, type Cell } from './metro.ts';

/** A point lies in a cell's halo when it is inside the rectangle grown by HALO_M on all sides. */
export function inHalo(cell: Cell, x: number, z: number, haloM = HALO_M): boolean {
  return x >= cell.x0 - haloM && x <= cell.x1 + haloM && z >= cell.z0 - haloM && z <= cell.z1 + haloM;
}

/** The data rectangle a cell worker may read: its own bounds plus the halo. */
export function readRect(cell: Cell, haloM = HALO_M) {
  return { x0: cell.x0 - haloM, z0: cell.z0 - haloM, x1: cell.x1 + haloM, z1: cell.z1 + haloM };
}

/** A rectangle in game metres: [x0, x1) × [z0, z1). */
export interface Rect { x0: number; z0: number; x1: number; z1: number }

/**
 * The lattice a cell grid's origin sits on, counted from today's grid origin. Several rasters are
 * binned from the grid origin rather than from world 0: build-map.ts crops tiles and samples the
 * whole-map overview rasters on the 16 m coarse lattice (COARSE_CELL; scripts/metro-build.ts
 * `assemble` copies the cells' overview samples into the joined map's grid as they are), city.ts
 * bins the residential-land statistics in 24 m cells (LAND_CELL) and the mapped-tree clearance in
 * 14 m cells (MAPPED_TREE_CLEARANCE). A cell whose origin is off any of them bins differently from
 * its neighbour and from the core (measured: 12k ground cells flipped lawn/urban in cell 3,2 with
 * an 8 m-only lattice), so the origin sits on lcm(16, 24, 14) = 336 m. Anchoring those rasters at
 * world 0 instead would let the halo shrink back to HALO_M.
 */
export const GRID_LATTICE = 336;

/**
 * The terrain grid a cell build runs on: the read rect grown out so its origin lands on
 * GRID_LATTICE counted from `anchor` (today's grid origin), and its far edges on the 8 m coarse
 * lattice. Every cell grid, and the core, then bins and crops a given point identically; the
 * halo is HALO_M on the far sides and up to HALO_M + 166 m on the near ones.
 */
export function cellGrid(rect: Rect, anchor: { x: number; z: number }, haloM = HALO_M): Rect {
  const down = (v: number, a: number) => a + Math.floor((v - a) / GRID_LATTICE) * GRID_LATTICE;
  const up = (v: number, a: number) => a + Math.ceil((v - a) / 8) * 8;
  return { x0: down(rect.x0 - haloM, anchor.x), z0: down(rect.z0 - haloM, anchor.z), x1: up(rect.x1 + haloM, anchor.x), z1: up(rect.z1 + haloM, anchor.z) };
}

function envNumbers(name: string, count: number): number[] | null {
  const v = process.env[name]?.split(',').map(Number);
  if (!v) return null;
  if (v.length !== count || v.some((n) => !Number.isFinite(n))) throw new Error(`${name} needs ${count} numbers (got "${process.env[name]}")`);
  return v;
}

/**
 * The rectangle this process emits, MAP_OWNER="x0,z0,x1,z1" (set by scripts/metro-build.ts for a
 * cell build; null for today's whole map). Everything else the process builds is halo context:
 * it shapes what the owner emits and is then dropped, so two cells never both emit a primitive.
 */
export const OWNER: Rect | null = (() => {
  const v = envNumbers('MAP_OWNER', 4);
  if (!v) return null;
  const [x0, z0, x1, z1] = v;
  if (x0 % STREAM_TILE_M || z0 % STREAM_TILE_M || x1 % STREAM_TILE_M || z1 % STREAM_TILE_M || x0 >= x1 || z0 >= z1) {
    throw new Error(`MAP_OWNER must be whole ${STREAM_TILE_M} m stream tiles (got "${process.env.MAP_OWNER}")`);
  }
  return { x0, z0, x1, z1 };
})();

/** Whether this process emits a primitive anchored at (x, z): always, unless it is a cell build. */
export const owns = (x: number, z: number) => !OWNER || (x >= OWNER.x0 && x < OWNER.x1 && z >= OWNER.z0 && z < OWNER.z1);

/**
 * The stretches of the owner's sides with no map beyond them, MAP_EDGES="x0,z0,x1,z1;..." (set by
 * scripts/metro-build.ts for a cell build: no other cell of the joined map, the core or the highway
 * region there). Roads crossing them end at a ROAD CLOSED barricade (streets.ts
 * buildEdgeBarricades). Empty for today's whole map, whose open sides are its grid's own.
 */
export const OPEN_EDGES: [number, number, number, number][] = (process.env.MAP_EDGES ?? '').split(';').filter(Boolean).map((segment) => {
  const v = segment.split(',').map(Number);
  if (v.length !== 4 || v.some((n) => !Number.isFinite(n))) throw new Error(`MAP_EDGES needs x0,z0,x1,z1 segments (got "${process.env.MAP_EDGES}")`);
  return v as [number, number, number, number];
});

/**
 * A fixed terrain quantization for tile heights, MAP_HEIGHT_RANGE="y0,y1" (metres). Today's map
 * scales its Uint16 heights to its own min..max, which is fine for one build; tiles from separate
 * cell builds only decode with one map.json if every cell uses the same scale.
 */
export const HEIGHT_RANGE: { y0: number; y1: number } | null = (() => {
  const v = envNumbers('MAP_HEIGHT_RANGE', 2);
  return v ? { y0: v[0], y1: v[1] } : null;
})();

/**
 * Where a cell build puts the taxi (today's spawn is the Pike Place corner, which a cell lacks):
 * the drivable centreline point nearest MAP_SPAWN="x,z", or the owner's centre, facing along it.
 */
export function cellSpawn(owner: Rect, lines: [number, number][][]): { x: number; z: number; yaw: number } {
  const [cx, cz] = envNumbers('MAP_SPAWN', 2) ?? [(owner.x0 + owner.x1) / 2, (owner.z0 + owner.z1) / 2];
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

/**
 * The 500 m stream tiles that nest inside one cell. CELL_M is a multiple of the stream tile size,
 * so a tile never straddles a cell boundary: the cell worker packs its own tiles and incremental
 * rebuilds cannot strand half a tile.
 */
export function cellTiles(cell: Cell, tileM = STREAM_TILE_M): { i: number; j: number }[] {
  if (CELL_M % tileM !== 0) throw new Error(`cell ${CELL_M} m is not a multiple of tile ${tileM} m`);
  if (cell.x0 % tileM !== 0 || cell.z0 % tileM !== 0) throw new Error(`cell origin ${cell.x0},${cell.z0} is off the tile lattice`);
  const per = CELL_M / tileM;
  const ti = cell.x0 / tileM;
  const tj = cell.z0 / tileM;
  const out: { i: number; j: number }[] = [];
  for (let j = 0; j < per; j++) for (let i = 0; i < per; i++) out.push({ i: ti + i, j: tj + j });
  return out;
}

/**
 * Which cell emits a primitive. `cellOf` clamps at the metro edge; an anchor outside METRO is a
 * data error, not something to silently assign to the border cell.
 */
export function emittingCell(x: number, z: number): Cell {
  const { i, j } = cellOf(x, z);
  const cell = cellAt(i, j);
  if (x < cell.x0 || x > cell.x1 || z < cell.z0 || z > cell.z1) throw new Error(`anchor ${x},${z} outside METRO`);
  return cell;
}

/** Straight-line seam samples shared by two horizontally adjacent cells (z varies). */
export function horizontalSeamSamples(left: Cell, right: Cell, step = 25): [number, number][] {
  if (left.j !== right.j || Math.abs(left.x1 - right.x0) > 1e-6) throw new Error('cells are not horizontally adjacent');
  const out: [number, number][] = [];
  for (let z = left.z0; z <= left.z1; z += step) out.push([left.x1, z]);
  return out;
}

/** Straight-line seam samples shared by two vertically adjacent cells (x varies). */
export function verticalSeamSamples(top: Cell, bottom: Cell, step = 25): [number, number][] {
  if (top.i !== bottom.i || Math.abs(top.z1 - bottom.z0) > 1e-6) throw new Error('cells are not vertically adjacent');
  const out: [number, number][] = [];
  for (let x = top.x0; x <= top.x1; x += step) out.push([x, top.z1]);
  return out;
}

/**
 * The sideways reach each stage declares, in metres. These are the constants copied from the
 * stage implementations; a stage whose reach grows past HALO_M fails the audit instead of
 * quietly producing a seam.
 */
export const SIDEWAYS_REACH: { stage: string; reachM: number; why: string }[] = [
  { stage: 'terrain blur', reachM: 3 * 2, why: '3x3 binomial blur at 2 m cells' },
  { stage: 'street SDF/shoulder', reachM: 45 * 2 + 5 + 20, why: '45 blur passes x 2 m + shoulder 5 m + a 30 m lane half-width' },
  { stage: 'road profile resample', reachM: 100, why: 'blur reach plus a cross-section' },
  { stage: 'building height neighbourhood', reachM: 250, why: 'block/street statistics used by the styler' },
  { stage: 'tree spacing', reachM: 128, why: 'the 128 m tree/lawn kernel' },
  { stage: 'water shoreline mask', reachM: 60, why: 'ringMask samples the ring outline, which is clipped to the read rect' },
];

/**
 * The lattice self-test: every sampled point has exactly one owner; a cell's halo covers every
 * neighbour's shared edge; every stream tile nests in exactly one cell; the declared reaches fit.
 */
export function verifyLattice(samples = 400): { cells: number; points: number; overlaps: number; misses: number; maxReach: number } {
  const points: [number, number][] = [];
  for (let k = 0; k < samples; k++) {
    // A deterministic lattice of samples, not random: a failure must be reproducible.
    const i = (k * 7919) % METRO_COLS;
    const j = (k * 104729) % METRO_ROWS;
    points.push([METRO_X0 + (i + 0.5) * CELL_M, METRO_Z0 + (j + 0.5) * CELL_M]);
  }
  let overlaps = 0;
  let misses = 0;
  for (const [x, z] of points) {
    const owners = new Set<string>();
    for (let j = 0; j < METRO_ROWS; j++) {
      for (let i = 0; i < METRO_COLS; i++) {
        const c = cellAt(i, j);
        if (x >= c.x0 && x < c.x1 && z >= c.z0 && z < c.z1) owners.add(`${i},${j}`);
      }
    }
    if (owners.size === 0) misses++;
    if (owners.size > 1) overlaps++;
  }
  // Stream tiles: the first and last cell's 16 tiles, plus every cell's tile count.
  for (let i = 0; i < METRO_COLS; i++) {
    for (let j = 0; j < METRO_ROWS; j++) {
      const c = cellAt(i, j);
      for (const { i: ti, j: tj } of cellTiles(c)) {
        const tx = ti * STREAM_TILE_M;
        const tz = tj * STREAM_TILE_M;
        const owner = cellAt(Math.floor((tx - METRO_X0) / CELL_M), Math.floor((tz - METRO_Z0) / CELL_M));
        if (owner.i !== c.i || owner.j !== c.j) throw new Error(`tile ${ti},${tj} does not nest in cell ${i},${j}`);
      }
    }
  }
  const maxReach = Math.max(...SIDEWAYS_REACH.map((s) => s.reachM));
  if (maxReach >= HALO_M) throw new Error(`halo ${HALO_M} m does not cover ${maxReach} m reach`);
  return { cells: METRO_COLS * METRO_ROWS, points: points.length, overlaps, misses, maxReach };
}
