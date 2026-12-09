// World audit over the shipped map: the defects drives used to find by eye. Buildings floating,
// buried, standing in a lane or off their lidar height, and storefront lettering oversized,
// mirrored, off the street or missing glyphs; props and people in a lane, canopies through decks,
// walks on a freeway's shoulder; places unreachable, off the road, sharing a stop or with nothing
// that names them; roads under water and water the taxi can drive into; storefront records' signs
// not drawn, or not seen from their street; and where a joined map's pieces meet, ground, streets
// and posts that disagree across the line (scripts/check/world-seams.ts). Needs a built map
// (map.json, map.bin, districts/, tiles/, named-streets.bin, storefront-signs.json, plain or .gz).
// data/cache/buildings.bin adds the lidar check.
//
//   pnpm world:check [--map public/map] [--only buildings,props,places,water,signs,seams] [--json out.json]
//                    [--top 15] [--near=x,z,r] [--recall]
//
// --near=x,z,r checks only the tiles within r m of (x, z). --recall re-creates the historical defects (scripts/check/world-recall.ts) on the loaded map and
// reports which each check catches. Otherwise it reports and never fails.
import { existsSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { printCounts, countFindings, SEVERITIES } from './counts.ts';
import { openMap } from './loadmap.ts';
import { BUILDING_KINDS, checkBuildings } from './world-buildings.ts';
import { checkPlaces, PLACE_KINDS } from './world-places.ts';
import { checkProps, PROP_KINDS } from './world-props.ts';
import { checkSeams, SEAM_KINDS } from './world-seams.ts';
import { runRecall } from './world-recall.ts';
import { checkSigns, SIGN_KINDS } from './world-signs.ts';
import { checkWater, WATER_KINDS } from './world-water.ts';
import { loadWorld, type Finding, type World } from './worldgeo.ts';

const { values: args } = parseArgs({
  options: {
    map: { type: 'string', default: 'public/map' },
    only: { type: 'string' },
    json: { type: 'string' },
    top: { type: 'string', default: '15' },
    near: { type: 'string' },
    'buildings-bin': { type: 'string', default: 'data/cache/buildings.bin' },
    recall: { type: 'boolean', default: false },
  },
});

/** Findings this close to the core terrain's edge (m) are dropped. */
const EDGE = 15;

export const SECTIONS = {
  buildings: { kinds: BUILDING_KINDS, run: (w: World) => checkBuildings(w) },
  props: { kinds: PROP_KINDS, run: (w: World) => checkProps(w) },
  places: { kinds: PLACE_KINDS, run: (w: World) => checkPlaces(w) },
  water: { kinds: WATER_KINDS, run: (w: World) => checkWater(w) },
  signs: { kinds: SIGN_KINDS, run: (w: World) => checkSigns(w) },
  seams: { kinds: SEAM_KINDS, run: (w: World) => checkSeams(w) },
};
type Section = keyof typeof SECTIONS;

const seconds = () => process.uptime().toFixed(1);
const map = openMap(args.map);
const lidar = existsSync(args['buildings-bin']) ? args['buildings-bin'] : undefined;
const world = loadWorld(map, lidar);
const near = args.near?.split(',').map(Number);
if (near) world.focus = { x: near[0], z: near[1], r: near[2] };
console.log(`world:check ${args.map}: ${map.meta.tiles.list.length} tiles loaded in ${seconds()} s${lidar ? `, lidar records from ${lidar}` : '; no data/cache/buildings.bin, so no lidar-height check'}`);

if (args.recall) {
  process.exitCode = await runRecall(world, args.only?.split(','));
} else {
  const sections = (args.only?.split(',') ?? Object.keys(SECTIONS)) as Section[];
  const kinds: string[] = [];
  let findings: Finding[] = [];
  for (const name of sections) {
    const section = SECTIONS[name];
    if (!section) throw new Error(`world:check: no section ${name} (${Object.keys(SECTIONS).join(', ')})`);
    // Without the lidar records the lidar kind is not measured, so it is not gated either.
    kinds.push(...section.kinds.filter((k) => lidar || k !== 'lidar-height'));
    const found = await section.run(world);
    console.log(`${name}: ${found.length} findings (${seconds()} s)`);
    findings.push(...found);
  }
  if (near) findings = findings.filter((f) => Math.hypot(f.x - near[0], f.z - near[1]) <= near[2]);
  // The core terrain's edge: half-built blocks and roads cut by the map's boundary (as roads:check drops them).
  const { x0, z0, cols, rows, cell } = world.terrain;
  findings = findings.filter((f) => Math.min(f.x - x0, x0 + (cols - 1) * cell - f.x, f.z - z0, z0 + (rows - 1) * cell - f.z) > EDGE);
  const rank = (f: Finding) => SEVERITIES.indexOf(f.severity) * 1e6 + Math.abs(f.value);
  findings.sort((a, b) => a.section.localeCompare(b.section) || a.kind.localeCompare(b.kind) || rank(b) - rank(a));
  const line = (f: Finding) =>
    `  ${f.severity.padEnd(6)} ${f.kind.padEnd(18)} ${`${Math.round(f.x)},${Math.round(f.z)}`.padEnd(12)} ${f.value.toFixed(2).padStart(8)} ${f.unit.padEnd(6)} ${f.name} — ${f.detail}${(f.hits ?? 1) > 1 ? ` (${f.hits} hits)` : ''}`;
  const top = Number(args.top);
  for (const kind of kinds) {
    const list = findings.filter((f) => f.kind === kind);
    if (!list.length) continue;
    console.log(`\n${kind}: ${list.length}`);
    for (const f of [...list].sort((a, b) => rank(b) - rank(a)).slice(0, top)) console.log(line(f));
  }
  console.log('');
  printCounts(countFindings(kinds, findings));
  if (args.json) writeFileSync(args.json, JSON.stringify(findings, null, 1));
  console.log(`\n${findings.length} findings in ${seconds()} s`);
}
