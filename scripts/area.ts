import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * The playable slice of Seattle: Pike Place and the waterfront, downtown,
 * First Hill, Pike/Pine up to 15th Ave and Cal Anderson — plus the northwest
 * out to Seattle Center so the Space Needle anchors the skyline, and south to
 * Smith Tower and Pioneer Square. North it takes in South Lake Union, Lake
 * Union Park, MOHAI, the Westlake/Fairview waterfront, and now the whole lake
 * and the city beyond it: Fremont and the Fremont Cut, Wallingford, the
 * University District, the University of Washington campus, Montlake and the
 * Montlake Cut, Eastlake, Portage Bay and Union Bay, up to NE 50th St. East it
 * crosses Capitol Hill's east slope to Martin Luther King Jr Way: Volunteer
 * Park, 15th Ave E, Miller Park, Seattle University and the Central District
 * to Garfield and Pratt Park, Lake View Cemetery, Roanoke Park, and down the
 * long slope to Lake Washington: Madison Valley, the south end of the
 * Washington Park Arboretum and the Japanese Garden, Madrona and its 34th Ave
 * shops, Leschi Park and marina, Colman Park and the Lake Washington Blvd
 * shoreline. The east edge sits a little way into the lake so the water meets
 * the core at the same level the highway region already uses. South it runs
 * past Pioneer Square to S Lander St: the Chinatown-International District,
 * Lumen Field and T-Mobile Park, SoDo's warehouses and the Starbucks Center,
 * north Beacon Hill and Mount Baker, and the I-5/I-90 interchange with I-90 out
 * to 23rd Ave S. From there the Mount Baker Ridge tunnel and the floating
 * bridges stay the highway region's (REGION_I90).
 *
 * A metro cell build replaces it with its cell plus halo: MAP_AREA="south,west,north,east"
 * (scripts/metro-build.ts sets it together with MAP_GRID, the same rectangle in game metres).
 */
export const AREA = envArea() ?? {
  south: 47.5785,
  west: -122.357,
  north: 47.668,
  east: -122.278,
};

function envArea() {
  const v = process.env.MAP_AREA?.split(',').map(Number);
  if (!v) return null;
  const [south, west, north, east] = v;
  if (v.length !== 4 || v.some((n) => !Number.isFinite(n)) || south >= north || west >= east) throw new Error(`MAP_AREA must be south,west,north,east (got "${process.env.MAP_AREA}")`);
  return { south, west, north, east };
}

/**
 * The highway region around the playable city: I-90 from its cut west of the Mount Baker Ridge
 * tunnel (REGION_I90, inside AREA) through the bores and across the floating bridges to Mercer
 * Island and on east, with every exit. I-5 north over the Ship Canal Bridge and I-5/I-90 from
 * Pioneer Square through the interchange are inside AREA and belong to the core street pipeline,
 * so this rectangle has no land north or south of AREA to build (its edges are the far field's
 * cached frame; REGION_SOUTH carries the freeways on south). Outside AREA only the highways,
 * their ramps and the streets the ramps land on are drivable.
 */
export const REGION = {
  south: 47.583,
  west: -122.357,
  north: 47.668,
  east: -122.222,
};

/**
 * The Eastside leg of the highway region: SR 520 from Evergreen Point across Yarrow and Hunts
 * Point to its I-405 interchange in Bellevue, and I-405 north to Kirkland's NE 85th St exit,
 * with the downtown streets west of it down to the waterfront. A second rectangle rather than
 * a wider REGION: everything keyed to REGION's edges against AREA (the core's open map-edge
 * sides, the far field's cached frame) keeps the meaning it has, and the leg adds only the
 * ground the corridor needs. Its west edge is REGION's east edge, so the two share a border.
 */
export const REGION_EAST = {
  south: 47.623,
  west: REGION.east,
  north: 47.69,
  east: -122.173,
};

/**
 * The south leg: I-5, SR 99 and the SoDo streets carried on past the city's S Lander St edge for
 * half a kilometre, so a freeway leaving the city runs on to a barricade instead of ending at
 * the map edge. Its north edge is REGION's south edge (they share a border) and it spans AREA's
 * width, so the core's whole south side faces region ground.
 */
export const REGION_SOUTH = {
  south: 47.574,
  west: AREA.west,
  north: REGION.south,
  east: AREA.east,
};

/**
 * The one stretch of freeway inside AREA the region still owns: I-90 from just west of the Mount
 * Baker Ridge tunnel's west portals (its cut with the core, at 23rd Ave S) through the three
 * bores, over Lakeside Ave S and out onto the floating bridges. The core has no drivable bore
 * (its ground is a heightfield, its tunnels are never driven), so motorways inside this box are
 * the region's, built by highways.ts exactly as before AREA grew, and the core leaves them out;
 * everything else in the box (streets, buildings, the lid parks) is the core's.
 */
export const REGION_I90 = {
  south: 47.586,
  west: -122.303,
  north: 47.5925,
  east: AREA.east,
};

/** Every rectangle of the highway region; its ground is their union. */
export const REGION_RECTS = [REGION, REGION_EAST, REGION_SOUTH] as const;

/**
 * Metro cell builds (scripts/metro-build.ts) run this pipeline once per 2 km cell, each in its own
 * process: MAP_CACHE points it at the cell's cache directory (its own buildings.bin; no region or
 * far-field inputs there, so those stages skip) and MAP_OUT at the cell's output directory. The
 * grid's extent and the OSM/DEM sources are switched in lib/mapdata.ts (MAP_GRID, MAP_OSM_PBF,
 * MAP_DEM). Unset, everything is today's map.
 */
const envDir = (name: string, fallback: string) => {
  const dir = process.env[name];
  return dir ? pathToFileURL(`${resolve(dir)}/`) : new URL(fallback, import.meta.url);
};
export const CACHE_DIR = envDir('MAP_CACHE', '../data/cache/');
export const OUT_DIR = envDir('MAP_OUT', '../public/map/');
