/**
 * Cuts metro.osm.pbf into one OSM subset per build cell (read rect = cell + HALO_M) in a single
 * osmium pass, so a cell worker parses ~1/18 of the metro instead of all of it.
 *
 * Run: `pnpm -s exec tsx scripts/metro-cells.ts [outDir] [maxCells]`
 * Output: <outDir>/c-<i>-<j>.osm.pbf (default data/cache/metro/cells) (row batches; the per-row config files are removed).
 */
import { execFile } from 'node:child_process';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { unproject } from './lib/mapdata.ts';
import { cellAt, METRO_COLS, METRO_ROWS } from './lib/metro.ts';
import { readRect } from './lib/tiling.ts';

const run = promisify(execFile);
const outDir = new URL(`file://${process.argv[2] ?? new URL('../data/cache/metro/cells', import.meta.url).pathname}/`);
const limit = Number(process.argv[3] ?? Infinity);
const src = new URL('../data/cache/metro/metro.osm.pbf', import.meta.url).pathname;

await mkdir(outDir, { recursive: true });
/**
 * One osmium run per lattice row (13 extracts): osmium's smart strategy keeps per-extract id sets
 * and relation state, and a single 208-extract run is killed by the OS on a 16 GB machine (measured:
 * exit 137 after 12 s, 3.3 GB RSS at the time of the kill), while a row costs ~11 s and ~3.3 GB.
 */
const t0 = performance.now();
let made = 0;
for (let j = 0; j < METRO_ROWS && made < limit; j++) {
  const extracts: { output: string; bbox: [number, number, number, number] }[] = [];
  for (let i = 0; i < METRO_COLS && made + extracts.length < limit; i++) {
    const r = readRect(cellAt(i, j));
    const [west, north] = unproject(r.x0, r.z0);
    const [east, south] = unproject(r.x1, r.z1);
    extracts.push({ output: `c-${i}-${j}.osm.pbf`, bbox: [west, south, east, north] });
  }
  const config = new URL(`row-${j}.json`, outDir);
  await writeFile(config, JSON.stringify({ directory: outDir.pathname, extracts }, null, 1));
  await run('osmium', ['extract', '--overwrite', '-c', config.pathname, '-s', 'smart', '-S', 'types=multipolygon', src], { maxBuffer: 1 << 24 });
  made += extracts.length;
  await rm(config);
}
const sizes: number[] = [];
for (const name of await readdir(outDir)) if (name.endsWith('.osm.pbf')) sizes.push((await stat(new URL(name, outDir))).size);
sizes.sort((a, b) => a - b);
const total = sizes.reduce((a, b) => a + b, 0);
console.log(`${sizes.length} cell extracts in ${((performance.now() - t0) / 1000).toFixed(1)} s: total ${(total / 1e6).toFixed(0)} MB (${(total / 41.1e6).toFixed(2)}x the metro clip), median ${(sizes[sizes.length >> 1] / 1e6).toFixed(2)} MB, max ${(sizes[sizes.length - 1] / 1e6).toFixed(2)} MB`);
