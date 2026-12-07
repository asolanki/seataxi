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

/** The first drive: every tile and district within this of the spawn (m) is in before the loading screen lifts. */
export const RESIDENT_RADIUS = 800;
