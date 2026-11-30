/**
 * Parity harness: the Overpass JSON the pipeline reads today vs the PBF loader, over today's AREA.
 *
 * Run: `pnpm -s tsx scripts/metro-parity.ts`
 *
 * The PBF is first clipped to AREA with osmium, then filtered with CORE_OSM_FILTER (the predicates
 * fetch-data.ts's Overpass query expresses). Counts, tag presence and the element-id sets are
 * compared. Expected differences, all reported rather than hidden:
 *   - data vintage: osm.json was downloaded 2026-11-24, the Geofabrik extract is from the same day
 *     but a different hour;
 *   - bbox semantics: Overpass selects a way/relation whose geometry intersects the box and
 *     recurses to every member; the clip here uses `osmium extract -s smart -S types=multipolygon`,
 *     which completes multipolygon relations (building/park/water) but not other relation types;
 *   - Overpass's `out body; >;` prints relation member ways without tags where osmium keeps the
 *     real tags; a member way with no tags of its own is tagged here and untagged there.
 */
import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import { AREA } from './area.ts';
import { loadOsm, type OsmData, type Tags } from './lib/mapdata.ts';
import { CORE_OSM_FILTER, loadOsmPbf } from './lib/osmpbf.ts';

const run = promisify(execFile);
const PBF = new URL('../data/cache/metro/washington-latest.osm.pbf', import.meta.url);
const CLIP = '/tmp/seataxi-area.osm.pbf';

function tagsOf(data: OsmData) {
  const counts = new Map<string, number>();
  const bump = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const way of data.ways) {
    if (way.tags.highway) bump('way.highway');
    if (way.tags.building) bump('way.building');
    if (way.tags['building:part']) bump('way.building:part');
    if (way.tags.leisure) bump('way.leisure');
    if (way.tags.landuse) bump('way.landuse');
    if (way.tags.natural) bump('way.natural');
    if (way.tags.man_made) bump('way.man_made');
    if (way.tags.shop) bump('way.shop');
    if (way.tags.amenity) bump('way.amenity');
    if (way.tags.tourism) bump('way.tourism');
    if (way.tags.historic) bump('way.historic');
    if (way.tags.railway) bump('way.railway');
  }
  for (const [, tags] of data.nodeTags) {
    if (tags.natural === 'tree') bump('node.tree');
    if (tags.highway) bump('node.highway');
    if (tags.shop) bump('node.shop');
    if (tags.amenity) bump('node.amenity');
    if (tags.tourism) bump('node.tourism');
    if (tags.historic) bump('node.historic');
    if (tags.railway) bump('node.railway');
    if (tags.man_made) bump('node.man_made');
  }
  for (const rel of data.relations) {
    if (rel.tags.building) bump('rel.building');
    if (rel.tags.leisure) bump('rel.leisure');
    if (rel.tags.natural) bump('rel.natural');
  }
  return counts;
}

function compare(a: OsmData, b: OsmData) {
  const ids = (d: OsmData) => ({
    ways: new Set(d.ways.map((w) => w.id)),
    relations: new Set(d.relations.map((r) => r.id)),
    nodes: new Set(d.nodes.keys()),
    nodeTags: new Set(d.nodeTags.keys()),
  });
  const A = ids(a);
  const B = ids(b);
  const diff = (x: Set<number>, y: Set<number>) => {
    const only: number[] = [];
    for (const id of x) if (!y.has(id)) only.push(id);
    return only;
  };
  const sample = (list: number[], n = 12) => list.slice(0, n).join(', ') + (list.length > n ? `, ... (${list.length})` : '');
  const wOnlyA = diff(A.ways, B.ways);
  const wOnlyB = diff(B.ways, A.ways);
  const nOnlyA = diff(A.nodeTags, B.nodeTags);
  const nOnlyB = diff(B.nodeTags, A.nodeTags);
  const rOnlyA = diff(A.relations, B.relations);
  const rOnlyB = diff(B.relations, A.relations);
  console.log(`\nset differences (Overpass - PBF / PBF - Overpass):`);
  console.log(`  ways: ${wOnlyA.length} / ${wOnlyB.length}${wOnlyA.length ? ` | only Overpass: ${sample(wOnlyA)}` : ''}${wOnlyB.length ? ` | only PBF: ${sample(wOnlyB)}` : ''}`);
  console.log(`  tagged nodes: ${nOnlyA.length} / ${nOnlyB.length}${nOnlyA.length ? ` | only Overpass: ${sample(nOnlyA)}` : ''}${nOnlyB.length ? ` | only PBF: ${sample(nOnlyB)}` : ''}`);
  console.log(`  relations: ${rOnlyA.length} / ${rOnlyB.length}${rOnlyA.length ? ` | only Overpass: ${sample(rOnlyA)}` : ''}${rOnlyB.length ? ` | only PBF: ${sample(rOnlyB)}` : ''}`);

  // Tag agreement on the elements both loaders kept: ids must be identical, not just plentiful.
  const byId = new Map(b.ways.map((w) => [w.id, w]));
  let tagMismatch = 0;
  const mismatchSamples: string[] = [];
  for (const way of a.ways) {
    const other = byId.get(way.id);
    if (!other) continue;
    const ka = Object.keys(way.tags).sort().join('\u0001');
    const kb = Object.keys(other.tags).sort().join('\u0001');
    if (ka !== kb || Object.entries(way.tags).some(([k, v]) => other.tags[k] !== v)) {
      tagMismatch++;
      if (mismatchSamples.length < 5) mismatchSamples.push(`${way.id}: ${ka.split('\u0001').slice(0, 4).join(',')} vs ${kb.split('\u0001').slice(0, 4).join(',')}`);
    }
  }
  console.log(`  common ways with different tags: ${tagMismatch}${mismatchSamples.length ? ` (${mismatchSamples.join(' | ')})` : ''}`);

  // Explain the set differences instead of just printing them: complete_ways brings nodes of a
  // crossing way from outside AREA, and a relation member way outside the clip is absent from PBF.
  const inArea = (id: number) => {
    const p = b.nodeLatLon.get(id) ?? a.nodeLatLon.get(id);
    if (!p) return null;
    const [lon, lat] = p;
    return lon >= AREA.west && lon <= AREA.east && lat >= AREA.south && lat <= AREA.north;
  };
  const extraNodes = nOnlyB.map((id) => b.nodeTags.get(id)).filter((t): t is Tags => !!t);
  const outside = nOnlyB.filter((id) => inArea(id) === false).length;
  const tags = new Map<string, number>();
  for (const t of extraNodes) {
    const key = Object.entries(t).map(([k, v]) => `${k}=${v}`).slice(0, 2).join('&');
    tags.set(key, (tags.get(key) ?? 0) + 1);
  }
  console.log(`  PBF-only tagged nodes: ${nOnlyB.length}, ${outside} outside AREA (the clip keeps every node of a way that crosses the box); tags: ${[...tags].sort((x, y) => y[1] - x[1]).slice(0, 6).map(([k, n]) => `${k}×${n}`).join(', ')}`);
  const insideNodes = nOnlyB.filter((id) => inArea(id) === true);
  const skeletons = insideNodes.filter((id) => a.nodes.has(id)).length;
  console.log(`  of those, ${insideNodes.length} lie inside AREA and ${skeletons} of them are present in osm.json only as untagged skeleton nodes (fetchTiles keeps the first copy of an id across tiles, and a neighbouring tile's \`>; out skel\` can arrive before the tagged copy)`);
  const wayB = new Map(b.ways.map((w) => [w.id, w]));
  const classOf = (t: Tags) => ['highway', 'building', 'natural', 'leisure', 'landuse', 'waterway'].find((k) => t[k] !== undefined) ?? 'other';
  const extraWays = wOnlyB.map((id) => wayB.get(id)!);
  const extraInside = extraWays.filter((w) => w.nodes.some((n) => inArea(n) === true)).length;
  const extraClasses = new Map<string, number>();
  for (const w of extraWays) extraClasses.set(`${classOf(w.tags)}=${w.tags[classOf(w.tags)] ?? ''}`, (extraClasses.get(`${classOf(w.tags)}=${w.tags[classOf(w.tags)] ?? ''}`) ?? 0) + 1);
  console.log(`  PBF-only ways: ${extraWays.length}, ${extraInside} with a node inside AREA; classes: ${[...extraClasses].map(([k, n]) => `${k}×${n}`).join(', ') || 'none'}`);
  const memberWayIds = new Set<number>();
  for (const rel of a.relations) for (const m of rel.members) if (m.type === 'way') memberWayIds.add(m.ref);
  const onlyMemberWays = wOnlyA.filter((id) => memberWayIds.has(id)).length;
  console.log(`  Overpass-only ways: ${wOnlyA.length}, ${onlyMemberWays} are members of a relation (the clip's strategy does not complete them)`);
  const tagDiff = (id: number) => {
    const x = a.ways.find((w) => w.id === id)?.tags;
    const y = b.ways.find((w) => w.id === id)?.tags;
    const keys = [...new Set([...Object.keys(x ?? {}), ...Object.keys(y ?? {})])].filter((k) => (x ?? {})[k] !== (y ?? {})[k]);
    return keys.map((k) => `${k}: ${(x ?? {})[k]} -> ${(y ?? {})[k]}`).join(', ');
  };
  if (tagMismatch) console.log(`  tag diffs: ${a.ways.filter((w) => b.ways.some((o) => o.id === w.id) && JSON.stringify(w.tags) !== JSON.stringify(b.ways.find((o) => o.id === w.id)!.tags)).slice(0, 8).map((w) => `${w.id} [${tagDiff(w.id)}]`).join(' | ')}`);

  const ca = tagsOf(a);
  const cb = tagsOf(b);
  const keys = [...new Set([...ca.keys(), ...cb.keys()])].sort();
  console.log('\nby class (Overpass / PBF, difference):');
  for (const k of keys) {
    const x = ca.get(k) ?? 0;
    const y = cb.get(k) ?? 0;
    const pct = x ? (((y - x) / x) * 100).toFixed(1) : 'n/a';
    console.log(`  ${k.padEnd(18)} ${String(x).padStart(7)} / ${String(y).padStart(7)}  ${y === x ? '' : `${y > x ? '+' : ''}${y - x} (${pct}%)`}`);
  }
}

async function main() {
  if (!existsSync(PBF)) throw new Error(`${PBF.pathname} missing; run MAP_METRO=pbf pnpm tsx scripts/fetch-metro.ts`);
  console.log(`washington-latest.osm.pbf: ${(statSync(PBF).size / 1e6).toFixed(1)} MB`);
  if (!existsSync(CLIP)) {
    const box = `${AREA.west},${AREA.south},${AREA.east},${AREA.north}`;
    const t0 = performance.now();
    await run('osmium', ['extract', '--overwrite', '-b', box, '-s', 'smart', '-S', 'types=multipolygon', '-o', CLIP, PBF.pathname]);
    console.log(`AREA clip: ${(statSync(CLIP).size / 1e6).toFixed(1)} MB in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
  }
  const tOverpass = performance.now();
  const overpass = await loadOsm();
  const tPbf = performance.now();
  const pbf = loadOsmPbf(CLIP, CORE_OSM_FILTER);
  const tDone = performance.now();

  console.log(`\nOverpass JSON: nodes ${overpass.nodes.size} (${overpass.nodeTags.size} tagged), ways ${overpass.ways.length}, relations ${overpass.relations.length}, load ${((tPbf - tOverpass) / 1000).toFixed(1)}s`);
  console.log(`PBF+filter:    nodes ${pbf.nodes.size} (${pbf.nodeTags.size} tagged), ways ${pbf.ways.length}, relations ${pbf.relations.length}, load ${((tDone - tPbf) / 1000).toFixed(1)}s`);
  compare(overpass, pbf);

  // A couple of concrete tag reads the build depends on, to show the shape is not just countable.
  const find = (d: OsmData, key: string, value: string) => d.ways.find((w: { tags: Tags }) => w.tags[key] === value);
  for (const [key, value] of [['name', 'Pike Street'], ['building', 'yes'], ['name', 'Alaskan Way Viaduct']] as const) {
    const x = find(overpass, key, value);
    const y = find(pbf, key, value);
    console.log(`sample ${key}=${value}: Overpass ${x?.id} ${x ? JSON.stringify(x.tags).slice(0, 140) : 'none'}`);
    console.log(`sample ${key}=${value}: PBF      ${y?.id} ${y ? JSON.stringify(y.tags).slice(0, 140) : 'none'}`);
  }
}

await main();
