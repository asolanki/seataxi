/**
 * Downloads raw map inputs into data/cache:
 *  - osm.json: streets, buildings, parks, water, trees, signals, railway and
 *              points of interest from OpenStreetMap (Overpass API)
 *  - dem-{i}.tif + dem.json: ~1 m bare-earth elevation from USGS 3DEP, EPSG:4326,
 *              float32 meters (NAVD88), in a 2x2 tile grid (the export endpoint
 *              clamps very large requests, so we tile).
 *  - far-dem.tif + far-dem.json, far-osm.json, far-buildings.json: the low-detail ring
 *              around the playable map out to FAR_AREA (scripts/lib/farfield.ts): ~20 m
 *              3DEP elevation, OSM water and green polygons, and OSM building footprints.
 * Run: pnpm map:fetch (MAP_FETCH=osm|dem|far fetches just one part)
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { AREA, CACHE_DIR } from './area.ts';
import { FAR_AREA, FAR_BUILDING_REACH, FAR_DEM_RES } from './lib/farfield.ts';
import { M_PER_DEG_LAT, M_PER_DEG_LON } from './lib/mapdata.ts';

const TILES = 2;
const widthM = (AREA.east - AREA.west) * M_PER_DEG_LON;
const heightM = (AREA.north - AREA.south) * M_PER_DEG_LAT;

async function fetchOsm(): Promise<void> {
  const bbox = `${AREA.south},${AREA.west},${AREA.north},${AREA.east}`;
  const query = `[out:json][timeout:300];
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
  node["amenity"~"^(bench|bicycle_parking|bus_stop|drinking_water|shelter|fountain|parking)$"](${bbox});
  node["tourism"~"^(artwork|attraction|viewpoint|museum|gallery)$"](${bbox});
  way["tourism"~"^(artwork|attraction|museum)$"](${bbox});
  node["historic"](${bbox});
  way["historic"](${bbox});
  node["man_made"~"^(tower|mast|monitoring_station)$"](${bbox});
);
out body;
>;
out skel qt;`;
  const text = await overpass(query);
  await writeFile(new URL('osm.json', CACHE_DIR), text);
  console.log(`osm.json: ${(text.length / 1e6).toFixed(1)} MB, ${JSON.parse(text).elements.length} elements`);
}

async function fetchDem(): Promise<void> {
  const tiles: { file: string; bbox: [number, number, number, number] }[] = [];
  const jobs: Promise<void>[] = [];
  for (let j = 0; j < TILES; j++) {
    for (let i = 0; i < TILES; i++) {
      const west = AREA.west + ((AREA.east - AREA.west) * i) / TILES;
      const east = AREA.west + ((AREA.east - AREA.west) * (i + 1)) / TILES;
      const north = AREA.north - ((AREA.north - AREA.south) * j) / TILES;
      const south = AREA.north - ((AREA.north - AREA.south) * (j + 1)) / TILES;
      const file = `dem-${j}${i}.tif`;
      tiles.push({ file, bbox: [west, south, east, north] });
      jobs.push(
        withRetry(file, async () => {
          const buf = await export3dep([west, south, east, north], Math.round(widthM / TILES), Math.round(heightM / TILES));
          await writeFile(new URL(file, CACHE_DIR), buf);
          console.log(`${file}: ${(buf.length / 1e6).toFixed(1)} MB`);
        }),
      );
    }
  }
  await Promise.all(jobs);
  await writeFile(new URL('dem.json', CACHE_DIR), JSON.stringify({ tiles }));
}

/** The main Overpass server first; public mirrors when it is at capacity. */
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
/** The far-field building fetch is split into this many tiles per side. */
const FAR_BUILDING_TILES = 6;
/** A failing far-building tile is split in four, at most this many times. */
const FAR_SPLIT_DEPTH = 2;

async function overpass(query: string): Promise<string> {
  const errors: string[] = [];
  for (const url of OVERPASS_ENDPOINTS) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'seataxi-map-builder/0.2' },
      body: new URLSearchParams({ data: query }),
    }).catch((err: Error) => err);
    if (res instanceof Error) errors.push(`${new URL(url).host}: ${res.message}`);
    else if (!res.ok) errors.push(`${new URL(url).host} ${res.status}: ${(await res.text()).slice(0, 120)}`);
    else {
      // A query that hits its time or memory limit still returns 200, with truncated data and a remark.
      const text = await res.text();
      const remark = /"remark":\s*"([^"]*)"/.exec(text)?.[1];
      if (remark && /error|timed out|out of memory/i.test(remark)) errors.push(`${new URL(url).host}: ${remark.slice(0, 120)}`);
      else return text;
    }
  }
  throw new Error(`Overpass: ${errors.join(' | ')}`);
}

/** Bare-earth elevation for a lon/lat box as a float32 GeoTIFF of w x h pixels (EPSG:4326). */
async function export3dep([west, south, east, north]: [number, number, number, number], w: number, h: number): Promise<Buffer> {
  const params = new URLSearchParams({
    bbox: `${west},${south},${east},${north}`,
    bboxSR: '4326',
    imageSR: '4326',
    size: `${w},${h}`,
    format: 'tiff',
    pixelType: 'F32',
    interpolation: 'RSP_BilinearInterpolation',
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
 * The far-field ring: coarse DEM, water + green polygons, and building footprints (in 2x2
 * tiles). Overpass requests run one at a time: the public server refuses parallel ones.
 */
async function fetchFar(): Promise<void> {
  const { west, south, east, north } = FAR_AREA;
  const w = Math.round(((east - west) * M_PER_DEG_LON) / FAR_DEM_RES);
  const h = Math.round(((north - south) * M_PER_DEG_LAT) / FAR_DEM_RES);
  const cached = (file: string) => existsSync(new URL(file, CACHE_DIR));
  const dem = cached('far-dem.json') ? Promise.resolve() : withRetry('far-dem.tif', async () => {
    await writeFile(new URL('far-dem.tif', CACHE_DIR), await export3dep([west, south, east, north], w, h));
    await writeFile(new URL('far-dem.json', CACHE_DIR), JSON.stringify({ file: 'far-dem.tif', bbox: [west, south, east, north] }));
    console.log(`far-dem.tif: ${w}x${h} @ ${FAR_DEM_RES} m`);
  });
  const bbox = `${south},${west},${north},${east}`;
  if (!cached('far-osm.json')) {
    const areas = await withRetry('far-osm', () => overpass(`[out:json][timeout:300];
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
out tags geom qt;`));
    await writeFile(new URL('far-osm.json', CACHE_DIR), areas);
    console.log(`far-osm.json: ${(areas.length / 1e6).toFixed(1)} MB, ${JSON.parse(areas).elements.length} elements`);
  }
  // ~150k footprints: small tiles so no single Overpass request runs into its time or memory
  // limit, each cached on its own so a failed run resumes where it stopped. A tile that keeps
  // failing is split in four. The playable map's buildings come from osm.json, so they're left out.
  const playable = `${AREA.south},${AREA.west},${AREA.north},${AREA.east}`;
  const fetchTile = async (name: string, s0: number, w0: number, s1: number, w1: number, depth: number): Promise<unknown[]> => {
    const file = `far-buildings-${name}.json`;
    const split = async () => {
      const sm = (s0 + s1) / 2, wm = (w0 + w1) / 2;
      const quads = [[s0, w0, sm, wm], [s0, wm, sm, w1], [sm, w0, s1, wm], [sm, wm, s1, w1]];
      // One quadrant at a time: Overpass servers throttle parallel requests from one client.
      const out: unknown[] = [];
      for (const [q, [a, b, c, d]] of quads.entries()) out.push(...await fetchTile(`${name}.${q}`, a, b, c, d, depth + 1));
      return out;
    };
    if (!cached(file) && cached(`far-buildings-${name}.0.json`)) return split();
    if (!cached(file)) {
      const query = `[out:json][timeout:180];
(way["building"](${s0},${w0},${s1},${w1}); relation["building"](${s0},${w0},${s1},${w1});)->.all;
(way["building"](${playable}); relation["building"](${playable});)->.near;
(.all; - .near;);
out tags geom qt;`;
      const canSplit = depth < FAR_SPLIT_DEPTH;
      try {
        await writeFile(new URL(file, CACHE_DIR), await withRetry(`far-buildings ${name}`, () => overpass(query), canSplit ? 2 : 6));
      } catch (err) {
        if (!canSplit) throw err;
        console.log(`far-buildings ${name}: splitting`);
        return split();
      }
    }
    return JSON.parse(await readFile(new URL(file, CACHE_DIR), 'utf8')).elements;
  };
  const elements: unknown[] = [];
  for (let j = 0; j < FAR_BUILDING_TILES; j++) {
    for (let i = 0; i < FAR_BUILDING_TILES; i++) {
      const s0 = south + ((north - south) * j) / FAR_BUILDING_TILES, s1 = south + ((north - south) * (j + 1)) / FAR_BUILDING_TILES;
      const w0 = west + ((east - west) * i) / FAR_BUILDING_TILES, w1 = west + ((east - west) * (i + 1)) / FAR_BUILDING_TILES;
      // Tiles wholly beyond drawing reach of the playable map are skipped.
      const dLat = FAR_BUILDING_REACH / M_PER_DEG_LAT, dLon = FAR_BUILDING_REACH / M_PER_DEG_LON;
      if (s1 < AREA.south - dLat || s0 > AREA.north + dLat || w1 < AREA.west - dLon || w0 > AREA.east + dLon) continue;
      elements.push(...await fetchTile(`${j}-${i}`, s0, w0, s1, w1, 0));
    }
  }
  const text = JSON.stringify({ elements });
  await writeFile(new URL('far-buildings.json', CACHE_DIR), text);
  console.log(`far-buildings.json: ${(text.length / 1e6).toFixed(1)} MB, ${elements.length} elements`);
  await dem;
}

await mkdir(CACHE_DIR, { recursive: true });
const which = process.env.MAP_FETCH;
// Overpass work (osm, then far) runs serially; 3DEP downloads run alongside it.
const overpassJobs = async () => {
  if (!which || which === 'osm') await withRetry('overpass', fetchOsm);
  if (!which || which === 'far') await fetchFar();
};
await Promise.all([overpassJobs(), !which || which === 'dem' ? withRetry('3dep', fetchDem) : undefined]);
