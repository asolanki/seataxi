// Traffic-height audit: every lane Traffic drives (src/traffic.ts; a road with a speed limit), at
// the height Traffic puts its cars, against the road surface the taxi drives there
// (scripts/check/tracks.ts). A city road rides the terrain grid, or its shipped height profile where
// the two part (src/trafficdeck.ts profileShare: a deck, a bore, a stretch lifted over a lower road);
// a freeway rides the deck profile its sky probes give (src/trafficdeck.ts deckProfile), here probed
// against the collision world the game builds. Finds cars driven under the road (Terry Ave into
// Pike St dropped them 7 m into the I-5 cut under the junction's deck) or floating over it. Needs a
// built map (as roads:check). Seconds near a spot, about 20 s on the whole map.
//
//   pnpm traffic:check [--map public/map] [--near x,z,r] [--top 25] [--json out.json]
//                      [--baseline scripts/check/traffic.baseline.json] [--write-baseline | --ratchet]
//
// With --baseline it exits 1 on a finding site the baseline does not hold or a kind/severity count
// above the baseline's (scripts/check/baseline.ts). A negative x needs the = form: --near=-1009,-4419,30.
import RAPIER from '@dimforge/rapier3d-compat';
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { DECK_SKY_DIST, DECK_SKY_Y, deckProfile, profileAt, profileShare } from '../../src/trafficdeck.ts';
import { countFindings, gate, printCounts, type Severity } from './baseline.ts';
import { collisionWorld, drivableRoads, openMap, terrainGrid, type MapRoad as Road } from './loadmap.ts';
import { continuations, lanesOf, pathOf, Prober, resample, STEP } from './tracks.ts';
import { severityOf } from './worldgeo.ts';

type Kind = 'traffic-under' | 'traffic-over';
const KINDS: Kind[] = ['traffic-under', 'traffic-over'];
/** How far (m) a car rides under or over the road: sunk to its sills, to its roof, out of sight. */
const LIMITS = [0.5, 1.5, 3];
/** Findings this close together (m) are one site. */
const MERGE = 8;
/** Findings this close (m) to the core terrain's edge are left out: the ground ends there. */
const EDGE = 15;

interface Finding {
  kind: Kind;
  severity: Severity;
  /** Traffic's height less the road surface's (m). */
  value: number;
  road: string;
  road_index: number;
  lane: string;
  /** Where Traffic's height comes from: the terrain grid, the road's shipped profile or a freeway's deck profile. */
  source: string;
  x: number;
  y: number;
  z: number;
}

const { values: args } = parseArgs({
  options: {
    map: { type: 'string', default: 'public/map' },
    near: { type: 'string' },
    top: { type: 'string', default: '25' },
    json: { type: 'string' },
    baseline: { type: 'string' },
    'write-baseline': { type: 'boolean', default: false },
    ratchet: { type: 'boolean', default: false },
  },
});
const near = args.near?.split(',').map(Number);
if (args.ratchet && near) throw new Error('traffic:check: --ratchet needs a whole-map run, not --near');

const started = performance.now();
const map = openMap(args.map);
const { world } = await collisionWorld(map);
const terrain = terrainGrid(map);
const { streets, traffic } = map.tables();
const roads = drivableRoads(map, true);
const ends = continuations(roads);
const prober = new Prober(world);
const { x0, z0, cell, cols, rows } = map.meta.terrain;
const x1 = x0 + (cols - 1) * cell, z1 = z0 + (rows - 1) * cell;
const inside = (x: number, z: number) => Math.min(x - x0, x1 - x, z - z0, z1 - z) >= EDGE;

const sky = new RAPIER.Ray({ x: 0, y: DECK_SKY_Y, z: 0 }, { x: 0, y: -1, z: 0 });
/** The top surface at (x, z), as Traffic's probe from the sky meets it (NaN on a miss). */
function probe(x: number, z: number) {
  sky.origin = { x, y: DECK_SKY_Y, z };
  const hit = world.castRay(sky, DECK_SKY_DIST, true);
  return hit ? DECK_SKY_Y - hit.timeOfImpact : NaN;
}
/**
 * Traffic's deck line for a freeway (src/traffic.ts deckOf): its vertex profile, as (m along,
 * height) pairs; null on a city road.
 */
function freewayLineOf(road: Road): Float64Array | null {
  if (!road.freeway) return null;
  const n = road.pts.length / 2;
  const ys = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const h = probe(road.pts[i * 2], road.pts[i * 2 + 1]);
    ys[i] = Number.isFinite(h) ? h : i > 0 ? ys[i - 1] : NaN;
  }
  for (let i = 0; i < n; i++) if (!Number.isFinite(ys[i])) ys[i] = i > 0 ? ys[i - 1] : 0;
  // No neighbour's profile is cached here: the ends are as a car finds them first.
  const pick = deckProfile(ys, road.pts, probe, NaN, NaN);
  const line = new Float64Array(n * 2);
  for (let i = 0; i < n; i++) {
    line[i * 2] = i > 0 ? line[i * 2 - 2] + Math.hypot(road.pts[i * 2] - road.pts[i * 2 - 2], road.pts[i * 2 + 1] - road.pts[i * 2 - 1]) : 0;
    line[i * 2 + 1] = pick[i];
  }
  return line;
}

const raw: Finding[] = [];
let checked = 0;
let laneKm = 0;
for (const road of roads) {
  if (traffic.limit[road.index] === 0) continue;
  if (near) {
    let close = false;
    for (let i = 0; i < road.pts.length && !close; i += 2) close = Math.hypot(road.pts[i] - near[0], road.pts[i + 1] - near[1]) <= near[2] + 100;
    if (!close) continue;
  }
  const path = pathOf(road, ends);
  if (path.h.every(Number.isNaN)) continue;
  checked++;
  const sm = resample(path);
  const k0 = Math.round(path.s0 / STEP);
  const k1 = Math.min(Math.round(path.s1 / STEP), sm.count - 1);
  const line = freewayLineOf(road);
  const a = streets.profileStart[road.index], b = streets.profileStart[road.index + 1];
  const profile = b > a ? streets.profile.subarray(a * 2, b * 2) : null;
  // The lanes cars drive; a road too narrow for two is driven on its centre line.
  const all = lanesOf(road);
  const lanes = all.some((l) => l.lat !== 0) ? all.filter((l) => l.lat !== 0) : all.filter((l) => l.dir === 1);
  const label = road.name || `(unnamed ${road.kind})`;
  for (const lane of lanes) {
    const t = prober.track(sm, lane.lat);
    laneKm += (path.s1 - path.s0) / 1000;
    // One finding per run of samples off the surface, at its worst.
    let worst: Finding | null = null;
    const flush = () => {
      if (worst) raw.push(worst);
      worst = null;
    };
    for (let k = k0; k <= k1; k++) {
      const x = t.x[k], z = t.z[k], y = t.y[k];
      if (Number.isNaN(y) || !inside(x, z) || (near && Math.hypot(x - near[0], z - near[1]) > near[2])) {
        flush();
        continue;
      }
      const u = k * STEP - path.s0;
      const ground = terrain.at(x, z);
      const own = profile ? profileAt(profile, u) : ground;
      const share = profileShare(own - ground);
      const ty = line ? profileAt(line, u) : ground + (own - ground) * share;
      const dy = ty - y;
      const sev = severityOf(Math.abs(dy), LIMITS);
      if (!sev) {
        flush();
        continue;
      }
      if (!worst || Math.abs(dy) > Math.abs(worst.value)) {
        worst = {
          kind: dy < 0 ? 'traffic-under' : 'traffic-over', severity: sev, value: Math.round(dy * 100) / 100,
          road: label, road_index: road.index, lane: lane.label, source: line ? 'deck profile' : share > 0 ? 'road profile' : 'terrain grid',
          x: Math.round(x * 10) / 10, y: Math.round(y * 100) / 100, z: Math.round(z * 10) / 10,
        };
      }
    }
    flush();
  }
}

// One site per defect: the worst finding, the rest within MERGE of it folded in.
const rank = (f: Finding) => (['minor', 'major', 'severe'] as const).indexOf(f.severity);
raw.sort((a, b) => rank(b) - rank(a) || Math.abs(b.value) - Math.abs(a.value) || a.x - b.x || a.z - b.z);
const findings: Finding[] = [];
for (const f of raw) if (!findings.some((g) => g.kind === f.kind && Math.hypot(g.x - f.x, g.z - f.z) <= MERGE)) findings.push(f);

const line = (f: Finding) =>
  `${f.severity.padEnd(6)} ${f.kind.padEnd(13)} ${`${f.x},${f.z}`.padEnd(16)} road y ${f.y.toFixed(1).padStart(5)}  traffic ${f.value > 0 ? '+' : ''}${f.value.toFixed(2)} m (${f.source})  — ${f.road} [#${f.road_index}, ${f.lane}]`;
console.log(`traffic:check ${args.map}${near ? ` near ${near.join(',')}` : ''}: ${checked} roads, ${laneKm.toFixed(0)} lane-km, ${((performance.now() - started) / 1000).toFixed(1)} s\n`);
printCounts(countFindings(KINDS, findings));
const top = Number(args.top);
if (top > 0 && findings.length) {
  console.log(`\nworst ${Math.min(top, findings.length)} of ${findings.length}:`);
  for (const f of findings.slice(0, top)) console.log(line(f));
}
if (args.json) writeFileSync(args.json, JSON.stringify({ findings }, null, 1));
if (args.baseline || args['write-baseline']) {
  process.exitCode = gate({
    path: args.baseline ?? 'scripts/check/traffic.baseline.json',
    mode: args['write-baseline'] ? 'write' : args.ratchet ? 'ratchet' : 'check',
    kinds: KINDS,
    findings,
    radius: MERGE,
    line,
  });
}
