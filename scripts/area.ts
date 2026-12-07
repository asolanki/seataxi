import { existsSync, readFileSync } from 'node:fs';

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
 */
export const AREA = {
  south: 47.5785,
  west: -122.357,
  north: 47.668,
  east: -122.278,
};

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
 * A 2 km square of the district lattice (scripts/lib/lattice.ts) by its district id, `d<i>_<j>`:
 * column i east and row j south of the lattice's north-west corner at Discovery Park.
 */
export type CellId = `d${number}_${number}`;

/**
 * The squares the map grows by beyond the core, in the groups they are turned on in. A square is
 * built whole from its own inputs (data/cache/areas/: the metro OSM extract, the 2 m metro DEM and
 * its measured buildings) and owns everything in it, the core's streets and buildings included
 * where the core's AREA reaches into it; the core keeps everything no listed square covers.
 */
export const CELL_GROUPS = {
  /** Ballard, the Locks, Salmon Bay and the Ballard Bridge, Interbay and Phinney Ridge's west slope; Golden Gardens, Shilshole and Crown Hill to the north. */
  ballard: ['d1_0', 'd2_0', 'd1_1', 'd2_1', 'd1_2', 'd2_2', 'd3_2', 'd2_3', 'd3_3'],
  /** Green Lake, Licton Springs, Maple Leaf, Roosevelt and the Wallingford/Latona slope. */
  north: ['d3_0', 'd4_0', 'd3_1', 'd4_1', 'd4_2'],
  /** The West Seattle Bridge, Harbor Island, the Duwamish and Delridge to the Junction. */
  westSeattle: ['d2_7', 'd3_7', 'd4_7', 'd2_8', 'd2_9'],
} satisfies Record<string, CellId[]>;

/** What the map is built from: the core (AREA, with today's inputs) and these lattice squares. */
export const MAP_AREAS: readonly ('core' | CellId)[] = ['core'];

export const CACHE_DIR = new URL('../data/cache/', import.meta.url);
/**
 * Refuse to build from inputs other than the pinned snapshot: `scripts/data.sh pull` writes the tag
 * it unpacked into data/cache/VERSION, and a map built from any other cache is not the map CI builds.
 */
export function assertPinnedData(): void {
  const pinned = readFileSync(new URL('../data/VERSION', import.meta.url), 'utf8').trim();
  const pulledFile = new URL('VERSION', CACHE_DIR);
  const pulled = existsSync(pulledFile) ? readFileSync(pulledFile, 'utf8').trim() : null;
  if (pulled !== pinned) {
    throw new Error(`data/cache holds ${pulled ? `snapshot ${pulled}` : 'no pulled snapshot'}, data/VERSION pins ${pinned}: run scripts/data.sh pull`);
  }
}
/** The lattice squares' inputs, pinned with the rest of the data snapshot (scripts/data.sh). */
export const AREAS_CACHE = new URL('areas/', CACHE_DIR);
export const OUT_DIR = new URL('../public/map/', import.meta.url);
