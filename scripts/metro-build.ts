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
 *                        metro DEM tiles (--inputs=core reads today's osm.json and DEM instead);
 *   MAP_CACHE / MAP_OUT  data/cache/metro/build/<name>/ (its buildings.bin) and scratch/metro/<name>/;
 *   MAP_HEIGHT_RANGE     one fixed height quantization for every cell, so their tiles decode together.
 *
 * Run (one process per cell; builds take /tmp/seataxi-build.lock):
 *   pnpm -s exec tsx scripts/metro-build.ts cell 1,2 2,2 3,2 [--jobs=3] [--inputs=core] [--spawn=x,z]
 *   pnpm -s exec tsx scripts/metro-build.ts union 1,2 3,2 [--spawn=x,z]   one process over the rectangle
 *       of cells from the first to the last: the seam audit's reference (scripts/metro-seams.ts)
 *   pnpm -s exec tsx scripts/metro-build.ts buildings 1,2 2,2 [--union=yes]   lidar/NAIP/assessor heights
 *       for each cell's read rect, or the union's (buildings.bin; work files shared in
 *       data/cache/metro/build/buildings/)
 *   pnpm -s exec tsx scripts/metro-build.ts assemble <name> <union> <cell...>   a standalone map in
 *       scratch/metro/<name>/map/ from the cells' tiles and props (see `assemble`)
 *
 * Every build writes <out>/cell.json: owner, grid, wall time, peak RSS, and content hashes of its
 * inputs and of each tile, so a cache can rebuild only cells whose inputs changed.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { platform } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { unproject, X0 as CORE_X0, Z0 as CORE_Z0 } from './lib/mapdata.ts';
import { cellAt, CORRIDOR_HALO_M, HALO_M, type Cell } from './lib/metro.ts';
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

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const cellArgs = () => args.filter((a) => /^\d+,\d+$/.test(a)).map((a) => a.split(',').map(Number) as [number, number]);
const rectOf = (cells: Cell[]): Rect => ({
  x0: Math.min(...cells.map((c) => c.x0)), z0: Math.min(...cells.map((c) => c.z0)),
  x1: Math.max(...cells.map((c) => c.x1)), z1: Math.max(...cells.map((c) => c.z1)),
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
interface Corridor { name: string; ways: number; x0: number; z0: number; x1: number; z1: number }

/**
 * Every bridge structure in METRO: drivable bridge ways chained by shared nodes, with their
 * extent. The deck solve (streets.ts layDecks) pins a deck to both of its landings, so a cell that
 * sees part of a structure would solve a different deck from its neighbour. A global pass, once
 * per metro PBF: data/cache/metro/build/corridors.json.
 */
async function corridors(): Promise<Corridor[]> {
  const file = new URL('corridors.json', BUILD_CACHE);
  if (existsSync(file)) return JSON.parse(await readFile(file, 'utf8')) as Corridor[];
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
  const chains = new Map<number, Corridor>();
  ways.forEach((w, i) => {
    const root = find(i);
    const c = chains.get(root) ?? { name: '', ways: 0, x0: Infinity, z0: Infinity, x1: -Infinity, z1: -Infinity };
    c.ways++;
    if (!c.name) c.name = w.tags['bridge:name'] ?? w.tags.name ?? '';
    for (const id of w.nodes) {
      const p = osm.nodes.get(id);
      if (!p) continue;
      c.x0 = Math.min(c.x0, p[0]); c.z0 = Math.min(c.z0, p[1]);
      c.x1 = Math.max(c.x1, p[0]); c.z1 = Math.max(c.z1, p[1]);
    }
    chains.set(root, c);
  });
  const list = [...chains.values()].filter((c) => Number.isFinite(c.x0));
  await mkdir(BUILD_CACHE, { recursive: true });
  await writeFile(file, JSON.stringify(list));
  console.log(`corridors: ${list.length} bridge structures from ${ways.length} ways in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  return list;
}

/**
 * The rectangle a cell build must read: the owner plus HALO_M, grown to hold every bridge
 * structure that reaches into it, plus its landings. A structure longer than CORRIDOR_HALO_M past
 * the owner (the I-5 viaducts, the West Seattle Bridge) is left to the global deck solve and named.
 */
async function readArea(owner: Rect): Promise<{ rect: Rect; grown: string[]; tooLong: string[] }> {
  const rect = { x0: owner.x0 - HALO_M, z0: owner.z0 - HALO_M, x1: owner.x1 + HALO_M, z1: owner.z1 + HALO_M };
  const grown: string[] = [];
  const tooLong: string[] = [];
  for (const c of await corridors()) {
    if (c.x1 < rect.x0 || c.x0 > rect.x1 || c.z1 < rect.z0 || c.z0 > rect.z1) continue;
    const need = { x0: c.x0 - LANDING_M, z0: c.z0 - LANDING_M, x1: c.x1 + LANDING_M, z1: c.z1 + LANDING_M };
    if (need.x0 >= rect.x0 && need.z0 >= rect.z0 && need.x1 <= rect.x1 && need.z1 <= rect.z1) continue;
    const reach = Math.max(owner.x0 - need.x0, owner.z0 - need.z0, need.x1 - owner.x1, need.z1 - owner.z1);
    if (reach > CORRIDOR_HALO_M) {
      tooLong.push(`${c.name || 'unnamed'} (${c.ways} ways, ${reach.toFixed(0)} m past the cell)`);
      continue;
    }
    rect.x0 = Math.min(rect.x0, need.x0); rect.z0 = Math.min(rect.z0, need.z0);
    rect.x1 = Math.max(rect.x1, need.x1); rect.z1 = Math.max(rect.z1, need.z1);
    grown.push(`${c.name || 'unnamed'} (${c.ways} ways)`);
  }
  return { rect, grown, tooLong };
}

/** Prepare one build's cache dir and environment. */
async function plan(name: string, owner: Rect, cellPbf: URL | null, spawnAt: string | undefined) {
  // Today's inputs (--inputs=core) have no corridor pass: the core's own grid holds its bridges.
  const area = cellPbf ? await readArea(owner) : null;
  const grid = cellGrid(area?.rect ?? owner, { x: CORE_X0, z: CORE_Z0 }, area ? 0 : HALO_M);
  let osm = cellPbf;
  if (area?.grown.length) {
    // The cell's own extract covers only owner + HALO_M; a grown read area gets its own.
    osm = new URL(`${name}-corridor.osm.pbf`, BUILD_CACHE);
    await extract(grid, osm);
    console.log(`${name}: read area grown for ${area.grown.join(', ')}`);
  }
  if (area?.tooLong.length) console.log(`${name}: WARNING structures longer than the corridor halo, deck solved from this cell's view only: ${area.tooLong.join(', ')}`);
  const [west, north] = unproject(grid.x0, grid.z0);
  const [east, south] = unproject(grid.x1, grid.z1);
  const cache = new URL(`${name.replace(/-core$/, '')}/`, BUILD_CACHE);
  await mkdir(cache, { recursive: true });
  // The building fetch keeps its lidar/NAIP/assessor work files under <cache>/buildings/; all cells
  // share one copy so a neighbour's halo re-reads local LAZ instead of downloading it again.
  await mkdir(new URL('buildings/', BUILD_CACHE), { recursive: true });
  if (!existsSync(new URL('buildings', cache))) await symlink('../buildings', new URL('buildings', cache));
  const out = new URL(`${name}/`, OUT);
  await mkdir(out, { recursive: true });
  const env: Record<string, string> = {
    MAP_GRID: [grid.x0, grid.z0, grid.x1, grid.z1].join(','),
    MAP_AREA: [south, west, north, east].join(','),
    MAP_OWNER: [owner.x0, owner.z0, owner.x1, owner.z1].join(','),
    MAP_OUT: fileURLToPath(out),
    MAP_HEIGHT_RANGE: HEIGHT_RANGE,
    MAP_TREE_KEEP: TREE_KEEP,
    // Core inputs (--inputs=core): today's osm.json and DEM from data/cache, no buildings.bin.
    MAP_CACHE: osm ? fileURLToPath(cache) : fileURLToPath(new URL('data/cache/', REPO)),
    ...(osm ? { MAP_OSM_PBF: fileURLToPath(osm), MAP_DEM: 'metro' } : {}),
    ...(spawnAt ? { MAP_SPAWN: spawnAt } : {}),
  };
  return { grid, cache, out, env, osm };
}

async function build(name: string, owner: Rect, cellPbf: URL | null, spawnAt: string | undefined, code: string): Promise<Built> {
  const { grid, cache, out, env, osm } = await plan(name, owner, cellPbf, spawnAt);
  const t = await timed(process.execPath, ['--import', 'tsx', 'scripts/build-map.ts'], env, fileURLToPath(new URL('build.log', out)));
  // Content hashes: inputs decide whether a cached cell is still valid, tile hashes what changed.
  const inputs: Record<string, string> = { code };
  if (osm) inputs.osm = sha(await readFile(osm));
  else inputs.osm = sha(await readFile(new URL('data/cache/osm.json', REPO)));
  const measured = new URL('buildings.bin', osm ? cache : new URL('data/cache/', REPO));
  inputs.buildings = existsSync(measured) ? sha(await readFile(measured)) : 'none';
  inputs.dem = osm ? 'metro-dem ' + sha((await readFile(new URL('data/cache/metro/metro-dem.json', REPO), 'utf8'))) : sha(await readFile(new URL('data/cache/dem.json', REPO)));
  const tiles: { id: string; gz: number; sha: string }[] = [];
  for (const f of (await readdir(new URL('tiles/', out))).sort()) {
    if (!f.endsWith('.bin.gz')) continue;
    const gz = await readFile(new URL(`tiles/${f}`, out));
    tiles.push({ id: f.replace('.bin.gz', ''), gz: gz.length, sha: sha(gz) });
  }
  const manifest = {
    name, owner, grid, haloM: HALO_M, inputs, key: sha(JSON.stringify(inputs)),
    wallS: t.wallS, rssMB: Math.round(t.rssMB), tiles, tileGzMB: tiles.reduce((s, x) => s + x.gz, 0) / 1e6,
  };
  await writeFile(new URL('cell.json', out), JSON.stringify(manifest, null, 1));
  console.log(`${name}: ${t.wallS.toFixed(1)} s wall, ${t.rssMB.toFixed(0)} MB peak RSS, ${tiles.length} tiles ${manifest.tileGzMB.toFixed(2)} MB gzip (log ${t.log})`);
  return { name, owner, grid, wallS: t.wallS, rssMB: t.rssMB, log: t.log };
}

async function runCells(): Promise<void> {
  const core = flag('inputs') === 'core';
  const jobs = Number(flag('jobs') ?? 1);
  const code = await codeHash();
  const todo = cellArgs().map(([i, j]) => cellAt(i, j));
  await withLock(`cell ${todo.map((c) => `${c.i},${c.j}`).join(' ')}`, async () => {
    const queue = todo.slice();
    const t0 = performance.now();
    await Promise.all(Array.from({ length: jobs }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        const pbf = new URL(`c-${c.i}-${c.j}.osm.pbf`, CELL_PBF);
        if (!core && !existsSync(pbf)) throw new Error(`${fileURLToPath(pbf)} missing: pnpm -s exec tsx scripts/metro-cells.ts`);
        await build(`c-${c.i}-${c.j}${core ? '-core' : ''}`, c, core ? null : pbf, flag('spawn'), code);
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

// ---------- assembly ----------
type Vec3 = [number, number, number];
interface MapMeta {
  terrain: { y0: number; yScale: number };
  tiles: { size: number; list: { id: string; x: number; z: number; bytes: number }[] };
  graph: { nodes: Vec3[]; edges: [number, number][]; speed?: number[] };
  places: { name: string; node: number }[];
  lakes: number[][][];
  streets: { names: string[]; roads: { n: number }[] };
  spawn: { x: number; z: number; yaw: number };
  [list: string]: unknown;
}
interface Manifest { name: string; owner: Rect }

const PROP_LISTS = ['signs', 'trees', 'signals', 'lamps', 'hydrants', 'bins'] as const;

async function readMap(dir: URL): Promise<{ meta: MapMeta; manifest: Manifest }> {
  return {
    meta: JSON.parse(await readFile(new URL('map.json', dir), 'utf8')) as MapMeta,
    manifest: JSON.parse(await readFile(new URL('cell.json', dir), 'utf8')) as Manifest,
  };
}

const inRect = (r: Rect, x: number, z: number) => x >= r.x0 && x < r.x1 && z >= r.z0 && z < r.z1;

/** How far (m) a fare stop may move onto the joined graph: routes.ts HOME_SNAP. */
const PLACE_RESNAP_M = 80;

/**
 * Join the cells' route graphs into one. Each cell's graph covers its halo too; a node is taken
 * from the cell that owns its position, and an edge from the cell that owns its first node. The
 * far end of an edge that crosses a cell line is found in the neighbour by position (graph nodes
 * are OSM nodes or resampled centreline points rounded to the centimetre, the same in both builds).
 * Islands are dropped here, once the cells are joined (each cell keeps all of its nodes).
 */
export function joinGraphs(cells: { owner: Rect; meta: MapMeta }[], spawn: { x: number; z: number }) {
  const key = (p: Vec3) => `${p[0]},${p[2]}`;
  const nodes: Vec3[] = [];
  const speed: number[] = [];
  const index = new Map<string, number>();
  for (const { owner, meta } of cells) {
    meta.graph.nodes.forEach((p, i) => {
      if (!inRect(owner, p[0], p[2]) || index.has(key(p))) return;
      index.set(key(p), nodes.length);
      nodes.push(p);
      speed.push(meta.graph.speed?.[i] ?? 0);
    });
  }
  const edges = new Set<string>();
  let crossing = 0;
  const unresolved: string[] = [];
  let outside = 0;
  for (const { owner, meta } of cells) {
    for (const [a, b] of meta.graph.edges) {
      const pa = meta.graph.nodes[a];
      const pb = meta.graph.nodes[b];
      if (!inRect(owner, pa[0], pa[2])) continue;
      const ib = index.get(key(pb));
      if (ib === undefined) {
        if (cells.some((c) => inRect(c.owner, pb[0], pb[2]))) unresolved.push(`${pb[0].toFixed(1)},${pb[2].toFixed(1)}`);
        else outside++;
        continue;
      }
      if (!inRect(owner, pb[0], pb[2])) crossing++;
      edges.add(`${index.get(key(pa))!},${ib}`);
    }
  }
  // Islands are a global decision: the cells kept every node (routes.ts), the joined graph keeps
  // its largest connected component, rooted at its node nearest the spawn (a one-cell map such as
  // Golden Gardens can have its spawn on a park loop that joins the city only outside the cell).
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
  const graph = { nodes: order.map((i) => nodes[i]), edges: [] as [number, number][], speed: order.map((i) => speed[i]) };
  for (const [a, b] of edgeList) if (remap.has(a) && remap.has(b)) graph.edges.push([remap.get(a)!, remap.get(b)!]);
  // Places: each cell snapped only the places it owns (routes.ts buildRoutes), possibly to a node
  // just across its line, which the neighbour owns at the same position. One stop per name and
  // per node, as buildRoutes' `taken` keeps within one build.
  const places: { name: string; node: number }[] = [];
  const names = new Set<string>();
  const taken = new Set<number>();
  let lost = 0;
  // A place a cell snapped to a node the joined graph dropped (a parking-lot island) moves to the
  // nearest kept node within PLACE_RESNAP_M, as buildRoutes would have snapped it after its own pruning.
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
  for (const { meta } of cells) {
    for (const p of meta.places) {
      const at = meta.graph.nodes[p.node];
      let node = remap.get(index.get(key(at)) ?? -1);
      if (node === undefined) {
        const near = nearestKept(at);
        if (near < 0) { lost++; continue; }
        node = near;
        moved++;
      }
      if (names.has(p.name) || taken.has(node)) continue;
      names.add(p.name);
      taken.add(node);
      places.push({ name: p.name, node });
    }
  }
  const spawnAt = root >= 0 && best > 1 ? nodes[root] : null;
  return { graph, places, spawnAt, audit: { nodes: nodes.length, kept: graph.nodes.length, edges: graph.edges.length, crossing, unresolved, outside, lostPlaces: lost, movedPlaces: moved } };
}

/**
 * A standalone map from cell builds: every stream tile and every owned prop, street and route
 * node comes from the cell that owns it. The whole-map rasters in map.bin (8 m overview, ground,
 * shore, minimap footprints) and the terrain grid in map.json are global artifacts in the metro
 * design (plan §6: one overview of METRO built from all cells); here they come from the union
 * build of the same rectangle, whose own tiles are the seam audit's reference.
 */
async function assemble(): Promise<void> {
  const [, name, unionName, ...cellNames] = args.filter((a) => !a.startsWith('--'));
  const out = new URL(`${name}/map/`, OUT);
  await rm(out, { recursive: true, force: true });
  await mkdir(new URL('tiles/', out), { recursive: true });
  const union = await readMap(new URL(`${unionName}/`, OUT));
  const cells = await Promise.all(cellNames.map(async (n) => ({ dir: new URL(`${n}/`, OUT), ...(await readMap(new URL(`${n}/`, OUT))) })));
  const meta: MapMeta = { ...union.meta };
  // Tiles: copied verbatim from their owner; every reference tile must have exactly one.
  const list: MapMeta['tiles']['list'] = [];
  for (const c of cells) {
    if (c.meta.terrain.y0 !== union.meta.terrain.y0 || c.meta.terrain.yScale !== union.meta.terrain.yScale) throw new Error(`${c.manifest.name}: height quantization differs from the union's (MAP_HEIGHT_RANGE)`);
    for (const t of c.meta.tiles.list) {
      if (list.some((x) => x.id === t.id)) throw new Error(`tile ${t.id} written by two cells`);
      list.push(t);
      for (const ext of ['.bin', '.bin.gz']) await cp(new URL(`tiles/${t.id}${ext}`, c.dir), new URL(`tiles/${t.id}${ext}`, out));
    }
  }
  const missing = union.meta.tiles.list.filter((t) => !list.some((x) => x.id === t.id)).map((t) => t.id);
  if (missing.length) throw new Error(`tiles no cell wrote: ${missing.join(' ')}`);
  meta.tiles = { size: union.meta.tiles.size, list: union.meta.tiles.list.map((t) => list.find((x) => x.id === t.id)!) };
  // Props and streets: each cell already wrote only what it owns.
  for (const k of PROP_LISTS) meta[k] = cells.flatMap((c) => c.meta[k] as unknown[]);
  meta.parkProps = cells.flatMap((c) => c.meta.parkProps as number[]);
  const names: string[] = [];
  const roads: MapMeta['streets']['roads'] = [];
  for (const c of cells) {
    const offset = names.length;
    names.push(...c.meta.streets.names);
    roads.push(...c.meta.streets.roads.map((r) => (r.n < 0 ? r : { ...r, n: r.n + offset })));
  }
  meta.streets = { names, roads };
  // Lakes: a lake ring is the same OSM polygon in every cell that sees it; keep one copy.
  const lakeKeys = new Set<string>();
  meta.lakes = [];
  for (const c of cells) for (const ring of c.meta.lakes) if (!lakeKeys.has(JSON.stringify(ring))) { lakeKeys.add(JSON.stringify(ring)); meta.lakes.push(ring); }
  const joined = joinGraphs(cells.map((c) => ({ owner: c.manifest.owner, meta: c.meta })), union.meta.spawn);
  meta.graph = joined.graph;
  meta.places = joined.places;
  // The spawn moves onto the joined graph when its own street is an island in this map.
  if (joined.spawnAt) meta.spawn = { ...meta.spawn, x: joined.spawnAt[0], z: joined.spawnAt[2] };
  const json = Buffer.from(JSON.stringify(meta));
  await writeFile(new URL('map.json', out), json);
  await writeFile(new URL('map.json.gz', out), gzipSync(json, { level: 9 }));
  for (const f of ['map.bin', 'map.bin.gz']) await cp(new URL(`${unionName}/${f}`, OUT), new URL(f, out));
  const a = joined.audit;
  console.log(
    `${name}: ${list.length} tiles from ${cells.length} cells; route graph ${a.kept}/${a.nodes} nodes reachable, ${a.edges} edges ` +
      `(${a.crossing} cross a cell line, ${a.unresolved.length} unresolved${a.unresolved.length ? ` at ${a.unresolved.slice(0, 8).join(' ')}` : ''}, ${a.outside} leave the built cells); ` +
      `${meta.places.length} places (union ${union.meta.places.length}; ${a.movedPlaces} moved onto the joined graph, ${a.lostPlaces} lost), ${meta.lakes.length} lakes (union ${union.meta.lakes.length}); ` +
      `map.json ${(json.length / 1e6).toFixed(2)} MB (union ${((await stat(new URL(`${unionName}/map.json`, OUT))).size / 1e6).toFixed(2)})`,
  );
}

const command = args[0];
if (command === 'cell') await runCells();
else if (command === 'union') await runUnion();
else if (command === 'buildings') await runBuildings();
else if (command === 'assemble') await assemble();
else {
  console.error('usage: metro-build.ts cell|union|buildings|assemble ... (see the header)');
  process.exit(2);
}
