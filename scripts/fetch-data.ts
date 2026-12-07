/**
 * Downloads raw map inputs into data/cache:
 *  - osm.json: streets, buildings, parks, water, trees, signals, railway and
 *              points of interest from OpenStreetMap (Overpass API)
 *  - dem-{i}.tif + dem.json: ~1 m bare-earth elevation from USGS 3DEP, EPSG:4326,
 *              float32 meters (NAVD88), in a 2x2 tile grid (the export endpoint
 *              clamps very large requests, so we tile).
 *  - far-dem.tif + far-dem.json, far-osm.json, far-buildings.json: the low-detail ring
 *              around the highway region out to FAR_AREA (scripts/lib/farfield.ts): ~20 m
 *              3DEP elevation, OSM water and green polygons (bodies, so lake relations carry
 *              their member geometry), and OSM building footprints out to drawing reach.
 *  - region-osm.json, region-dem-{j}{i}.tif + region-dem.json: the highway region (REGION in
 *              scripts/area.ts): every motorway/trunk/primary/secondary/tertiary way (+links),
 *              motorway_junction exit nodes, man_made=bridge outlines and lake water polygons,
 *              with ~4 m 3DEP elevation. region-osm.json is the merged per-tile Overpass results
 *              as { elements } in `out body geom` shape — ways carry `nodes` (node ids) and
 *              `geometry` (a lat/lon per node), relations carry `members[].geometry` for their way
 *              members, nodes carry `lat`/`lon`. (`out tags geom`, which the building fetch uses,
 *              drops the relation member list, so a lake multipolygon would arrive empty.)
 *  - horizon-dem.tif + horizon-dem.json: a ~90 m DEM out to HORIZON_AREA, so the far shores
 *              (Bainbridge, Kitsap, West Seattle, the Eastside hills) are real ground behind the
 *              haze. Its lakes are masked from the DEM itself: 3DEP hydro-flattens them.
 *  - buildings.bin: every drawn building's lidar height and roof shape, NAIP roof colour and
 *              King County Assessor record (scripts/lib/buildingfetch.ts). Runs last: it measures
 *              the footprints of osm.json and far-buildings.json. BUILDINGS_ONLY=w,s,e,n limits it
 *              to footprints centred in that lon/lat box (to check a few blocks).
 *  - osm-street.json, city.json: street furniture, street trees, lights, crossings and stops (scripts/lib/streetdata.ts).
 *  - areas/buildings/<id>.bin (MAP_FETCH=squares): the same measurements for each lattice square of
 *              scripts/area.ts CELL_GROUPS that has none yet, over the square's read area, each in its
 *              own process (`fetch-data.ts --cell=<plan.json>`, scripts/lib/cellplan.ts); pin them with
 *              scripts/data.sh publish.
 * Run: pnpm map:fetch (MAP_FETCH=osm|parks|street|dem|far|region|horizon|buildings|squares fetches just one part)
 */
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { fromArrayBuffer } from 'geotiff';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { AREA, AREAS_CACHE, BUILD_CELL, CACHE_DIR, CELL_GROUPS, REGION, REGION_EAST, REGION_RECTS, REGION_SOUTH } from './area.ts';
import { codeHash, planPiece } from './lib/cellplan.ts';
import { FAR_AREA, FAR_BUILDING_REACH, FAR_DEM_RES, HORIZON_AREA, HORIZON_DEM_RES } from './lib/farfield.ts';
import { fetchBuildings } from './lib/buildingfetch.ts';
import { M_PER_DEG_LAT, M_PER_DEG_LON } from './lib/mapdata.ts';
import { fetchCity, streetOsmQuery } from './lib/streetdata.ts';

/**
 * The core DEM tile grid. The 3DEP export endpoint clamps oversized requests, and its
 * adjustAspectRatio expands a lat/lon box to square degrees (×1.48 at Seattle's latitude), so
 * ~2 km tall tiles keep the stitched grid at the ~1.5 m the city has been built at. Ten tiles
 * also mean an interrupted fetch resumes tile by tile.
 */
const DEM_TILES_X = 2;
const DEM_TILES_Y = 5;
/** Core OSM tiles per side: the grown city's buildings and node skeleton are too big for one request. */
const CORE_OSM_TILES = 3;
const widthM = (AREA.east - AREA.west) * M_PER_DEG_LON;
const heightM = (AREA.north - AREA.south) * M_PER_DEG_LAT;

/** The core OSM download: streets, buildings, parks, water, trees, signals, railway and POIs. */
function osmQuery(bbox: string): string {
  return `[out:json][timeout:300];
(
  way["highway"](${bbox});
  way["railway"~"monorail|light_rail|rail|subway"](${bbox});
  node["railway"~"station|monorail"](${bbox});
  way["building"](${bbox});
  way["building:part"](${bbox});
  relation["building"](${bbox});
  way["leisure"~"^(park|garden|playground|pitch)$"](${bbox});
  relation["leisure"="park"](${bbox});
  way["landuse"~"^(grass|recreation_ground|cemetery|forest|meadow)$"](${bbox});
  way["natural"~"^(coastline|water|wood|scrub)$"](${bbox});
  relation["natural"="water"](${bbox});
  way["man_made"~"^(pier|breakwater)$"](${bbox});
  node["natural"="tree"](${bbox});
  node["highway"~"^(traffic_signals|crossing|street_lamp|stop|give_way)$"](${bbox});
  // Named shops, cafes and other street addresses: destinations and storefront signs. (The
  // unfiltered amenity/shop queries are what make QFC, Victrola and Ada's places at all; before
  // this only the handful of tourism/artwork nodes above had names.)
  node["shop"](${bbox});
  way["shop"](${bbox});
  node["amenity"](${bbox});
  way["amenity"](${bbox});
  node["tourism"~"^(artwork|attraction|viewpoint|museum|gallery|information)$"](${bbox});
  way["tourism"~"^(artwork|attraction|museum)$"](${bbox});
  node["historic"](${bbox});
  way["historic"](${bbox});
  node["man_made"~"^(tower|mast|monitoring_station)$"](${bbox});
);
out body;
>;
out skel qt;`;
}

/**
 * The core OSM download, tiled like the far field's: after the city grew north the whole-area
 * query was carrying two cities' worth of buildings and nodes in one Overpass request, and one
 * network hiccup threw all of it away. Tiles are fetched serially and cached (`osm-<j>-<i>.json`),
 * so a failed run resumes, and merged into osm.json. Ways and relations straddling a tile edge
 * arrive whole (the recursion returns every member node) and are deduplicated by type and id.
 */
async function fetchOsm(): Promise<void> {
  const elements = await fetchTiles('osm', AREA, CORE_OSM_TILES, osmQuery);
  if (!elements) {
    console.log('osm.json: cached');
    return;
  }
  const buildingWays = elements.filter((el) => el.type === 'way' && !!el.tags?.building).length;
  const waterRelations = elements.filter((el) => el.type === 'relation' && el.tags?.natural === 'water').length;
  console.log(
    `osm.json: ${(statSync(new URL('osm.json', CACHE_DIR)).size / 1e6).toFixed(1)} MB, ${elements.length} elements ` +
    `(${buildingWays} building ways, ${waterRelations} water relations)`,
  );
}

/**
 * Park details the core query above never asked for: picnic tables, playground equipment,
 * fitness stations, fire pits and boulders, and natural=tree_row (placeTrees has always read
 * tree rows, but nothing fetched them). A few hundred KB, so it lives in the repo next to the
 * code that reads it (scripts/data/osm-parks.json, merged by loadOsm) rather than in the pinned
 * data snapshot; fold it into osm.json whenever the snapshot is next republished.
 */
function parkDetailQuery(bbox: string): string {
  return `[out:json][timeout:300];
(
  node["leisure"~"^(picnic_table|fitness_station|firepit)$"](${bbox});
  node["playground"](${bbox});
  way["playground"](${bbox});
  way["leisure"~"^(fitness_station|dog_park)$"](${bbox});
  node["natural"~"^(rock|stone)$"](${bbox});
  way["natural"="tree_row"](${bbox});
);
out body;
>;
out skel qt;`;
}

async function fetchParkDetails(): Promise<void> {
  const out = new URL('./data/osm-parks.json', import.meta.url);
  const elements = await fetchTiles('osm-parks', AREA, CORE_OSM_TILES, parkDetailQuery);
  if (!elements) {
    console.log('osm-parks: cached in data/cache; scripts/data/osm-parks.json is the committed copy');
    return;
  }
  await mkdir(new URL('./data/', import.meta.url), { recursive: true });
  await writeFile(out, JSON.stringify({ elements }));
  const count = (pred: (el: OsmElement) => boolean) => elements.filter(pred).length;
  console.log(
    `scripts/data/osm-parks.json: ${(statSync(out).size / 1e3).toFixed(0)} KB, ` +
    `${count((el) => el.tags?.leisure === 'picnic_table')} picnic tables, ` +
    `${count((el) => !!el.tags?.playground)} playground pieces, ` +
    `${count((el) => el.tags?.natural === 'tree_row')} tree rows`,
  );
}

/**
 * Street-level detail (scripts/lib/streetdata.ts): the City's and County's asset inventories
 * (street trees, streetlights, bike racks, benches, crosswalks, curb ramps, pay stations, litter
 * cans, signals, bus stops, sidewalks) into city.json, and the OSM street furniture the core query
 * leaves out into osm-street.json. Both go in the data snapshot.
 */
async function fetchStreet(): Promise<void> {
  const elements = await fetchTiles('osm-street', AREA, CORE_OSM_TILES, streetOsmQuery);
  console.log(elements ? `osm-street.json: ${elements.length} elements` : 'osm-street.json: cached');
  await fetchCity(AREA);
}

/**
 * Whether a cached core DEM file is the tile we are about to ask for. The 3DEP box is grown in
 * latitude by adjustAspectRatio, so a tile only has to cover its box; the pixel count must match
 * exactly, or loadDem's fixed resolution would stitch it in at the wrong place.
 */
async function demTileMatches(file: string, bbox: [number, number, number, number], w: number, h: number): Promise<boolean> {
  if (!existsSync(new URL(file, CACHE_DIR))) return false;
  try {
    const buf = await readFile(new URL(file, CACHE_DIR));
    const img = await (await fromArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer)).getImage();
    const [gw, gs, ge, gn] = img.getBoundingBox();
    const [west, south, east, north] = bbox;
    return img.getWidth() === w && img.getHeight() === h
      && Math.abs(gw - west) < 1e-9 && Math.abs(ge - east) < 1e-9 && gs <= south + 1e-9 && gn >= north - 1e-9;
  } catch {
    return false;
  }
}

async function fetchDem(): Promise<void> {
  const tiles: { file: string; bbox: [number, number, number, number] }[] = [];
  const w = Math.round(widthM / DEM_TILES_X);
  const h = Math.round(heightM / DEM_TILES_Y);
  for (let j = 0; j < DEM_TILES_Y; j++) {
    for (let i = 0; i < DEM_TILES_X; i++) {
      const west = AREA.west + ((AREA.east - AREA.west) * i) / DEM_TILES_X;
      const east = AREA.west + ((AREA.east - AREA.west) * (i + 1)) / DEM_TILES_X;
      const north = AREA.north - ((AREA.north - AREA.south) * j) / DEM_TILES_Y;
      const south = AREA.north - ((AREA.north - AREA.south) * (j + 1)) / DEM_TILES_Y;
      tiles.push({ file: `dem-${j}${i}.tif`, bbox: [west, south, east, north] });
    }
  }
  // Serial, tile by tile: the export endpoint starts answering 504 when several large rasters are
  // in flight at once, and a serial run that fails halfway leaves every finished tile on disk for
  // the next run instead of throwing all of them away. One stubborn tile must not stop the rest.
  let fetched = 0;
  const missing: string[] = [];
  for (const tile of tiles) {
    if (await demTileMatches(tile.file, tile.bbox, w, h)) continue;
    const [west, south, east, north] = tile.bbox;
    try {
      await withRetry(tile.file, async () => {
        const buf = await export3dep([west, south, east, north], w, h);
        const img = await (await fromArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer)).getImage();
        const [gw, gs, ge, gn] = img.getBoundingBox();
        if (img.getWidth() !== w || img.getHeight() !== h || gw > west + 1e-9 || ge < east - 1e-9 || gs > south + 1e-9 || gn < north - 1e-9) {
          throw new Error(`${tile.file}: got ${img.getWidth()}x${img.getHeight()} over ${[gw, gs, ge, gn].map((v) => v.toFixed(6))}, wanted ${w}x${h}`);
        }
        await writeFile(new URL(tile.file, CACHE_DIR), buf);
        console.log(`${tile.file}: ${(buf.length / 1e6).toFixed(1)} MB`);
      });
      fetched++;
    } catch (err) {
      console.log(`${tile.file}: still missing, ${(err as Error).message.slice(0, 80)}`);
      missing.push(tile.file);
    }
  }
  if (!missing.length) await writeFile(new URL('dem.json', CACHE_DIR), JSON.stringify({ tiles }));
  console.log(`dem.json: ${tiles.length} tiles at ${w}x${h} px (${fetched} fetched)${missing.length ? `; ${missing.length} missing, run MAP_FETCH=dem again` : ''}`);
  if (missing.length) throw new Error(`DEM incomplete: ${missing.join(', ')}`);
}

/**
 * The main Overpass server first; public mirrors when it is at capacity. One entry per server:
 * overpass.kumi.systems is a CNAME for overpass.private.coffee, so listing both only doubles the
 * wait when that host hangs. overpass.openstreetmap.fr serves the live planet too (private.coffee's
 * copy was months old when the Eastside leg was fetched), so it comes before the stale mirror.
 */
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.openstreetmap.fr/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
/** One attempt may spend this long on its endpoints in total: one hung mirror must not eat the rest. */
const OVERPASS_ATTEMPT_MS = 400_000;
/**
 * Hosts that failed to answer at all this run. A wedged mirror costs the full abort timeout on
 * every attempt, and a whole run is thousands of attempts, so one that just hangs is skipped
 * until the next run instead of stalling the fetch (Overpass capacity errors are fast, by contrast,
 * and are worth retrying).
 */
const wedged = new Set<string>();
/** The far-field areas and buildings are fetched in this many tiles per side. */
const FAR_OSM_TILES = 3;
const FAR_BUILDING_TILES = 8;
/** A tile that keeps failing is split in four, at most this many times. */
const SPLIT_DEPTH = 2;

async function overpass(query: string): Promise<string> {
  const errors: string[] = [];
  const deadline = Date.now() + OVERPASS_ATTEMPT_MS;
  for (const url of OVERPASS_ENDPOINTS) {
    const host = new URL(url).host;
    if (wedged.has(host)) continue;
    const left = deadline - Date.now();
    if (left < 30_000) {
      errors.push(`${host}: no time left this attempt`);
      continue;
    }
    // A busy server can hold the connection open forever; bound it just above Overpass's own limit
    // so a wedged request becomes a retry instead of a stalled fetch, and never past this attempt's
    // own budget. The signal covers the body read too, not just the response headers.
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'seataxi-map-builder/0.2' },
      body: new URLSearchParams({ data: query }),
      signal: AbortSignal.timeout(Math.min(300_000, left)),
    }).catch((err: Error) => err);
    const fail = (why: string) => {
      errors.push(`${host}: ${why}`);
      // One line per failure: a retry ladder spans minutes, and silence looks like a hang.
      console.log(`overpass ${host}: ${why}`);
    };
    if (res instanceof Error) {
      wedged.add(host);
      fail(res.message);
    } else if (!res.ok) fail(`${res.status} ${(await res.text()).slice(0, 120)}`);
    else {
      // A query that hits its time or memory limit still returns 200, with truncated data and a remark.
      const text = await res.text();
      const remark = /"remark":\s*"([^"]*)"/.exec(text)?.[1];
      if (remark && /error|timed out|out of memory/i.test(remark)) fail(remark.slice(0, 120));
      else return text;
    }
  }
  throw new Error(`Overpass: ${errors.join(' | ')}`);
}

/**
 * Bare-earth elevation for a lon/lat box as a float32 GeoTIFF of w x h pixels (EPSG:4326).
 * adjustAspectRatio expands the bbox to match the pixel aspect (the core and far field accept
 * that: their tiles are then internally consistent). The region turns it off so a tile covers
 * exactly its bbox at a square 4 m pixel.
 */
async function export3dep([west, south, east, north]: [number, number, number, number], w: number, h: number, adjustAspectRatio = true): Promise<Buffer> {
  const params = new URLSearchParams({
    bbox: `${west},${south},${east},${north}`,
    bboxSR: '4326',
    imageSR: '4326',
    size: `${w},${h}`,
    format: 'tiff',
    pixelType: 'F32',
    interpolation: 'RSP_BilinearInterpolation',
    adjustAspectRatio: String(adjustAspectRatio),
    f: 'image',
  });
  const res = await fetch(`https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage?${params}`);
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || !type.includes('tif')) throw new Error(`3DEP ${res.status} ${type}: ${(await res.text()).slice(0, 200)}`);
  return Buffer.from(await res.arrayBuffer());
}

/** 3DEP and Overpass both fail transiently (Overpass also when busy); retry with exponential backoff. */
async function withRetry<T>(what: string, fn: () => Promise<T>, attempts = 6): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= attempts) throw err;
      console.log(`${what} failed (${(err as Error).message.slice(0, 80)}); retrying ${attempt}/${attempts - 1}`);
      await new Promise((r) => setTimeout(r, 5000 * 2 ** (attempt - 1)));
    }
  }
}

/**
 * Water and green polygons around the highway region, for the far field's lake-level masks.
 * `out body geom` (not `tags geom`) because relation members — and so Lake Washington's and Lake
 * Union's multipolygon geometry — are only printed in body mode, which `tags geom` drops.
 */
function farAreasQuery(bbox: string): string {
  return `[out:json][timeout:240];
(
  way["natural"~"^(water|coastline|wood|scrub|wetland)$"](${bbox});
  relation["natural"~"^(water|wood)$"](${bbox});
  way["waterway"="riverbank"](${bbox});
  relation["waterway"="riverbank"](${bbox});
  way["leisure"~"^(park|golf_course|nature_reserve|garden|pitch)$"](${bbox});
  relation["leisure"~"^(park|golf_course|nature_reserve)$"](${bbox});
  way["landuse"~"^(forest|cemetery|grass|meadow|recreation_ground|village_green)$"](${bbox});
  relation["landuse"~"^(forest|cemetery)$"](${bbox});
);
out body geom qt;`;
}

/** Footprints outside the playable map: the core draws its own, so they are subtracted here. */
function farBuildingsQuery(bbox: string): string {
  const playable = `${AREA.south},${AREA.west},${AREA.north},${AREA.east}`;
  return `[out:json][timeout:180];
(way["building"](${bbox}); relation["building"](${bbox});)->.all;
(way["building"](${playable}); relation["building"](${playable});)->.near;
(.all; - .near;);
out tags geom qt;`;
}

/**
 * One tiled Overpass fetch, cached tile by tile (`<name>-<j>-<i>.json`) so an interrupted run
 * resumes where it stopped, then merged into `<name>.json` (which, existing, means done). Tiling
 * matters twice over: a whole-area query runs into Overpass's time/memory limits, and the servers
 * refuse parallel requests, so tiles are fetched one at a time. A tile that keeps failing is split
 * in four. Elements straddle tile borders and appear in several tiles, so they are deduplicated.
 * Some tiles are skipped (buildings beyond drawing reach); returns null when already cached.
 * `tiles` is a count per side or a { x, y } grid; `mergeFile = false` skips the merged file
 * (neither read as "done" nor written), for callers that merge several fetches themselves.
 */
async function fetchTiles(
  name: string,
  bounds: { south: number; west: number; north: number; east: number },
  tiles: number | { x: number; y: number },
  query: (bbox: string) => string,
  keep: (el: OsmElement) => boolean = () => true,
  skipTile?: (s0: number, w0: number, s1: number, w1: number) => boolean,
  mergeFile = true,
): Promise<OsmElement[] | null> {
  const merged = new URL(`${name}.json`, CACHE_DIR);
  if (mergeFile && existsSync(merged)) return null;
  const cached = (file: string) => existsSync(new URL(file, CACHE_DIR));
  const seen = new Set<string>();
  const elements: OsmElement[] = [];
  const fetchTile = async (tile: string, s0: number, w0: number, s1: number, w1: number, depth: number): Promise<void> => {
    const file = `${name}-${tile}.json`;
    // A split tile has no file of its own; its quadrants do.
    if (!cached(file) && cached(`${name}-${tile}.0.json`)) return split(tile, s0, w0, s1, w1, depth);
    let list: OsmElement[];
    if (cached(file)) list = overpassElements(await readFile(new URL(file, CACHE_DIR), 'utf8'));
    else {
      const canSplit = depth < SPLIT_DEPTH;
      try {
        const text = await withRetry(`${name} ${tile}`, () => overpass(query(`${s0},${w0},${s1},${w1}`)), canSplit ? 2 : 6);
        await writeFile(new URL(file, CACHE_DIR), text);
        list = overpassElements(text);
      } catch (err) {
        if (!canSplit) throw err;
        console.log(`${name} ${tile}: splitting`);
        return split(tile, s0, w0, s1, w1, depth);
      }
    }
    for (const el of list) {
      const key = `${el.type}/${el.id}`;
      if (seen.has(key) || !keep(el)) continue;
      seen.add(key);
      elements.push(el);
    }
  };
  const split = async (tile: string, s0: number, w0: number, s1: number, w1: number, depth: number): Promise<void> => {
    const sm = (s0 + s1) / 2, wm = (w0 + w1) / 2;
    const quads = [[s0, w0, sm, wm], [s0, wm, sm, w1], [sm, w0, s1, wm], [sm, wm, s1, w1]];
    for (const [q, [a, b, c, d]] of quads.entries()) await fetchTile(`${tile}.${q}`, a, b, c, d, depth + 1);
  };
  const grid = typeof tiles === 'number' ? { x: tiles, y: tiles } : tiles;
  for (let j = 0; j < grid.y; j++) {
    for (let i = 0; i < grid.x; i++) {
      const s0 = bounds.south + ((bounds.north - bounds.south) * j) / grid.y;
      const s1 = bounds.south + ((bounds.north - bounds.south) * (j + 1)) / grid.y;
      const w0 = bounds.west + ((bounds.east - bounds.west) * i) / grid.x;
      const w1 = bounds.west + ((bounds.east - bounds.west) * (i + 1)) / grid.x;
      if (skipTile?.(s0, w0, s1, w1)) continue;
      await fetchTile(`${j}-${i}`, s0, w0, s1, w1, 0);
    }
  }
  if (mergeFile) await writeFile(merged, JSON.stringify({ elements }));
  return elements;
}

/**
 * The far-field ring around the highway region: coarse DEM, water + green polygons, and building
 * footprints. Overpass work is tiled, serial and resumable; the 3DEP download runs alongside it.
 */
async function fetchFar(): Promise<void> {
  const { west, south, east, north } = FAR_AREA;
  const w = Math.round(((east - west) * M_PER_DEG_LON) / FAR_DEM_RES);
  const h = Math.round(((north - south) * M_PER_DEG_LAT) / FAR_DEM_RES);
  const cached = (file: string) => existsSync(new URL(file, CACHE_DIR));
  const dem = cached('far-dem.json') ? Promise.resolve() : withRetry('far-dem.tif', async () => {
    const buf = await export3dep([west, south, east, north], w, h);
    // The service silently clamps oversized exports; a clamped raster would quietly stretch the
    // far field over the wrong box, so check the pixel count. (adjustAspectRatio may grow the bbox.)
    const img = await (await fromArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer)).getImage();
    if (img.getWidth() !== w || img.getHeight() !== h) throw new Error(`far-dem.tif: got ${img.getWidth()}x${img.getHeight()}, wanted ${w}x${h}`);
    await writeFile(new URL('far-dem.tif', CACHE_DIR), buf);
    await writeFile(new URL('far-dem.json', CACHE_DIR), JSON.stringify({ file: 'far-dem.tif', bbox: [west, south, east, north] }));
    console.log(`far-dem.tif: ${w}x${h} @ ${FAR_DEM_RES} m`);
  });
  const areas = await fetchTiles('far-osm', FAR_AREA, FAR_OSM_TILES, farAreasQuery);
  if (areas) {
    const relations = areas.filter((el) => el.type === 'relation').length;
    console.log(`far-osm.json: ${(statSync(new URL('far-osm.json', CACHE_DIR)).size / 1e6).toFixed(1)} MB, ${areas.length} elements (${relations} relations)`);
  } else console.log('far-osm.json: cached');
  // ~150k footprints: small tiles so no single Overpass request runs into its time or memory
  // limit. Buildings farther than drawing reach past the region are never seen, so those tiles
  // are skipped.
  const dLat = FAR_BUILDING_REACH / M_PER_DEG_LAT, dLon = FAR_BUILDING_REACH / M_PER_DEG_LON;
  const buildings = await fetchTiles(
    'far-buildings',
    FAR_AREA,
    FAR_BUILDING_TILES,
    farBuildingsQuery,
    undefined,
    (s0, w0, s1, w1) => s1 < REGION.south - dLat || s0 > REGION.north + dLat || w1 < REGION.west - dLon || w0 > REGION.east + dLon,
  );
  if (buildings) {
    const footprints = buildings.filter((el) => el.type === 'way').length;
    console.log(`far-buildings.json: ${(statSync(new URL('far-buildings.json', CACHE_DIR)).size / 1e6).toFixed(1)} MB, ${footprints} footprints, ${buildings.length - footprints} relations`);
  } else console.log('far-buildings.json: cached');
  await dem;
}

/**
 * The horizon ring: a ~90 m DEM out to ~30 km past the region. One 3DEP export; no Overpass
 * work, because the ring's lakes are flat in the DEM and its sea is at sea level.
 */
async function fetchHorizon(): Promise<void> {
  if (existsSync(new URL('horizon-dem.json', CACHE_DIR))) {
    console.log('horizon-dem.json: cached');
    return;
  }
  const { west, south, east, north } = HORIZON_AREA;
  const w = Math.round(((east - west) * M_PER_DEG_LON) / HORIZON_DEM_RES);
  const h = Math.round(((north - south) * M_PER_DEG_LAT) / HORIZON_DEM_RES);
  await withRetry('horizon-dem.tif', async () => {
    const buf = await export3dep([west, south, east, north], w, h);
    // The service silently clamps oversized exports; check the pixel count rather than stretch
    // the horizon ring over the wrong box. (adjustAspectRatio may grow the bbox; the pixel
    // count is what must match, and its JSON sidecar carries the returned bbox.)
    const img = await (await fromArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer)).getImage();
    if (img.getWidth() !== w || img.getHeight() !== h) throw new Error(`horizon-dem.tif: got ${img.getWidth()}x${img.getHeight()}, wanted ${w}x${h}`);
    await writeFile(new URL('horizon-dem.tif', CACHE_DIR), buf);
    await writeFile(new URL('horizon-dem.json', CACHE_DIR), JSON.stringify({ file: 'horizon-dem.tif', bbox: [west, south, east, north] }));
    console.log(`horizon-dem.tif: ${w}x${h} @ ${HORIZON_DEM_RES} m, ${(buf.length / 1e6).toFixed(1)} MB`);
  });
}

/** The region's DEM resolution in metres per pixel (the core is ~1 m; the region is seen from the freeway). */
const REGION_DEM_RES = 4;
/** Region DEM tiles per side: the 3DEP export endpoint silently clamps large requests, so we tile. */
const REGION_DEM_TILES = 2;
/** The region's road/water fetch is split into this many tiles per side (rows count from the south). */
const REGION_OSM_TILES = 3;
const regionW = (REGION.east - REGION.west) * M_PER_DEG_LON;
const regionH = (REGION.north - REGION.south) * M_PER_DEG_LAT;

interface GeomPoint {
  lat: number;
  lon: number;
}

/** An Overpass element as `out body geom` returns it (ways: node ids + geometry; nodes: lat/lon). */
interface OsmElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  tags?: Record<string, string>;
  lat?: number;
  lon?: number;
  nodes?: number[];
  geometry?: GeomPoint[];
  members?: { type: string; ref: number; role: string; geometry?: GeomPoint[]; lat?: number; lon?: number }[];
}

/** A closed way is an area; an open waterway=canal is a centreline, not a lake polygon. */
function closedWay(el: OsmElement): boolean {
  if (el.nodes) return el.nodes.length > 1 && el.nodes[0] === el.nodes[el.nodes.length - 1];
  const g = el.geometry;
  if (!g?.length) return false;
  const a = g[0], b = g[g.length - 1];
  return Math.abs(a.lat - b.lat) < 1e-9 && Math.abs(a.lon - b.lon) < 1e-9;
}

/** Region tiles are cached as raw Overpass JSON; read its elements in `out body geom` shape. */
function overpassElements(text: string): OsmElement[] {
  const body: { elements?: OsmElement[] } = JSON.parse(text);
  return body.elements ?? [];
}

/**
 * Lake Union, Portage Bay, the Montlake Cut, Lake Washington and the Ship Canal, plus bridges.
 * `out body geom` (not `tags geom`) because relation members — and so a lake multipolygon's
 * geometry — are only printed in body mode.
 */
function regionQuery(bbox: string): string {
  return `[out:json][timeout:240];
(
  way["highway"~"^(motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link)$"](${bbox});
  node["highway"="motorway_junction"](${bbox});
  way["man_made"="bridge"](${bbox});
  relation["man_made"="bridge"](${bbox});
  way["natural"="water"](${bbox});
  relation["natural"="water"](${bbox});
  way["water"~"^(lake|reservoir|canal)$"](${bbox});
  relation["water"~"^(lake|reservoir|canal)$"](${bbox});
  way["waterway"~"^(canal|riverbank)$"](${bbox});
  relation["waterway"~"^(canal|riverbank)$"](${bbox});
);
out body geom qt;`;
}

/** The Eastside leg is 3.7 km wide and 7.5 km tall: one tile column, two rows. */
const REGION_EAST_OSM_TILES = { x: 1, y: 2 };
/** The south leg is 5.9 km wide and under 1 km tall: two tiles side by side. */
const REGION_SOUTH_OSM_TILES = { x: 2, y: 1 };

/**
 * The highway region's OSM data. Tiled like the far field's (same resumable scheme) because a
 * whole-region query is close to Overpass's time/memory limit. Each rectangle of REGION_RECTS is
 * fetched on its own tile grid (the main one keeps the tile files it always had) and the merged
 * region-osm.json records the rectangles it covers: a cached file for other rectangles is
 * rebuilt from the tile files, fetching only the tiles that are missing.
 */
async function fetchRegionOsm(): Promise<void> {
  const merged = new URL('region-osm.json', CACHE_DIR);
  const bounds = JSON.stringify(REGION_RECTS);
  if (existsSync(merged)) {
    const cached = JSON.parse(await readFile(merged, 'utf8')) as { bounds?: string };
    if (cached.bounds === bounds) {
      console.log('region-osm.json: cached');
      return;
    }
  }
  // waterway=canal lines are centrelines; only closed ones (or explicit areas) are water.
  const keep = (el: OsmElement) =>
    el.type !== 'way' || el.tags?.waterway !== 'canal' || !!el.tags.natural || !!el.tags.water || el.tags.area === 'yes' || closedWay(el);
  const seen = new Set<string>();
  const elements: OsmElement[] = [];
  const grids = [
    { name: 'region-osm', rect: REGION, tiles: { x: REGION_OSM_TILES, y: REGION_OSM_TILES } },
    { name: 'region-east-osm', rect: REGION_EAST, tiles: REGION_EAST_OSM_TILES },
    { name: 'region-south-osm', rect: REGION_SOUTH, tiles: REGION_SOUTH_OSM_TILES },
  ];
  for (const { name, rect, tiles } of grids) {
    for (const el of (await fetchTiles(name, rect, tiles, regionQuery, keep, undefined, false)) ?? []) {
      const key = `${el.type}/${el.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      elements.push(el);
    }
  }
  // Written aside and renamed: a map build reading the cache never sees half a file.
  await writeFile(`${merged.pathname}.tmp`, JSON.stringify({ bounds, elements }));
  await rename(`${merged.pathname}.tmp`, merged);
  const count = (pred: (el: OsmElement) => boolean) => elements.filter(pred).length;
  console.log(
    `region-osm.json: ${(statSync(merged).size / 1e6).toFixed(1)} MB, ${elements.length} elements ` +
    `(${count((el) => !!el.tags?.highway && el.type === 'way')} highway ways, ` +
    `${count((el) => el.tags?.highway === 'motorway_junction')} junctions, ` +
    `${count((el) => el.tags?.man_made === 'bridge')} bridges, ` +
    `${count((el) => el.tags?.natural === 'water' || !!el.tags?.water || el.tags?.waterway === 'riverbank')} water)`,
  );
}

/** The Eastside leg's DEM is cut into this many tiles, north to south. */
const REGION_EAST_DEM_TILES = 2;

/**
 * Bare-earth elevation over every rectangle of the region at REGION_DEM_RES, in tiles the export
 * endpoint won't clamp: the main rectangle's 2x2 grid (`region-dem-<row><col>.tif`), the
 * Eastside leg's column (`region-dem-e<row>.tif`) and the south leg's strip (`region-dem-s0.tif`).
 * The index lists them all; the loader samples each tile where it lives, so tiles need not
 * share a pixel grid.
 */
async function fetchRegionDem(): Promise<void> {
  const index = new URL('region-dem.json', CACHE_DIR);
  const tiles: { file: string; bbox: [number, number, number, number]; w: number; h: number }[] = [];
  const mainW = Math.round(regionW / REGION_DEM_TILES / REGION_DEM_RES);
  const mainH = Math.round(regionH / REGION_DEM_TILES / REGION_DEM_RES);
  for (let j = 0; j < REGION_DEM_TILES; j++) {
    for (let i = 0; i < REGION_DEM_TILES; i++) {
      const west = REGION.west + ((REGION.east - REGION.west) * i) / REGION_DEM_TILES;
      const east = REGION.west + ((REGION.east - REGION.west) * (i + 1)) / REGION_DEM_TILES;
      const north = REGION.north - ((REGION.north - REGION.south) * j) / REGION_DEM_TILES;
      const south = REGION.north - ((REGION.north - REGION.south) * (j + 1)) / REGION_DEM_TILES;
      tiles.push({ file: `region-dem-${j}${i}.tif`, bbox: [west, south, east, north], w: mainW, h: mainH });
    }
  }
  const eastW = Math.round(((REGION_EAST.east - REGION_EAST.west) * M_PER_DEG_LON) / REGION_DEM_RES);
  const eastH = Math.round(((REGION_EAST.north - REGION_EAST.south) * M_PER_DEG_LAT) / REGION_EAST_DEM_TILES / REGION_DEM_RES);
  for (let j = 0; j < REGION_EAST_DEM_TILES; j++) {
    const north = REGION_EAST.north - ((REGION_EAST.north - REGION_EAST.south) * j) / REGION_EAST_DEM_TILES;
    const south = REGION_EAST.north - ((REGION_EAST.north - REGION_EAST.south) * (j + 1)) / REGION_EAST_DEM_TILES;
    tiles.push({ file: `region-dem-e${j}.tif`, bbox: [REGION_EAST.west, south, REGION_EAST.east, north], w: eastW, h: eastH });
  }
  // The south leg is 5.9 x 1 km: one tile, well under the endpoint's clamp.
  tiles.push({
    file: 'region-dem-s0.tif',
    bbox: [REGION_SOUTH.west, REGION_SOUTH.south, REGION_SOUTH.east, REGION_SOUTH.north],
    w: Math.round(((REGION_SOUTH.east - REGION_SOUTH.west) * M_PER_DEG_LON) / REGION_DEM_RES),
    h: Math.round(((REGION_SOUTH.north - REGION_SOUTH.south) * M_PER_DEG_LAT) / REGION_DEM_RES),
  });
  const jobs: Promise<void>[] = [];
  for (const { file, bbox, w, h } of tiles) {
    if (existsSync(new URL(file, CACHE_DIR))) continue;
    const [west, south, east, north] = bbox;
    jobs.push(
      withRetry(file, async () => {
        const buf = await export3dep(bbox, w, h, false);
        // The service silently clamps oversized exports; check the raster covers the tile we asked for.
        const img = await (await fromArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer)).getImage();
        const [gw, gs, ge, gn] = img.getBoundingBox();
        const off = Math.max(Math.abs(gw - west), Math.abs(gs - south), Math.abs(ge - east), Math.abs(gn - north));
        if (img.getWidth() !== w || img.getHeight() !== h || off > 1e-7) {
          throw new Error(`${file}: got ${img.getWidth()}x${img.getHeight()} over ${[gw, gs, ge, gn].map((v) => v.toFixed(6))}, wanted ${w}x${h}`);
        }
        await writeFile(new URL(file, CACHE_DIR), buf);
        const px = ((east - west) * M_PER_DEG_LON) / w;
        console.log(`${file}: ${(buf.length / 1e6).toFixed(1)} MB, ${w}x${h} px @ ${px.toFixed(2)} m`);
      }),
    );
  }
  await Promise.all(jobs);
  const next = JSON.stringify({ res: REGION_DEM_RES, tiles: tiles.map(({ file, bbox }) => ({ file, bbox })) });
  if (existsSync(index) && (await readFile(index, 'utf8')) === next) {
    console.log('region-dem.json: cached');
    return;
  }
  await writeFile(`${index.pathname}.tmp`, next);
  await rename(`${index.pathname}.tmp`, index);
  console.log(`region-dem.json: ${tiles.length} tiles at ${REGION_DEM_RES} m`);
}

await mkdir(CACHE_DIR, { recursive: true });
const which = process.env.MAP_FETCH;
if (BUILD_CELL) {
  // One lattice square's measured buildings (MAP_FETCH=squares runs this per square).
  await fetchBuildings();
  process.exit(0);
}
if (which === 'squares') {
  const code = await codeHash();
  for (const id of Object.values(CELL_GROUPS).flat()) {
    if (existsSync(new URL(`buildings/${id}.bin`, AREAS_CACHE))) continue;
    const { planFile } = await planPiece(id, [], code);
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/fetch-data.ts', `--cell=${fileURLToPath(planFile)}`], { cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: 'inherit' });
    const [status] = (await once(child, 'close')) as [number | null];
    if (status !== 0) throw new Error(`${id}: the building fetch exited ${status}`);
  }
  process.exit(0);
}
// Overpass work (osm, then far, horizon, then region) runs serially; 3DEP downloads run alongside.
const overpassJobs = async () => {
  if (!which || which === 'osm') await withRetry('overpass', fetchOsm);
  if (!which || which === 'parks') await withRetry('overpass parks', fetchParkDetails);
  if (!which || which === 'street') await fetchStreet();
  if (!which || which === 'far') await fetchFar();
  if (which === 'horizon') await fetchHorizon();
  if (!which || which === 'region') await fetchRegionOsm();
};
const demJobs = async () => {
  if (!which || which === 'dem') await withRetry('3dep', fetchDem, 2);
  if (!which || which === 'region') await withRetry('3dep', fetchRegionDem);
};
await Promise.all([overpassJobs(), demJobs()]);
if (!which || which === 'buildings') await fetchBuildings();
