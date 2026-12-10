import { existsSync, readFileSync } from 'node:fs';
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
 */
export const CORE_AREA = {
  south: 47.5785,
  west: -122.357,
  north: 47.668,
  east: -122.278,
};

/** A rectangle in game metres: [x0, x1) x [z0, z1). */
export interface Rect { x0: number; z0: number; x1: number; z1: number }

/**
 * One lattice square's build, as scripts/build-map.ts plans it and runs it in its own process
 * (`build-map.ts --cell=<plan.json>`): the same pipeline as the core's, on the square's grid and
 * inputs, writing only what stands in the square.
 */
export interface CellPlan {
  /** The square's id, or `decks-<key>` for a long-structure solve. */
  id: string;
  /** The square: everything this build writes stands in it. */
  owner: Rect;
  /** The terrain grid it reads, on the core's lattices: the square, its halo, and the bridges that reach into it (scripts/lib/lattice.ts cellGrid). */
  grid: Rect;
  /** `grid` in degrees: this build's AREA. */
  area: typeof CORE_AREA;
  /** The stretches of the square's sides with no map beyond (no listed square, core or highway region): roads crossing them end at a barricade. */
  edges: [number, number, number, number][];
  /** Its OSM extract (cut from the metro extract), and the I-5/I-90 way ids flooded once over the whole metro (streets.ts freewayRoads). */
  osm: string;
  freeways: string;
  /** The decks of the long structures it sees, solved once over each structure (streets.ts MetroDecks), or null. */
  decks: string | null;
  /** Its measured buildings (data/cache/areas/buildings/<id>.bin), or null to build from tags and estimates. */
  buildings: string | null;
  /**
   * The highway region's roads where they run into the square from region ground the region still
   * draws (scripts/lib/cellplan.ts regionSeams): the square's same roads take the region's heights
   * there (heights-roads.ts regionPins), so the two surfaces meet at one height on the line.
   */
  region?: RegionSeam[];
  /** The directory it writes its piece of the map to. */
  out: string;
  /**
   * A long-structure solve instead of a square: the build reads the structures' rectangle under the
   * squares' rules, solves the decks of these ways, writes them to `out` (streets.ts metroDecks) and
   * stops after the street layout.
   */
  solve?: { ways: number[] };
}

/** A region road crossing into a lattice square: the crossing on the square's side, and the region's road surface (x, z, height) either side of it. */
export interface RegionSeam { x: number; z: number; pts: [number, number, number][] }

/** The lattice square this process builds (`--cell=<plan.json>`), or null for the core. */
export const BUILD_CELL: CellPlan | null = (() => {
  const arg = process.argv.find((a) => a.startsWith('--cell='));
  return arg ? (JSON.parse(readFileSync(arg.slice('--cell='.length), 'utf8')) as CellPlan) : null;
})();

/** This build's rectangle: the core's, or a lattice square's grid. */
export const AREA = BUILD_CELL?.area ?? CORE_AREA;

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
  west: CORE_AREA.west,
  north: REGION.south,
  east: CORE_AREA.east,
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
  east: CORE_AREA.east,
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
 * its measured buildings) and owns its square less the core's own tiles (the 500 m tiles wholly
 * inside CORE_AREA: scripts/lib/lattice.ts CORE_TILES), which keep the core's build; the core
 * keeps everything no listed square owns. A group borders the core or a group before it.
 */
export const CELL_GROUPS = {
  /** Green Lake, Licton Springs, Maple Leaf, Roosevelt, Phinney Ridge and Woodland Park, and the strip north of the core's N 50th St edge. */
  north: ['d3_0', 'd4_0', 'd3_1', 'd4_1', 'd3_2', 'd4_2'],
  /** Ballard, the Locks, Salmon Bay and the Ballard Bridge, Interbay and Magnolia's east slope; Golden Gardens, Shilshole and Crown Hill to the north. */
  ballard: ['d1_0', 'd2_0', 'd1_1', 'd2_1', 'd1_2', 'd2_2', 'd2_3', 'd3_3'],
  /** The West Seattle Bridge, Harbor Island, the Duwamish and Delridge to the Junction. */
  westSeattle: ['d2_7', 'd3_7', 'd4_7', 'd2_8', 'd2_9'],
  /**
   * Downtown Bellevue (Bellevue Square, Downtown Park, Meydenbauer Bay, the Transit Center, I-405
   * through downtown), SR 520 at Bellevue Way with the whole SR 520/I-405 interchange, and the
   * I-90 way in: I-90 from the highway region's end on Mercer Island over the East Channel Bridge
   * to the Bellevue Way exit, and Bellevue Way SE up to Main St.
   */
  bellevue: ['d9_3', 'd8_4', 'd9_4', 'd8_5', 'd9_5', 'd8_6', 'd9_6', 'd8_7', 'd9_7'],
} satisfies Record<string, CellId[]>;

/** What the map is built from: the core (AREA, with today's inputs) and these lattice squares. */
export const MAP_AREAS: readonly ('core' | CellId)[] = ['core', ...CELL_GROUPS.north, ...CELL_GROUPS.ballard, ...CELL_GROUPS.bellevue];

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
/** Where this build writes: public/map/, or a lattice square's piece directory. */
export const OUT_DIR = BUILD_CELL ? pathToFileURL(`${BUILD_CELL.out}/`) : new URL('../public/map/', import.meta.url);
