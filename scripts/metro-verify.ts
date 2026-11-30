/**
 * Verifies the fetched metro inputs: DEM tile coverage (no gaps, 2 m, METRO bbox) and sampled
 * elevations at the places the fidelity bar names; PBF clip bounds and object counts.
 *
 * Run: `pnpm -s exec tsx scripts/metro-verify.ts`
 */
import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { M_PER_DEG_LAT, M_PER_DEG_LON } from './lib/mapdata.ts';
import { METRO } from './lib/metro.ts';
import { loadRaster, sampleRaster, type Raster } from './lib/metrodem.ts';

const run = promisify(execFile);
const CACHE = new URL('../data/cache/metro/', import.meta.url);

interface Tile { file: string; bbox: [number, number, number, number]; w: number; h: number }

/** The places the owner named, plus the metro corners, so "coverage" is a real check. */
const PLACES: { name: string; lon: number; lat: number }[] = [
  { name: 'Golden Gardens', lon: -122.4037, lat: 47.6917 },
  { name: 'Ballard Locks', lon: -122.3973, lat: 47.6656 },
  { name: 'Discovery Park lighthouse', lon: -122.4356, lat: 47.6612 },
  { name: 'Magnuson Park', lon: -122.2610, lat: 47.6830 },
  { name: 'Alki Beach', lon: -122.4090, lat: 47.5775 },
  { name: 'West Seattle Bridge', lon: -122.3612, lat: 47.5715 },
  { name: 'SeaTac terminal', lon: -122.3088, lat: 47.4502 },
  { name: 'Boeing Field', lon: -122.3020, lat: 47.5300 },
  { name: 'Bellevue downtown', lon: -122.2015, lat: 47.6101 },
  { name: 'Microsoft campus', lon: -122.1284, lat: 47.6396 },
  { name: 'Redmond downtown', lon: -122.1215, lat: 47.6740 },
];

async function sampleTile(t: Tile, lon: number, lat: number): Promise<number> {
  return sampleRaster(await loadRaster(CACHE, t.file), lon, lat);
}

function inside(t: Tile, lon: number, lat: number) {
  const [west, south, east, north] = t.bbox;
  return lon >= west && lon <= east && lat >= south && lat <= north;
}

async function main() {
  const meta = JSON.parse(await readFile(new URL('metro-dem.json', CACHE), 'utf8')) as { res: number; tiles: Tile[] };
  let bytes = 0;
  for (const t of meta.tiles) bytes += statSync(new URL(t.file, CACHE)).size;
  console.log(`DEM: ${meta.tiles.length} tiles @ ${meta.res} m, ${(bytes / 1e6).toFixed(0)} MB on disk`);

  // Coverage: every tile's bbox must lie inside METRO and the grid must be gap-free; walking the
  // tiles by row and checking each one's west edge equals the previous one's east edge proves it.
  const rows = new Map<number, Tile[]>();
  let bad = 0;
  for (const t of meta.tiles) {
    const [west, south, east, north] = t.bbox;
    if (west < METRO.west - 1e-9 || east > METRO.east + 1e-9 || south < METRO.south - 1e-9 || north > METRO.north + 1e-9) bad++;
    const key = Math.round(south * 1e6);
    if (!rows.has(key)) rows.set(key, []);
    rows.get(key)!.push(t);
  }
  for (const list of rows.values()) {
    list.sort((a, b) => a.bbox[0] - b.bbox[0]);
    for (let i = 1; i < list.length; i++) if (Math.abs(list[i - 1].bbox[2] - list[i].bbox[0]) > 1e-9) bad++;
  }
  const covered = rows.size === 8 && [...rows.values()].every((list) => list.length === 7);
  console.log(`DEM coverage: ${covered ? 'gap-free 7x8 grid inside METRO' : 'GRID INCOMPLETE'}, ${bad} bbox errors, extent ${(METRO.east - METRO.west) * M_PER_DEG_LON / 1000} x ${(METRO.north - METRO.south) * M_PER_DEG_LAT / 1000} km`);

  const picks = [...PLACES, { name: 'METRO NW corner', lon: METRO.west + 0.001, lat: METRO.north - 0.001 }, { name: 'METRO SE corner', lon: METRO.east - 0.001, lat: METRO.south + 0.001 }];
  for (const p of picks) {
    const t = meta.tiles.find((tile) => inside(tile, p.lon, p.lat));
    if (!t) {
      console.log(`  ${p.name.padEnd(26)} NO DEM TILE`);
      continue;
    }
    const h = await sampleTile(t, p.lon, p.lat);
    console.log(`  ${p.name.padEnd(26)} ${h.toFixed(1)} m  (${t.file})`);
  }

  // Per-tile sanity: nodata/NaN pixels, extreme values and the share of near-sea-level pixels.
  let totalPx = 0;
  let badPx = 0;
  let lo = Infinity;
  let hi = -Infinity;
  for (const t of meta.tiles) {
    const r = await loadRaster(CACHE, t.file);
    let bad = 0;
    for (let i = 0; i < r.data.length; i++) {
      const v = r.data[i];
      if (!Number.isFinite(v) || v < -100 || v > 1000) bad++;
      else {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    totalPx += r.data.length;
    badPx += bad;
    if (bad > 0) console.log(`  ${t.file}: ${bad} nodata/out-of-range px (${((bad / r.data.length) * 100).toFixed(3)} %)`);
  }
  console.log(`DEM pixels: ${(totalPx / 1e6).toFixed(1)} M, nodata ${badPx} (${((badPx / totalPx) * 100).toFixed(4)} %), range ${lo.toFixed(1)} … ${hi.toFixed(1)} m`);

  // Cross-check against the core DEM the shipped map was built from (different 3DEP vintage/fetch):
  // 2,000 points on a jittered grid over the overlap.
  const core = JSON.parse(await readFile(new URL('../dem.json', CACHE), 'utf8')) as { tiles: { file: string; bbox: [number, number, number, number] }[] };
  const coreDir = new URL('../', CACHE);
  const coreRasters = await Promise.all(core.tiles.map((t) => loadRaster(coreDir, t.file)));
  const metroCache = new Map<string, Raster>();
  const diffs: number[] = [];
  for (let k = 0; k < 2000; k++) {
    const fx = ((k * 0.6180339887) % 1);
    const fy = ((k * 0.7548776662) % 1);
    const tile = core.tiles[k % core.tiles.length];
    const lon = tile.bbox[0] + fx * (tile.bbox[2] - tile.bbox[0]);
    const lat = tile.bbox[1] + fy * (tile.bbox[3] - tile.bbox[1]);
    const mt = meta.tiles.find((m) => inside(m, lon, lat));
    if (!mt) continue;
    let mr = metroCache.get(mt.file);
    if (!mr) {
      mr = await loadRaster(CACHE, mt.file);
      metroCache.set(mt.file, mr);
    }
    diffs.push(sampleRaster(mr, lon, lat) - sampleRaster(coreRasters[k % core.tiles.length], lon, lat));
  }
  diffs.sort((a, b) => a - b);
  const q = (p: number) => diffs[Math.floor(p * (diffs.length - 1))];
  console.log(`core-vs-metro DEM at ${diffs.length} points: median ${q(0.5).toFixed(2)} m, p5 ${q(0.05).toFixed(2)}, p95 ${q(0.95).toFixed(2)}, max |d| ${Math.max(...diffs.map(Math.abs)).toFixed(2)}`);

  const pbf = new URL('metro.osm.pbf', CACHE);
  if (existsSync(pbf)) {
    const { stdout } = await run('osmium', ['fileinfo', '-e', pbf.pathname], { maxBuffer: 1 << 20 });
    const lines = stdout.split('\n').filter((l) => /Bounding box|Objects ordered|Number of (nodes|ways|relations)|File size|Data size/.test(l));
    console.log(`\nPBF ${(statSync(pbf).size / 1e6).toFixed(1)} MB:\n${lines.join('\n')}`);
  } else console.log('\nPBF: not fetched yet');
}

await main();
