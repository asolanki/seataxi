/**
 * Storefront frontage report: which corridor businesses land on which wall, the match rate, and
 * which records in scripts/data/storefronts.json are stale (OSM re-surveyed since), renamed or
 * orphaned. Reads data/cache/osm.json only (no map build).
 * Run: pnpm storefronts [--json /tmp/frontages.json]
 */
import { writeFile } from 'node:fs/promises';
import { collectFootprints } from './lib/city.ts';
import { loadOsm } from './lib/mapdata.ts';
import { loadRecords, matchOverrides } from './lib/storefrontkit.ts';
import { collectBusinesses, matchFrontages, namedStreets, PILOTS, streetKey, type Business } from './lib/storefronts.ts';

const osm = await loadOsm();
const byId = new Map(osm.ways.map((w) => [w.id, w]));
const { outlines } = collectFootprints(osm.ways, osm.relations, osm.nodes, byId);
const businesses = collectBusinesses(osm);
const { records, problems } = loadRecords();
const { frontages, unmatched, skipped } = matchFrontages(businesses, outlines, namedStreets(osm), matchOverrides(records));
const own = (b: Business, street: string) => !b.street || streetKey(b.street) === street;
const onOwnStreet = frontages.filter((f) => own(f.business, f.run.street));
const pct = (a: number, b: number) => `${a}/${b} (${((a / Math.max(1, b)) * 100).toFixed(0)}%)`;
const counted = businesses.length - skipped.length;

console.log(`corridor businesses: ${businesses.length} (${skipped.length} duplicate OSM points skipped by records)`);
console.log(`  on a frontage: ${pct(frontages.length, counted)}; on their own addr:street: ${pct(onOwnStreet.length, counted)}`);
for (const pilot of PILOTS) {
  const inPilot = (b: Business) => streetKey(b.street) === streetKey(pilot.street) && b.number >= pilot.from && b.number <= pilot.to;
  const all = businesses.filter((b) => inPilot(b) && !skipped.some((s) => s.business === b));
  const hit = onOwnStreet.filter((f) => inPilot(f.business));
  console.log(`pilot ${pilot.name}: ${pct(hit.length, all.length)}, ${all.filter((b) => records[b.key]).length} with look records`);
  for (const f of frontages.filter((g) => inPilot(g.business)).sort((a, b) => a.business.number - b.business.number)) {
    console.log(`  ${String(f.business.number).padEnd(5)} ${f.business.name.padEnd(32)} ${f.business.key.padEnd(14)} w${f.run.host} share ${f.t0.toFixed(1)}-${f.t1.toFixed(1)} of ${f.run.length.toFixed(1)} m${f.secondary ? ' (basement/upstairs)' : ''}${records[f.business.key] ? ' [record]' : ''}`);
  }
  for (const u of unmatched.filter((v) => inPilot(v.business))) console.log(`  miss: ${u.business.name}: ${u.reason}`);
}
const reasons = new Map<string, number>();
for (const u of unmatched) {
  const reason = u.reason.replace(/ on .*$/, ' on its own street');
  reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
}
console.log('unmatched or off their street:', Object.fromEntries(reasons));

// Freshness: a record is stale once OSM re-surveys the business after the record was checked.
const byKey = new Map(businesses.map((b) => [b.key, b]));
for (const [key, record] of Object.entries(records)) {
  const b = byKey.get(key);
  if (!b) console.log(`record ${key} (${record.name}): no such business in OSM any more`);
  else if (b.name !== record.name) console.log(`record ${key}: OSM now calls it ${b.name}, the record says ${record.name}`);
  else if (b.checked > record.checked) console.log(`record ${key} (${record.name}): OSM re-surveyed ${b.checked}, record checked ${record.checked}`);
}
for (const p of problems) console.log(`record problem: ${p}`);

const out = process.argv.indexOf('--json');
if (out > 0) {
  await writeFile(process.argv[out + 1], JSON.stringify({
    frontages: frontages.map((f) => ({ key: f.business.key, name: f.business.name, street: f.business.street, number: f.business.number, host: f.run.host, run: [f.run.ax, f.run.az, f.run.dx, f.run.dz, f.run.length], t0: f.t0, t1: f.t1, door: f.door, secondary: f.secondary })),
    unmatched: unmatched.map((u) => ({ key: u.business.key, name: u.business.name, reason: u.reason })),
  }, null, 1));
}
