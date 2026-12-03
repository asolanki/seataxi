/**
 * Where people live outside (src/encampments.ts): the sites, and which street segments a camp can
 * line. DOM-free, so the map build picks the camp streets out of each district (scripts/lib/tables.ts).
 */

export interface Site {
  name: string;
  x: number;
  z: number;
  tents: number;
  tarps: number;
  rvs: number;
}

/** Real places where encampments have stood (game meters, projected from lon/lat). */
export const SITES: Site[] = [
  { name: 'Cherry St under I-5', x: 521, z: 945, tents: 14, tarps: 4, rvs: 0 },
  { name: 'City Hall Park', x: 266, z: 1134, tents: 12, tarps: 3, rvs: 0 },
  { name: '3rd Ave & Blanchard', x: -746, z: -200, tents: 8, tarps: 2, rvs: 0 },
  { name: 'Seneca St under I-5', x: 566, z: 478, tents: 10, tarps: 3, rvs: 0 },
  { name: 'Dexter Ave N', x: -603, z: -890, tents: 2, tarps: 1, rvs: 5 },
];
/** Public Health's naloxone vending machine, 3rd & Yesler. */
export const NALOXONE = { x: 191, z: 1190 };

/** Roads a camp can line: no freeways, bridges or alleys. */
const MIN_RANK = 2;
const MAX_RANK = 5;
/**
 * Everything a site's layout reads lies within this of it (m): a sweep block, the street search,
 * the spread of tents and RVs along the curb, and the widest camp street's half width.
 */
export const REACH = 300;
/** Where each site, then the naloxone machine, looks for its street. */
export const ANCHORS = [...SITES.map((s) => ({ x: s.x, z: s.z })), NALOXONE];
/** The anchors' bounds: a segment whose REACH box misses them misses every anchor. */
const AREA = {
  x0: Math.min(...ANCHORS.map((a) => a.x)),
  x1: Math.max(...ANCHORS.map((a) => a.x)),
  z0: Math.min(...ANCHORS.map((a) => a.z)),
  z1: Math.max(...ANCHORS.map((a) => a.z)),
};

/** A road of this rank (bridge or not) is a street a camp can line. */
export const campStreet = (rank: number, bridge: number) => rank >= MIN_RANK && rank <= MAX_RANK && !bridge;

/** The segment (x1, z1)-(x2, z2) of a camp street is one a layout may read: an anchor lies inside its REACH box. */
export function campSegment(x1: number, z1: number, x2: number, z2: number): boolean {
  const minX = Math.min(x1, x2) - REACH, maxX = Math.max(x1, x2) + REACH;
  const minZ = Math.min(z1, z2) - REACH, maxZ = Math.max(z1, z2) + REACH;
  if (maxX < AREA.x0 || minX > AREA.x1 || maxZ < AREA.z0 || minZ > AREA.z1) return false;
  return ANCHORS.some((a) => a.x >= minX && a.x <= maxX && a.z >= minZ && a.z <= maxZ);
}
