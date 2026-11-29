/**
 * Helpers for the hand-built park sites: a local frame laid on a park's own axes, planting beds
 * (mulch, a curb, shrubs), a paver floor rastered between the lawn and the beds, and a seat step
 * that follows a curve.
 */
import { hash01, pointInRing, sampleGrid, type Ring } from './mapdata.ts';
import { fillPolygon, hex, resample, tint, wall, type P2 } from './parkgeo.ts';
import { type ParkContext, markRing } from './parktypes.ts';

/** A way's outline from the OSM data, or null when this extract lacks it. */
export function ringOf(ctx: ParkContext, id: number): Ring | null {
  const w = ctx.byId.get(id);
  if (!w || w.nodes.length < 4) return null;
  const pts = w.nodes.slice(0, -1).map((n) => ctx.osm.nodes.get(n)).filter((p): p is P2 => !!p);
  return pts.length >= 3 ? pts : null;
}

export function nodeAt(ctx: ParkContext, id: number): P2 | null {
  return ctx.osm.nodes.get(id) ?? null;
}

/** Every footpath, track and steps way that lies in the ring: the site draws its own surface there. */
export function claimPaths(ctx: ParkContext, ring: Ring) {
  for (const w of ctx.osm.ways) {
    if (!/^(footway|path|steps|pedestrian|cycleway)$/.test(w.tags.highway ?? '') || w.tags.footway === 'sidewalk' || w.tags.footway === 'crossing') continue;
    const pts = resample(w.nodes.map((n) => ctx.osm.nodes.get(n)).filter((p): p is P2 => !!p), 2);
    if (pts.length && pts.filter(([x, z]) => pointInRing(x, z, ring)).length >= pts.length * 0.6) ctx.skipWays.add(w.id);
  }
}

/**
 * The ring's longest edge that faces `toward` (its outward normal within 80 degrees of the
 * direction to that point): the middle of the edge, the outward unit normal, and the length.
 * How a museum's front door is found when OSM has only its outline.
 */
export function facade(ring: Ring, toward: P2): { x: number; z: number; nx: number; nz: number; len: number } | null {
  let best: { x: number; z: number; nx: number; nz: number; len: number } | null = null;
  for (let i = 0; i < ring.length; i++) {
    const [ax, az] = ring[i];
    const [bx, bz] = ring[(i + 1) % ring.length];
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 4) continue;
    const mx = (ax + bx) / 2, mz = (az + bz) / 2;
    let nx = -(bz - az) / len, nz = (bx - ax) / len;
    if (pointInRing(mx + nx * 0.6, mz + nz * 0.6, ring)) { nx = -nx; nz = -nz; }
    const dx = toward[0] - mx, dz = toward[1] - mz;
    const dl = Math.hypot(dx, dz) || 1;
    if ((nx * dx + nz * dz) / dl < Math.cos((80 * Math.PI) / 180)) continue;
    if (!best || len > best.len) best = { x: mx, z: mz, nx, nz, len };
  }
  return best;
}

/** A park's own axes: `u` runs along (ux, uz), `v` is that turned a quarter toward +x (clockwise seen from above). */
export class Frame {
  readonly vx: number;
  readonly vz: number;

  constructor(readonly ox: number, readonly oz: number, readonly ux: number, readonly uz: number) {
    this.vx = -uz;
    this.vz = ux;
  }

  at(u: number, v: number): P2 { return [this.ox + u * this.ux + v * this.vx, this.oz + u * this.uz + v * this.vz]; }

  local(x: number, z: number): P2 {
    const dx = x - this.ox, dz = z - this.oz;
    return [dx * this.ux + dz * this.uz, dx * this.vx + dz * this.vz];
  }

  /** A polygon given in (u, v) as world points. */
  ring(pts: P2[]): Ring { return pts.map(([u, v]) => this.at(u, v)); }

  /** Yaw for a prop whose front should face local direction (du, dv). */
  yaw(du: number, dv: number): number {
    return Math.atan2(du * this.ux + dv * this.vx, du * this.uz + dv * this.vz);
  }
}

/** A closed curve through the points, rounded by two Chaikin passes: soft bed outlines from a few corners. */
export function rounded(pts: P2[], passes = 2): P2[] {
  let cur = pts;
  for (let k = 0; k < passes; k++) {
    const next: P2[] = [];
    for (let i = 0; i < cur.length; i++) {
      const a = cur[i], b = cur[(i + 1) % cur.length];
      next.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25], [a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
    }
    cur = next;
  }
  return cur;
}

/** An ellipse as a polygon. */
export function ellipse(cx: number, cz: number, rx: number, rz: number, yaw = 0, n = 20): Ring {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2;
    const x = Math.cos(a) * rx, z = Math.sin(a) * rz;
    return [cx + x * c + z * s, cz - x * s + z * c] as P2;
  });
}

/** The polyline moved `d` metres to its left (looking along it), miter-joined. */
export function offset(pts: P2[], d: number): P2[] {
  return pts.map((p, i) => {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    let dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz) || 1;
    dx /= len; dz /= len;
    return [p[0] - dz * d, p[1] + dx * d] as P2;
  });
}

export interface Shrub { style: number; weight: number }

/** The shrub mix of a Seattle planting bed in November: glossy evergreens, some bronze and red foliage. */
export const BED_MIX: Shrub[] = [
  { style: 5, weight: 5 }, // evergreen (rhododendron, laurel, mahonia)
  { style: 8, weight: 2.5 }, // still green
  { style: 6, weight: 1.5 }, // bronze (heuchera, ornamental grass)
  { style: 2, weight: 1 }, // red (nandina, barberry)
];

function pickStyle(mix: Shrub[], r: number): number {
  const total = mix.reduce((s, m) => s + m.weight, 0);
  let acc = 0;
  for (const m of mix) {
    acc += m.weight / total;
    if (r <= acc) return m.style;
  }
  return mix[0].style;
}

/**
 * A planting bed: dark mulch, a low concrete curb, and shrubs on a jittered grid. `size` is the
 * shrub's crown scale (0.4 = a knee-high clump, 0.8 = a hedge shrub).
 */
export function plantingBed(
  ctx: ParkContext,
  ring: Ring,
  seed: number,
  opts: { spacing?: number; size?: number; curb?: boolean; mix?: Shrub[]; mulch?: string; trees?: number } = {},
) {
  const spacing = opts.spacing ?? 1.5;
  const size = opts.size ?? 0.5;
  const mulch = hex(opts.mulch ?? '#4d3f2f');
  fillPolygon(ctx.marks, ctx.terrain, ring, [], (x, z) => tint(mulch, Math.round(x * 4 + z * 6), 0.08), 0.07);
  if (opts.curb !== false) {
    const curb = hex('#bdb9ae');
    const cap = hex('#d3cfc4');
    wall(ctx.marks, ctx.terrain, [...ring, ring[0]], 0.16, 0.2, curb, cap, { sink: 0.1, step: 1.5 });
  }
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (const [x, z] of ring) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z); }
  const mix = opts.mix ?? BED_MIX;
  let n = 0;
  for (let z = minZ + spacing / 2; z < maxZ; z += spacing) {
    for (let x = minX + spacing / 2; x < maxX; x += spacing) {
      const id = Math.round(x * 17 + z * 31 + seed);
      const px = x + (hash01(id) - 0.5) * spacing * 0.7;
      const pz = z + (hash01(id + 1) - 0.5) * spacing * 0.7;
      if (!insideShrunk(ring, px, pz, 0.35)) continue;
      const s = size * (0.75 + hash01(id + 2) * 0.5);
      ctx.trees.push({ x: px, y: sampleGrid(ctx.terrain, px, pz), z: pz, s, t: 2, r: hash01(id + 3) * Math.PI * 2, c: pickStyle(mix, hash01(id + 4)) });
      n++;
    }
  }
  markRing(ctx.blocked, ring);
  return n;
}

/** Whether (x, z) is inside the ring and at least `margin` from its edge. */
function insideShrunk(ring: Ring, x: number, z: number, margin: number): boolean {
  if (!pointInRing(x, z, ring)) return false;
  for (const [dx, dz] of [[margin, 0], [-margin, 0], [0, margin], [0, -margin]]) if (!pointInRing(x + dx, z + dz, ring)) return false;
  return true;
}

/**
 * A paver floor between the lawn and the beds, rastered on the park's own axes in `cell` squares.
 * Two gray tones alternate in 45-degree stripes that flip direction every `zig` metres, so a
 * herringbone floor reads as chevrons from the road without a triangle per brick; a few cells are
 * the rust and charcoal bricks mixed in.
 */
export function paverFloor(
  ctx: ParkContext,
  frame: Frame,
  ring: Ring,
  include: (x: number, z: number) => boolean,
  tones: { a: string; b: string; accents: string[]; share: number },
  cell = 0.6,
  lift = 0.05,
  zig = 1.8,
) {
  let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
  for (const [x, z] of ring) {
    const [u, v] = frame.local(x, z);
    minU = Math.min(minU, u); maxU = Math.max(maxU, u); minV = Math.min(minV, v); maxV = Math.max(maxV, v);
  }
  const [a, b] = [hex(tones.a), hex(tones.b)];
  const accents = tones.accents.map(hex);
  let cells = 0;
  const { marks, terrain } = ctx;
  for (let v = Math.floor(minV / cell) * cell; v < maxV; v += cell) {
    for (let u = Math.floor(minU / cell) * cell; u < maxU; u += cell) {
      const [cx, cz] = frame.at(u + cell / 2, v + cell / 2);
      if (!pointInRing(cx, cz, ring) || !include(cx, cz)) continue;
      const id = Math.round(u / cell) * 7919 + Math.round(v / cell) * 104729;
      const dir = Math.floor(u / zig) % 2 === 0 ? 1 : -1;
      const stripe = Math.floor((v + dir * u) / (cell * 1.5));
      const base = hash01(id) < tones.share ? accents[Math.floor(hash01(id + 3) * accents.length)] : stripe % 2 === 0 ? a : b;
      const color = tint(base, id + 5, 0.025);
      const q = [[0, 0], [0, cell], [cell, cell], [cell, 0]].map(([du, dv]) => {
        const [x, z] = frame.at(u + du, v + dv);
        return marks.vert(x, sampleGrid(terrain, x, z) + lift, z, color);
      });
      marks.quad(q[0], q[1], q[2], q[3]);
      cells++;
    }
  }
  markRing(ctx.blocked, ring);
  return cells;
}

/**
 * A seat step along a curve: a 0.45 m seat wall beside the lawn and a low tread below it, in
 * pale concrete. `curve` runs along the lawn edge; `side` is +1 or -1 for the way the steps
 * lie (the offset direction of `offset()`).
 */
export function seatStep(ctx: ParkContext, curve: P2[], side: 1 | -1) {
  const seat = hex('#cac6bb'), seatTop = hex('#dedad0'), tread = hex('#bcb8ad'), treadTop = hex('#cdc9be');
  wall(ctx.marks, ctx.terrain, offset(curve, 0.4 * side), 0.45, 0.8, seat, seatTop, { sink: 0.1, step: 1.2 });
  wall(ctx.marks, ctx.terrain, offset(curve, 1.3 * side), 0.2, 1.0, tread, treadTop, { sink: 0.1, step: 1.2 });
}

