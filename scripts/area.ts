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
 * the core at the same level the highway region already uses.
 */
export const AREA = {
  south: 47.6008,
  west: -122.357,
  north: 47.668,
  east: -122.278,
};

/**
 * The highway region around the playable city: I-90 from I-5 through the Mount Baker Ridge tunnel
 * across the floating bridge to Mercer Island, and whatever freeway corridors lie outside AREA
 * (I-5 south of the city edge, I-90 east), with every exit. I-5 north over the Ship Canal Bridge
 * to NE 50th is inside AREA now and belongs to the core street pipeline, so the region has no
 * land north of AREA to build; its north edge is the far field's inner rectangle, level with the
 * city's own north edge. Outside AREA only the highways, their ramps and the streets the ramps
 * land on are drivable.
 */
export const REGION = {
  south: 47.583,
  west: -122.357,
  north: 47.668,
  east: -122.222,
};

export const CACHE_DIR = new URL('../data/cache/', import.meta.url);
export const OUT_DIR = new URL('../public/map/', import.meta.url);
