/**
 * Metro map inputs: a clipped OpenStreetMap extract, a 2 m 3DEP DEM grid, and the building-height
 * source data (Overture + Microsoft footprints).
 *
 * Run: `MAP_METRO=all pnpm tsx scripts/fetch-metro.ts` (or pbf / dem / sources / verify).
 *
 * OSM comes from Geofabrik's washington-latest.osm.pbf clipped with osmium, not Overpass: the
 * metro rectangle is 793 km2, roughly 18 cores, and an Overpass query that size is throttled,
 * truncated or refused. The PBF download resumes and the clip is repeatable, so a failed run never
 * costs the whole download. The DEM uses the same National Map export endpoint as fetch-data.ts,
 * tiled and resumable because 198M pixels cannot be one request (the service clamps it).
 */
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';
import { promisify } from 'node:util';
import { fromArrayBuffer } from 'geotiff';
import { M_PER_DEG_LAT, M_PER_DEG_LON } from './lib/mapdata.ts';
import { METRO } from './lib/metro.ts';

const run = promisify(execFile);
const CACHE = new URL('../data/cache/metro/', import.meta.url);
const SOURCE_PBF = new URL('washington-latest.osm.pbf', CACHE);
const METRO_PBF = new URL('metro.osm.pbf', CACHE);
const PBF_URL = 'https://download.geofabrik.de/north-america/us/washington-latest.osm.pbf';

/**
 * 3DEP resolution for the metro: 2 m, the same as the core's detail grid. The core's DEM averages
 * ~1.9 m; at metro scale 2 m is what keeps street grades and the Locks' approach honest.
 */
const DEM_RES = 2;
/** DEM tile target: ~4 km squares, so one export is ~4M pixels (the endpoint starts refusing above). */
const DEM_TILE_M = 4000;

const widthM = (METRO.east - METRO.west) * M_PER_DEG_LON;
const heightM = (METRO.north - METRO.south) * M_PER_DEG_LAT;
const DEM_COLS = Math.ceil(widthM / DEM_TILE_M);
const DEM_ROWS = Math.ceil(heightM / DEM_TILE_M);

interface DemTile {
  file: string;
  bbox: [number, number, number, number];
  w: number;
  h: number;
}

/** The exact tile grid: bbox in lon/lat, pixel counts chosen so every pixel is DEM_RES metres. */
function demTiles(): DemTile[] {
  const tiles: DemTile[] = [];
  for (let j = 0; j < DEM_ROWS; j++) {
    for (let i = 0; i < DEM_COLS; i++) {
      const west = METRO.west + ((METRO.east - METRO.west) * i) / DEM_COLS;
      const east = METRO.west + ((METRO.east - METRO.west) * (i + 1)) / DEM_COLS;
      // Rows count from the north, so metro-dem-0-0 is the Golden Gardens corner.
      const north = METRO.north - ((METRO.north - METRO.south) * j) / DEM_ROWS;
      const south = METRO.north - ((METRO.north - METRO.south) * (j + 1)) / DEM_ROWS;
      tiles.push({
        file: `metro-dem-${j}-${i}.tif`,
        bbox: [west, south, east, north],
        w: Math.round(((east - west) * M_PER_DEG_LON) / DEM_RES),
        h: Math.round(((north - south) * M_PER_DEG_LAT) / DEM_RES),
      });
    }
  }
  return tiles;
}

/** Download with byte offsets, so a broken transfer resumes instead of restarting 366 MB. */
async function download(url: string, dest: URL): Promise<boolean> {
  const head = await fetch(url, { method: 'HEAD' });
  const size = Number(head.headers.get('content-length') ?? 0);
  if (existsSync(dest) && size > 0 && statSync(dest).size === size) {
    console.log(`${dest.pathname.split('/').pop()}: cached (${(size / 1e6).toFixed(0)} MB)`);
    return false;
  }
  const part = new URL(`${dest.pathname.split('/').pop()}.part`, CACHE);
  let start = existsSync(part) ? statSync(part).size : 0;
  const res = await fetch(url, { headers: start ? { Range: `bytes=${start}-` } : {} });
  if (!res.ok || !res.body) throw new Error(`${url}: ${res.status}`);
  if (start && res.status !== 206) {
    // The host ignored Range; start over rather than splice two responses.
    start = 0;
  }
  if (start) console.log(`${dest.pathname.split('/').pop()}: resuming at ${(start / 1e6).toFixed(0)} MB`);
  await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(part, { flags: start ? 'a' : 'w' }));
  const got = statSync(part).size;
  if (size && got !== size) throw new Error(`${url}: wrote ${got} of ${size} bytes; rerun to resume`);
  await rename(part, dest);
  console.log(`${dest.pathname.split('/').pop()}: ${(got / 1e6).toFixed(0)} MB`);
  return true;
}

/** Clip the state extract to METRO. smart keeps every node of a way that touches METRO and completes multipolygon relations. */
async function fetchPbf(): Promise<void> {
  if (existsSync(METRO_PBF) && statSync(METRO_PBF).size > 1e6) {
    console.log(`metro.osm.pbf: cached (${(statSync(METRO_PBF).size / 1e6).toFixed(1)} MB)`);
    return;
  }
  await download(PBF_URL, SOURCE_PBF);
  const box = `${METRO.west},${METRO.south},${METRO.east},${METRO.north}`;
  console.log(`osmium extract -b ${box} -s smart -S types=multipolygon`);
  await run('osmium', ['extract', '--overwrite', '-b', box, '-s', 'smart', '-S', 'types=multipolygon', '-o', METRO_PBF.pathname, SOURCE_PBF.pathname], {
    maxBuffer: 1 << 20,
  });
  console.log(`metro.osm.pbf: ${(statSync(METRO_PBF).size / 1e6).toFixed(1)} MB`);
}

async function export3dep([west, south, east, north]: [number, number, number, number], w: number, h: number): Promise<Buffer> {
  const params = new URLSearchParams({
    bbox: `${west},${south},${east},${north}`,
    bboxSR: '4326',
    imageSR: '4326',
    size: `${w},${h}`,
    format: 'tiff',
    pixelType: 'F32',
    interpolation: 'RSP_BilinearInterpolation',
    // Off, unlike the core: the pixel counts are derived from metres per axis, so the request
    // covers exactly this tile and its neighbours share an edge with no resampling.
    adjustAspectRatio: 'false',
    f: 'image',
  });
  const res = await fetch(`https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage?${params}`, {
    signal: AbortSignal.timeout(300_000),
  });
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || !type.includes('tif')) throw new Error(`3DEP ${res.status} ${type}: ${(await res.text()).slice(0, 160)}`);
  return Buffer.from(await res.arrayBuffer());
}

async function withRetry<T>(what: string, fn: () => Promise<T>, attempts = 6): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= attempts) throw err;
      console.log(`${what} failed (${(err as Error).message.slice(0, 90)}); retrying ${attempt}/${attempts - 1}`);
      await delay(4000 * 2 ** (attempt - 1));
    }
  }
}

async function demTileMatches(t: DemTile): Promise<boolean> {
  if (!existsSync(new URL(t.file, CACHE))) return false;
  try {
    const buf = await readFile(new URL(t.file, CACHE));
    const img = await (await fromArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer)).getImage();
    const [gw, gs, ge, gn] = img.getBoundingBox();
    const [west, south, east, north] = t.bbox;
    return img.getWidth() === t.w && img.getHeight() === t.h
      && Math.abs(gw - west) < 1e-9 && Math.abs(ge - east) < 1e-9
      && gs <= south + 1e-9 && gn >= north - 1e-9;
  } catch {
    return false;
  }
}

/** Serial like the core fetch: the export endpoint 504s on concurrent large rasters, and each
 * finished tile survives a later failure. */
async function fetchDem(): Promise<void> {
  const tiles = demTiles();
  let fetched = 0;
  const missing: string[] = [];
  const started = Date.now();
  for (const t of tiles) {
    if (await demTileMatches(t)) continue;
    const [west, south, east, north] = t.bbox;
    try {
      await withRetry(t.file, async () => {
        const t0 = Date.now();
        const buf = await export3dep([west, south, east, north], t.w, t.h);
        const img = await (await fromArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer)).getImage();
        const [gw, gs, ge, gn] = img.getBoundingBox();
        if (img.getWidth() !== t.w || img.getHeight() !== t.h || gw > west + 1e-9 || ge < east - 1e-9 || gs > south + 1e-9 || gn < north - 1e-9) {
          throw new Error(`${t.file}: got ${img.getWidth()}x${img.getHeight()} over ${[gw, gs, ge, gn].map((v) => v.toFixed(6))}, wanted ${t.w}x${t.h}`);
        }
        await writeFile(new URL(t.file, CACHE), buf);
        console.log(`${t.file}: ${t.w}x${t.h} @ ${DEM_RES} m, ${(buf.length / 1e6).toFixed(1)} MB, ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      });
      fetched++;
    } catch (err) {
      console.log(`${t.file}: still missing, ${(err as Error).message.slice(0, 100)}`);
      missing.push(t.file);
    }
  }
  if (!missing.length) await writeFile(new URL('metro-dem.json', CACHE), JSON.stringify({ res: DEM_RES, tiles }));
  const bytes = tiles.reduce((n, t) => n + (existsSync(new URL(t.file, CACHE)) ? statSync(new URL(t.file, CACHE)).size : 0), 0);
  console.log(
    `metro-dem.json: ${tiles.length} tiles (${DEM_COLS}x${DEM_ROWS} grid), ${fetched} fetched in ${((Date.now() - started) / 60000).toFixed(1)} min, ` +
    `${(bytes / 1e6).toFixed(0)} MB on disk${missing.length ? `; ${missing.length} missing, rerun MAP_METRO=dem` : ''}`,
  );
  if (missing.length) throw new Error(`DEM incomplete: ${missing.join(', ')}`);
}

/**
 * Building-height sources. Overture's buildings carry optional height/num_floors (mostly inherited
 * from OSM in the US) and Overture merges OSM with other open datasets; Microsoft's footprints are
 * computer-vision polygons with no height at all, useful only to fill gaps in OSM footprints.
 * Both are fetched so the plan's coverage numbers come from the actual files, not documentation.
 */
async function fetchSources(): Promise<void> {
  const overture = new URL('overture-buildings.parquet', CACHE);
  if (existsSync(overture)) console.log(`overture-buildings.parquet: cached (${(statSync(overture).size / 1e6).toFixed(1)} MB)`);
  else {
    const bbox = `${METRO.west},${METRO.south},${METRO.east},${METRO.north}`;
    console.log('overturemaps download --type=building');
    await run('overturemaps', ['download', `--bbox=${bbox}`, '-t', 'building', '-f', 'geoparquet', '-o', overture.pathname], {
      maxBuffer: 1 << 20,
      timeout: 30 * 60_000,
    });
    console.log(`overture-buildings.parquet: ${(statSync(overture).size / 1e6).toFixed(1)} MB`);
  }
  const zip = new URL('Washington.geojson.zip', CACHE);
  if (!existsSync(zip)) {
    await download('https://minedbuildings.z5.web.core.windows.net/legacy/usbuildings-v2/Washington.geojson.zip', zip);
  } else console.log(`Washington.geojson.zip: cached (${(statSync(zip).size / 1e6).toFixed(1)} MB)`);
  // The 884 MB GeoJSON is only read by the coverage audit; unzip it once, do not keep re-inflating.
  const geojson = new URL('ms-washington.geojson', CACHE);
  if (!existsSync(geojson)) {
    console.log('unzip Washington.geojson (884 MB uncompressed)');
    await run('unzip', ['-o', '-q', zip.pathname, 'Washington.geojson', '-d', CACHE.pathname], { maxBuffer: 1 << 20, timeout: 20 * 60_000 });
    await run('mv', [`${CACHE.pathname}Washington.geojson`, geojson.pathname]);
  }
  console.log(`ms-washington.geojson: ${(statSync(geojson).size / 1e6).toFixed(0)} MB`);
}

async function main() {
  await mkdir(CACHE, { recursive: true });
  const which = process.env.MAP_METRO ?? 'all';
  const jobs: [string, () => Promise<void>][] = [];
  if (which === 'all' || which === 'pbf') jobs.push(['pbf', fetchPbf]);
  if (which === 'all' || which === 'dem') jobs.push(['dem', fetchDem]);
  if (which === 'all' || which === 'sources') jobs.push(['sources', fetchSources]);
  if (!jobs.length) throw new Error(`MAP_METRO must be pbf, dem, sources or all (got "${which}")`);
  // OSM and buildings are network-bound; the DEM is serial by contract. Run the DEM last so the
  // smaller files land first, but do not await it before the others: they use different hosts.
  const demJob = jobs.find(([name]) => name === 'dem');
  const rest = jobs.filter(([name]) => name !== 'dem');
  await Promise.all(rest.map(([, job]) => job()));
  if (demJob) await demJob[1]();
  console.log(`metre grid: ${(widthM / 1000).toFixed(1)} x ${(heightM / 1000).toFixed(1)} km, DEM ${DEM_COLS}x${DEM_ROWS} tiles`);
}

await main();
