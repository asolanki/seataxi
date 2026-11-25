import { sampleGrid, WATER_DEM } from './mapdata.ts';
import type { Road } from './streets.ts';

/**
 * Street grade audit: the grade the car drives (the final terrain under each street) against
 * the real grade in the raw 3DEP lidar along the same centreline. Printed with every build so a
 * pipeline change that flattens Seattle's hills shows up in the log, not on a playtest.
 */

/** Grades are measured over this run (m): long enough to average lidar noise, short enough to see one steep block. */
const BASE = 30;
const STEP = 5;
/** Real heights are the median of these lateral offsets (m), so a parked car or a kerb is not a grade. */
const LATERAL = [-2, 0, 2];
/** Game and lidar this far apart (m) is a structure (lid, deck cut, seawall fill), not a grade question. */
const OFFSET_LIMIT = 4;
/** A station is "within range" when the game grade is within this share of the real grade... */
const REL_TOL = 0.2;
/** ...or within this absolute grade, for gentle streets. */
const ABS_TOL = 0.015;
const BUCKETS = [0, 0.03, 0.06, 0.1, 0.15, 0.2, Infinity];

/** Well-known sloping streets (full OSM names), reported by name in every build log. */
const NAMED = [
  'Spring Street', 'Madison Street', 'Marion Street', 'Columbia Street', 'Cherry Street', 'James Street', 'Yesler Way',
  'Seneca Street', 'University Street', 'Union Street', 'Pike Street', 'Pine Street', 'Virginia Street', 'Lenora Street',
  'Blanchard Street', 'Bell Street', 'Wall Street', 'Denny Way', 'East Olive Way', 'East John Street', 'East Denny Way',
  'East Roy Street', 'East Aloha Street', 'East Madison Street', 'East Union Street', 'East Cherry Street', 'East Yesler Way',
  'East Spring Street', 'Lakeside Avenue South', 'Lake Washington Boulevard', 'Lake Washington Boulevard East',
  'Lake Washington Boulevard South', 'Boren Avenue', 'Broadway', 'Queen Anne Avenue North', 'Yale Avenue North',
];
/** Misses are grouped into squares this size (m) so one bad junction reads as one line. */
const CLUSTER = 150;

interface Station { road: string; x: number; z: number; real: number; game: number }

export interface GradeAudit {
  summary: string;
  lines: string[];
  /** Share of steep stations (|real| >= 6%) within range: the number to watch. */
  steepWithin: number;
}

const pct = (g: number) => `${(g * 100).toFixed(1)}%`;
const median3 = (a: number, b: number, c: number) => Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));

export function auditGrades(roads: Road[], terrain: Float32Array, dem: (x: number, z: number) => number): GradeAudit {
  const stations: Station[] = [];
  let structural = 0;
  for (const road of roads) {
    if (road.bridge || road.pts.length < 2) continue;
    const along = [0];
    for (let i = 1; i < road.pts.length; i++) {
      along.push(along[i - 1] + Math.hypot(road.pts[i][0] - road.pts[i - 1][0], road.pts[i][1] - road.pts[i - 1][1]));
    }
    const total = along[along.length - 1];
    if (total < BASE) continue;
    // Point and unit direction at distance s along the road.
    const at = (s: number): [number, number, number, number] => {
      let lo = 1;
      let hi = along.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (along[mid] < s) lo = mid + 1;
        else hi = mid;
      }
      const [ax, az] = road.pts[lo - 1];
      const [bx, bz] = road.pts[lo];
      const len = along[lo] - along[lo - 1] || 1;
      const t = Math.min(1, Math.max(0, (s - along[lo - 1]) / len));
      return [ax + (bx - ax) * t, az + (bz - az) * t, (bx - ax) / len, (bz - az) / len];
    };
    const real = (x: number, z: number, dx: number, dz: number) => {
      const [a, b, c] = LATERAL.map((o) => dem(x - dz * o, z + dx * o));
      return median3(a, b, c);
    };
    for (let s = BASE / 2; s <= total - BASE / 2; s += STEP) {
      const [x0, z0, dx0, dz0] = at(s - BASE / 2);
      const [x, z] = at(s);
      const [x1, z1, dx1, dz1] = at(s + BASE / 2);
      const r0 = real(x0, z0, dx0, dz0);
      const r1 = real(x1, z1, dx1, dz1);
      const g0 = sampleGrid(terrain, x0, z0);
      const g1 = sampleGrid(terrain, x1, z1);
      if (r0 <= WATER_DEM + 0.5 || r1 <= WATER_DEM + 0.5) continue;
      if (Math.abs(g0 - r0) > OFFSET_LIMIT || Math.abs(g1 - r1) > OFFSET_LIMIT) {
        structural++;
        continue;
      }
      stations.push({ road: road.name || road.way.tags.highway || '?', x, z, real: (r1 - r0) / BASE, game: (g1 - g0) / BASE });
    }
  }

  const within = (s: Station) => Math.abs(s.game - s.real) <= Math.max(ABS_TOL, REL_TOL * Math.abs(s.real));
  const lines: string[] = [];
  lines.push(`  |real grade|   stations   mean real   mean game   game/real   within range`);
  for (let b = 0; b < BUCKETS.length - 1; b++) {
    const lo = BUCKETS[b];
    const hi = BUCKETS[b + 1];
    const set = stations.filter((s) => Math.abs(s.real) >= lo && Math.abs(s.real) < hi);
    if (!set.length) continue;
    const mr = set.reduce((a, s) => a + Math.abs(s.real), 0) / set.length;
    const mg = set.reduce((a, s) => a + Math.sign(s.real || 1) * s.game, 0) / set.length;
    const ok = set.filter(within).length / set.length;
    const label = hi === Infinity ? `>= ${pct(lo)}` : `${pct(lo)}-${pct(hi)}`;
    lines.push(`  ${label.padEnd(13)} ${String(set.length).padStart(9)} ${pct(mr).padStart(11)} ${pct(mg).padStart(11)} ${(mg / mr).toFixed(2).padStart(11)} ${`${Math.round(ok * 100)}%`.padStart(14)}`);
  }

  // The worst mismatches on steep ground, one per street name.
  const worst = new Map<string, Station>();
  for (const s of stations) {
    if (Math.abs(s.real) < 0.06) continue;
    const err = Math.abs(s.game - s.real);
    const old = worst.get(s.road);
    if (!old || err > Math.abs(old.game - old.real)) worst.set(s.road, s);
  }
  lines.push('  worst steep mismatches (street @ x,z: real -> game):');
  for (const s of [...worst.values()].sort((a, b) => Math.abs(b.game - b.real) - Math.abs(a.game - a.real)).slice(0, 15)) {
    lines.push(`    ${s.road} @ ${Math.round(s.x)},${Math.round(s.z)}: ${pct(s.real)} -> ${pct(s.game)}`);
  }

  // Where the misses are: steep or not, grouped by area, worst total excess error first.
  const clusters = new Map<string, { n: number; excess: number; x: number; z: number; names: Set<string>; worst: Station }>();
  for (const s of stations) {
    if (within(s)) continue;
    const excess = Math.abs(s.game - s.real) - Math.max(ABS_TOL, REL_TOL * Math.abs(s.real));
    const key = `${Math.floor(s.x / CLUSTER)},${Math.floor(s.z / CLUSTER)}`;
    const c = clusters.get(key) ?? { n: 0, excess: 0, x: 0, z: 0, names: new Set<string>(), worst: s };
    c.n++;
    c.excess += excess;
    c.x += s.x;
    c.z += s.z;
    c.names.add(s.road);
    if (Math.abs(s.game - s.real) > Math.abs(c.worst.game - c.worst.real)) c.worst = s;
    clusters.set(key, c);
  }
  lines.push(`  miss areas (${CLUSTER} m squares; misses, centre, worst real -> game, streets):`);
  for (const c of [...clusters.values()].sort((a, b) => b.excess - a.excess).slice(0, 20)) {
    lines.push(`    ${String(c.n).padStart(4)} @ ${Math.round(c.x / c.n)},${Math.round(c.z / c.n)}: ${pct(c.worst.real)} -> ${pct(c.worst.game)} on ${c.worst.road}; ${[...c.names].slice(0, 5).join(', ')}`);
  }

  // The city's steepest blocks, one per street, for reference.
  const steepest = new Map<string, Station>();
  for (const s of stations) {
    const old = steepest.get(s.road);
    if (!old || Math.abs(s.real) > Math.abs(old.real)) steepest.set(s.road, s);
  }
  lines.push('  steepest real blocks (street: real -> game @ x,z):');
  for (const s of [...steepest.values()].filter((s) => !/^(service|footway|path|steps|track|motorway|motorway_link|trunk_link)$/.test(s.road)).sort((a, b) => Math.abs(b.real) - Math.abs(a.real)).slice(0, 15)) {
    lines.push(`    ${s.road}: ${pct(Math.abs(s.real))} -> ${pct(Math.sign(s.real) * s.game)} @ ${Math.round(s.x)},${Math.round(s.z)}`);
  }

  // Named streets: the steepest real block, and what the game gives there.
  lines.push('  named streets (steepest real block -> game there; steepest game anywhere on it):');
  for (const name of NAMED) {
    const set = stations.filter((s) => s.road === name);
    if (!set.length) continue;
    const steep = set.reduce((a, s) => (Math.abs(s.real) > Math.abs(a.real) ? s : a));
    const maxGame = set.reduce((a, s) => Math.max(a, Math.abs(s.game)), 0);
    lines.push(`    ${name.padEnd(24)} ${pct(Math.abs(steep.real)).padStart(6)} -> ${pct(Math.sign(steep.real) * steep.game).padStart(6)}   (game max ${pct(maxGame)}, @ ${Math.round(steep.x)},${Math.round(steep.z)})`);
  }

  const steep = stations.filter((s) => Math.abs(s.real) >= 0.06);
  const steepWithin = steep.length ? steep.filter(within).length / steep.length : 1;
  const all = stations.length ? stations.filter(within).length / stations.length : 1;
  const summary =
    `street grades: ${stations.length} stations (${STEP} m apart, ${BASE} m runs; ${structural} at structures skipped): ` +
    `${Math.round(all * 100)}% within range, steep (>= 6%) ${Math.round(steepWithin * 100)}% within range`;
  return { summary, lines, steepWithin };
}
