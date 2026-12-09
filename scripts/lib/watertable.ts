/**
 * The water a taxi can drive into, for the page's water sensor (src/waterline.ts). Water has no
 * collider: the bay and the lakes are drawn planes over a dropped bed. So the build marks every
 * 2 m cell where a water surface stands over the ground, from the same water the page draws, and
 * each stream tile carries its crop of the marks (build-map.ts packTile), a lattice square's as the
 * core's. The sensor reads the tile under the taxi.
 */
import { COLS, ROWS, ringMask, type Ring } from './mapdata.ts';

/**
 * A water surface at `level` (m): inside `rings`, or over the listed core-grid `cells` (an upland
 * lake's, which has its own level), or with neither wherever the ground is under it (the bay). An
 * empty `rings` is no water: a lattice square with no lake in its grid used to mark the lake's
 * surface over all its ground under 6.1 m, sea and low shore streets included, and the water
 * sensor towed the taxi off those streets.
 */
export interface WaterBody {
  level: number;
  rings?: Ring[];
  cells?: readonly number[];
}

/** Per 2 m cell of the core grid: 0 dry, else 1 + the index in `levels` of the highest surface over the ground. */
export interface WaterTable {
  cells: Uint8Array;
  levels: number[];
}

export function waterTable(terrain: Float32Array, bodies: WaterBody[]): WaterTable {
  if (bodies.length > 255) throw new Error(`water table: ${bodies.length} water bodies, at most 255`);
  const wet = new Uint8Array(terrain.length);
  const levels = bodies.map((b) => b.level);
  for (const [i, body] of bodies.entries()) {
    const mark = (k: number) => {
      if (terrain[k] < body.level && (!wet[k] || levels[wet[k] - 1] < body.level)) wet[k] = i + 1;
    };
    if (body.cells) {
      for (const k of body.cells) mark(k);
      continue;
    }
    if (body.rings && !body.rings.length) continue;
    const inside = body.rings ? ringMask(body.rings) : null;
    for (let k = 0; k < terrain.length; k++) if (!inside || inside[k]) mark(k);
  }
  // The page draws the ground between cells bilinearly and the lake plane to its ring, while the
  // sensor reads the nearest cell: so a taxi can sit in drawn water up to a cell from the nearest
  // wet one. Each cell next to water carries the highest surface around it too; the sensor's depth
  // rule (src/waterline.ts) still asks for half a metre of water over the ground under the taxi, so
  // a dry bank marked this way never splashes.
  const cells = wet.slice();
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const k = r * COLS + c;
      for (let dr = -1; dr <= 1; dr++) {
        const rr = r + dr;
        if (rr < 0 || rr >= ROWS) continue;
        for (let dc = -1; dc <= 1; dc++) {
          const cc = c + dc;
          if (cc < 0 || cc >= COLS) continue;
          const n = wet[rr * COLS + cc];
          if (n && (!cells[k] || levels[cells[k] - 1] < levels[n - 1])) cells[k] = n;
        }
      }
    }
  }
  return { cells, levels };
}
