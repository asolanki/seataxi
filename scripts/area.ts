/**
 * The playable slice of Seattle: Pike Place and the waterfront, downtown,
 * First Hill, Pike/Pine up to 15th Ave and Cal Anderson — plus the northwest
 * out to Seattle Center so the Space Needle anchors the skyline, and south to
 * Smith Tower and Pioneer Square.
 */
export const AREA = {
  south: 47.6008,
  west: -122.357,
  north: 47.6248,
  east: -122.3105,
};

export const CACHE_DIR = new URL('../data/cache/', import.meta.url);
export const OUT_DIR = new URL('../public/map/', import.meta.url);
