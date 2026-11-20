/**
 * The playable slice of Seattle: Pike Place and the waterfront, downtown,
 * First Hill, Pike/Pine up to 15th Ave and Cal Anderson — plus the northwest
 * out to Seattle Center so the Space Needle anchors the skyline, and south to
 * Smith Tower and Pioneer Square. North it reaches the Lake Union shore:
 * South Lake Union, Lake Union Park, MOHAI, the Westlake/Fairview waterfront
 * and a strip of the lake itself. East it crosses Capitol Hill's east slope to
 * Martin Luther King Jr Way: Volunteer Park, 15th Ave E, Miller Park, Seattle
 * University and the Central District to Garfield and Pratt Park. North it now
 * reaches E Roanoke St: all of Volunteer Park (the Conservatory, the reservoir
 * and the north lawn), Lake View Cemetery, the top of 15th Ave E and Broadway E,
 * Roanoke Park and the Eastlake side of I-5 at the Roanoke interchange. East it
 * now runs down the long slope to Lake Washington: Madison Valley, the south end
 * of the Washington Park Arboretum and the Japanese Garden, Madrona and its
 * 34th Ave shops, Leschi Park and marina, Colman Park and the Lake Washington
 * Blvd shoreline. The east edge sits a little way into the lake so the water
 * meets the core at the same level the highway region already uses.
 */
export const AREA = {
  south: 47.6008,
  west: -122.357,
  north: 47.6385,
  east: -122.278,
};

/**
 * The highway region around the playable city: I-5 from the I-90 interchange north over the
 * Ship Canal Bridge to NE 50th St, and I-90 from I-5 through the Mount Baker Ridge tunnel and
 * across the floating bridge to Mercer Island, with every exit. Outside AREA only the
 * highways, their ramps and the streets the ramps land on are drivable.
 */
export const REGION = {
  south: 47.583,
  west: -122.357,
  north: 47.668,
  east: -122.222,
};

export const CACHE_DIR = new URL('../data/cache/', import.meta.url);
export const OUT_DIR = new URL('../public/map/', import.meta.url);
