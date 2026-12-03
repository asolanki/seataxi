/**
 * Metro cell builds: today's map pipeline (scripts/build-map.ts) run on one 2 km cell at a time,
 * each in its own process, and the pieces put back together as a small map the game can load.
 *
 * A cell build is build-map.ts with its environment pointed at the cell (scripts/area.ts,
 * scripts/lib/mapdata.ts, scripts/lib/tiling.ts read these):
 *   MAP_GRID / MAP_AREA  the cell plus its HALO_M halo, grown out to today's 8 m coarse lattice
 *                        (tiling.ts cellGrid), so every cell crops a stream tile at exactly the 2 m
 *                        samples the core and its neighbours use;
 *   MAP_OWNER            the cell itself: only its 4x4 stream tiles and the props anchored in it
 *                        are written, region and far field are skipped;
 *   MAP_OSM_PBF          the cell's `osmium extract` (scripts/metro-cells.ts), MAP_DEM=metro the 2 m
 *                        metro DEM tiles;
 *   MAP_CACHE / MAP_OUT  data/cache/metro/build/<name>/ (its buildings.bin) and scratch/metro/<name>/;
 *   MAP_HEIGHT_RANGE     one fixed height quantization for every cell, so their tiles decode together.
 *   MAP_FREEWAYS         I-5/I-90 and their ramps, decided once over the whole metro (`freeways`).
 *   MAP_DECKS            the decks of structures too long for a cell to read whole, solved once
 *                        over each structure (`solveDecks`, a build-map.ts run with MAP_DECKS_OUT).
 *
 * Run (one process per cell; builds take /tmp/seataxi-build.lock):
 *   pnpm -s exec tsx scripts/metro-build.ts cell 1,2 2,2 3,2 [--jobs=3] [--spawn=x,z]
 *   pnpm -s exec tsx scripts/metro-build.ts union 1,2 3,2 [--spawn=x,z]   one process over the rectangle
 *       of cells from the first to the last: the seam audit's reference (scripts/metro-seams.ts)
 *   pnpm -s exec tsx scripts/metro-build.ts buildings 1,2 2,2 [--union=yes]   lidar/NAIP/assessor heights
 *       for each cell's read rect, or the union's (buildings.bin; work files shared in
 *       data/cache/metro/build/buildings/)
 *   pnpm -s exec tsx scripts/metro-build.ts core   the core (AREA, with the highway region, far field and
 *       spawn) as a piece, from the cells' inputs: an extract of the metro PBF over AREA, the metro DEM,
 *       the metro freeways and deck solves, the cells' height quantization and tree keep, in
 *       scratch/metro/core/. Without data/cache/metro/metro.osm.pbf (CI) it reads those inputs as
 *       `scripts/data.sh metro-pull` unpacked them (CORE_INPUTS).
 *   pnpm -s exec tsx scripts/metro-build.ts assemble <name> core <cell...>   one streamed map in
 *       scratch/metro/<name>/map/ from the pieces (see `assemble`); serve it with
 *       METRO_PUBLIC=scratch/metro/<name> pnpm exec vite --config scripts/vite.metro.mjs
 *
 * Every build writes <out>/cell.json: owner, grid, wall time, peak RSS, and content hashes of its
 * inputs and of each tile, so a cache can rebuild only cells whose inputs changed; and join.bin
 * (MAP_JOIN), the pre-split route graph, streets and overview rasters `assemble` joins.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { platform } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { project, unproject, X0 as CORE_X0, Z0 as CORE_Z0 } from './lib/mapdata.ts';
import { AREA, REGION_RECTS } from './area.ts';
import { BinWriter } from './lib/binpack.ts';
import { packLakes } from './lib/districts.ts';
import { packOverview, writeDistricts } from './lib/mapindex.ts';
import { freewayWays, type MetroDecks, type StreetNetwork } from './lib/streets.ts';
import { openContainer, viewOf, type BufferView } from '../src/binview.ts';
import type { RouteGraphData } from '../src/routing.ts';
import { cellAt, cellOf, CORRIDOR_HALO_M, HALO_M, STREAM_TILE_M, type Cell } from './lib/metro.ts';
import { loadOsmPbf } from './lib/osmpbf.ts';
import { cellGrid, type Rect } from './lib/tiling.ts';

const REPO = new URL('../', import.meta.url);
const OUT = new URL('scratch/metro/', REPO);
const BUILD_CACHE = new URL('data/cache/metro/build/', REPO);
const METRO_PBF = new URL('data/cache/metro/metro.osm.pbf', REPO);
const CELL_PBF = new URL('data/cache/metro/cells/', REPO);
const LOCK = '/tmp/seataxi-build.lock';
/**
 * Tile heights quantize to this range in every cell build: Uint16 steps of 7.6 mm. Golden Gardens'
 * beach to the Eastside ridges is -5..150 m; the margin covers the seabed and Cougar Mountain.
 */
const HEIGHT_RANGE = '-50,450';
/**
 * Tree keep fractions (fixed, yard, canopy, general) every cell build uses: today's map's own, as
 * `TREE_KEEP_LOG=1 pnpm map:build` printed them on 2026-11-30 (30409/21357/13702/18892 candidates
 * against the 25k/20.5k/52k whole-map budgets). A cell cannot derive them from its own count.
 */
const TREE_KEEP = '0.822125,0.959873,0.471099,0.004711';

interface Built { name: string; owner: Rect; grid: Rect; wallS: number; rssMB: number; log: string }

/**
 * The cells the joined metro map carries: CI joins the pinned snapshot's cells (data/METRO_CELLS)
 * with the core. A side of a cell that faces none of them, the core or the highway region is the
 * map's edge (openEdges). Adding a cell moves its neighbours' edges: rebuild them with it;
 * `assemble` refuses a cell built for other neighbours than the pieces it is joined with.
 */
const MAP_CELLS: [number, number][] = [
  [1, 2], [2, 2], [3, 2], [2, 3], [3, 3], // Ballard
  [3, 0], [4, 0], [3, 1], [4, 1], [4, 2], // north
  [2, 7], [3, 7], [4, 7], [2, 8], [2, 9], // West Seattle
];

type Segment = [number, number, number, number];
/**
 * The stretches of `owner`'s sides with no map beyond: outside every one of `cells`, the core's
 * AREA and the highway region (REGION_RECTS, which carries its own roads on to barricades). A road
 * crossing one ends at a ROAD CLOSED barricade (MAP_EDGES, streets.ts buildEdgeBarricades) instead
 * of running on into the far field, which has nothing to drive on.
 */
function openEdges(owner: Rect, cells: Rect[]): Segment[] {
  const covers = [AREA, ...REGION_RECTS].map((r): Rect => {
    const [x0, z0] = project(r.west, r.north);
    const [x1, z1] = project(r.east, r.south);
    return { x0, z0, x1, z1 };
  }).concat(cells);
  const edges: Segment[] = [];
  // Each side: the line it runs on, the coordinate just outside it and its extent along the line.
  for (const side of [
    { vertical: false, at: owner.z0, out: owner.z0 - 1, from: owner.x0, to: owner.x1 },
    { vertical: false, at: owner.z1, out: owner.z1 + 1, from: owner.x0, to: owner.x1 },
    { vertical: true, at: owner.x0, out: owner.x0 - 1, from: owner.z0, to: owner.z1 },
    { vertical: true, at: owner.x1, out: owner.x1 + 1, from: owner.z0, to: owner.z1 },
  ]) {
    const covered = covers
      .filter((r) => (side.vertical ? side.out >= r.x0 && side.out < r.x1 : side.out >= r.z0 && side.out < r.z1))
      .map((r) => (side.vertical ? [r.z0, r.z1] : [r.x0, r.x1]))
      .sort((a, b) => a[0] - b[0]);
    const gap = (a: number, b: number) => {
      const [p, q] = [Math.round(a * 10) / 10, Math.round(b * 10) / 10];
      if (q - p > 1) edges.push(side.vertical ? [side.at, p, side.at, q] : [p, side.at, q, side.at]);
    };
    let from = side.from;
    for (const [a, b] of covered) {
      if (a > from) gap(from, Math.min(a, side.to));
      from = Math.max(from, b);
      if (from >= side.to) break;
    }
    if (from < side.to) gap(from, side.to);
  }
  return edges;
}

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const cellArgs = () => args.filter((a) => /^\d+,\d+$/.test(a)).map((a) => a.split(',').map(Number) as [number, number]);
const rectOf = (rects: Rect[]): Rect => ({
  x0: Math.min(...rects.map((c) => c.x0)), z0: Math.min(...rects.map((c) => c.z0)),
  x1: Math.max(...rects.map((c) => c.x1)), z1: Math.max(...rects.map((c) => c.z1)),
});

/** The build lock every map build takes (shared with the other helpers' `pnpm map:build` runs). */
async function withLock<T>(what: string, run: () => Promise<T>): Promise<T> {
  for (let waited = 0; ; waited++) {
    try {
      await mkdir(LOCK);
      break;
    } catch {
      if (waited === 0) console.log(`waiting for ${LOCK}`);
      await sleep(5000);
    }
  }
  await writeFile(`${LOCK}/OWNER`, `metro-build.ts ${what} (pid ${process.pid}, ${fileURLToPath(REPO)}) since ${new Date().toISOString()}\n`);
  try {
    return await run();
  } finally {
    await rm(LOCK, { recursive: true, force: true });
  }
}

/** Run a command under /usr/bin/time; resolve with its wall time and peak RSS. */
async function timed(cmd: string, argv: string[], env: Record<string, string>, logFile: string): Promise<{ wallS: number; rssMB: number; log: string }> {
  const mac = platform() === 'darwin';
  const child = spawn('/usr/bin/time', [mac ? '-l' : '-v', cmd, ...argv], { cwd: fileURLToPath(REPO), env: { ...process.env, ...env } });
  const chunks: Buffer[] = [];
  child.stdout.on('data', (d: Buffer) => chunks.push(d));
  child.stderr.on('data', (d: Buffer) => chunks.push(d));
  const [code] = (await once(child, 'close')) as [number | null];
  const log = Buffer.concat(chunks).toString();
  await writeFile(logFile, log);
  if (code !== 0) throw new Error(`${cmd} ${argv.join(' ')} exited ${code}; log ${logFile}:\n${log.split('\n').slice(-25).join('\n')}`);
  // macOS: "  12.34 real ..." and "123456789  maximum resident set size" (bytes);
  // GNU time -v: "Elapsed (wall clock) time (h:mm:ss or m:ss): 1:02.03", "Maximum resident set size (kbytes): 123".
  // (anchored: the build log's bridge audit prints "deck 24.4 real -" too).
  const wallS = mac ? Number(/^\s*([\d.]+) real\s+[\d.]+ user/m.exec(log)?.[1]) : (/Elapsed \(wall clock\) time .*: ([\d:.]+)/.exec(log)?.[1] ?? '0').split(':').reduce((s, v) => s * 60 + Number(v), 0);
  const rssMB = mac ? Number(/(\d+)\s+maximum resident set size/.exec(log)?.[1]) / 1e6 : Number(/Maximum resident set size \(kbytes\): (\d+)/.exec(log)?.[1]) / 1e3;
  return { wallS, rssMB, log: logFile };
}

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex').slice(0, 16);

/** The code every cell build runs: a change here invalidates every cell's cached tiles. */
async function codeHash(): Promise<string> {
  const files = ['scripts/build-map.ts', 'scripts/area.ts', 'scripts/data/osm-parks.json', 'pnpm-lock.yaml'];
  for (const name of (await readdir(new URL('scripts/lib/', REPO))).sort()) if (name.endsWith('.ts')) files.push(`scripts/lib/${name}`);
  const h = createHash('sha256');
  for (const f of files) if (existsSync(new URL(f, REPO))) h.update(f).update(await readFile(new URL(f, REPO)));
  return h.digest('hex').slice(0, 16);
}

/** `osmium extract` of the metro clip for a rect + halo, the same strategy as scripts/metro-cells.ts. */
async function extract(rect: Rect, file: URL): Promise<void> {
  if (existsSync(file)) return;
  const [west, north] = unproject(rect.x0, rect.z0);
  const [east, south] = unproject(rect.x1, rect.z1);
  const child = spawn('osmium', ['extract', '--overwrite', '-s', 'smart', '-S', 'types=multipolygon', '-b', `${west},${south},${east},${north}`, '-o', fileURLToPath(file), fileURLToPath(METRO_PBF)], { stdio: 'inherit' });
  const [code] = (await once(child, 'close')) as [number | null];
  if (code !== 0) throw new Error(`osmium extract exited ${code}`);
}

// ---------- corridors: bridge structures a cell must see whole ----------
/** A deck lands on streets past its last bridge way: the solve reads this much ground beyond it. */
const LANDING_M = 150;
/**
 * Plan grid (m) a structure's ways are rasterised on, sampled every half cell: two long structures
 * are solved together only where they meet on it (deckGroups).
 */
const STRUCTURE_CELL = 50;
const structureCell = (x: number, z: number) => (Math.floor(x / STRUCTURE_CELL) + 4096) * 8192 + Math.floor(z / STRUCTURE_CELL) + 4096;
interface Corridor { name: string; ways: number; ids: number[]; x0: number; z0: number; x1: number; z1: number; cells: number[] }

/**
 * Every bridge structure in METRO: drivable bridge ways chained by shared nodes, with their
 * extent. The deck solve (streets.ts layDecks) pins a deck to both of its landings, so a cell that
 * sees part of a structure would solve a different deck from its neighbour. A global pass, once
 * per metro PBF: data/cache/metro/build/corridors.json.
 */
async function corridors(): Promise<Corridor[]> {
  const file = new URL('corridors.json', BUILD_CACHE);
  if (existsSync(file)) {
    const cached = JSON.parse(await readFile(file, 'utf8')) as Corridor[];
    // A pass from before the metro deck solve kept no way ids, and one from before deckGroups no cells.
    if (cached.every((c) => c.ids && c.cells)) return cached;
  }
  const t0 = performance.now();
  const bridge = (t: Record<string, string>) => !!t.highway && !!t.bridge && t.bridge !== 'no';
  const osm = loadOsmPbf(fileURLToPath(METRO_PBF), { node: () => false, way: bridge, relation: () => false });
  const ways = osm.ways.filter((w) => bridge(w.tags));
  const parent = ways.map((_, i) => i);
  const find = (a: number): number => (parent[a] === a ? a : (parent[a] = find(parent[a])));
  const byNode = new Map<number, number>();
  ways.forEach((w, i) => {
    for (const id of w.nodes) {
      const j = byNode.get(id);
      if (j === undefined) byNode.set(id, i);
      else parent[find(i)] = find(j);
    }
  });
  const chains = new Map<number, Corridor & { cellSet: Set<number> }>();
  ways.forEach((w, i) => {
    const root = find(i);
    const c = chains.get(root) ?? { name: '', ways: 0, ids: [], x0: Infinity, z0: Infinity, x1: -Infinity, z1: -Infinity, cells: [], cellSet: new Set<number>() };
    c.ways++;
    c.ids.push(w.id);
    if (!c.name) c.name = w.tags['bridge:name'] ?? w.tags.name ?? '';
    let prev: [number, number] | undefined;
    for (const id of w.nodes) {
      const p = osm.nodes.get(id);
      if (!p) continue;
      c.x0 = Math.min(c.x0, p[0]); c.z0 = Math.min(c.z0, p[1]);
      c.x1 = Math.max(c.x1, p[0]); c.z1 = Math.max(c.z1, p[1]);
      const steps = prev ? Math.ceil(Math.hypot(p[0] - prev[0], p[1] - prev[1]) / (STRUCTURE_CELL / 2)) : 0;
      for (let k = 0; k <= steps; k++) {
        const t = steps ? k / steps : 1;
        c.cellSet.add(structureCell(prev ? prev[0] + (p[0] - prev[0]) * t : p[0], prev ? prev[1] + (p[1] - prev[1]) * t : p[1]));
      }
      prev = p;
    }
    chains.set(root, c);
  });
  const list: Corridor[] = [...chains.values()].filter((c) => Number.isFinite(c.x0)).map(({ cellSet, ...c }) => ({ ...c, cells: [...cellSet].sort((a, b) => a - b) }));
  await mkdir(BUILD_CACHE, { recursive: true });
  await writeFile(file, JSON.stringify(list));
  console.log(`corridors: ${list.length} bridge structures from ${ways.length} ways in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  return list;
}

/**
 * I-5/I-90 and the ramps flooded from them (streets.ts freewayRoads: jersey walls, freeway lamps),
 * decided once over the whole metro like the corridors: a ramp can meet the freeway only outside
 * a cell's read area. data/cache/metro/build/freeways.json, handed to every cell build as MAP_FREEWAYS.
 */
async function freeways(): Promise<URL> {
  const file = new URL('freeways.json', BUILD_CACHE);
  if (existsSync(file)) return file;
  const freeway = (t: Record<string, string>) => /^(motorway|trunk)(_link)?$/.test(t.highway ?? '');
  const osm = loadOsmPbf(fileURLToPath(METRO_PBF), { node: () => false, way: freeway, relation: () => false });
  const ids = freewayWays(osm.ways.filter((w) => freeway(w.tags)));
  await mkdir(BUILD_CACHE, { recursive: true });
  await writeFile(file, JSON.stringify([...ids]));
  console.log(`freeways: ${ids.size} I-5/I-90 ways and ramps`);
  return file;
}

/**
 * A structure some piece that sees it cannot read whole: its deck and landings reach more than
 * CORRIDOR_HALO_M past a cell that sees it (the West Seattle Bridge, SR 99's viaduct, the I-5
 * viaducts), or past the core's AREA, whose grid cannot grow (South Lander St, the I-5 ramps at
 * the core's south edge). Decided over the whole lattice, not per piece, so every piece agrees:
 * each one lays the structure's metro deck solve (`solveDecks`) rather than solving it from its
 * own view or growing for it.
 */
function isLong(c: Corridor): boolean {
  const need = { x0: c.x0 - LANDING_M, z0: c.z0 - LANDING_M, x1: c.x1 + LANDING_M, z1: c.z1 + LANDING_M };
  const [ax0, az0] = project(AREA.west, AREA.north);
  const [ax1, az1] = project(AREA.east, AREA.south);
  const seenByCore = c.x1 >= ax0 && c.x0 <= ax1 && c.z1 >= az0 && c.z0 <= az1;
  if (seenByCore && (need.x0 < ax0 || need.z0 < az0 || need.x1 > ax1 || need.z1 > az1)) return true;
  const lo = cellOf(c.x0 - HALO_M, c.z0 - HALO_M);
  const hi = cellOf(c.x1 + HALO_M, c.z1 + HALO_M);
  for (let j = lo.j; j <= hi.j; j++) {
    for (let i = lo.i; i <= hi.i; i++) {
      const o = cellAt(i, j);
      if (Math.max(o.x0 - need.x0, o.z0 - need.z0, need.x1 - o.x1, need.z1 - o.z1) > CORRIDOR_HALO_M) return true;
    }
  }
  return false;
}

/**
 * The rectangle a cell build must read: the owner plus HALO_M, grown to hold every bridge
 * structure that reaches into it, plus its landings. A long structure (isLong) is laid from the
 * metro deck solve instead, and named.
 */
async function readArea(owner: Rect): Promise<{ rect: Rect; grown: string[]; solved: string[] }> {
  const rect = { x0: owner.x0 - HALO_M, z0: owner.z0 - HALO_M, x1: owner.x1 + HALO_M, z1: owner.z1 + HALO_M };
  const grown: string[] = [];
  const solved: string[] = [];
  for (const c of await corridors()) {
    if (c.x1 < rect.x0 || c.x0 > rect.x1 || c.z1 < rect.z0 || c.z0 > rect.z1) continue;
    if (isLong(c)) {
      solved.push(`${c.name || 'unnamed'} (${c.ways} ways)`);
      continue;
    }
    const need = { x0: c.x0 - LANDING_M, z0: c.z0 - LANDING_M, x1: c.x1 + LANDING_M, z1: c.z1 + LANDING_M };
    if (need.x0 >= rect.x0 && need.z0 >= rect.z0 && need.x1 <= rect.x1 && need.z1 <= rect.z1) continue;
    rect.x0 = Math.min(rect.x0, need.x0); rect.z0 = Math.min(rect.z0, need.z0);
    rect.x1 = Math.max(rect.x1, need.x1); rect.z1 = Math.max(rect.z1, need.z1);
    grown.push(`${c.name || 'unnamed'} (${c.ways} ways)`);
  }
  return { rect, grown, solved };
}

/**
 * Long structures solved in one pass because they meet: one crosses over or under the other, or
 * they run within a structure cell of each other (the West Seattle Bridge over SR 99's ramps), so
 * each one's clearances read the other's decks. Merging on padded extents instead chained the Ship
 * Canal Bridge, Portage Bay and SR 520 into one 44.5 km² solve.
 */
interface DeckGroup { members: Corridor[]; rect: Rect }

async function deckGroups(): Promise<DeckGroup[]> {
  const long = (await corridors()).filter(isLong);
  const parent = long.map((_, i) => i);
  const find = (a: number): number => (parent[a] === a ? a : (parent[a] = find(parent[a])));
  const byCell = new Map<number, number[]>();
  long.forEach((c, i) => {
    for (const cell of c.cells) {
      const list = byCell.get(cell);
      if (list) list.push(i);
      else byCell.set(cell, [i]);
    }
  });
  long.forEach((c, i) => {
    for (const cell of c.cells) {
      for (const d of [-8193, -8192, -8191, -1, 0, 1, 8191, 8192, 8193]) for (const j of byCell.get(cell + d) ?? []) parent[find(i)] = find(j);
    }
  });
  const groups = new Map<number, Corridor[]>();
  long.forEach((c, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), c]));
  return [...groups.values()].map((members) => ({ members, rect: rectOf(members) }));
}

/** The metro inputs a deck solve reads besides the code: the PBF, the freeway set and the DEM tiles. */
let metroInputsSha: string | null = null;
async function metroInputs(): Promise<string> {
  metroInputsSha ??= sha([await readFile(METRO_PBF), await readFile(await freeways()), await readFile(new URL('data/cache/metro/metro-dem.json', REPO))].map(sha).join());
  return metroInputsSha;
}

/**
 * One long-structure group's decks: build-map.ts over the whole group, its landings and a halo
 * (so its streets read as any cell's do), with the cells' rules (MAP_OWNER, on the tiles around
 * the group) and stopped after the street layout (MAP_DECKS_OUT). Cached in
 * data/cache/metro/build/decks/ under the code, the ways and the metro inputs.
 */
async function solveDecks(group: DeckGroup, code: string): Promise<URL> {
  const ids = group.members.flatMap((c) => c.ids).sort((a, b) => a - b);
  const key = sha(JSON.stringify({ code, ids, inputs: await metroInputs() }));
  const dir = new URL('decks/', BUILD_CACHE);
  const file = new URL(`${key}.json`, dir);
  if (existsSync(file)) return file;
  const pad = LANDING_M + HALO_M;
  const r = group.rect;
  const grid = cellGrid({ x0: r.x0 - pad, z0: r.z0 - pad, x1: r.x1 + pad, z1: r.z1 + pad }, { x: CORE_X0, z: CORE_Z0 }, 0);
  const tile = (v: number, round: (n: number) => number) => round(v / STREAM_TILE_M) * STREAM_TILE_M;
  const cache = new URL(`${key}/`, dir);
  await mkdir(cache, { recursive: true });
  const osm = new URL(`${key}.osm.pbf`, dir);
  await extract(grid, osm);
  const ways = new URL(`${key}.ways.json`, dir);
  await writeFile(ways, JSON.stringify(ids));
  const out = new URL(`decks-${key}/`, OUT);
  await mkdir(out, { recursive: true });
  const [west, north] = unproject(grid.x0, grid.z0);
  const [east, south] = unproject(grid.x1, grid.z1);
  const t = await timed(process.execPath, ['--import', 'tsx', 'scripts/build-map.ts'], {
    MAP_GRID: [grid.x0, grid.z0, grid.x1, grid.z1].join(','),
    MAP_AREA: [south, west, north, east].join(','),
    MAP_OWNER: [tile(r.x0, Math.floor), tile(r.z0, Math.floor), tile(r.x1, Math.ceil), tile(r.z1, Math.ceil)].join(','),
    MAP_OUT: fileURLToPath(out),
    MAP_HEIGHT_RANGE: HEIGHT_RANGE,
    MAP_CACHE: fileURLToPath(cache),
    MAP_OSM_PBF: fileURLToPath(osm),
    MAP_DEM: 'metro',
    MAP_FREEWAYS: fileURLToPath(await freeways()),
    MAP_DECKS_OUT: fileURLToPath(file),
    MAP_DECKS_WAYS: fileURLToPath(ways),
  }, fileURLToPath(new URL('build.log', out)));
  const km2 = ((grid.x1 - grid.x0) * (grid.z1 - grid.z0)) / 1e6;
  console.log(`decks: ${[...new Set(group.members.map((c) => c.name || 'unnamed'))].join(', ')} (${ids.length} ways) solved over ${km2.toFixed(1)} km2 in ${t.wallS.toFixed(1)} s, ${t.rssMB.toFixed(0)} MB peak RSS (log ${t.log})`);
  return file;
}

/** The metro deck solves of every long structure a build reads, as one MAP_DECKS file in its cache dir; null when it reads none. */
async function decksFor(cache: URL, grid: Rect, code: string): Promise<URL | null> {
  const decks: MetroDecks = {};
  let any = false;
  for (const group of await deckGroups()) {
    if (!group.members.some((c) => c.x1 >= grid.x0 && c.x0 <= grid.x1 && c.z1 >= grid.z0 && c.z0 <= grid.z1)) continue;
    Object.assign(decks, JSON.parse(await readFile(await solveDecks(group, code), 'utf8')) as MetroDecks);
    any = true;
  }
  if (!any) return null;
  const file = new URL('decks.json', cache);
  await writeFile(file, JSON.stringify(decks));
  return file;
}

/** Prepare one build's cache dir and environment. */
async function plan(name: string, owner: Rect, cellPbf: URL, spawnAt: string | undefined) {
  const area = await readArea(owner);
  const grid = cellGrid(area.rect, { x: CORE_X0, z: CORE_Z0 }, 0);
  let osm = cellPbf;
  if (area.grown.length) {
    // The cell's own extract covers only owner + HALO_M; a grown read area gets its own.
    osm = new URL(`${name}-corridor.osm.pbf`, BUILD_CACHE);
    await extract(grid, osm);
    console.log(`${name}: read area grown for ${area.grown.join(', ')}`);
  }
  if (area.solved.length) console.log(`${name}: laid from the metro deck solve: ${area.solved.join(', ')}`);
  const [west, north] = unproject(grid.x0, grid.z0);
  const [east, south] = unproject(grid.x1, grid.z1);
  const cache = new URL(`${name}/`, BUILD_CACHE);
  await mkdir(cache, { recursive: true });
  // The building fetch keeps its lidar/NAIP/assessor work files under <cache>/buildings/; all cells
  // share one copy so a neighbour's halo re-reads local LAZ instead of downloading it again.
  await mkdir(new URL('buildings/', BUILD_CACHE), { recursive: true });
  if (!existsSync(new URL('buildings', cache))) await symlink('../buildings', new URL('buildings', cache));
  const out = new URL(`${name}/`, OUT);
  await mkdir(out, { recursive: true });
  // The map's edge along the owner's sides.
  const edges = openEdges(owner, MAP_CELLS.map(([i, j]) => cellAt(i, j)).filter((c) => c.x0 < owner.x0 || c.x1 > owner.x1 || c.z0 < owner.z0 || c.z1 > owner.z1));
  const env: Record<string, string> = {
    MAP_GRID: [grid.x0, grid.z0, grid.x1, grid.z1].join(','),
    MAP_AREA: [south, west, north, east].join(','),
    MAP_OWNER: [owner.x0, owner.z0, owner.x1, owner.z1].join(','),
    MAP_OUT: fileURLToPath(out),
    MAP_HEIGHT_RANGE: HEIGHT_RANGE,
    MAP_TREE_KEEP: TREE_KEEP,
    // The join inputs (join.bin) assemble redoes the district split and overview from.
    MAP_JOIN: '1',
    MAP_CACHE: fileURLToPath(cache),
    MAP_OSM_PBF: fileURLToPath(osm),
    MAP_DEM: 'metro',
    MAP_FREEWAYS: fileURLToPath(await freeways()),
    ...(edges.length ? { MAP_EDGES: edges.map((e) => e.join(',')).join(';') } : {}),
    ...(spawnAt ? { MAP_SPAWN: spawnAt } : {}),
  };
  return { grid, cache, out, env, osm, edges };
}

async function build(name: string, owner: Rect, cellPbf: URL, spawnAt: string | undefined, code: string): Promise<Built> {
  const { grid, cache, out, env, osm, edges } = await plan(name, owner, cellPbf, spawnAt);
  const decks = await decksFor(cache, grid, code);
  if (decks) env.MAP_DECKS = fileURLToPath(decks);
  const t = await timed(process.execPath, ['--import', 'tsx', 'scripts/build-map.ts'], env, fileURLToPath(new URL('build.log', out)));
  // Content hashes: inputs decide whether a cached cell is still valid, tile hashes what changed.
  const inputs: Record<string, string> = { code };
  inputs.osm = sha(await readFile(osm));
  inputs.freeways = sha(await readFile(new URL('freeways.json', BUILD_CACHE)));
  if (decks) inputs.decks = sha(await readFile(decks));
  const measured = new URL('buildings.bin', cache);
  inputs.buildings = existsSync(measured) ? sha(await readFile(measured)) : 'none';
  inputs.dem = 'metro-dem ' + sha(await readFile(new URL('data/cache/metro/metro-dem.json', REPO), 'utf8'));
  inputs.edges = env.MAP_EDGES ?? 'none';
  const tiles: { id: string; gz: number; sha: string }[] = [];
  for (const f of (await readdir(new URL('tiles/', out))).sort()) {
    if (!f.endsWith('.bin.gz')) continue;
    const gz = await readFile(new URL(`tiles/${f}`, out));
    tiles.push({ id: f.replace('.bin.gz', ''), gz: gz.length, sha: sha(gz) });
  }
  const manifest = {
    name, owner, grid, haloM: HALO_M, edges, inputs, key: sha(JSON.stringify(inputs)),
    wallS: t.wallS, rssMB: Math.round(t.rssMB), tiles, tileGzMB: tiles.reduce((s, x) => s + x.gz, 0) / 1e6,
  };
  await writeFile(new URL('cell.json', out), JSON.stringify(manifest, null, 1));
  console.log(`${name}: ${t.wallS.toFixed(1)} s wall, ${t.rssMB.toFixed(0)} MB peak RSS, ${tiles.length} tiles ${manifest.tileGzMB.toFixed(2)} MB gzip (log ${t.log})`);
  return { name, owner, grid, wallS: t.wallS, rssMB: t.rssMB, log: t.log };
}

async function runCells(): Promise<void> {
  const jobs = Number(flag('jobs') ?? 1);
  const code = await codeHash();
  const todo = cellArgs().map(([i, j]) => cellAt(i, j));
  await withLock(`cell ${todo.map((c) => `${c.i},${c.j}`).join(' ')}`, async () => {
    const queue = todo.slice();
    const t0 = performance.now();
    await Promise.all(Array.from({ length: jobs }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        const pbf = new URL(`c-${c.i}-${c.j}.osm.pbf`, CELL_PBF);
        if (!existsSync(pbf)) throw new Error(`${fileURLToPath(pbf)} missing: pnpm -s exec tsx scripts/metro-cells.ts`);
        await build(`c-${c.i}-${c.j}`, c, pbf, flag('spawn'), code);
      }
    }));
    console.log(`${todo.length} cells on ${jobs} worker(s) in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  });
}

/** The rectangle of cells from the first to the last argument, with its own OSM extract. */
async function unionTarget() {
  const [[i0, j0], [i1, j1]] = cellArgs();
  const cells: Cell[] = [];
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) cells.push(cellAt(i, j));
  const owner = rectOf(cells);
  const name = `u-${i0}-${j0}_${i1}-${j1}`;
  const pbf = new URL(`${name}.osm.pbf`, BUILD_CACHE);
  await mkdir(BUILD_CACHE, { recursive: true });
  await extract({ x0: owner.x0 - HALO_M, z0: owner.z0 - HALO_M, x1: owner.x1 + HALO_M, z1: owner.z1 + HALO_M }, pbf);
  return { name, owner, pbf };
}

async function runUnion(): Promise<void> {
  const { name, owner, pbf } = await unionTarget();
  await withLock(`union ${name}`, () => codeHash().then((code) => build(name, owner, pbf, flag('spawn'), code)));
}

/**
 * Lidar heights, roof shapes/colours and assessor records for each cell's read rect (buildings.bin),
 * or with --union for the union's (the seam reference measures its own, as a whole-map build would).
 */
async function runBuildings(): Promise<void> {
  const targets = flag('union') === 'yes'
    ? [await unionTarget()]
    : cellArgs().map(([i, j]) => ({ name: `c-${i}-${j}`, owner: cellAt(i, j) as Rect, pbf: new URL(`c-${i}-${j}.osm.pbf`, CELL_PBF) }));
  for (const { name, owner, pbf } of targets) {
    const { env, cache } = await plan(name, owner, pbf, undefined);
    const t = await timed(process.execPath, ['--import', 'tsx', 'scripts/fetch-data.ts'], { ...env, MAP_FETCH: 'buildings' }, fileURLToPath(new URL('fetch.log', cache)));
    console.log(`${name} buildings: ${t.wallS.toFixed(0)} s, ${t.rssMB.toFixed(0)} MB peak RSS (log ${t.log})`);
  }
}

/**
 * The core's metro inputs, relative to data/cache/metro/: what `core` reads besides data/cache's
 * region, far-field and buildings.bin, and what `scripts/data.sh metro-publish` ships with the
 * pinned cells (listed in CORE_INPUTS, one path per line).
 */
const METRO_CACHE = new URL('data/cache/metro/', REPO);
const CORE_CACHE = new URL('core/', BUILD_CACHE);
const CORE_INPUTS = new URL('inputs.txt', CORE_CACHE);

/**
 * The core as a piece of a joined map: AREA, its highway region, far field and spawn, built from
 * what the cells read (an `osmium extract` of the metro PBF over AREA, the metro DEM, the metro
 * freeway set and the metro deck solves of every long structure in it), with the cells' fixed
 * height quantization and tree keep, and the join inputs written beside the map (scratch/metro/core/).
 * With the metro PBF at hand the inputs are made here; without it (CI) they are the pulled ones.
 */
async function runCore(): Promise<void> {
  const out = new URL('core/', OUT);
  await mkdir(out, { recursive: true });
  await withLock('core', async () => {
    const osm = new URL('core.osm.pbf', CORE_CACHE);
    const decksFile = new URL('decks.json', CORE_CACHE);
    const rel = (u: URL) => fileURLToPath(u).slice(fileURLToPath(METRO_CACHE).length);
    if (existsSync(METRO_PBF)) {
      await mkdir(CORE_CACHE, { recursive: true });
      const [x0, z0] = project(AREA.west, AREA.north);
      const [x1, z1] = project(AREA.east, AREA.south);
      // Overpass's query was AREA's bounding box; the PBF extract of the same box completes its ways and multipolygons.
      await rm(osm, { force: true });
      await extract({ x0, z0, x1, z1 }, osm);
      const decks = await decksFor(CORE_CACHE, { x0, z0, x1, z1 }, await codeHash());
      if (!decks) await rm(decksFile, { force: true });
      const dem = JSON.parse(await readFile(new URL('metro-dem.json', METRO_CACHE), 'utf8')) as { tiles: { file: string; bbox: [number, number, number, number] }[] };
      // The tiles build-map.ts loadDem reads: those meeting the grid and a 2 m sample around it.
      const [west, north] = unproject(x0 - 4, z0 - 4);
      const [east, south] = unproject(x1 + 4, z1 + 4);
      const tiles = dem.tiles.filter(({ bbox: [w, s, e, n] }) => w <= east && e >= west && s <= north && n >= south).map((t) => t.file);
      await writeFile(CORE_INPUTS, [rel(osm), ...(decks ? [rel(decksFile)] : []), rel(await freeways()), 'metro-dem.json', ...tiles].join('\n') + '\n');
    }
    const listed = (await readFile(CORE_INPUTS, 'utf8')).split('\n').filter(Boolean);
    const missing = listed.filter((f) => !existsSync(new URL(f, METRO_CACHE)));
    if (missing.length) throw new Error(`core inputs missing under data/cache/metro: ${missing.join(' ')} (scripts/data.sh metro-pull)`);
    const env: Record<string, string> = {
      MAP_OUT: fileURLToPath(out),
      MAP_HEIGHT_RANGE: HEIGHT_RANGE,
      MAP_TREE_KEEP: TREE_KEEP,
      MAP_JOIN: '1',
      MAP_OSM_PBF: fileURLToPath(osm),
      MAP_DEM: 'metro',
      MAP_FREEWAYS: fileURLToPath(new URL('freeways.json', BUILD_CACHE)),
      ...(listed.includes(rel(decksFile)) ? { MAP_DECKS: fileURLToPath(decksFile) } : {}),
    };
    const t = await timed(process.execPath, ['--import', 'tsx', 'scripts/build-map.ts'], env, fileURLToPath(new URL('build.log', out)));
    const inputs = Object.fromEntries(await Promise.all(listed.filter((f) => !f.endsWith('.tif')).map(async (f) => [f, sha(await readFile(new URL(f, METRO_CACHE)))])));
    await writeFile(new URL('cell.json', out), JSON.stringify({ name: 'core', owner: null, inputs, wallS: t.wallS, rssMB: Math.round(t.rssMB) }, null, 1));
    console.log(`core: ${t.wallS.toFixed(1)} s wall, ${t.rssMB.toFixed(0)} MB peak RSS (log ${t.log})`);
  });
}

// ---------- assembly ----------
type Vec3 = [number, number, number];
interface Grid { cols: number; rows: number; cell: number; x0: number; z0: number }
interface TileEntry { id: string; x: number; z: number; bytes: number }
interface ChunkEntry { id: string; i: number; j: number; bytes: number }
/** The parts of a piece's map.json the join reads (the rest is the core's and copied as is). */
interface PieceMeta {
  terrain: Grid & { y0: number; yScale: number };
  coarse: Grid;
  ground: Grid;
  shoreGrid: Grid;
  tiles: { size: number; list: TileEntry[] };
  vector: { size: number; x0: number; z0: number; list: ChunkEntry[] };
  spawn: { x: number; z: number; yaw: number };
  [key: string]: unknown;
}
/** build-map.ts writes join.bin under MAP_JOIN: the inputs of the split and the overview. */
interface JoinHeader {
  grid: Grid;
  coarse: { cols: number; rows: number; view: BufferView };
  ground: { cols: number; rows: number; view: BufferView };
  shore: { cols: number; rows: number; view: BufferView };
  graph: RouteGraphData;
  places: { name: string; node: number }[];
  streets: StreetNetwork;
  signals: [number, number][];
  lakes: [number, number][][];
}
interface Piece {
  name: string;
  dir: URL;
  /** The cell square it owns; null for the core, which owns everything no cell does. */
  owner: Rect | null;
  /** The stretches of its sides it closed with barricades as the map's edge (openEdges). */
  edges: Segment[];
  meta: PieceMeta;
  join: JoinHeader;
  coarse: Uint16Array;
  ground: Uint8Array;
  shore: Uint8Array;
}

async function readPiece(name: string): Promise<Piece> {
  const dir = new URL(`${name}/`, OUT);
  const manifest = JSON.parse(await readFile(new URL('cell.json', dir), 'utf8')) as { owner: Rect | null; edges?: Segment[] };
  const meta = JSON.parse(await readFile(new URL('map.json', dir), 'utf8')) as PieceMeta;
  const file = await readFile(new URL('join.bin', dir));
  const bin = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
  const { header: join, base } = openContainer<JoinHeader>(bin);
  const owner = manifest.owner ? { x0: manifest.owner.x0, z0: manifest.owner.z0, x1: manifest.owner.x1, z1: manifest.owner.z1 } : null;
  return {
    name, dir, owner, meta, join, edges: manifest.edges ?? [],
    coarse: viewOf<Uint16Array>(bin, join.coarse.view, base),
    ground: viewOf<Uint8Array>(bin, join.ground.view, base),
    shore: viewOf<Uint8Array>(bin, join.shore.view, base),
  };
}

const inRect = (r: Rect, x: number, z: number) => x >= r.x0 && x < r.x1 && z >= r.z0 && z < r.z1;

/** How far (m) a fare stop may move onto the joined graph: routes.ts HOME_SNAP. */
const PLACE_RESNAP_M = 80;
/**
 * How far (m, planar) the far end of a hop crossing a piece line may be from the neighbour's node
 * it lands on. Junctions are OSM nodes at the same position in both builds; resampled centreline
 * points are counted from a road's clipped start, which differs between builds, so they land up
 * to half a ROUTE_STEP (8 m) apart.
 */
const RESOLVE_M = 6;
/** ... and how far apart in height: a hop never lands on the road over or under it. */
const RESOLVE_DY = 2.5;

/**
 * Join the pieces' route graphs into one. Each piece's graph covers its halo too; a node is taken
 * from the piece that owns its position, and an edge from the piece that owns its first node. The
 * far end of an edge that crosses a piece line is found in the neighbour by position: exactly
 * (OSM junctions, rounded to the centimetre) or else the nearest node within RESOLVE_M.
 * Islands are dropped here, once the pieces are joined (each keeps all of its nodes).
 */
export function joinGraphs(pieces: { owns: (x: number, z: number) => boolean; graph: RouteGraphData; places: { name: string; node: number }[] }[], spawn: { x: number; z: number }) {
  const key = (p: Vec3) => `${p[0]},${p[2]}`;
  const nodes: Vec3[] = [];
  const speed: number[] = [];
  const index = new Map<string, number>();
  const BUCKET = 8;
  const buckets = new Map<string, number[]>();
  const bucketKey = (x: number, z: number) => `${Math.floor(x / BUCKET)},${Math.floor(z / BUCKET)}`;
  for (const { owns, graph } of pieces) {
    graph.nodes.forEach((p, i) => {
      if (!owns(p[0], p[2]) || index.has(key(p))) return;
      index.set(key(p), nodes.length);
      const bk = bucketKey(p[0], p[2]);
      const list = buckets.get(bk) ?? [];
      list.push(nodes.length);
      buckets.set(bk, list);
      nodes.push(p);
      speed.push(graph.speed?.[i] ?? 0);
    });
  }
  const nearest = (p: Vec3) => {
    let at = -1;
    let best = RESOLVE_M;
    const bx = Math.floor(p[0] / BUCKET);
    const bz = Math.floor(p[2] / BUCKET);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const n of buckets.get(`${bx + dx},${bz + dz}`) ?? []) {
          const q = nodes[n];
          const d = Math.hypot(q[0] - p[0], q[2] - p[2]);
          if (d < best && Math.abs(q[1] - p[1]) < RESOLVE_DY) { best = d; at = n; }
        }
      }
    }
    return at;
  };
  const edges = new Set<string>();
  let crossing = 0;
  let snapped = 0;
  const unresolved: string[] = [];
  for (const { owns, graph } of pieces) {
    for (const [a, b] of graph.edges) {
      const pa = graph.nodes[a];
      const pb = graph.nodes[b];
      if (!owns(pa[0], pa[2])) continue;
      let ib = index.get(key(pb));
      if (ib === undefined) {
        ib = nearest(pb);
        if (ib < 0) {
          unresolved.push(`${pb[0].toFixed(1)},${pb[2].toFixed(1)}`);
          continue;
        }
        snapped++;
      }
      if (!owns(pb[0], pb[2])) crossing++;
      const ia = index.get(key(pa))!;
      if (ia !== ib) edges.add(`${ia},${ib}`);
    }
  }
  // Islands are a global decision: the pieces kept every node (routes.ts), the joined graph keeps
  // its largest connected component, rooted at its node nearest the spawn.
  const adjacency = nodes.map(() => [] as number[]);
  const edgeList = [...edges].map((e) => e.split(',').map(Number) as [number, number]);
  for (const [a, b] of edgeList) {
    adjacency[a].push(b);
    adjacency[b].push(a);
  }
  const component = new Int32Array(nodes.length).fill(-1);
  const sizes: number[] = [];
  for (let s = 0; s < nodes.length; s++) {
    if (component[s] >= 0) continue;
    const id = sizes.length;
    component[s] = id;
    const stack = [s];
    let size = 0;
    while (stack.length) {
      const v = stack.pop()!;
      size++;
      for (const w of adjacency[v]) if (component[w] < 0) { component[w] = id; stack.push(w); }
    }
    sizes.push(size);
  }
  const largest = sizes.indexOf(Math.max(...sizes));
  const remap = new Map<number, number>();
  const order: number[] = [];
  let root = -1;
  let best = Infinity;
  nodes.forEach((p, i) => {
    if (component[i] !== largest) return;
    remap.set(i, order.push(i) - 1);
    const d = Math.hypot(p[0] - spawn.x, p[2] - spawn.z);
    if (d < best) { best = d; root = i; }
  });
  const graph: RouteGraphData = { nodes: order.map((i) => nodes[i]), edges: [], speed: order.map((i) => speed[i]) };
  for (const [a, b] of edgeList) if (remap.has(a) && remap.has(b)) graph.edges.push([remap.get(a)!, remap.get(b)!]);
  // Places: one stop per name and per node, as buildRoutes' `taken` keeps within one build. A
  // place whose node the joined graph dropped (another piece owns it, or a parking-lot island)
  // moves to the nearest kept node within PLACE_RESNAP_M, as buildRoutes would have snapped it.
  const places: { name: string; node: number }[] = [];
  const names = new Set<string>();
  const taken = new Set<number>();
  let lost = 0;
  let moved = 0;
  const nearestKept = (p: Vec3) => {
    let at = -1;
    let d = PLACE_RESNAP_M;
    graph.nodes.forEach((q, i) => {
      const e = Math.hypot(q[0] - p[0], q[2] - p[2]);
      if (e < d && !taken.has(i)) { d = e; at = i; }
    });
    return at;
  };
  for (const piece of pieces) {
    for (const p of piece.places) {
      if (names.has(p.name)) continue;
      const at = piece.graph.nodes[p.node];
      let node = remap.get(index.get(key(at)) ?? -1);
      if (node === undefined || taken.has(node)) {
        const near = nearestKept(at);
        if (near < 0) { lost++; continue; }
        node = near;
        moved++;
      }
      names.add(p.name);
      taken.add(node);
      places.push({ name: p.name, node });
    }
  }
  const spawnAt = root >= 0 && best > 1 ? nodes[root] : null;
  return { graph, places, spawnAt, audit: { nodes: nodes.length, kept: graph.nodes.length, edges: graph.edges.length, crossing, snapped, unresolved, lostPlaces: lost, movedPlaces: moved } };
}

/** Mirrors src/streamtiles.ts RESIDENT_RADIUS: the tiles and districts the first drive carries. */
const RESIDENT_RADIUS = 800;

/**
 * A streamed map from pieces: today's core (`metro-build.ts core`) and any cells
 * (`metro-build.ts cell`), in the same format a whole-map build writes. Each cell owns its 2 km
 * square and the core owns everything else, so every stream tile, vector chunk, sign atlas, route
 * node, street and signal pole comes from exactly one piece. What spans pieces is redone over the
 * joined map: the route graph (joinGraphs), the district split and backbone, and the 16 m overview
 * rasters (every piece samples them on the core's lattice: lib/tiling.ts GRID_LATTICE). The far
 * field and the highway region are the core's; the far field is cut away over the cells
 * (meta.farHoles, src/farfield.ts).
 */
async function assemble(): Promise<void> {
  const [, name, ...pieceNames] = args.filter((a) => !a.startsWith('--'));
  const t0 = performance.now();
  const out = new URL(`${name}/map/`, OUT);
  await rm(out, { recursive: true, force: true });
  for (const dir of ['tiles/', 'vector/', 'signs/']) await mkdir(new URL(dir, out), { recursive: true });
  const pieces = await Promise.all(pieceNames.map(readPiece));
  const cells = pieces.filter((p) => p.owner);
  const cores = pieces.filter((p) => !p.owner);
  if (cores.length > 1) throw new Error('only one piece may be the core');
  const core = cores[0] ?? null;
  const base = core ?? pieces[0];
  const pieceAt = (x: number, z: number) => cells.find((p) => inRect(p.owner!, x, z)) ?? core;
  const owns = (piece: Piece) => (x: number, z: number) => pieceAt(x, z) === piece;
  for (const p of pieces) {
    const t = p.meta.terrain;
    if (t.y0 !== base.meta.terrain.y0 || t.yScale !== base.meta.terrain.yScale) throw new Error(`${p.name}: height quantization differs from ${base.name}'s (MAP_HEIGHT_RANGE)`);
    if ((p.join.grid.x0 - base.join.grid.x0) % base.meta.coarse.cell || (p.join.grid.z0 - base.join.grid.z0) % base.meta.coarse.cell) {
      throw new Error(`${p.name}: grid origin off the ${base.meta.coarse.cell} m overview lattice (lib/tiling.ts GRID_LATTICE)`);
    }
  }
  // A cell closes the roads on the sides it was built to face the edge of the map with: joined
  // with other neighbours, it would barricade a live road or leave one running off the world.
  for (const p of cells) {
    const want = openEdges(p.owner!, cells.filter((c) => c !== p).map((c) => c.owner!));
    if (JSON.stringify(want) !== JSON.stringify(p.edges)) {
      throw new Error(`${p.name}: built with the map edge ${JSON.stringify(p.edges)}, but joined here its edge is ${JSON.stringify(want)}: list the joined cells in MAP_CELLS and rebuild it`);
    }
  }
  // The gzip copy is what ships; the plain sibling exists only in a local build's output.
  const copy = async (from: URL, to: URL) => {
    await cp(`${fileURLToPath(from)}.bin.gz`, `${fileURLToPath(to)}.bin.gz`);
    if (existsSync(`${fileURLToPath(from)}.bin`)) await cp(`${fileURLToPath(from)}.bin`, `${fileURLToPath(to)}.bin`);
  };

  // Tiles, vector chunks and sign atlases: each from the piece that owns its square.
  const size = base.meta.tiles.size;
  const tiles: TileEntry[] = [];
  for (const p of pieces) {
    for (const t of p.meta.tiles.list) {
      if (pieceAt(t.x + size / 2, t.z + size / 2) !== p) continue;
      tiles.push(t);
      await copy(new URL(`tiles/${t.id}`, p.dir), new URL(`tiles/${t.id}`, out));
    }
  }
  tiles.sort((a, b) => a.z - b.z || a.x - b.x);
  const lattice = base.meta.vector;
  const centre = (i: number, j: number) => [lattice.x0 + (i + 0.5) * lattice.size, lattice.z0 + (j + 0.5) * lattice.size] as const;
  const chunks: ChunkEntry[] = [];
  let signAtlases = 0;
  for (const p of pieces) {
    for (const c of p.meta.vector.list) {
      if (pieceAt(...centre(c.i, c.j)) !== p) continue;
      chunks.push(c);
      await copy(new URL(`vector/${c.id}`, p.dir), new URL(`vector/${c.id}`, out));
    }
    if (!existsSync(new URL('signs/', p.dir))) continue;
    for (const f of await readdir(new URL('signs/', p.dir))) {
      // By the gzip copy: a pulled snapshot ships only that (scripts/data.sh metro-publish).
      const m = /^d(-?\d+)_(-?\d+)\.bin\.gz$/.exec(f);
      if (!m || pieceAt(...centre(Number(m[1]), Number(m[2]))) !== p) continue;
      await copy(new URL(`signs/${f.slice(0, -7)}`, p.dir), new URL(`signs/${f.slice(0, -7)}`, out));
      signAtlases++;
    }
  }

  // The joined 2 m grid: every piece's grid, on the core's lattice.
  const cell = base.join.grid.cell;
  const gx0 = Math.min(...pieces.map((p) => p.join.grid.x0));
  const gz0 = Math.min(...pieces.map((p) => p.join.grid.z0));
  const gx1 = Math.max(...pieces.map((p) => p.join.grid.x0 + (p.join.grid.cols - 1) * cell));
  const gz1 = Math.max(...pieces.map((p) => p.join.grid.z0 + (p.join.grid.rows - 1) * cell));
  const cols = (gx1 - gx0) / cell + 1;
  const rows = (gz1 - gz0) / cell + 1;
  // Overview rasters: each sample from the piece owning its point (clamped into that piece's
  // raster, which reproduces the edge a whole-map build clamps to outside every piece).
  const overview = <T extends Uint16Array | Uint8Array>(grid: Grid, extra: number, of: (p: Piece) => { values: T; cols: number; rows: number }, make: (n: number) => T) => {
    const ocols = Math.floor(((cols - 1) * cell) / grid.cell) + extra;
    const orows = Math.floor(((rows - 1) * cell) / grid.cell) + extra;
    const values = make(ocols * orows);
    for (let r = 0; r < orows; r++) {
      const z = gz0 + r * grid.cell;
      for (let c = 0; c < ocols; c++) {
        const x = gx0 + c * grid.cell;
        const p = pieceAt(x, z) ?? base;
        const src = of(p);
        const sc = Math.min(src.cols - 1, Math.max(0, Math.round((x - p.join.grid.x0) / grid.cell)));
        const sr = Math.min(src.rows - 1, Math.max(0, Math.round((z - p.join.grid.z0) / grid.cell)));
        values[r * ocols + c] = src.values[sr * src.cols + sc];
      }
    }
    return { grid: { ...grid, cols: ocols, rows: orows, x0: gx0, z0: gz0 }, values };
  };
  const coarse = overview(base.meta.coarse, 2, (p) => ({ values: p.coarse, cols: p.join.coarse.cols, rows: p.join.coarse.rows }), (n) => new Uint16Array(n));
  const ground = overview(base.meta.ground, 1, (p) => ({ values: p.ground, cols: p.join.ground.cols, rows: p.join.ground.rows }), (n) => new Uint8Array(n));
  const shore = overview(base.meta.shoreGrid, 1, (p) => ({ values: p.shore, cols: p.join.shore.cols, rows: p.join.shore.rows }), (n) => new Uint8Array(n));

  // Streets and signal poles: each piece's own (a street by its first point).
  const names: string[] = [];
  const roads: StreetNetwork['roads'] = [];
  const signals: { x: number; z: number }[] = [];
  for (const p of pieces) {
    const own = owns(p);
    const offset = names.length;
    names.push(...p.join.streets.names);
    for (const r of p.join.streets.roads) if (!r.p.length || own(r.p[0], r.p[1])) roads.push(r.n < 0 ? r : { ...r, n: r.n + offset });
    for (const [x, z] of p.join.signals) if (own(x, z)) signals.push({ x, z });
  }
  const streets: StreetNetwork = { names, roads };
  // Lakes: a lake is the same OSM polygon in every piece that sees it; keep one copy per extent.
  const lakes: [number, number][][] = [];
  const lakeKeys = new Set<string>();
  for (const p of pieces) {
    for (const ring of p.join.lakes) {
      const xs = ring.map((q) => q[0]);
      const zs = ring.map((q) => q[1]);
      const k = [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)].map((v) => Math.round(v / 50)).join(',');
      if (lakeKeys.has(k)) continue;
      lakeKeys.add(k);
      lakes.push(ring);
    }
  }
  const joined = joinGraphs(pieces.map((p) => ({ owns: owns(p), graph: p.join.graph, places: p.join.places })), base.meta.spawn);
  const spawn = joined.spawnAt ? { ...base.meta.spawn, x: joined.spawnAt[0], z: joined.spawnAt[2] } : base.meta.spawn;

  // map.bin and districts/: the same writers a whole-map build uses (lib/mapindex.ts).
  const bin = new BinWriter();
  packOverview(bin, { coarse: coarse.values, ground: ground.values, shore: shore.values });
  const districts = await writeDistricts(new URL('districts/', out), bin, joined.graph, joined.places, { streets, signals, terrain: { cols, rows, cell, x0: gx0, z0: gz0 } });
  const lakeRings = packLakes(lakes, bin);
  const binBytes = bin.buffer();
  const bounds = { x0: gx0, z0: gz0, x1: gx1, z1: gz1 };
  for (const road of roads) {
    for (let i = 0; i < road.p.length; i += 2) {
      bounds.x0 = Math.min(bounds.x0, road.p[i]);
      bounds.x1 = Math.max(bounds.x1, road.p[i]);
      bounds.z0 = Math.min(bounds.z0, road.p[i + 1]);
      bounds.z1 = Math.max(bounds.z1, road.p[i + 1]);
    }
  }
  const meta = {
    ...base.meta,
    terrain: { ...base.meta.terrain, cols, rows, x0: gx0, z0: gz0 },
    coarse: coarse.grid,
    ground: ground.grid,
    shoreGrid: shore.grid,
    bytes: binBytes.length,
    lakeRings,
    buffers: Object.fromEntries(Object.entries(bin.sections).filter(([n]) => !n.includes('.'))),
    tiles: { size, list: tiles },
    districts: districts.meta,
    route: districts.route,
    spawn,
    places: districts.places,
    streetBounds: bounds,
    vector: { ...lattice, list: chunks },
    // The core's far field draws the surroundings the core left out; the cells now stand there.
    farHoles: cells.map((p) => p.owner!),
  };
  const json = Buffer.from(JSON.stringify(meta));
  const jsonGz = gzipSync(json, { level: 9 });
  const binGz = gzipSync(binBytes, { level: 9 });
  await writeFile(new URL('map.json', out), json);
  await writeFile(new URL('map.json.gz', out), jsonGz);
  await writeFile(new URL('map.bin', out), binBytes);
  await writeFile(new URL('map.bin.gz', out), binGz);
  if (core) {
    for (const f of ['far.bin', 'far.bin.gz', 'region.bin', 'region.bin.gz', 'region.json', 'region.json.gz']) {
      if (existsSync(new URL(f, core.dir))) await cp(new URL(f, core.dir), new URL(f, out));
    }
  }
  const near = (x0: number, z0: number, side: number) => Math.hypot(Math.max(x0 - spawn.x, 0, spawn.x - (x0 + side)), Math.max(z0 - spawn.z, 0, spawn.z - (z0 + side))) <= RESIDENT_RADIUS;
  const residentTiles = tiles.filter((t) => near(t.x, t.z, size)).reduce((s, t) => s + t.bytes, 0);
  const residentDistricts = districts.meta.list.filter((d) => near(districts.meta.x0 + d.i * districts.meta.size, districts.meta.z0 + d.j * districts.meta.size, districts.meta.size)).reduce((s, d) => s + d.bytes, 0);
  const mb = (n: number) => (n / 1e6).toFixed(2);
  const a = joined.audit;
  console.log(districts.summary);
  console.log(
    `${name}: ${pieces.map((p) => p.name).join(' + ')}; ${tiles.length} tiles, ${chunks.length} vector chunks, ${signAtlases} sign atlases, ${districts.meta.list.length} districts ` +
      `(${mb(districts.gzTotal)} MB gzip); route graph ${a.kept}/${a.nodes} nodes reachable, ${a.edges} edges (${a.crossing} cross a piece line, ${a.snapped} landed by position within ${RESOLVE_M} m, ` +
      `${a.unresolved.length} unresolved${a.unresolved.length ? ` at ${a.unresolved.slice(0, 8).join(' ')}` : ''}); ${joined.places.length} places (${a.movedPlaces} moved onto the joined graph, ${a.lostPlaces} lost); ` +
      `${lakes.length} lakes; first drive ${mb(binGz.length + jsonGz.length + residentTiles + residentDistricts)} MB gzip (map.bin ${mb(binGz.length)} + map.json ${mb(jsonGz.length)} + ` +
      `resident tiles ${mb(residentTiles)} + districts ${mb(residentDistricts)}) in ${((performance.now() - t0) / 1000).toFixed(1)} s`,
  );
}

const command = args[0];
if (command === 'cell') await runCells();
else if (command === 'union') await runUnion();
else if (command === 'buildings') await runBuildings();
else if (command === 'core') await runCore();
else if (command === 'assemble') await assemble();
else {
  console.error('usage: metro-build.ts cell|union|buildings|core|assemble ... (see the header)');
  process.exit(2);
}
