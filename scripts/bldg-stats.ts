/**
 * Buildings check (analysis only): every core outline's height and roof as the build draws it
 * with data/cache/buildings.bin against what the tag-and-estimate pass alone gave it (today's
 * map), split into houses and the rest.
 *
 * Run: pnpm -s exec tsx scripts/bldg-stats.ts
 */
import { readFileSync } from 'node:fs';
import { BUILDINGS_FILE, BuildingIndex, decodeBuildings } from './lib/buildingdata.ts';
import { buildingHeight, collectFootprints, districtAt, houseAt, residentialLand, roofFrame } from './lib/city.ts';
import { buildTerrain, loadOsm, project, sampleGrid, signedArea, type Ring } from './lib/mapdata.ts';

const centroid = (r: Ring): [number, number] => [r.reduce((s, p) => s + p[0], 0) / r.length, r.reduce((s, p) => s + p[1], 0) / r.length];
const osm = await loadOsm();
const terrain = await buildTerrain();
const { outlines } = collectFootprints(osm.ways, osm.relations, osm.nodes, new Map(osm.ways.map((w) => [w.id, w])));
const land = residentialLand(osm, outlines);
const index = new BuildingIndex(decodeBuildings(readFileSync(new URL(`../data/cache/${BUILDINGS_FILE}`, import.meta.url))).records, project);

interface Row { house: boolean; before: number; after: number; roofBefore: string; roofAfter: string; source: string; turned: boolean; colour: boolean; era: boolean }
const rows: Row[] = [];
for (const f of outlines) {
  const area = Math.abs(signedArea(f.outer));
  if (area < 6) continue;
  const [cx, cz] = centroid(f.outer);
  const house = houseAt(f, area, land);
  const district = districtAt(cx, cz);
  const ref = f.outer.reduce((s, [x, z]) => s + sampleGrid(terrain, x, z), 0) / f.outer.length;
  const frame = roofFrame(f.outer, f.tags);
  const before = buildingHeight(f, area, district, frame, house);
  const data = index.find(f.outer);
  const after = buildingHeight(f, area, district, frame, house, data ? { data, ref } : null);
  // A ridge turned by more than 30° from today's long-axis guess.
  const d = Math.abs(Math.atan2(before.roof.frame.rx, before.roof.frame.rz) - Math.atan2(after.roof.frame.rx, after.roof.frame.rz)) % Math.PI;
  rows.push({
    house, before: before.top, after: after.top, roofBefore: before.roof.shape, roofAfter: after.roof.shape, source: after.source,
    turned: before.roof.shape !== 'flat' && after.roof.shape !== 'flat' && Math.min(d, Math.PI - d) > Math.PI / 6,
    colour: !!data?.colour, era: !!data?.year,
  });
}

const pct = (n: number, of: number) => `${((n / Math.max(1, of)) * 100).toFixed(1)}%`;
const median = (v: number[]) => {
  const s = v.slice().sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : NaN;
};
for (const [label, set] of [['houses', rows.filter((r) => r.house)], ['other buildings', rows.filter((r) => !r.house)]] as const) {
  const lidar = set.filter((r) => r.source === 'lidar');
  const diff = lidar.map((r) => r.before - r.after);
  const count = (k: 'roofBefore' | 'roofAfter') => Object.entries(set.reduce<Record<string, number>>((m, r) => ({ ...m, [r[k]]: (m[r[k]] ?? 0) + 1 }), {})).map(([s, n]) => `${s} ${n}`).join(', ');
  console.log(`${label}: ${set.length}; heights from ${['lidar', 'assessor', 'tagged', 'estimated'].map((s) => `${s} ${pct(set.filter((r) => r.source === s).length, set.length)}`).join(', ')}`);
  console.log(`  today vs lidar (${lidar.length}): today median ${diff.length ? (median(diff) >= 0 ? '+' : '') + median(diff).toFixed(1) : '-'} m, MAE ${(diff.reduce((s, d) => s + Math.abs(d), 0) / Math.max(1, diff.length)).toFixed(1)} m, within 2 m ${pct(diff.filter((d) => Math.abs(d) <= 2).length, diff.length)}, off by 5 m+ ${pct(diff.filter((d) => Math.abs(d) >= 5).length, diff.length)}`);
  console.log(`  roofs today: ${count('roofBefore')}`);
  console.log(`  roofs now:   ${count('roofAfter')}`);
  const changed = set.filter((r) => r.roofBefore !== r.roofAfter).length;
  console.log(`  roof shape changed ${pct(changed, set.length)}, ridge turned >30° ${pct(set.filter((r) => r.turned).length, set.length)}; roof colour from NAIP ${pct(set.filter((r) => r.colour).length, set.length)}, wall by assessor era ${pct(set.filter((r) => r.era).length, set.length)}`);
}
