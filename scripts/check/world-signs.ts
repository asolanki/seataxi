// world:check signs: every storefront record's sign (scripts/data/storefronts/) shows in the built
// map. The map build lists each one as it drew it, or why it did not (storefront-signs.json,
// scripts/lib/storefrontkit.ts PlacedSign); here, per sign: it was drawn and its lettering or board
// is in its tile, its wall faces a street, and from the street at eye height some spot sees its
// whole face. Sight lines run from spots on the streets and sidewalks in front of it to its face's
// middle and corners, against the tiles' buildings and landmarks (awnings, canopies and sign boards
// included) and, separately, the tree crowns (tree-hidden).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { PlacedSign } from '../lib/storefrontkit.ts';
import type { TileMesh } from './loadmap.ts';
import type { GlyphAtlasMeta } from '../../src/lettering.ts';
import { decodeLetterLines, lineText, signStreets } from './world-buildings.ts';
import { tileScenery, type Canopy } from './world-props.ts';
import type { Finding, World } from './worldgeo.ts';

export const SIGN_KINDS = ['sign-missing', 'sign-off-street', 'sign-overlap', 'sign-in-facade', 'sign-behind-awning', 'sign-hidden', 'tree-hidden'] as const;

const PLACED = 'storefront-signs.json';
/** Eye height over the ground (m). */
const EYE = 1.6;
/** A flat sign is read from this far out in front of it (m), and up to this angle off square (degrees). */
const OUT = [5, 8, 12, 16, 22, 30, 40];
const ANGLES = [0, -20, 20, -40, 40, -55, 55];
/** A blade is read from along the sidewalk: this far along the wall, this far out from its board (m), within 70° of its face. */
const ALONG = [4, 7, 10, 14, 18, 24, 32];
const ACROSS = [0, 2, 4, 7, 10, 14];
const BLADE_ANGLE = Math.cos((70 * Math.PI) / 180);
/** Sight lines aim this far in from the face's edges (share of its width and height), and this far in front of it (m). */
const INSET = 0.15;
const LIFT = 0.03;
/** A spot is on a street within its roadway and sidewalk plus this (m), or this near a named street's centreline. */
const ON_STREET = 1;
const ON_NAMED = 6;
/** A sign faces a street when a street's centreline lies within this far in front of its wall (m). */
const FACING_REACH = 45;
/** What stops a sight line this close to the sign (m) is its own building's wall (structural) or its own awning (awnings, canopies, sign boxes). */
const OWN_WALL = 1;
const OWN_AWNING = 4;
/** Tree crowns as ellipsoids, a little inside their mesh bounds (leaves are not solid to the edge). */
const CROWN = 0.85;
/** Lettering found this far around a face's rectangle (m) is its own. */
const FOUND = 0.3;
/** Another sign's lettering across a face, this far in front of it or behind (m), stands over it. */
const OVERLAP = 0.5;
/** Facade kinds (scripts/lib/city.ts Facade): structural walls, awnings and attachments, sign lettering faces. */
const PUNCHED = 1, PLAIN = 5, LETTERING = 13;
/** What a sight line passes: lettering, art and board faces, neon, shop glass. */
const SEE_THROUGH = new Set([LETTERING, 10, 12]);
const CELL = 4;

type Cause = 'facade' | 'awning' | 'building';

/** Text as the glyph atlas letters it, for comparing: capitals and digits, accents off. */
const fold = (t: string) => t.normalize('NFD').toUpperCase().replace(/[^A-Z0-9]/g, '');

export function checkSigns(world: World): Finding[] {
  const { map, terrain } = world;
  if (!existsSync(join(map.dir, PLACED)) && !existsSync(join(map.dir, `${PLACED}.gz`))) {
    throw new Error(`world:check: ${map.dir} has no ${PLACED}; rebuild the map (pnpm map:build)`);
  }
  const placed = JSON.parse(new TextDecoder().decode(map.file(PLACED))) as PlacedSign[];
  const size = map.meta.tiles.size;
  const tiles = world.tiles();
  const signs = placed.filter((p) => {
    const x = p.face?.x ?? p.x, z = p.face?.z ?? p.z;
    return tiles.some((t) => x >= t.x && x < t.x + size && z >= t.z && z < t.z + size);
  });
  const found: Finding[] = [];
  const push = (p: PlacedSign, kind: (typeof SIGN_KINDS)[number], severity: Finding['severity'], value: number, unit: string, detail: string) =>
    found.push({ section: 'signs', kind, severity, name: `${p.name} "${p.text}"${p.sign < 0 ? ' (valance)' : ''}`, x: p.face?.x ?? p.x, y: p.face?.y, z: p.face?.z ?? p.z, value, unit, detail: `${p.kind}: ${detail}` });

  for (const p of signs) if (p.why) push(p, 'sign-missing', 'major', 1, '', `not drawn: ${p.why}`);
  const texts = new Map<string, string>();
  for (const p of placed) texts.set(p.key, (texts.get(p.key) ?? '') + '|' + fold(p.text));
  const drawn = signs.filter((p) => p.face);
  if (!drawn.length) return found;

  // ---- the scene around the signs: occluding triangles, tree crowns, lettering runs and lettering faces
  const reach = Math.max(...OUT, Math.hypot(Math.max(...ALONG), Math.max(...ACROSS))) + 4;
  const wanted = new Set<number>();
  const cellKey = (cx: number, cz: number) => (cx + 32768) * 65536 + (cz + 32768);
  for (const p of drawn) {
    const f = p.face!;
    const r = Math.ceil(reach / CELL);
    const cx = Math.floor(f.x / CELL), cz = Math.floor(f.z / CELL);
    for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) wanted.add(cellKey(cx + dx, cz + dz));
  }
  const scene = new Occluders(wanted);
  const crowns: Canopy[] = [];
  /** Lettering runs' middles (with their text) and lettered mesh faces' middles. */
  const letters: { x: number; y: number; z: number; fx: number; fz: number; text?: string }[] = [];
  const glyphs = map.meta.glyphs as GlyphAtlasMeta;
  const near = (t: { x: number; z: number }) => drawn.some((p) => Math.max(Math.abs(p.face!.x - Math.min(Math.max(p.face!.x, t.x), t.x + size)), Math.abs(p.face!.z - Math.min(Math.max(p.face!.z, t.z), t.z + size))) < reach);
  for (const meta of map.meta.tiles.list) {
    if (!near(meta)) continue;
    const tile = map.tile(meta);
    const b = world.mesh(tile, 'buildings');
    if (b) scene.add(b, true, letters);
    const l = world.mesh(tile, 'landmarks');
    if (l) scene.add(l, false, letters);
    crowns.push(...tileScenery(tile).canopies);
    for (const line of decodeLetterLines(tile)) {
      const half = (line.width * line.em) / 2;
      letters.push({ x: line.x + line.fz * half, y: line.y + line.em * 0.3, z: line.z - line.fx * half, fx: line.fx, fz: line.fz, text: lineText(glyphs, line) });
    }
  }
  const crownCells = new Map<number, number[]>();
  crowns.forEach((c, i) => {
    for (let cz = Math.floor((c.z - c.r) / CELL); cz <= Math.floor((c.z + c.r) / CELL); cz++) {
      for (let cx = Math.floor((c.x - c.r) / CELL); cx <= Math.floor((c.x + c.r) / CELL); cx++) {
        const k = cellKey(cx, cz);
        if (!wanted.has(k)) continue;
        const list = crownCells.get(k);
        if (list) list.push(i);
        else crownCells.set(k, [i]);
      }
    }
  });
  const letterCells = new Map<number, number[]>();
  letters.forEach((l, i) => {
    const k = cellKey(Math.floor(l.x / CELL), Math.floor(l.z / CELL));
    const list = letterCells.get(k);
    if (list) list.push(i);
    else letterCells.set(k, [i]);
  });
  const streets = signStreets(world);
  const onStreet = (x: number, z: number) =>
    world.streets.near(x, z, (l) => l.half + l.sidewalk + ON_STREET).some((h) => h.d <= h.line.half + h.line.sidewalk + ON_STREET) ||
    streets.near(x, z, () => ON_NAMED).some((h) => h.line.id < 0 && h.d <= ON_NAMED);

  /** Tree crowns a segment passes through. */
  const treeHit = (ax: number, ay: number, az: number, bx: number, by: number, bz: number): boolean => {
    const seen = new Set<number>();
    for (const k of cellsAlong(ax, az, bx, bz)) {
      for (const i of crownCells.get(k) ?? []) {
        if (seen.has(i)) continue;
        seen.add(i);
        const c = crowns[i];
        const ry = Math.max(0.5, (c.top - c.base) / 2) * CROWN, rr = c.r * CROWN, cy = (c.top + c.base) / 2;
        // The segment in the crown's unit sphere.
        const ox = (ax - c.x) / rr, oy = (ay - cy) / ry, oz = (az - c.z) / rr;
        const dx = (bx - ax) / rr, dy = (by - ay) / ry, dz = (bz - az) / rr;
        const A = dx * dx + dy * dy + dz * dz, B = 2 * (ox * dx + oy * dy + oz * dz), C = ox * ox + oy * oy + oz * oz - 1;
        const disc = B * B - 4 * A * C;
        if (disc < 0) continue;
        const s = Math.sqrt(disc);
        const t0 = (-B - s) / (2 * A), t1 = (-B + s) / (2 * A);
        if (t1 > 0 && t0 < 1) return true;
      }
    }
    return false;
  };

  for (const p of drawn) {
    const f = p.face!;
    // ---- drawn: its lettering (a run's middle) or its board, art or lettered face in the tile
    const isOwn = (l: { x: number; y: number; z: number; fx: number; fz: number }) => {
      const dx = l.x - f.x, dy = l.y - f.y, dz = l.z - f.z;
      const along = Math.abs(dx * f.rx + dz * f.rz), off = Math.abs(dx * f.fx + dz * f.fz);
      // A lettered mesh face's winding may face either way: lettering facing into its wall is letters-mirrored's.
      return along <= f.w / 2 + FOUND && Math.abs(dy) <= f.h / 2 + FOUND && off <= (f.half ?? 0) + FOUND && (f.both || Math.abs(l.fx * f.fx + l.fz * f.fz) > 0.7);
    };
    let shown = false;
    let other = '';
    // Its business's own text, folded as the glyph atlas folds it: a line of it (laid a word or a letter to a line) is its own.
    const own = texts.get(p.key)!;
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      for (const i of letterCells.get(cellKey(Math.floor(f.x / CELL) + dx, Math.floor(f.z / CELL) + dz)) ?? []) {
        const l = letters[i];
        if (isOwn(l)) shown = true;
        if (l.text === undefined || !fold(l.text) || own.includes(fold(l.text))) continue;
        // Across the face itself (not beside it), up to half a metre in front of it or behind: another
        // sign's board standing over it.
        const dx = l.x - f.x, dy = l.y - f.y, dz = l.z - f.z;
        const facing = Math.abs(l.fx * f.fx + l.fz * f.fz) > 0.7;
        if (facing && Math.abs(dx * f.rx + dz * f.rz) < f.w / 2 - 0.05 && Math.abs(dy) < f.h / 2 - 0.05 && Math.abs(dx * f.fx + dz * f.fz) < (f.half ?? 0) + OVERLAP) other = l.text;
      }
    }
    if (!shown) { push(p, 'sign-missing', 'major', 1, '', 'drawn by the build, but no lettering or board of it is in its tile'); continue; }
    // Another sign's lettering across its face (a plaque on a plaque, a blade through a box).
    if (other && p.text !== 'art') { push(p, 'sign-overlap', 'major', 1, '', `"${other}" is lettered across its face`); continue; }

    // ---- its wall faces a street
    let street = false;
    for (const hit of streets.near(p.x + p.nx * FACING_REACH / 2, p.z + p.nz * FACING_REACH / 2, () => FACING_REACH / 2 + 4)) {
      const q = hit.line.pts;
      const qx = q[hit.i * 2] + (q[hit.i * 2 + 2] - q[hit.i * 2]) * hit.t, qz = q[hit.i * 2 + 1] + (q[hit.i * 2 + 3] - q[hit.i * 2 + 1]) * hit.t;
      if ((qx - p.x) * p.nx + (qz - p.z) * p.nz > 0 && Math.hypot(qx - p.x, qz - p.z) < FACING_REACH) { street = true; break; }
    }
    if (!street) { push(p, 'sign-off-street', 'major', FACING_REACH, 'm', `its wall faces no street within ${FACING_REACH} m`); continue; }

    // ---- seen from the street at eye height
    let spots = 0, best = 0, bestClear = -1, treeOnly = false;
    let bestBlocked: Cause[] = [];
    for (const side of f.both ? [1, -1] : [1]) {
      const fx = f.fx * side, fz = f.fz * side;
      const cx = f.x + fx * ((f.half ?? 0) + LIFT), cz = f.z + fz * ((f.half ?? 0) + LIFT);
      const pts: [number, number, number][] = [[cx, f.y, cz]];
      for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        pts.push([cx + f.rx * u * f.w * (0.5 - INSET), f.y + v * f.h * (0.5 - INSET), cz + f.rz * u * f.w * (0.5 - INSET)]);
      }
      const eyes: [number, number][] = [];
      if (f.both) {
        for (const a of ALONG) for (const c of ACROSS) if (a / Math.hypot(a, c) >= BLADE_ANGLE) eyes.push([cx + fx * a + p.nx * c, cz + fz * a + p.nz * c]);
      } else {
        for (const d of OUT) for (const a of ANGLES) {
          const along = d * Math.tan((a * Math.PI) / 180);
          eyes.push([cx + fx * d + f.rx * along, cz + fz * d + f.rz * along]);
        }
      }
      for (const [ex, ez] of eyes) {
        const g = terrain.at(ex, ez);
        if (Number.isNaN(g) || world.wet(ex, ez, g) || !onStreet(ex, ez)) continue;
        spots++;
        const ey = g + EYE;
        let open = 0;
        const blocked: Cause[] = [];
        for (const [px, py, pz] of pts) {
          const hit = scene.last(ex, ey, ez, px, py, pz);
          if (hit) blocked.push(hit.dist < OWN_WALL && hit.kind !== PLAIN ? 'facade' : hit.dist < OWN_AWNING && hit.kind === PLAIN ? 'awning' : 'building');
          else if (!treeHit(ex, ey, ez, px, py, pz)) open++;
        }
        best = Math.max(best, open / pts.length);
        if (best === 1) break;
        if (!blocked.length) treeOnly = true;
        else if (pts.length - blocked.length > bestClear) { bestClear = pts.length - blocked.length; bestBlocked = blocked; }
      }
      if (best === 1) break;
    }
    if (best === 1) continue;
    if (!spots) { push(p, 'sign-off-street', 'major', 0, 'spots', 'no spot on a street or sidewalk in front of it'); continue; }
    const sev = best < 0.4 ? 'major' : 'minor';
    const seen = `at best ${Math.round(best * 100)}% of it seen`;
    if (treeOnly) { push(p, 'tree-hidden', sev, best, 'share', `tree crowns hide it from every spot on the street (${seen})`); continue; }
    // The cause: what stops the sight lines from the spot that sees most of it.
    const tally: Record<Cause, number> = { facade: 0, awning: 0, building: 0 };
    for (const c of bestBlocked) tally[c]++;
    const cause = (['facade', 'awning', 'building'] as const).reduce((a, c) => (tally[c] > tally[a] ? c : a));
    const kind = cause === 'facade' ? 'sign-in-facade' : cause === 'awning' ? 'sign-behind-awning' : 'sign-hidden';
    const what = cause === 'facade' ? "inside or behind its own building's wall" : cause === 'awning' ? 'behind an awning, canopy or board in front of it' : 'behind buildings';
    push(p, kind, sev, best, 'share', `${what} from all ${spots} spots on the street (${seen})`);
  }
  return found;
}

/** The 4 m cells a segment crosses, in order (a grid walk). */
function cellsAlong(ax: number, az: number, bx: number, bz: number): number[] {
  let cx = Math.floor(ax / CELL), cz = Math.floor(az / CELL);
  const ex = Math.floor(bx / CELL), ez = Math.floor(bz / CELL);
  const dx = bx - ax, dz = bz - az;
  const sx = Math.sign(dx), sz = Math.sign(dz);
  // Segment fractions to the next cell border on each axis, and per cell.
  const stepX = sx ? Math.abs(CELL / dx) : Infinity, stepZ = sz ? Math.abs(CELL / dz) : Infinity;
  let nextX = sx ? (sx > 0 ? (cx + 1) * CELL - ax : ax - cx * CELL) / Math.abs(dx) : Infinity;
  let nextZ = sz ? (sz > 0 ? (cz + 1) * CELL - az : az - cz * CELL) / Math.abs(dz) : Infinity;
  const out = [(cx + 32768) * 65536 + (cz + 32768)];
  while ((cx !== ex || cz !== ez) && out.length < 256) {
    if (nextX < nextZ) { cx += sx; nextX += stepX; } else { cz += sz; nextZ += stepZ; }
    out.push((cx + 32768) * 65536 + (cz + 32768));
  }
  return out;
}

/** The tiles' solid triangles near the signs, by 4 m cell, with their facade kind. */
class Occluders {
  private readonly cells = new Map<number, number[]>();
  private readonly tri: number[] = [];
  private readonly kinds: number[] = [];
  private stamp = new Uint32Array(1024);
  private ray = 0;

  constructor(private readonly wanted: Set<number>) {}

  /** A tile layer's triangles (`facades`: its vertices carry facade kinds); lettering faces go to `faces` instead. */
  add(mesh: TileMesh, facades: boolean, faces: { x: number; y: number; z: number; fx: number; fz: number }[]) {
    const { pos, idx, attr } = mesh;
    for (let i = 0; i < idx.length; i += 3) {
      const a = idx[i] * 3, b = idx[i + 1] * 3, c = idx[i + 2] * 3;
      const kind = facades && attr ? attr[idx[i] * 4 + 3] & 15 : PUNCHED;
      if (SEE_THROUGH.has(kind)) {
        if (kind === LETTERING) {
          // A lettered face (a board, a traced field): its middle and its facing.
          const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
          const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
          const nx = uy * vz - uz * vy, nz = ux * vy - uy * vx, nl = Math.hypot(nx, nz);
          if (nl > 1e-9) faces.push({ x: (pos[a] + pos[b] + pos[c]) / 3, y: (pos[a + 1] + pos[b + 1] + pos[c + 1]) / 3, z: (pos[a + 2] + pos[b + 2] + pos[c + 2]) / 3, fx: nx / nl, fz: nz / nl });
        }
        continue;
      }
      const x0 = Math.min(pos[a], pos[b], pos[c]), x1 = Math.max(pos[a], pos[b], pos[c]);
      const z0 = Math.min(pos[a + 2], pos[b + 2], pos[c + 2]), z1 = Math.max(pos[a + 2], pos[b + 2], pos[c + 2]);
      let id = -1;
      for (let cz = Math.floor(z0 / CELL); cz <= Math.floor(z1 / CELL); cz++) {
        for (let cx = Math.floor(x0 / CELL); cx <= Math.floor(x1 / CELL); cx++) {
          const k = (cx + 32768) * 65536 + (cz + 32768);
          if (!this.wanted.has(k)) continue;
          if (id < 0) {
            id = this.kinds.length;
            this.kinds.push(kind);
            this.tri.push(pos[a], pos[a + 1], pos[a + 2], pos[b], pos[b + 1], pos[b + 2], pos[c], pos[c + 1], pos[c + 2]);
          }
          const list = this.cells.get(k);
          if (list) list.push(id);
          else this.cells.set(k, [id]);
        }
      }
    }
  }

  /**
   * The hit on the segment eye→point nearest the point (`dist` back from it, m) and its facade kind,
   * or null when the segment is clear (either side of a triangle blocks).
   */
  last(ax: number, ay: number, az: number, bx: number, by: number, bz: number): { dist: number; kind: number } | null {
    if (this.stamp.length < this.kinds.length) this.stamp = new Uint32Array(this.kinds.length * 2);
    const ray = ++this.ray;
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const len = Math.hypot(dx, dy, dz);
    let far = -1, kind = 0;
    const t = this.tri;
    for (const k of cellsAlong(ax, az, bx, bz)) {
      for (const id of this.cells.get(k) ?? []) {
        if (this.stamp[id] === ray) continue;
        this.stamp[id] = ray;
        const o = id * 9;
        // Möller–Trumbore, s in (0, 1) along the segment.
        const e1x = t[o + 3] - t[o], e1y = t[o + 4] - t[o + 1], e1z = t[o + 5] - t[o + 2];
        const e2x = t[o + 6] - t[o], e2y = t[o + 7] - t[o + 1], e2z = t[o + 8] - t[o + 2];
        const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (Math.abs(det) < 1e-12) continue;
        const inv = 1 / det;
        const sx = ax - t[o], sy = ay - t[o + 1], sz = az - t[o + 2];
        const u = (sx * px + sy * py + sz * pz) * inv;
        if (u < 0 || u > 1) continue;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
        const v = (dx * qx + dy * qy + dz * qz) * inv;
        if (v < 0 || u + v > 1) continue;
        const s = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (s <= 0 || s >= 1) continue;
        if (s > far) { far = s; kind = this.kinds[id]; }
      }
    }
    return far < 0 ? null : { dist: (1 - far) * len, kind };
  }
}
