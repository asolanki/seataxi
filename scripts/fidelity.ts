/**
 * Street-level gap report: per feature category (scripts/lib/fidelity.ts CATEGORIES), what the
 * source data has inside a lon/lat box (OSM, the City and County inventories in data/cache) beside
 * what the last map build drew there (its feature log, data/build/features.json.gz), as a Markdown
 * table. "Matched" is the share of data points with a drawn feature of the category close by;
 * "invented" counts drawn features with no data point near them (the old dice). Run it on an area
 * before and after a rule change; without --box it covers the whole map. `MAP_FEATURES_ONLY=1 pnpm
 * map:build` writes the feature log and stops before packing the map.
 *
 *   pnpm fidelity:report [--box lat0,lon0,lat1,lon1] [--out report.md] [--title "Pike Place"]
 */
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { AREA } from './area.ts';
import { CATEGORIES, readFeatures, type Feature } from './lib/fidelity.ts';
import { loadOsm, project } from './lib/mapdata.ts';
import { loadStreetData } from './lib/streetdata.ts';

const { values: args } = parseArgs({
  options: {
    box: { type: 'string' },
    out: { type: 'string' },
    title: { type: 'string' },
  },
});

const [lat0, lon0, lat1, lon1] = args.box ? args.box.split(',').map(Number) : [AREA.south, AREA.west, AREA.north, AREA.east];
if (![lat0, lon0, lat1, lon1].every(Number.isFinite)) throw new Error('--box wants lat0,lon0,lat1,lon1');
const [ax, az] = project(Math.min(lon0, lon1), Math.max(lat0, lat1));
const [bx, bz] = project(Math.max(lon0, lon1), Math.min(lat0, lat1));
const inBox = (f: Feature) => f.x >= ax && f.x <= bx && f.z >= az && f.z <= bz;

const [osm, street] = await Promise.all([loadOsm(), loadStreetData()]);
const drawn = readFeatures();
if (!street) console.warn('fidelity: no street data in data/cache (MAP_FETCH=street pnpm map:fetch, or pnpm data:pull)');
if (!drawn) console.warn('fidelity: no feature log (data/build/features.json.gz): run pnpm map:build first');

/** "a 12, b 3, …" for the commonest kinds (by count, or by metres for surfaces). */
function kinds(list: Feature[], byLength: boolean, top = 5): string {
  const tally = new Map<string, number>();
  for (const f of list) tally.set(f.kind, (tally.get(f.kind) ?? 0) + (byLength ? (f.len ?? 0) : 1));
  const sorted = [...tally].sort((a, b) => b[1] - a[1]);
  const shown = sorted.slice(0, top).map(([k, n]) => `${k} ${Math.round(n)}${byLength ? ' m' : ''}`);
  return shown.join(', ') + (sorted.length > top ? `, +${sorted.length - top} more` : '');
}

/** Features near a point, by a 16 m grid. */
class Near {
  private readonly cells = new Map<string, Feature[]>();
  constructor(list: Feature[]) {
    for (const f of list) {
      const key = `${Math.floor(f.x / 16)},${Math.floor(f.z / 16)}`;
      const cell = this.cells.get(key);
      if (cell) cell.push(f);
      else this.cells.set(key, [f]);
    }
  }
  any(x: number, z: number, r: number): boolean {
    const reach = Math.ceil(r / 16);
    const cx = Math.floor(x / 16), cz = Math.floor(z / 16);
    for (let dz = -reach; dz <= reach; dz++) {
      for (let dx = -reach; dx <= reach; dx++) {
        for (const f of this.cells.get(`${cx + dx},${cz + dz}`) ?? []) if (Math.hypot(f.x - x, f.z - z) <= r) return true;
      }
    }
    return false;
  }
}

const sum = (list: Feature[]) => list.reduce((s, f) => s + (f.len ?? 0), 0);
const lines: string[] = [];
const where = args.box ? `box ${args.box}` : 'the whole map';
lines.push(`# Street fidelity: ${args.title ?? where}`, '');
lines.push(`Data: OSM (data/cache/osm.json, osm-street.json), City of Seattle and King County inventories (city.json, fetched ${street?.fetched ?? 'never'}). Drawn: map build ${drawn?.stamp ?? 'none'}. Area: ${where}, ${Math.round(bx - ax)} × ${Math.round(bz - az)} m.`, '');
lines.push('| category | data has | data kinds | drawn | drawn kinds | matched | invented |', '|---|---:|---|---:|---|---:|---:|');
for (const cat of CATEGORIES) {
  const has = cat.has({ osm, street }).filter(inBox);
  const out = (drawn?.cats[cat.id] ?? []).filter(inBox);
  if (cat.match === 0) {
    lines.push(`| ${cat.label} | ${Math.round(sum(has))} m | ${kinds(has, true)} | ${Math.round(sum(out))} m | ${kinds(out, true)} | | |`);
    continue;
  }
  const near = new Near(out);
  const hasNear = new Near(has);
  const matched = has.filter((f) => near.any(f.x, f.z, cat.match)).length;
  const invented = out.filter((f) => !hasNear.any(f.x, f.z, cat.match)).length;
  const sources = [...new Set(has.map((f) => f.source))].map((s) => `${s} ${has.filter((f) => f.source === s).length}`).join(' + ');
  const pct = has.length ? `${Math.round((matched / has.length) * 100)}%` : '–';
  lines.push(`| ${cat.label} | ${has.length}${sources ? ` (${sources})` : ''} | ${kinds(has, false)} | ${out.length} | ${kinds(out, false)} | ${pct} | ${invented} |`);
}
const extra = Object.keys(drawn?.cats ?? {}).filter((id) => !CATEGORIES.some((c) => c.id === id));
if (extra.length) {
  lines.push('', '| also drawn | count | kinds |', '|---|---:|---|');
  for (const id of extra) {
    const out = drawn!.cats[id].filter(inBox);
    lines.push(`| ${id} | ${out.length} | ${kinds(out, false, 8)} |`);
  }
}
const text = `${lines.join('\n')}\n`;
if (args.out) writeFileSync(args.out, text);
console.log(text);
