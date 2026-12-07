/**
 * The lattice squares' source inputs in data/cache/areas/ (scripts/area.ts AREAS_CACHE): the metro
 * OpenStreetMap extract and the 2 m 3DEP DEM tiles that meet the squares of CELL_GROUPS. Each
 * square's measured buildings (buildings/<id>.bin) come from the map fetch's building pass. A
 * refresh ends in `scripts/data.sh publish`, which packs these files as the snapshot's second asset.
 *
 * Run: `pnpm tsx scripts/fetch-metro.ts [pbf|dem]` (both without an argument). A file already in the
 * cache is kept: delete metro.osm.pbf for a new OSM vintage, a tile for a new DEM export.
 *
 * OSM comes from Geofabrik's washington-latest.osm.pbf clipped to the lattice's metro rectangle
 * (scripts/lib/lattice.ts METRO) with osmium, not Overpass: 793 km² is roughly 18 cores, and an
 * Overpass query that size is throttled, truncated or refused. The download resumes and the clip is
 * repeatable, so a failed run never costs the whole download. The DEM uses the same National Map
 * export endpoint as fetch-data.ts, cut into ~4 km tiles on a fixed grid over the rectangle (the
 * service clamps one request's size); metro-dem.json lists the whole grid. Fetched: the tiles that
 * meet a square of CELL_GROUPS, and every tile already in the cache, so start a refresh from
 * `scripts/data.sh pull areas`: the pinned tiles include ones the squares' plan reads well beyond
 * them (the corridors and long structures it solves once).
 */
import { execFile } from 'node:child_process';
import { createWriteStream, existsSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fromArrayBuffer } from 'geotiff';
import { DISTRICT_SIZE } from '../src/streamconfig.ts';
import { AREAS_CACHE, CELL_GROUPS } from './area.ts';
import { METRO, METRO_X0, METRO_Z0 } from './lib/lattice.ts';
import { M_PER_DEG_LAT, M_PER_DEG_LON, unproject } from './lib/mapdata.ts';

const run = promisify(execFile);
const SOURCE_PBF = new URL('washington-latest.osm.pbf', AREAS_CACHE);
const METRO_PBF = new URL('metro.osm.pbf', AREAS_CACHE);
const PBF_URL = 'https://download.geofabrik.de/north-america/us/washington-latest.osm.pbf';

/** 3DEP resolution: 2 m, the core's detail grid's, which keeps street grades and the Locks' approach honest. */
const DEM_RES = 2;
/** DEM tile target: ~4 km squares, so one export is ~4M pixels (the endpoint starts refusing above). */
const DEM_TILE_M = 4000;
/**
 * How far past a square (m) its build reads ground: its 300 m halo and the landings of the long
 * structures reaching into it, with margin.
 */
const READ_REACH = 1000;

const widthM = (METRO.east - METRO.west) * M_PER_DEG_LON;
const heightM = (METRO.north - METRO.south) * M_PER_DEG_LAT;
const DEM_COLS = Math.ceil(widthM / DEM_TILE_M);
const DEM_ROWS = Math.ceil(heightM / DEM_TILE_M);

interface DemTile {
  file: string;
  /** west, south, east, north in degrees */
  bbox: [number, number, number, number];
  w: number;
  h: number;
}

/** The fixed tile grid: bbox in lon/lat, pixel counts chosen so every pixel is DEM_RES metres. */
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

/** Whether a tile meets one of CELL_GROUPS' squares, grown by READ_REACH. */
function meetsSquares(tile: DemTile): boolean {
  const [w, s, e, n] = tile.bbox;
  return Object.values(CELL_GROUPS).flat().some((id) => {
    const [, i, j] = /^d(\d+)_(\d+)$/.exec(id)!.map(Number);
    const x0 = METRO_X0 + i * DISTRICT_SIZE;
    const z0 = METRO_Z0 + j * DISTRICT_SIZE;
    const [west, north] = unproject(x0 - READ_REACH, z0 - READ_REACH);
    const [east, south] = unproject(x0 + DISTRICT_SIZE + READ_REACH, z0 + DISTRICT_SIZE + READ_REACH);
    return w <= east && e >= west && s <= north && n >= south;
  });
}

/** Download with byte offsets, so a broken transfer resumes instead of restarting 366 MB. */
async function download(url: string, dest: URL): Promise<void> {
  const name = dest.pathname.split('/').pop();
  const head = await fetch(url, { method: 'HEAD' });
  const size = Number(head.headers.get('content-length') ?? 0);
  if (existsSync(dest) && size > 0 && statSync(dest).size === size) {
    console.log(`${name}: cached (${(size / 1e6).toFixed(0)} MB)`);
    return;
  }
  const part = new URL(`${name}.part`, AREAS_CACHE);
  let start = existsSync(part) ? statSync(part).size : 0;
  const res = await fetch(url, { headers: start ? { Range: `bytes=${start}-` } : {} });
  if (!res.ok || !res.body) throw new Error(`${url}: ${res.status}`);
  // The host ignored Range: start over rather than splice two responses.
  if (start && res.status !== 206) start = 0;
  if (start) console.log(`${name}: resuming at ${(start / 1e6).toFixed(0)} MB`);
  await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(part, { flags: start ? 'a' : 'w' }));
  const got = statSync(part).size;
  if (size && got !== size) throw new Error(`${url}: wrote ${got} of ${size} bytes; rerun to resume`);
  await rename(part, dest);
  console.log(`${name}: ${(got / 1e6).toFixed(0)} MB`);
}

/** Clip the state extract to METRO: `smart` keeps every node of a way that touches it and completes multipolygons. */
async function fetchPbf(): Promise<void> {
  if (existsSync(METRO_PBF)) {
    console.log(`metro.osm.pbf: cached (${(statSync(METRO_PBF).size / 1e6).toFixed(1)} MB)`);
    return;
  }
  await download(PBF_URL, SOURCE_PBF);
  const box = `${METRO.west},${METRO.south},${METRO.east},${METRO.north}`;
  console.log(`osmium extract -b ${box} -s smart -S types=multipolygon`);
  await run('osmium', ['extract', '--overwrite', '-b', box, '-s', 'smart', '-S', 'types=multipolygon', '-o', METRO_PBF.pathname, SOURCE_PBF.pathname], { maxBuffer: 1 << 20 });
  console.log(`metro.osm.pbf: ${(statSync(METRO_PBF).size / 1e6).toFixed(1)} MB`);
}

async function export3dep([west, south, east, north]: DemTile['bbox'], w: number, h: number): Promise<Buffer> {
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

/** Whether a GeoTIFF holds exactly the tile: its pixel counts, and a box covering the tile's. */
async function holds(buf: Buffer, t: DemTile): Promise<boolean> {
  const img = await (await fromArrayBuffer(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer)).getImage();
  const [gw, gs, ge, gn] = img.getBoundingBox();
  const [west, south, east, north] = t.bbox;
  return img.getWidth() === t.w && img.getHeight() === t.h && Math.abs(gw - west) < 1e-9 && Math.abs(ge - east) < 1e-9 && gs <= south + 1e-9 && gn >= north - 1e-9;
}

/** Serial like the core fetch: the export endpoint 504s on concurrent large rasters, and each finished tile survives a later failure. */
async function fetchDem(): Promise<void> {
  const tiles = demTiles();
  const wanted = tiles.filter((t) => meetsSquares(t) || existsSync(new URL(t.file, AREAS_CACHE)));
  const missing: string[] = [];
  let fetched = 0;
  const started = Date.now();
  for (const t of wanted) {
    const file = new URL(t.file, AREAS_CACHE);
    if (existsSync(file) && (await holds(await readFile(file), t))) continue;
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          const t0 = Date.now();
          const buf = await export3dep(t.bbox, t.w, t.h);
          if (!(await holds(buf, t))) throw new Error(`${t.file}: the export is not ${t.w}x${t.h} over ${t.bbox.join(',')}`);
          await writeFile(file, buf);
          console.log(`${t.file}: ${t.w}x${t.h} @ ${DEM_RES} m, ${(buf.length / 1e6).toFixed(1)} MB, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
          break;
        } catch (err) {
          if (attempt >= 6) throw err;
          console.log(`${t.file} failed (${(err as Error).message.slice(0, 90)}); retrying ${attempt}/5`);
          await delay(4000 * 2 ** (attempt - 1));
        }
      }
      fetched++;
    } catch (err) {
      console.log(`${t.file}: still missing, ${(err as Error).message.slice(0, 100)}`);
      missing.push(t.file);
    }
  }
  console.log(`metro DEM: ${wanted.length} of the ${DEM_COLS}x${DEM_ROWS} grid's tiles, ${fetched} fetched in ${((Date.now() - started) / 60000).toFixed(1)} min`);
  if (missing.length) throw new Error(`metro DEM incomplete, rerun: ${missing.join(', ')}`);
  await writeFile(new URL('metro-dem.json', AREAS_CACHE), JSON.stringify({ res: DEM_RES, tiles }));
}

const which = process.argv[2];
if (which && which !== 'pbf' && which !== 'dem') throw new Error(`usage: fetch-metro.ts [pbf|dem] (got "${which}")`);
await mkdir(AREAS_CACHE, { recursive: true });
// Different hosts: the extract and the DEM download side by side.
await Promise.all([which !== 'dem' && fetchPbf(), which !== 'pbf' && fetchDem()]);
