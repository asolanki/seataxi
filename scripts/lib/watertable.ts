/**
 * The water a taxi can drive into, for the page's water sensor (src/waterline.ts). Water has no
 * collider: the bay and the lakes are drawn planes over a dropped bed. So the build marks every
 * 2 m cell where a water surface stands over the ground, from the same water the page draws, and
 * each stream tile carries its crop of the marks (build-map.ts packTile). The sensor reads the
 * tile under the taxi; a cell build of the streamed metro writes its tiles the same way.
 */
import { ringMask, type Ring } from './mapdata.ts';

/** A water surface: `level` (m) inside `rings`, or wherever the ground is under it when there are none (the bay). */
export interface WaterBody {
  level: number;
  rings: Ring[];
}

/** Per 2 m cell of the core grid: 0 dry, else 1 + the index in `levels` of the highest surface over the ground. */
export interface WaterTable {
  cells: Uint8Array;
  levels: number[];
}

export function waterTable(terrain: Float32Array, bodies: WaterBody[]): WaterTable {
  if (bodies.length > 255) throw new Error(`water table: ${bodies.length} water bodies, at most 255`);
  const cells = new Uint8Array(terrain.length);
  const levels = bodies.map((b) => b.level);
  for (const [i, body] of bodies.entries()) {
    const inside = body.rings.length ? ringMask(body.rings) : null;
    for (let k = 0; k < terrain.length; k++) {
      if (terrain[k] >= body.level || (inside && !inside[k])) continue;
      if (!cells[k] || levels[cells[k] - 1] < body.level) cells[k] = i + 1;
    }
  }
  return { cells, levels };
}
