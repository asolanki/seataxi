/**
 * Where a drive starts: the neighbourhood picker's tiles and the daily shift's rota, one list.
 * Each start sets the taxi on a street aimed at something a Seattleite knows, with clear road
 * ahead, so the first frame is the shot (public/starts/<id>.webp is that frame, captured by
 * scripts/start-shots.ts). Metres, x east, z south; y is the street's height (the taxi is set
 * down on whatever is under it); yaw is the heading, atan2(dx, dz), so 0 faces south.
 *
 * Import-free: the boot script draws the picker from it before the game's code has arrived.
 */
export interface Start {
  id: string;
  name: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  /**
   * What the first frame is of: a point on it, and its size `r` (m). scripts/check/firstframe.ts
   * fails a start whose first frame has the point off screen, under the HUD, or behind anything
   * nearer than `r` short of it.
   */
  landmark: { name: string; x: number; y: number; z: number; r: number };
}

/**
 * A start's first frame is the one this long (ms) after the game shows it: the taxi set down and
 * the camera on it. Its tile (scripts/start-shots.ts) and the check (scripts/check/firstframe.ts)
 * both take that frame.
 */
export const FIRST_FRAME_MS = 1500;

// The first is the default (and the one the map loads while nobody has picked yet): a long clear
// street. Pike Place is last: held throttle from there runs into the Market's crowd within seconds.
export const STARTS: readonly Start[] = [
  // Broad St up the hill to the Space Needle.
  { id: 'seattle-center', name: 'Seattle Center', x: -1400.3, y: 28.6, z: -451.4, yaw: 2.41,
    landmark: { name: 'Space Needle', x: -1164, y: 195, z: -857, r: 20 } },
  // Alaskan Way north past the Great Wheel.
  { id: 'waterfront', name: 'Waterfront', x: -442.3, y: 4.6, z: 808.8, yaw: -2.603,
    landmark: { name: 'Great Wheel', x: -659.6, y: 35, z: 732.5, r: 6 } },
  // Fremont Ave N onto the Fremont Bridge.
  { id: 'fremont', name: 'Fremont', x: -1200.1, y: 16.8, z: -3875.8, yaw: 3.141,
    landmark: { name: 'Fremont Bridge', x: -1200.2, y: 25, z: -3947.6, r: 4 } },
  // E Pine St at Broadway, west over the rainbow crosswalk toward downtown.
  { id: 'capitol-hill', name: 'Capitol Hill', x: 988.9, y: 95.3, z: -273.5, yaw: -1.567,
    landmark: { name: 'rainbow crosswalk', x: 975, y: 95.3, z: -280, r: 1 } },
  // Yesler Way up from the water to Smith Tower.
  { id: 'pioneer-square', name: 'Pioneer Square', x: -170.3, y: 4.7, z: 1231, yaw: 1.571,
    landmark: { name: 'Smith Tower', x: 135.7, y: 140, z: 1209.9, r: 10 } },
  // Pike St down to the Market sign, short of 1st Ave's crosswalk and the crowd under the clock.
  { id: 'pike-place', name: 'Pike Place', x: -440, y: 36.5, z: 422, yaw: -1.03,
    landmark: { name: 'Public Market sign', x: -517, y: 35, z: 462.8, r: 3 } },
];

const KEY = 'seataxi.start';

/** The start picked last on this device, or the first. */
export function lastStart(): Start {
  let id: string | null = null;
  try { id = localStorage.getItem(KEY); } catch { /* private mode */ }
  return STARTS.find((s) => s.id === id) ?? STARTS[0];
}

export function rememberStart(start: Start) {
  try { localStorage.setItem(KEY, start.id); } catch { /* private mode: the first start again next time */ }
}
