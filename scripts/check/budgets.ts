// Performance budgets of the shipped map and site, counted from the files and the runtime's
// streaming and LOD rules (no browser, no timings): the first drive's download (the map files and
// the page's own script), the largest files, the largest mesh, and at each benchmark spot
// (scripts/bench/spots.ts) for the desktop and phone tiers the tiles resident, the meshes within draw
// distance and the triangles they draw. Needs the built site too (`vite build`, in dist/).
//
//   pnpm budgets:check [--map public/map] [--dist dist] [--baseline scripts/check/budgets.baseline.json] [--write-baseline]
//
// With --baseline it exits 1 when a number is over its hard limit or more than 5% over the
// baseline's; --write-baseline rewrites the baseline from this map.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import type { BufferGeometry } from 'three';
import type { GlyphAtlasMeta } from '../../src/lettering.ts';
import { UNIT_BOUNDS, UNIT_WORDS, type PackedLayerMeta } from '../../src/meshpack.ts';
import type { RenderTier } from '../../src/perf.ts';
import { decodeBackbone } from '../../src/districts.ts';
import { RESIDENT_RADIUS } from '../../src/streamconfig.ts';
import { Router, type Place } from '../../src/routing.ts';
import { PROP_RANGE, propRange, sceneryInstances, sceneryTemplates, SCENERY_BLOCK, SCENERY_CELL, type SceneryView } from '../../src/scenerykit.ts';
import { SPOTS, spotStart } from '../bench/spots.ts';
import { openMap, terrainGrid, type MapTile } from './loadmap.ts';
import { decodeLetterLines } from './world-buildings.ts';

// src/perf.ts reads matchMedia at load: stub it before the import runs.
Object.assign(globalThis, { matchMedia: () => ({ matches: false }) });
const { DESKTOP_TIER, PHONE_TIER } = await import('../../src/perf.ts');

/** The first drive's download (MB gzip): the map files and the page's script. */
const LIMITS: Record<string, number> = { 'first drive MB': 11 };
/** The vertices a 16-bit index addresses: a mesh past it needs 32-bit indices. */
const INDEX16 = 65535;
/** A number this far over its baseline fails. */
const GROWTH = 0.05;
/** Terrain chunk levels: index stride and switch distance (src/streamtiles.ts TERRAIN_LODS). */
const TERRAIN_LODS: [number, number][] = [[1, 0], [2, 260], [4, 600], [8, 1150]];
// Scenery draw ranges, canopy LOD and blocks: src/scenerykit.ts (PROP_RANGE, propRange, SCENERY_BLOCK) and each tier's canopyRange, canopyFar and kitRangeScale.
/** The far field's house and block draw ranges as built (src/farfield.ts), which a tier caps. */
const HOUSE_RANGE = 4500;
const BLOCK_RANGE = 8000;
/** The far layer that steps aside over resident tiles; a unit wholly on them is not drawn (src/farfield.ts STAND_IN_LAYER). */
const STAND_IN_LAYER = 'farBuildings';
/** The camera this far over the road at a spot's start (m). */
const EYE = 1.5;
const LAYERS = ['buildings', 'marks', 'decks', 'landmarks'] as const;

interface LayerStat { name: string; vertices: number; triangles: number; lod: number; lodError: number; box: [number, number, number, number, number, number] }
interface TileStat { id: string; x: number; z: number; layers: LayerStat[]; terrain: { cols: number; rows: number; cx: number; cy: number; cz: number } | null; blocks: { x: number; z: number; groups: { group: number; count: number }[] }[] }

const { values: args } = parseArgs({
  options: {
    map: { type: 'string', default: 'public/map' },
    dist: { type: 'string', default: 'dist' },
    baseline: { type: 'string' },
    'write-baseline': { type: 'boolean', default: false },
  },
});

const map = openMap(args.map);
const values: Record<string, number> = {};
const notes: Record<string, string> = {};

// ---- files: what the site ships is the .gz of each map file
const gzFiles = (dir: string, prefix = ''): { name: string; bytes: number }[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? gzFiles(join(dir, e.name), `${prefix}${e.name}/`) : e.name.endsWith('.gz') ? [{ name: prefix + e.name, bytes: statSync(join(dir, e.name)).size }] : []);
const files = gzFiles(args.map).sort((a, b) => b.bytes - a.bytes);
const size = (name: string) => files.find((f) => f.name === `${name}.gz`)?.bytes ?? 0;
const mb = (bytes: number) => Math.round(bytes / 1e4) / 100;
const spawn = map.meta.spawn as { x: number; z: number };
const tileSize = map.meta.tiles.size;
const rectDistance = (x0: number, z0: number, side: number, x: number, z: number) =>
  Math.hypot(Math.max(x0 - x, 0, x - (x0 + side)), Math.max(z0 - z, 0, z - (z0 + side)));
const tileDistance = (t: { x: number; z: number }, x: number, z: number) => rectDistance(t.x, t.z, tileSize, x, z);
const spawnTiles = map.meta.tiles.list.filter((t) => tileDistance(t, spawn.x, spawn.z) <= RESIDENT_RADIUS);
const { districts } = map.meta;
const spawnDistricts = districts.list.filter((d) => rectDistance(districts.x0 + d.i * districts.size, districts.z0 + d.j * districts.size, districts.size, spawn.x, spawn.z) <= RESIDENT_RADIUS);
const mapBytes =
  size('map.bin') + size('map.json') + spawnTiles.reduce((s, t) => s + size(`tiles/${t.id}.bin`), 0) + spawnDistricts.reduce((s, d) => s + size(`districts/${d.id}.bin`), 0);

// The page itself before its first frame: index.html and what it loads up front (the entry script,
// its modulepreloads, the stylesheets) plus any .wasm those scripts fetch, gzipped as served. Chunks
// the script imports later (import()) are not counted; fonts the CSS names are not either.
if (!existsSync(join(args.dist, 'index.html'))) throw new Error(`budgets:check: no ${args.dist}/index.html: run \`pnpm exec vite build\` first (or pass --dist)`);
const html = readFileSync(join(args.dist, 'index.html'), 'utf8');
const page = new Set(['index.html']);
for (const m of html.matchAll(/<script\b[^>]*\bsrc="\/?([^"]+)"|<link\b[^>]*\brel="(?:stylesheet|modulepreload)"[^>]*\bhref="\/?([^"]+)"/g)) page.add(m[1] ?? m[2]);
for (const name of [...page]) {
  if (!name.endsWith('.js')) continue;
  for (const m of readFileSync(join(args.dist, name), 'utf8').matchAll(/assets\/[\w.-]+\.wasm/g)) page.add(m[0]);
}
const gz = (name: string) => gzipSync(readFileSync(join(args.dist, name)), { level: 9 }).length;
const scriptBytes = [...page].reduce((s, name) => s + gz(name), 0);
values['first drive MB'] = mb(mapBytes + scriptBytes);
notes['first drive MB'] = 'the map files and the page below';
values['first drive map MB'] = mb(mapBytes);
notes['first drive map MB'] = `map.bin + map.json + ${spawnTiles.length} tiles and ${spawnDistricts.length} districts within ${RESIDENT_RADIUS} m of the spawn`;
values['first drive page MB'] = mb(scriptBytes);
notes['first drive page MB'] = [...page].join(' + ');
values['map total MB'] = mb(files.reduce((s, f) => s + f.bytes, 0));
for (const f of files.filter((f) => !f.name.startsWith('tiles/')).slice(0, 4)) values[`file MB ${f.name}`] = mb(f.bytes);
const biggestTile = files.find((f) => f.name.startsWith('tiles/'))!;
values['largest tile MB'] = mb(biggestTile.bytes);
notes['largest tile MB'] = biggestTile.name;

// ---- every tile's meshes, terrain chunk and scenery cells
const glyphs = map.meta.glyphs as GlyphAtlasMeta;
const terrain = terrainGrid(map);
const stats: TileStat[] = map.meta.tiles.list.map((meta) => tileStat(map.tile(meta)));
let maxVerts = 0, over16 = 0;
for (const t of stats) {
  for (const l of t.layers) {
    if (l.vertices > INDEX16) over16++;
    if (l.vertices > maxVerts) { maxVerts = l.vertices; notes['max tile mesh vertices'] = `${t.id} ${l.name}`; }
  }
}
values['max tile mesh vertices'] = maxVerts;

function tileStat(tile: MapTile): TileStat {
  type View = { pos: { packed?: { count: number }; length: number }; idx: { packed?: { count: number }; length: number; type: string }; lod?: { packed?: { count: number }; length: number; error: number }; min: number[]; scale: number[] };
  const views = (tile.header.layers ?? {}) as Record<string, View>;
  const count = (v: { packed?: { count: number }; length: number }) => v.packed?.count ?? v.length;
  const layers: LayerStat[] = [];
  for (const name of LAYERS) {
    const v = views[name];
    if (!v) continue;
    const box = [0, 1, 2].flatMap((k) => [v.min[k], v.min[k] + 65535 * v.scale[k]]);
    let triangles = count(v.idx) / 3;
    // Lettering joins the building mesh: two triangles per drawn glyph.
    if (name === 'buildings') {
      for (const l of decodeLetterLines(tile)) {
        const boxes = glyphs.styles[['sans', 'serif', 'slab', 'script', 'display'][l.style]]?.boxes ?? [];
        triangles += 2 * l.glyphs.filter((g) => boxes[g * 6 + 2] > 0).length;
      }
    }
    layers.push({ name, vertices: count(v.pos) / 3, triangles, lod: v.lod ? count(v.lod) / 3 : triangles, lodError: v.lod?.error ?? 0, box: [box[0], box[2], box[4], box[1], box[3], box[5]] as LayerStat['box'] });
  }
  const h = tile.header.heights;
  let t: TileStat['terrain'] = null;
  if (h) {
    const cols = h.cols - 2, rows = h.rows - 2;
    const cx = h.x0 + (1 + cols / 2) * terrain.cell, cz = h.z0 + (1 + rows / 2) * terrain.cell;
    t = { cols, rows, cx, cy: terrain.at(cx, cz) || 0, cz };
  }
  const view = tile.header.scenery as SceneryView | undefined;
  // The runtime's blocks (src/scenery.ts split): each cell's instances by the SCENERY_BLOCK square their origin is in.
  const blocks: TileStat['blocks'] = [];
  if (view) {
    const { matrix } = sceneryInstances(tile.buffer, tile.base, view);
    const side = Math.ceil(SCENERY_CELL / SCENERY_BLOCK);
    let m = 0;
    for (const c of view.cells) {
      const x0 = c.x - SCENERY_CELL / 2, z0 = c.z - SCENERY_CELL / 2;
      const cell = Array.from({ length: side * side }, (_, b) => ({ x: x0 + ((b % side) + 0.5) * SCENERY_BLOCK, z: z0 + (Math.floor(b / side) + 0.5) * SCENERY_BLOCK, groups: new Map<number, number>() }));
      for (const { group, count } of c.groups) {
        for (let i = 0; i < count; i++, m++) {
          const bx = Math.min(side - 1, Math.max(0, Math.floor((matrix[m * 16 + 12] - x0) / SCENERY_BLOCK)));
          const bz = Math.min(side - 1, Math.max(0, Math.floor((matrix[m * 16 + 14] - z0) / SCENERY_BLOCK)));
          const g = cell[bz * side + bx].groups;
          g.set(group, (g.get(group) ?? 0) + 1);
        }
      }
      for (const b of cell) if (b.groups.size) blocks.push({ x: b.x, z: b.z, groups: [...b.groups].map(([group, count]) => ({ group, count })) });
    }
  }
  return { id: tile.meta.id, x: tile.meta.x, z: tile.meta.z, layers, terrain: t, blocks };
}

// ---- far field and region draw units
interface Unit { layer: string; box: number[]; range: number; triangles: number; lod: number; lodError: number }
const units: Unit[] = [];
let maxUnit = 0;
const addUnits = (layers: PackedLayerMeta[], bin: ArrayBuffer) => {
  for (const layer of layers) {
    const words = new Uint32Array(bin, layer.units.offset, layer.units.length);
    const bounds = new Float32Array(bin, layer.bounds.offset, layer.bounds.length);
    for (let u = 0; u < bounds.length / UNIT_BOUNDS; u++) {
      const w = u * UNIT_WORDS;
      if (words[w] > INDEX16) over16++;
      if (words[w] > maxUnit) { maxUnit = words[w]; notes['max far/region unit vertices'] = `${layer.name} unit ${u}`; }
      units.push({ layer: layer.name, box: [...bounds.subarray(u * UNIT_BOUNDS, u * UNIT_BOUNDS + 6)], range: bounds[u * UNIT_BOUNDS + 6], triangles: words[w + 1] / 3, lod: words[w + 10] / 3, lodError: layer.lod?.error ?? 0 });
    }
  }
};
if (map.meta.far) addUnits(map.meta.far as PackedLayerMeta[], map.file('far.bin'));
if (map.meta.region) addUnits(map.meta.region.layers, map.file('region.bin'));
values['max far/region unit vertices'] = maxUnit;
values[`meshes over ${INDEX16} vertices`] = over16;
notes[`meshes over ${INDEX16} vertices`] = 'tile layers and far/region units drawn with 32-bit indices';

// ---- the benchmark spots, per tier
// The streamed router with every district attached (and a joined map's deferred cliques) routes exactly as the whole graph does.
const router = new Router(decodeBackbone(map.meta, map.file('map.bin'), map.meta.route.deferred ? map.file('areas.bin') : undefined));
map.districts().forEach((d) => router.attach(d.route));
const places = map.meta.places as Place[];
const node = (name: string) => places.find((p) => p.name === name)!.node;
const templateTris = new Map<number, [number, number, number]>();
/** A group's triangles per instance: fine, coarse and far (kits draw fine only). */
const trisOf = (group: number) => {
  let t = templateTris.get(group);
  if (!t) {
    const list = sceneryTemplates(group);
    const tris = (g: BufferGeometry) => (g.index ? g.index.count : g.getAttribute('position').count) / 3;
    t = [list.reduce((s, k) => s + tris(k.fine), 0), list.reduce((s, k) => s + tris(k.coarse ?? k.fine), 0), list.reduce((s, k) => s + tris(k.far ?? k.coarse ?? k.fine), 0)];
    templateTris.set(group, t);
  }
  return t;
};
/** The batches a kit group draws in (src/scenery.ts: one per material), or none for canopy. */
const batchesOf = (group: number) => sceneryTemplates(group).filter((k) => !k.coarse).map((k) => `batch:${k.kind}`);
const boxDistance = (b: number[], x: number, y: number, z: number) =>
  Math.hypot(Math.max(b[0] - x, 0, x - b[3]), Math.max(b[1] - y, 0, y - b[4]), Math.max(b[2] - z, 0, z - b[5]));

for (const [name, spot] of Object.entries(SPOTS)) {
  const ids = router.route(node(spot.from), node(spot.to));
  const [x, y0, z] = router.node(ids[spotStart(router, ids, spot)])!;
  const y = y0 + EYE;
  notes[`${name} desktop triangles`] = `from ${x.toFixed(0)},${z.toFixed(0)}`;
  for (const [tierName, tier] of [['desktop', DESKTOP_TIER], ['phone', PHONE_TIER]] as [string, RenderTier][]) {
    const resident = stats.filter((t) => tileDistance(t, x, z) <= tier.loadRadius);
    const residentAt = new Set(resident.map((t) => `${t.x},${t.z}`));
    let meshes = 0, triangles = 0, residentTris = 0;
    for (const t of resident) {
      for (const l of t.layers) {
        meshes++;
        residentTris += l.triangles;
        const far = tier.farLodAngle > 0 && l.lodError > 0 && boxDistance(l.box, x, y, z) * tier.farLodAngle > l.lodError;
        triangles += far ? l.lod : l.triangles;
      }
      if (t.terrain) {
        meshes++;
        const d = Math.hypot(t.terrain.cx - x, t.terrain.cy - y, t.terrain.cz - z);
        let stride = 1;
        for (const [i, [s, at]] of TERRAIN_LODS.entries()) if (d >= at * (i >= 2 ? tier.terrainLodScale : 1)) stride = s;
        triangles += Math.ceil(t.terrain.cols / stride) * Math.ceil(t.terrain.rows / stride) * 2;
        residentTris += t.terrain.cols * t.terrain.rows * 2;
      }
    }
    // Scenery: every block in range (each kit to its own range), canopy coarse past the tier's
    // canopy range and far past its far range; one draw per canopy template and LOD in use, one per kit batch.
    const draws = new Set<string>();
    for (const t of resident) {
      for (const b of t.blocks) {
        if (Math.hypot(b.x - x, b.z - z) >= PROP_RANGE) continue;
        const near = Math.hypot(Math.max(Math.abs(b.x - x) - SCENERY_BLOCK / 2, 0), Math.max(Math.abs(b.z - z) - SCENERY_BLOCK / 2, 0));
        const lod = near > tier.canopyFar ? 2 : near > tier.canopyRange ? 1 : 0;
        for (const g of b.groups) {
          const kits = batchesOf(g.group);
          if (near >= propRange(g.group) * (kits.length ? tier.kitRangeScale : 1)) continue;
          triangles += g.count * trisOf(g.group)[kits.length ? 0 : lod];
          if (kits.length) for (const k of kits) draws.add(k);
          else draws.add(`${g.group}:${lod}`);
        }
      }
    }
    meshes += draws.size;
    // Far field and region units within their (tier-capped) draw distance; simplified past their LOD distance.
    // A stand-in unit standing wholly on resident tiles is off (src/farfield.ts, ResidentTiles.covers).
    const size = map.meta.tiles.size;
    const covered = (b: number[]) => {
      for (let tx = Math.floor(b[0] / size) * size; tx <= b[3]; tx += size) {
        for (let tz = Math.floor(b[2] / size) * size; tz <= b[5]; tz += size) if (!residentAt.has(`${tx},${tz}`)) return false;
      }
      return true;
    };
    for (const u of units) {
      const limit = u.range === HOUSE_RANGE ? Math.min(u.range, tier.houseRange) : u.range === BLOCK_RANGE ? Math.min(u.range, tier.blockRange) : u.range;
      const d = boxDistance(u.box, x, y, z);
      if (d >= limit || (u.layer === STAND_IN_LAYER && covered(u.box))) continue;
      meshes++;
      const lodAt = u.lod > 0 && tier.farLodAngle > 0 ? u.lodError / tier.farLodAngle : Infinity;
      triangles += d >= lodAt ? u.lod : u.triangles;
    }
    values[`${name} ${tierName} tiles`] = resident.length;
    values[`${name} ${tierName} meshes`] = meshes;
    values[`${name} ${tierName} triangles`] = Math.round(triangles);
    values[`${name} ${tierName} resident triangles`] = Math.round(residentTris);
  }
}

// ---- report and gate
const width = Math.max(...Object.keys(values).map((k) => k.length));
const fmt = (v: number) => (Number.isInteger(v) ? v.toLocaleString('en-US') : v.toFixed(2));
let base: Record<string, number> = {};
if (args.baseline && !args['write-baseline']) base = (JSON.parse(readFileSync(args.baseline, 'utf8')) as { values: Record<string, number> }).values;
const over: string[] = [];
for (const [k, v] of Object.entries(values)) {
  const was = base[k];
  const limit = LIMITS[k];
  const growth = was ? (v - was) / was : was === 0 && v > 0 ? Infinity : 0;
  const flag = limit !== undefined && v > limit ? `OVER the ${fmt(limit)} limit` : was !== undefined && growth > GROWTH ? `+${(growth * 100).toFixed(1)}% over the baseline ${fmt(was)}` : '';
  if (flag) over.push(`${k}: ${fmt(v)} ${flag}`);
  console.log(`${k.padEnd(width)} ${fmt(v).padStart(12)}${was !== undefined && was !== v ? `  (baseline ${fmt(was)}, ${growth >= 0 ? '+' : ''}${(growth * 100).toFixed(1)}%)` : ''}${limit !== undefined ? `  limit ${fmt(limit)}` : ''}${notes[k] ? `  ${notes[k]}` : ''}${flag ? '  <-- FAIL' : ''}`);
}
if (args.baseline && args['write-baseline']) {
  const rows = Object.entries(values).map(([k, v]) => `    "${k}": ${v}`);
  writeFileSync(args.baseline, `{\n  "values": {\n${rows.join(',\n')}\n  }\n}\n`);
  console.log(`\nwrote ${args.baseline}`);
} else if (args.baseline) {
  if (over.length) {
    console.log(`\nover budget (${args.baseline}):\n  ${over.join('\n  ')}`);
    process.exitCode = 1;
  } else console.log(`\nwithin budget (${args.baseline}, +${GROWTH * 100}% allowed)`);
}
