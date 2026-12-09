// world:check seams: where the map's pieces meet. A joined map's lattice squares (map.json
// `farHoles`, scripts/lib/join.ts) are each built alone and meet each other and the core along tile
// lines (their sides, and inside a square the core's own tiles); the two sides of such a line must agree:
//   seam-ground  the two pieces' ground at the same point on the line (each tile's height crop
//                carries the shared column), by how far apart;
//   seam-road    a drivable street that runs up to the line with no street going on from there on
//                the other side, where that side has ground (else it is the map's open edge), by
//                how far the nearest end over there is;
//   seam-step    a street that does go on, by the height step between its two ends;
//   seam-prop    a tree, lamp or other post standing twice, once from each side.
// A map of the core alone has no such lines and no findings.
import { inCoreTile } from '../lib/lattice.ts';
import { drivableRoads, tileQuant, type MapTile } from './loadmap.ts';
import { tileScenery, type Prop } from './world-props.ts';
import { mergeNear, severityOf, type Finding, type World } from './worldgeo.ts';

export const SEAM_KINDS = ['seam-ground', 'seam-road', 'seam-step', 'seam-prop'] as const;

/** The two ground models' gap at a shared sample (m): minor, major, severe. Heights quantize to 7.6 mm. */
const GROUND_LIMITS = [0.15, 0.5, 1.5];
/** A street end this close to the line (m, one profile station and change) was cut there by its piece. */
const END_REACH = 10;
/** How far (m) the nearest street end on the other side is: minor, major, severe. Two squares' runs share their last station. */
const GAP_LIMITS = [2, 5, 10];
/** Ends farther apart than this are no continuation: the step is not measured. */
const PARTNER = 10;
/** The height step (m) between a street's two ends at the line: minor, major, severe. */
const STEP_LIMITS = [0.15, 0.5, 1.5];
/** Two posts of one kind this close (m) across the line are one post placed twice. */
const TWICE = 1.5;
/** Findings of one kind within this of each other are one site (m). */
const MERGE = 12;

/** One stretch of a seam: an axis-aligned line between two existing tiles of different pieces. */
interface Seam {
  vertical: boolean;
  /** The line's x (vertical) or z. */
  at: number;
  /** Its extent along the line. */
  from: number;
  to: number;
  /** The tiles on its low (west/north) and high side. */
  low: MapTile;
  high: MapTile;
}

/**
 * Every tile side with a tile of another piece across it. A tile's piece: the square (map.json
 * `farHoles`) holding it, except the core's own tiles (lattice.ts CORE_TILES), which stay the core's.
 */
function seams(world: World): Seam[] {
  const { map } = world;
  const holes = map.meta.farHoles ?? [];
  if (!holes.length) return [];
  const size = map.meta.tiles.size;
  const byId = new Map(map.meta.tiles.list.map((t) => [`${t.x},${t.z}`, t]));
  const pieceOf = (x: number, z: number) => (inCoreTile(x + 1, z + 1) ? -1 : holes.findIndex((h) => x >= h.x0 && x < h.x1 && z >= h.z0 && z < h.z1));
  const checked = new Set(world.tiles().map((t) => `${t.x},${t.z}`));
  const out: Seam[] = [];
  for (const t of map.meta.tiles.list) {
    for (const vertical of [true, false]) {
      const [hx, hz] = vertical ? [t.x + size, t.z] : [t.x, t.z + size];
      const high = byId.get(`${hx},${hz}`);
      if (!high || pieceOf(t.x, t.z) === pieceOf(hx, hz)) continue;
      if (!checked.has(`${t.x},${t.z}`) && !checked.has(`${hx},${hz}`)) continue;
      const [at, from] = vertical ? [hx, t.z] : [hz, t.x];
      out.push({ vertical, at, from, to: from + size, low: map.tile(t), high: map.tile(high) });
    }
  }
  return out;
}

/** A tile's own ground model at the 2 m sample (x, z) of its height crop, or NaN outside the crop. */
function cropHeight(world: World, tile: MapTile, x: number, z: number): number {
  const view = tile.header.heights;
  if (!view) return NaN;
  const { cell } = world.map.meta.terrain;
  const { y0, yScale } = tileQuant(world.map, tile);
  const c = Math.round((x - view.x0) / cell);
  const r = Math.round((z - view.z0) / cell);
  if (c < 0 || r < 0 || c >= view.cols || r >= view.rows) return NaN;
  return y0 + world.map.section<Uint16Array>(tile, view)[r * view.cols + c] * yScale;
}

export function checkSeams(world: World): Finding[] {
  const lines = seams(world);
  if (!lines.length) return [];
  const cell = world.map.meta.terrain.cell;
  const found: Finding[] = [];
  const add = (kind: (typeof SEAM_KINDS)[number], x: number, z: number, value: number, limits: number[], unit: string, detail: string) => {
    const severity = severityOf(value, limits);
    if (severity) found.push({ section: 'seams', kind, severity, name: world.nearName(x, z), x, z, value, unit, detail });
  };
  // Ground: both tiles' crops hold the line's samples (one as its own edge, one as its halo).
  for (const s of lines) {
    for (let t = s.from; t <= s.to; t += cell) {
      const [x, z] = s.vertical ? [s.at, t] : [t, s.at];
      const a = cropHeight(world, s.low, x, z);
      const b = cropHeight(world, s.high, x, z);
      if (Number.isFinite(a) && Number.isFinite(b)) add('seam-ground', x, z, Math.abs(a - b), GROUND_LIMITS, 'm', `ground ${a.toFixed(2)} m on one side, ${b.toFixed(2)} m on the other`);
    }
  }
  // Streets: every drivable street's end at a line, and what meets it from the other side.
  const roads = drivableRoads(world.map);
  const ends: { x: number; z: number; y: number; road: number; ox: number; oz: number; oy: number }[] = [];
  for (const r of roads) {
    const n = r.pts.length / 2;
    if (n < 2) continue;
    for (const [i, j] of [[0, 1], [n - 1, n - 2]]) ends.push({ x: r.pts[i * 2], z: r.pts[i * 2 + 1], y: r.hint[i], road: r.index, ox: r.pts[j * 2], oz: r.pts[j * 2 + 1], oy: r.hint[j] });
  }
  for (const s of lines) {
    const along = (e: { x: number; z: number }) => (s.vertical ? e.z : e.x);
    const across = (e: { x: number; z: number }) => (s.vertical ? e.x : e.z) - s.at;
    const near = ends.filter((e) => along(e) >= s.from && along(e) <= s.to && Math.abs(across(e)) <= END_REACH);
    for (const e of near) {
      // Cut by its piece at the line: the street runs toward it from its own side, across the line
      // rather than along it (its last segment heads within 60° of square on to it).
      const o = { x: e.ox, z: e.oz };
      const side = Math.sign(across(e)) || Math.sign(across(o));
      if (Math.sign(across(o)) !== side || Math.abs(across(o)) <= Math.abs(across(e))) continue;
      if (Math.abs(across(o) - across(e)) < 0.5 * Math.hypot(o.x - e.x, o.z - e.z)) continue;
      // The map's open edge: the piece across has no ground there (one sample over the line), so
      // nothing is built for the street to go on into; its piece closed it with a barricade.
      const [gx, gz] = s.vertical ? [s.at - side * cell, e.z] : [e.x, s.at - side * cell];
      if (Number.isNaN(cropHeight(world, side < 0 ? s.high : s.low, gx, gz))) continue;
      let best = Infinity;
      let partner: (typeof near)[number] | undefined;
      for (const f of near) {
        // The street going on across the line runs away from it on the other side; the station two
        // runs share need not lie on the line itself (a run ends at the first station past it).
        if (f.road === e.road || Math.sign(across({ x: f.ox, z: f.oz })) !== -side) continue;
        const d = Math.hypot(f.x - e.x, f.z - e.z);
        if (d < best) { best = d; partner = f; }
      }
      const name = world.nearName(e.x, e.z);
      // No street going on, but others meeting it at a junction by the line (ending there or passing
      // straight through): it ends there, not cut, and the street across is no continuation of it.
      if (
        best > GAP_LIMITS[0] &&
        (ends.some((f) => f.road !== e.road && Math.hypot(f.x - e.x, f.z - e.z) <= GAP_LIMITS[0]) ||
          world.roads.near(e.x, e.z, () => GAP_LIMITS[0]).some((h) => h.line.id !== e.road))
      ) continue;
      if (best > GAP_LIMITS[0]) {
        add('seam-road', e.x, e.z, Math.min(best, 99), GAP_LIMITS, 'm', `a street stops at the line; the nearest end across it is ${Number.isFinite(best) ? `${best.toFixed(1)} m` : 'none'} away (${name})`);
      }
      if (partner && best <= PARTNER && Number.isFinite(e.y) && Number.isFinite(partner.y)) {
        // The two ends can lie metres apart on a steep street: the step is from the height this
        // street's last segment would reach at the other end, carried on at its own grade.
        const run = Math.hypot(e.x - e.ox, e.z - e.oz);
        const grade = Number.isFinite(e.oy) && run > 0 ? (e.y - e.oy) / run : 0;
        const ahead = run > 0 ? ((partner.x - e.x) * (e.x - e.ox) + (partner.z - e.z) * (e.z - e.oz)) / run : 0;
        const step = Math.abs(partner.y - (e.y + grade * ahead));
        add('seam-step', e.x, e.z, step, STEP_LIMITS, 'm', `the street's two ends meet ${step.toFixed(2)} m apart in height, at its grade`);
      }
    }
  }
  // Posts and trees: one placed by each side.
  for (const s of lines) {
    const near = (tile: MapTile) => tileScenery(tile).props.filter((p) => Math.abs((s.vertical ? p.x : p.z) - s.at) <= TWICE);
    const low = near(s.low);
    const high = near(s.high);
    for (const a of low) {
      let best: Prop | undefined;
      let d = TWICE;
      for (const b of high) {
        const e = Math.hypot(a.x - b.x, a.z - b.z);
        if (b.what === a.what && e < d) { d = e; best = b; }
      }
      if (best) add('seam-prop', a.x, a.z, TWICE - d, [0.001, 1, 1.4], 'm', `a ${a.what} stands twice, ${d.toFixed(2)} m apart, once from each side`);
    }
  }
  return SEAM_KINDS.flatMap((kind) => mergeNear(found.filter((f) => f.kind === kind), MERGE));
}
