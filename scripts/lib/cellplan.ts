/**
 * Planning and running the lattice squares' builds (scripts/area.ts MAP_AREAS): each square is
 * build-map.ts run in its own process on its own grid and inputs (`--cell=<plan.json>`), writing a
 * piece of the map that scripts/build-map.ts joins with the core's (scripts/lib/join.ts).
 *
 * A square's plan holds everything decided over more than the square:
 *   grid      the square plus HALO_M, grown to hold every bridge structure that reaches into it
 *             and its landings (readArea), on the core's lattices (lattice.ts cellGrid);
 *   edges     the stretches of its sides with no listed square, core or highway region beyond;
 *   osm       its `osmium extract` of the metro OSM extract (data/cache/areas/metro.osm.pbf);
 *   freeways  I-5/I-90 and their ramps, flooded once over the whole metro extract;
 *   decks     the decks of structures too long for any square that sees them to read whole,
 *             solved once over each structure group by a build that stops after the street layout.
 *
 * Every piece carries a key: the build code, its plan and the content of each input it reads. A
 * piece whose key matches is reused, so a build (and CI, which caches data/cache/areas-build/)
 * rebuilds only the squares whose inputs or code changed.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { platform } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AREAS_CACHE, CACHE_DIR, CORE_AREA, REGION_RECTS, type CellId, type CellPlan, type Rect } from '../area.ts';
import { cellGrid, cellRect, CORE_TILES, HALO_M, inCoreTile } from './lattice.ts';
import { project, unproject, X0 as CORE_X0, Z0 as CORE_Z0 } from './mapdata.ts';
import { loadOsmPbf } from './osmpbf.ts';
import { freewayWays, metroDecks, type MetroDecks, type Road } from './streets.ts';
import { STREAM_TILE } from '../../src/streamconfig.ts';

const REPO = new URL('../../', import.meta.url);
/** The squares' work: extracts, the metro-wide passes, plans, deck solves and the built pieces. */
export const AREAS_BUILD = new URL('areas-build/', CACHE_DIR);
const METRO_PBF = new URL('metro.osm.pbf', AREAS_CACHE);
/**
 * A bridge structure's ways are read whole by every square that sees part of it, out to this far
 * past the square's sides; one reaching further is solved once over the structure (isLong).
 */
const CORRIDOR_HALO_M = 800;
/** A deck lands on streets past its last bridge way: the solve reads this much ground beyond it. */
const LANDING_M = 150;
/**
 * Plan grid (m) a structure's ways are rasterised on, sampled every half cell: two long structures
 * are solved together only where they meet on it (deckGroups).
 */
const STRUCTURE_CELL = 50;
const structureCell = (x: number, z: number) => (Math.floor(x / STRUCTURE_CELL) + 4096) * 8192 + Math.floor(z / STRUCTURE_CELL) + 4096;

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex').slice(0, 16);
const rectOf = (rects: Rect[]): Rect => ({
  x0: Math.min(...rects.map((c) => c.x0)), z0: Math.min(...rects.map((c) => c.z0)),
  x1: Math.max(...rects.map((c) => c.x1)), z1: Math.max(...rects.map((c) => c.z1)),
});
const rectOfDegrees = (r: { south: number; west: number; north: number; east: number }): Rect => {
  const [x0, z0] = project(r.west, r.north);
  const [x1, z1] = project(r.east, r.south);
  return { x0, z0, x1, z1 };
};

/**
 * The code every square's build runs. scripts/area.ts counts without its MAP_AREAS line: turning a
 * group on rebuilds only the squares whose edges it moves (their plans change), not every square.
 * ROAD_SOLVER=0 (build-map.ts: the old height chain) is other code.
 */
export async function codeHash(): Promise<string> {
  const h = createHash('sha256');
  if (process.env.ROAD_SOLVER === '0') h.update('ROAD_SOLVER=0');
  const add = async (rel: string) => {
    const url = new URL(rel, REPO);
    if (!existsSync(url)) return;
    let body = await readFile(url, 'utf8');
    if (rel === 'scripts/area.ts') body = body.replace(/^export const MAP_AREAS\b.*$/m, '');
    h.update(rel).update(body);
  };
  const walk = async (dir: string): Promise<string[]> => {
    const out: string[] = [];
    for (const e of await readdir(new URL(dir, REPO), { withFileTypes: true })) {
      if (e.isDirectory()) out.push(...(await walk(`${dir}${e.name}/`)));
      else out.push(`${dir}${e.name}`);
    }
    return out;
  };
  for (const rel of ['scripts/build-map.ts', 'scripts/area.ts', 'pnpm-lock.yaml', ...(await walk('scripts/lib/')).sort(), ...(await walk('scripts/data/')).sort()]) await add(rel);
  return h.digest('hex').slice(0, 16);
}

/** `osmium extract` of the metro extract for a rectangle (game metres), cached under its name. */
async function extract(rect: Rect, file: URL): Promise<void> {
  if (existsSync(file)) return;
  const [west, north] = unproject(rect.x0, rect.z0);
  const [east, south] = unproject(rect.x1, rect.z1);
  const tmp = `${fileURLToPath(file)}.tmp.osm.pbf`;
  const child = spawn('osmium', ['extract', '--overwrite', '-s', 'smart', '-S', 'types=multipolygon', '-b', `${west},${south},${east},${north}`, '-o', tmp, fileURLToPath(METRO_PBF)], { stdio: 'inherit' });
  const [code] = (await once(child, 'close')) as [number | null];
  if (code !== 0) throw new Error(`osmium extract exited ${code} (install osmium-tool)`);
  await rename(tmp, fileURLToPath(file));
}

let metroSha: string | null = null;
/** The metro extract's content hash: the metro-wide passes and every cut of it are keyed on it. */
async function metroKey(): Promise<string> {
  metroSha ??= sha(await readFile(METRO_PBF));
  return metroSha;
}

interface Corridor { name: string; ways: number; ids: number[]; x0: number; z0: number; x1: number; z1: number; cells: number[] }

/**
 * Every bridge structure in the metro extract: drivable bridge ways chained by shared nodes, with
 * their extent. The deck solve (streets.ts layDecks) pins a deck to both of its landings, so a
 * square that sees part of a structure would solve a different deck from its neighbour.
 */
async function corridors(): Promise<Corridor[]> {
  const file = new URL(`corridors-${await metroKey()}.json`, AREAS_BUILD);
  if (existsSync(file)) return JSON.parse(await readFile(file, 'utf8')) as Corridor[];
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
  await mkdir(AREAS_BUILD, { recursive: true });
  await writeFile(file, JSON.stringify(list));
  return list;
}

/**
 * I-5/I-90 and the ramps flooded from them (streets.ts freewayRoads: jersey walls, freeway lamps),
 * decided once over the whole metro extract: a ramp can meet the freeway only outside a square's read area.
 */
async function freeways(): Promise<URL> {
  const file = new URL(`freeways-${await metroKey()}.json`, AREAS_BUILD);
  if (existsSync(file)) return file;
  const freeway = (t: Record<string, string>) => /^(motorway|trunk)(_link)?$/.test(t.highway ?? '');
  const osm = loadOsmPbf(fileURLToPath(METRO_PBF), { node: () => false, way: freeway, relation: () => false });
  await mkdir(AREAS_BUILD, { recursive: true });
  await writeFile(file, JSON.stringify([...freewayWays(osm.ways.filter((w) => freeway(w.tags)))]));
  return file;
}

/** A lattice square holding (x, z), clamped to the lattice. */
const squareAt = (x: number, z: number) => {
  const probe = cellRect('d0_0');
  const size = probe.x1 - probe.x0;
  return { i: Math.max(0, Math.floor((x - probe.x0) / size)), j: Math.max(0, Math.floor((z - probe.z0) / size)), size, x0: probe.x0, z0: probe.z0 };
};

/**
 * A structure too long for some square that sees it to read whole: its deck and landings reach
 * more than CORRIDOR_HALO_M past that square (the West Seattle Bridge, SR 99's viaduct, the I-5
 * viaducts). Decided over the lattice, not per square, so every square agrees.
 */
function isLong(c: Corridor): boolean {
  const need = { x0: c.x0 - LANDING_M, z0: c.z0 - LANDING_M, x1: c.x1 + LANDING_M, z1: c.z1 + LANDING_M };
  const lo = squareAt(c.x0 - HALO_M, c.z0 - HALO_M);
  const hi = squareAt(c.x1 + HALO_M, c.z1 + HALO_M);
  for (let j = lo.j; j <= hi.j; j++) {
    for (let i = lo.i; i <= hi.i; i++) {
      const o = { x0: lo.x0 + i * lo.size, z0: lo.z0 + j * lo.size, x1: lo.x0 + (i + 1) * lo.size, z1: lo.z0 + (j + 1) * lo.size };
      if (Math.max(o.x0 - need.x0, o.z0 - need.z0, need.x1 - o.x1, need.z1 - o.z1) > CORRIDOR_HALO_M) return true;
    }
  }
  return false;
}

/**
 * The rectangle a square's build reads: the square plus HALO_M, grown to hold every bridge
 * structure that reaches into it, plus its landings. A long structure (isLong) is laid from its
 * deck solve instead, and named.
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
 * each one's clearances read the other's decks.
 */
async function deckGroups(): Promise<{ members: Corridor[]; rect: Rect }[]> {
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

type Segment = [number, number, number, number];
/**
 * The stretches of `owner`'s sides with no map beyond: outside every one of `others`, the core's
 * AREA and the highway region (REGION_RECTS, which carries its own roads on to barricades). A road
 * crossing one ends at a ROAD CLOSED barricade (streets.ts buildEdgeBarricades).
 */
export function openEdges(owner: Rect, others: Rect[]): Segment[] {
  const covers = [CORE_AREA, ...REGION_RECTS].map(rectOfDegrees).concat(others);
  const edges: Segment[] = [];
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

/** What one build-map.ts run cost and where its log is. */
export interface RunStats { wallS: number; rssMB: number; log: string }

/** Run build-map.ts on a plan under /usr/bin/time, at the caller's niceness; resolve with its wall time and peak RSS. */
async function runBuild(planFile: URL, logFile: URL): Promise<RunStats> {
  const mac = platform() === 'darwin';
  const args = [mac ? '-l' : '-v', process.execPath, '--import', 'tsx', 'scripts/build-map.ts', `--cell=${fileURLToPath(planFile)}`];
  const child = spawn('/usr/bin/time', args, { cwd: fileURLToPath(REPO), env: process.env });
  const chunks: Buffer[] = [];
  child.stdout.on('data', (d: Buffer) => chunks.push(d));
  child.stderr.on('data', (d: Buffer) => chunks.push(d));
  const [code] = (await once(child, 'close')) as [number | null];
  const log = Buffer.concat(chunks).toString();
  await writeFile(logFile, log);
  if (code !== 0) {
    // The build's own last lines: /usr/bin/time's report (tab-indented on Linux, padded on macOS) comes after them.
    const own = log.split('\n').filter((l) => !/^(\t|\s+\d)|^Command (exited|being timed)/.test(l));
    throw new Error(`build-map.ts --cell=${fileURLToPath(planFile)} exited ${code}; log ${fileURLToPath(logFile)}:\n${own.slice(-40).join('\n')}`);
  }
  // macOS: "  12.34 real ..." and "123456789  maximum resident set size" (bytes); GNU time -v:
  // "Elapsed (wall clock) time (h:mm:ss or m:ss): 1:02.03", "Maximum resident set size (kbytes): 123".
  const wallS = mac ? Number(/^\s*([\d.]+) real\s+[\d.]+ user/m.exec(log)?.[1]) : (/Elapsed \(wall clock\) time .*: ([\d:.]+)/.exec(log)?.[1] ?? '0').split(':').reduce((s, v) => s * 60 + Number(v), 0);
  const rssMB = mac ? Number(/(\d+)\s+maximum resident set size/.exec(log)?.[1]) / 1e6 : Number(/Maximum resident set size \(kbytes\): (\d+)/.exec(log)?.[1]) / 1e3;
  return { wallS, rssMB, log: fileURLToPath(logFile) };
}

/** The 2 m metro DEM tiles a grid reads (mapdata.ts loadDem, metrodem.ts), by content. */
async function demKey(grid: Rect): Promise<string> {
  const { tiles } = JSON.parse(await readFile(new URL('metro-dem.json', AREAS_CACHE), 'utf8')) as { tiles: { file: string; bbox: [number, number, number, number] }[] };
  const [west, north] = unproject(grid.x0 - 2, grid.z0 - 2);
  const [east, south] = unproject(grid.x1 + 2, grid.z1 + 2);
  const hit = tiles.filter(({ bbox: [w, s, e, n] }) => w <= east && e >= west && s <= north && n >= south);
  return sha((await Promise.all(hit.map(async (t) => `${t.file}:${sha(await readFile(new URL(t.file, AREAS_CACHE)))}`))).join());
}

/** One long-structure group's decks (a build over the group, its landings and a halo, stopped after the street layout), cached by key. */
async function solveDecks(group: { members: Corridor[]; rect: Rect }, code: string): Promise<URL> {
  const ids = group.members.flatMap((c) => c.ids).sort((a, b) => a - b);
  const pad = LANDING_M + HALO_M;
  const r = group.rect;
  const grid = cellGrid({ x0: r.x0 - pad, z0: r.z0 - pad, x1: r.x1 + pad, z1: r.z1 + pad }, { x: CORE_X0, z: CORE_Z0 }, 0);
  const key = sha(JSON.stringify({ code, ids, metro: await metroKey(), freeways: sha(await readFile(await freeways())), dem: await demKey(grid) }));
  const dir = new URL(`decks-${key}/`, AREAS_BUILD);
  const file = new URL('decks.json', dir);
  if (existsSync(file)) return file;
  await mkdir(dir, { recursive: true });
  const osm = new URL('decks.osm.pbf', dir);
  await extract(grid, osm);
  const tile = (v: number, round: (n: number) => number) => round(v / STREAM_TILE) * STREAM_TILE;
  const [west, north] = unproject(grid.x0, grid.z0);
  const [east, south] = unproject(grid.x1, grid.z1);
  const plan: CellPlan = {
    id: `decks-${key}`,
    owner: { x0: tile(r.x0, Math.floor), z0: tile(r.z0, Math.floor), x1: tile(r.x1, Math.ceil), z1: tile(r.z1, Math.ceil) },
    grid,
    area: { south, west, north, east },
    edges: [],
    osm: fileURLToPath(osm),
    freeways: fileURLToPath(await freeways()),
    decks: null,
    buildings: null,
    out: fileURLToPath(dir),
    solve: { ways: ids },
  };
  const planFile = new URL('plan.json', dir);
  await writeFile(planFile, JSON.stringify(plan, null, 1));
  const t = await runBuild(planFile, new URL('build.log', dir));
  const km2 = ((grid.x1 - grid.x0) * (grid.z1 - grid.z0)) / 1e6;
  console.log(`areas: decks of ${[...new Set(group.members.map((c) => c.name || 'unnamed'))].join(', ')} (${ids.length} ways) solved over ${km2.toFixed(1)} km² in ${t.wallS.toFixed(1)} s, ${t.rssMB.toFixed(0)} MB peak`);
  return file;
}

/**
 * A joined map's core decks for its neighbours: every deck the core's build solved that crosses one
 * of its tile lines into a listed square, as metroDecks lays it, with its extent. The core and a
 * square each solve such a deck in their own network solve, and the two solves part by up to half
 * a metre where the line cuts it (I-5's southbound viaduct at z 3500); a square that sees one lays
 * the core's instead (planPiece), so the deck meets itself at the line. Written by the core's build
 * once its road heights are solved; only ways the core holds whole, from their first node to their last.
 */
export const CORE_DECKS = new URL('core-decks.json', AREAS_BUILD);
type CoreDecks = Record<string, { box: Rect; deck: MetroDecks[string] }>;

export async function writeCoreDecks(roads: Road[], nodes: ReadonlyMap<number, [number, number]>, squares: readonly CellId[]): Promise<number> {
  const owners = squares.map((id) => cellRect(id));
  const inSquare = ([x, z]: [number, number]) => !inCoreTile(x, z) && owners.some((o) => x >= o.x0 && x < o.x1 && z >= o.z0 && z < o.z1);
  const runs = new Map<number, number>();
  for (const r of roads) runs.set(r.way.id, (runs.get(r.way.id) ?? 0) + 1);
  const whole = (r: Road) => {
    const first = nodes.get(r.way.nodes[0]);
    const last = nodes.get(r.way.nodes[r.way.nodes.length - 1]);
    const a = r.pts[0], b = r.pts[r.pts.length - 1];
    return runs.get(r.way.id) === 1 && !!first && !!last && Math.hypot(first[0] - a[0], first[1] - a[1]) < 1 && Math.hypot(last[0] - b[0], last[1] - b[1]) < 1;
  };
  const crossing = roads.filter((r) => r.bridge && r.pts.some(([x, z]) => inCoreTile(x, z)) && r.pts.some(inSquare) && whole(r));
  const solved = metroDecks(crossing, new Set(crossing.map((r) => r.way.id)));
  const out: CoreDecks = {};
  for (const r of crossing) {
    const xs = r.pts.map((p) => p[0]), zs = r.pts.map((p) => p[1]);
    out[r.way.id] = { box: { x0: Math.min(...xs), z0: Math.min(...zs), x1: Math.max(...xs), z1: Math.max(...zs) }, deck: solved[r.way.id] };
  }
  await mkdir(AREAS_BUILD, { recursive: true });
  const tmp = new URL('core-decks.json.tmp', AREAS_BUILD);
  await writeFile(tmp, JSON.stringify(out));
  await rename(tmp, CORE_DECKS);
  return crossing.length;
}

/** Whether a rectangle reaches into the core's tiles (lattice.ts CORE_TILES). */
const meetsCore = (r: Rect) =>
  r.x1 > CORE_TILES.i0 * STREAM_TILE && r.x0 < CORE_TILES.i1 * STREAM_TILE && r.z1 > CORE_TILES.j0 * STREAM_TILE && r.z0 < CORE_TILES.j1 * STREAM_TILE;

/** The core's decks (writeCoreDecks), once its build beside this process has written them. */
async function coreDecks(): Promise<CoreDecks> {
  const t0 = Date.now();
  while (!existsSync(CORE_DECKS)) {
    if (Date.now() - t0 > 40 * 60_000) throw new Error(`areas: no ${fileURLToPath(CORE_DECKS)} from the core's build after 40 min`);
    await sleep(2000);
  }
  return JSON.parse(await readFile(CORE_DECKS, 'utf8')) as CoreDecks;
}

/** A built piece of the map: a square's build output and what it cost. */
export interface Piece {
  id: CellId;
  owner: Rect;
  edges: Segment[];
  dir: URL;
  key: string;
  /** Whether this run built it (false: reused from the cache). */
  built: boolean;
  wallS: number;
  rssMB: number;
}

/**
 * One square's plan beside `others` (the other listed squares, which close its edges): its read
 * area, extract, deck solves and inputs, written to <work>/plan.json, and the key of its piece.
 */
export async function planPiece(id: CellId, others: readonly CellId[], code: string) {
  const sq = cellRect(id);
  const owner: Rect = { x0: sq.x0, z0: sq.z0, x1: sq.x1, z1: sq.z1 };
  const area = await readArea(owner);
  const grid = cellGrid(area.rect, { x: CORE_X0, z: CORE_Z0 }, 0);
  const work = new URL(`${id}/`, AREAS_BUILD);
  await mkdir(work, { recursive: true });
  // The square's extract covers its whole read area, bridges included; named by that area.
  const osm = new URL(`${id}-${await metroKey()}-${[grid.x0, grid.z0, grid.x1, grid.z1].join('_')}.osm.pbf`, AREAS_BUILD);
  await extract(grid, osm);
  const fw = await freeways();
  // The deck solves of every long structure the grid reads, and the core's decks crossing into a
  // square it reads (writeCoreDecks; the core's over a solve's of the same way), as one file.
  const decks: Record<string, unknown> = {};
  let anyDeck = false;
  for (const g of await deckGroups()) {
    if (!g.members.some((c) => c.x1 >= grid.x0 && c.x0 <= grid.x1 && c.z1 >= grid.z0 && c.z0 <= grid.z1)) continue;
    Object.assign(decks, JSON.parse(await readFile(await solveDecks(g, code), 'utf8')));
    anyDeck = true;
  }
  if (meetsCore(grid)) {
    for (const [way, { box, deck }] of Object.entries(await coreDecks())) {
      if (box.x1 < grid.x0 || box.x0 > grid.x1 || box.z1 < grid.z0 || box.z0 > grid.z1) continue;
      decks[way] = deck;
      anyDeck = true;
    }
  }
  const decksFile = new URL('decks.json', work);
  if (anyDeck) await writeFile(decksFile, JSON.stringify(decks));
  const buildings = new URL(`buildings/${id}.bin`, AREAS_CACHE);
  const edges = openEdges(owner, others.filter((c) => c !== id).map((c) => cellRect(c)));
  const [west, north] = unproject(grid.x0, grid.z0);
  const [east, south] = unproject(grid.x1, grid.z1);
  const plan: CellPlan = {
    id, owner, grid, area: { south, west, north, east }, edges,
    osm: fileURLToPath(osm), freeways: fileURLToPath(fw), decks: anyDeck ? fileURLToPath(decksFile) : null,
    buildings: existsSync(buildings) ? fileURLToPath(buildings) : null, out: fileURLToPath(new URL('piece/', work)),
  };
  const planFile = new URL('plan.json', work);
  await writeFile(planFile, JSON.stringify(plan, null, 1));
  const inputs = {
    code,
    plan: { owner, grid, edges },
    osm: sha(await readFile(osm)),
    freeways: sha(await readFile(fw)),
    decks: anyDeck ? sha(await readFile(decksFile)) : 'none',
    buildings: plan.buildings ? sha(await readFile(buildings)) : 'none',
    dem: await demKey(grid),
  };
  return { plan, planFile, work, area, inputs, key: sha(JSON.stringify(inputs)) };
}

/**
 * Plan and build (or reuse) the pieces of `cells`, `jobs` at a time. Each square's open edges face
 * the core, the highway region and the other listed squares.
 */
export async function buildPieces(cells: readonly CellId[], jobs: number): Promise<Piece[]> {
  if (!cells.length) return [];
  await mkdir(AREAS_BUILD, { recursive: true });
  const code = await codeHash();
  const pieces: Piece[] = [];
  // The squares beside the core last: they wait for its decks (coreDecks).
  const queue = [...cells].sort((a, b) => Number(meetsCore(cellGrid(cellRect(a), { x: CORE_X0, z: CORE_Z0 }))) - Number(meetsCore(cellGrid(cellRect(b), { x: CORE_X0, z: CORE_Z0 }))));
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      const { plan, planFile, work, area, inputs, key } = await planPiece(id, cells, code);
      const out = pathToFileURL(`${plan.out}/`);
      const done = new URL('piece.json', work);
      const prior = existsSync(done) ? (JSON.parse(await readFile(done, 'utf8')) as { key: string; wallS: number; rssMB: number }) : null;
      if (prior?.key === key) {
        pieces.push({ id, owner: plan.owner, edges: plan.edges, dir: out, key, built: false, wallS: prior.wallS, rssMB: prior.rssMB });
        continue;
      }
      if (area.grown.length) console.log(`areas: ${id} reads further for ${area.grown.join(', ')}`);
      if (area.solved.length) console.log(`areas: ${id} lays the deck solves of ${area.solved.join(', ')}`);
      await rm(out, { recursive: true, force: true });
      await rm(done, { force: true });
      const t = await runBuild(planFile, new URL('build.log', work));
      await writeFile(done, JSON.stringify({ key, inputs, wallS: t.wallS, rssMB: Math.round(t.rssMB) }, null, 1));
      console.log(`areas: ${id} built in ${t.wallS.toFixed(1)} s, ${t.rssMB.toFixed(0)} MB peak (log ${t.log})`);
      pieces.push({ id, owner: plan.owner, edges: plan.edges, dir: out, key, built: true, wallS: t.wallS, rssMB: t.rssMB });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, jobs) }, worker));
  return cells.map((id) => pieces.find((p) => p.id === id)!);
}

/**
 * buildPieces in a process of its own, for the joined map's build: the core's build beside it
 * holds its event loop for minutes at a time, which would hold up each square's planning, its
 * spawn and the piped output its build blocks on (CI: 17 min for 19 squares, against 8.5 for the
 * core alone). The process writes straight to this one's stdout and hands the pieces back in a file.
 */
export async function buildPiecesApart(cells: readonly CellId[], jobs: number): Promise<Piece[]> {
  if (!cells.length) return [];
  await mkdir(AREAS_BUILD, { recursive: true });
  await rm(PIECES_FILE, { force: true });
  // The core's build beside this one writes its decks afresh (writeCoreDecks).
  await rm(CORE_DECKS, { force: true });
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), String(jobs), ...cells], { cwd: fileURLToPath(REPO), env: process.env, stdio: 'inherit' });
  const [code] = (await once(child, 'close')) as [number | null];
  if (code !== 0) throw new Error(`the lattice squares' build (scripts/lib/cellplan.ts ${jobs} ${cells.join(' ')}) exited ${code}`);
  return (JSON.parse(await readFile(PIECES_FILE, 'utf8')) as (Omit<Piece, 'dir'> & { dir: string })[]).map((p) => ({ ...p, dir: new URL(p.dir) }));
}

const PIECES_FILE = new URL('pieces.json', AREAS_BUILD);

// `cellplan.ts <jobs> <id>...`: buildPiecesApart's process.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [jobs, ...cells] = process.argv.slice(2);
  const pieces = await buildPieces(cells as CellId[], Number(jobs));
  await writeFile(PIECES_FILE, JSON.stringify(pieces.map((p) => ({ ...p, dir: p.dir.href }))));
}
