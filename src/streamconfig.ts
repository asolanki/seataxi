/**
 * The streamed map's shared numbers: the build cuts the map by them (scripts/build-map.ts,
 * scripts/lib/lattice.ts), the page loads by them (src/map.ts, src/streamtiles.ts,
 * src/districts.ts) and the checks count the first drive by them (scripts/check/budgets.ts).
 * No imports, so Node scripts and the page share this one module.
 */

/** Side (m) of a stream tile: the buildings, decks, colliders, 2 m rasters and props that load together. */
export const STREAM_TILE = 500;

/** Side (m) of a district: the street tables and local route graph that load together (4 x 4 stream tiles). */
export const DISTRICT_SIZE = 2000;

/** The first drive: every district, and every tile ahead of the taxi, within this of the spawn (m) is in before the first frame. */
export const RESIDENT_RADIUS = 800;

/** Behind the taxi the first drive takes only the tiles this near (m): the first frame looks ahead, and the rest streams in just after it. */
export const BEHIND_RADIUS = 250;

/**
 * Whether the stream tile with its corner at (tx, tz) and side `size` is in the first drive of a
 * taxi at (x, z) heading `yaw` (atan2(dx, dz)): within RESIDENT_RADIUS with some of it ahead of the
 * taxi, or within BEHIND_RADIUS.
 */
export function inFirstDrive(tx: number, tz: number, size: number, x: number, z: number, yaw: number): boolean {
  const d = Math.hypot(Math.max(tx - x, 0, x - (tx + size)), Math.max(tz - z, 0, z - (tz + size)));
  if (d > RESIDENT_RADIUS) return false;
  if (d <= BEHIND_RADIUS) return true;
  const fx = Math.sin(yaw);
  const fz = Math.cos(yaw);
  // The corner farthest along the heading.
  return (tx - x) * fx + (tz - z) * fz + size * (Math.max(fx, 0) + Math.max(fz, 0)) > 0;
}

/**
 * Far-field building masses stand in for the stream tiles' own buildings (src/farfield.ts): each
 * mass's vertices carry the tile its footprint's centre stands on, in the pad lane of their packed
 * positions (scripts/lib/meshpack.ts), as 1 + column * STAND_IN_SPAN + row with column and row
 * counted from -STAND_IN_SPAN / 2 tiles; 0 is no tile (the ground, the horizon, anything farther).
 */
export const STAND_IN_SPAN = 128;

/** The stand-in tag of a footprint centred at (x, z): see STAND_IN_SPAN. */
export function standInTag(x: number, z: number): number {
  const c = Math.floor(x / STREAM_TILE) + STAND_IN_SPAN / 2;
  const r = Math.floor(z / STREAM_TILE) + STAND_IN_SPAN / 2;
  return c >= 0 && r >= 0 && c < STAND_IN_SPAN && r < STAND_IN_SPAN ? 1 + c * STAND_IN_SPAN + r : 0;
}
