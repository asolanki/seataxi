/**
 * The district lattice: fixed 2 km squares (DISTRICT_SIZE) laid from the north-west corner of the
 * metro rectangle, Discovery Park to Redmond and SeaTac. Today's map uses the squares it covers;
 * a map that grows keeps every square's address, so a district's id is a pure function of game
 * metres and stays stable across data vintages and rebuilds.
 */
import { DISTRICT_SIZE, STREAM_TILE } from '../../src/streamconfig.ts';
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
