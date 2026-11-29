/**
 * Geometry kit for park detail: terrain-draped ribbons and polygon fills (paths, plazas, courts),
 * walls that follow the ground, and a small local-frame builder for hand-made props.
 *
 * Everything writes into a MeshData, so the same code builds decals for the street-marks layer
 * (no collider, no shadow) and solids for the landmarks layer (collider, shadow). Up-facing quads
 * wind counter-clockwise seen from above, so the front-face landmarks material shows them.
 */
import * as THREE from 'three';
import { hash01, MeshData, sampleGrid, type Ring } from './mapdata.ts';

export type P2 = [number, number];

/** sRGB hex to the linear colour MeshData stores (vertex colours are linear in the shaders). */
export const hex = (c: string) => new THREE.Color(c);

/** A colour scaled by a hash-seeded factor in 1 ± amount, clamped so a byte never wraps. */
export function tint(c: THREE.Color, seed: number, amount = 0.05): THREE.Color {
  const k = 1 + (hash01(seed) - 0.5) * 2 * amount;
  return new THREE.Color(Math.min(1, c.r * k), Math.min(1, c.g * k), Math.min(1, c.b * k));
}

/** The polyline resampled so no segment is longer than `step` (the first and last points are kept). */
export function resample(pts: P2[], step: number): P2[] {
  if (pts.length < 2) return pts.slice();
  const out: P2[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const [ax, az] = pts[i - 1];
    const [bx, bz] = pts[i];
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / step));
    for (let k = 1; k <= n; k++) out.push([ax + ((bx - ax) * k) / n, az + ((bz - az) * k) / n]);
  }
  return out;
}

export function polylineLength(pts: P2[]): number {
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return len;
}

/** Point and unit direction at distance `d` along the polyline (clamped to its ends). */
export function along(pts: P2[], d: number): { x: number; z: number; dx: number; dz: number } {
  let left = Math.max(0, d);
  for (let i = 1; i < pts.length; i++) {
    const [ax, az] = pts[i - 1];
    const [bx, bz] = pts[i];
    const len = Math.hypot(bx - ax, bz - az);
    if (left <= len || i === pts.length - 1) {
      const t = len > 0 ? Math.min(1, left / len) : 0;
      const l = len || 1;
      return { x: ax + (bx - ax) * t, z: az + (bz - az) * t, dx: (bx - ax) / l, dz: (bz - az) / l };
    }
    left -= len;
  }
  return { x: pts[0][0], z: pts[0][1], dx: 1, dz: 0 };
}

/** How far (m) a decal may stray from the terrain between its vertices before it is cut finer. */
const FLAT = 0.025;

/**
 * A ribbon laid on the terrain: each edge vertex samples the ground under itself, so the strip
 * follows a cross-slope instead of cutting through it. Segments are cut only where the ground
 * under the centre or either edge is not a plane (so a path across a flat lawn is one quad per
 * OSM segment), never longer than `maxStep`. `color(t, i)` gets the 0..1 progress and the sample
 * index. Returns the number of vertices written.
 */
export function ribbon(
  mesh: MeshData,
  terrain: Float32Array,
  pts: P2[],
  width: number,
  color: (t: number, i: number) => THREE.Color,
  lift: number,
  maxStep = 8,
): number {
  if (pts.length < 2) return 0;
  const half = width / 2;
  const ground = (x: number, z: number) => sampleGrid(terrain, x, z);
  const s: P2[] = [pts[0]];
  const refine = (a: P2, b: P2, depth: number) => {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len > 3 && depth < 6) {
      const nx = -(b[1] - a[1]) / len, nz = (b[0] - a[0]) / len;
      let err = 0;
      for (const off of [-half, 0, half]) {
        const ax = a[0] + nx * off, az = a[1] + nz * off, bx = b[0] + nx * off, bz = b[1] + nz * off;
        err = Math.max(err, Math.abs(ground((ax + bx) / 2, (az + bz) / 2) - (ground(ax, az) + ground(bx, bz)) / 2));
      }
      if (len > maxStep || err > FLAT) {
        const m: P2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        refine(a, m, depth + 1);
        refine(m, b, depth + 1);
        return;
      }
    }
    s.push(b);
  };
  for (let i = 1; i < pts.length; i++) refine(pts[i - 1], pts[i], 0);
  const left: number[] = [];
  const right: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const a = s[Math.max(0, i - 1)];
    const b = s[Math.min(s.length - 1, i + 1)];
    let dx = b[0] - a[0];
    let dz = b[1] - a[1];
    const len = Math.hypot(dx, dz) || 1;
    dx /= len;
    dz /= len;
    const nx = -dz;
    const nz = dx;
    const c = color(i / (s.length - 1), i);
    const lx = s[i][0] + nx * half, lz = s[i][1] + nz * half;
    const rx = s[i][0] - nx * half, rz = s[i][1] - nz * half;
    left.push(mesh.vert(lx, ground(lx, lz) + lift, lz, c));
    right.push(mesh.vert(rx, ground(rx, rz) + lift, rz, c));
  }
  for (let i = 0; i + 1 < s.length; i++) mesh.quad(left[i], left[i + 1], right[i + 1], right[i]);
  return s.length * 2;
}

/** A quad across a polyline at distance `d` (a tread, a score line, a crosswalk bar). */
export function bar(
  mesh: MeshData,
  terrain: Float32Array,
  pts: P2[],
  d: number,
  thickness: number,
  width: number,
  color: THREE.Color,
  lift: number,
) {
  const a = along(pts, d - thickness / 2);
  const b = along(pts, d + thickness / 2);
  const mx = (a.dx + b.dx) / 2, mz = (a.dz + b.dz) / 2;
  const ml = Math.hypot(mx, mz) || 1;
  const nx = -mz / ml, nz = mx / ml;
  const half = width / 2;
  const v = [
    [a.x + nx * half, a.z + nz * half],
    [b.x + nx * half, b.z + nz * half],
    [b.x - nx * half, b.z - nz * half],
    [a.x - nx * half, a.z - nz * half],
  ].map(([x, z]) => mesh.vert(x, sampleGrid(terrain, x, z) + lift, z, color));
  mesh.quad(v[0], v[1], v[2], v[3]);
}

/** Terrain tolerances (m) a fill tries in turn: tight first, looser only if the budget demands it. */
export const TIGHT = [0.03, 0.06];
export const LOOSE = [0.03, 0.06, 0.1];

/**
 * A polygon (with holes) laid on the terrain. It is triangulated, then each triangle is split in
 * four until the ground under its edges and middle is a plane to within a tolerance (or it is under
 * 1.5 m across): a pitch graded flat is a handful of triangles, a sloped plaza follows the hill
 * without cutting through it or floating over it. The tolerances are tried tightest first and the
 * first that fits `maxTris` is used; a fill that fits none is not drawn (the terrain keeps its own
 * colour) and the call returns 0. `color(x, z)` is sampled per vertex.
 */
export function fillPolygon(
  mesh: MeshData,
  terrain: Float32Array,
  ring: Ring,
  holes: Ring[],
  color: (x: number, z: number) => THREE.Color,
  lift: number,
  maxTris = Infinity,
  tolerances: number[] = TIGHT,
): number {
  if (ring.length < 3) return 0;
  const toV = (p: P2) => new THREE.Vector2(p[0], p[1]);
  const all = [...ring, ...holes.flat()];
  const tris = THREE.ShapeUtils.triangulateShape(ring.map(toV), holes.map((h) => h.map(toV)));
  const ground = (p: P2) => sampleGrid(terrain, p[0], p[1]);
  const mid = (a: P2, b: P2): P2 => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  /** Walk the subdivision at one tolerance, handing every leaf triangle to `leaf`. */
  const walk = (tol: number, leaf: (a: P2, b: P2, c: P2) => boolean | void) => {
    let stop = false;
    const split = (a: P2, b: P2, c: P2, depth: number) => {
      if (stop) return;
      const longest = Math.max(Math.hypot(b[0] - a[0], b[1] - a[1]), Math.hypot(c[0] - b[0], c[1] - b[1]), Math.hypot(a[0] - c[0], a[1] - c[1]));
      if (longest > 1.5 && depth < 8) {
        const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
        const g: P2 = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3];
        const ha = ground(a), hb = ground(b), hc = ground(c);
        const err = Math.max(
          Math.abs(ground(ab) - (ha + hb) / 2), Math.abs(ground(bc) - (hb + hc) / 2),
          Math.abs(ground(ca) - (hc + ha) / 2), Math.abs(ground(g) - (ha + hb + hc) / 3),
        );
        if (err > tol) {
          split(a, ab, ca, depth + 1);
          split(ab, b, bc, depth + 1);
          split(ca, bc, c, depth + 1);
          split(ab, bc, ca, depth + 1);
          return;
        }
      }
      if (leaf(a, b, c) === false) stop = true;
    };
    for (const [ia, ib, ic] of tris) split(all[ia], all[ib], all[ic], 0);
  };
  for (const tol of tolerances) {
    let n = 0;
    walk(tol, () => ++n <= maxTris);
    if (n > maxTris) continue;
    walk(tol, (a, b, c) => {
      const ids = [a, b, c].map(([x, z]) => mesh.vert(x, sampleGrid(terrain, x, z) + lift, z, color(x, z)));
      // Counter-clockwise seen from above: (b - a) x (c - a) points up.
      const up = (b[1] - a[1]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[1] - a[1]);
      if (up > 0) mesh.tri(ids[0], ids[1], ids[2]);
      else mesh.tri(ids[0], ids[2], ids[1]);
    });
    return n * 3;
  }
  return 0;
}

/**
 * A wall along a polyline that follows the ground: a top `height` above the local terrain, a
 * base sunk `sink` below it, side faces, a cap and both ends. `top` colours the cap and the
 * last 12% of the sides. Thickness is centred on the line.
 */
export function wall(
  mesh: MeshData,
  terrain: Float32Array,
  pts: P2[],
  height: number,
  thick: number,
  side: THREE.Color,
  top: THREE.Color,
  opts: { sink?: number; step?: number; base?: (x: number, z: number) => number } = {},
) {
  const sink = opts.sink ?? 0.3;
  const s = resample(pts, opts.step ?? 2.5);
  if (s.length < 2) return;
  const half = thick / 2;
  const ground = opts.base ?? ((x: number, z: number) => sampleGrid(terrain, x, z));
  const L: [number, number][] = [];
  const R: [number, number][] = [];
  for (let i = 0; i < s.length; i++) {
    const a = s[Math.max(0, i - 1)];
    const b = s[Math.min(s.length - 1, i + 1)];
    let dx = b[0] - a[0], dz = b[1] - a[1];
    const len = Math.hypot(dx, dz) || 1;
    dx /= len; dz /= len;
    L.push([s[i][0] - dz * half, s[i][1] + dx * half]);
    R.push([s[i][0] + dz * half, s[i][1] - dx * half]);
  }
  const base = s.map(([x, z]) => ground(x, z));
  const v = (p: [number, number], y: number, c: THREE.Color) => mesh.vert(p[0], y, p[1], c);
  for (let i = 0; i + 1 < s.length; i++) {
    const y0a = base[i] - sink, y0b = base[i + 1] - sink;
    const y1a = base[i] + height, y1b = base[i + 1] + height;
    const mid = (y0: number, y1: number) => y0 + (y1 - y0) * 0.88;
    // Left face (normal toward +left), right face (toward -left), cap.
    const l = [v(L[i], y0a, side), v(L[i + 1], y0b, side), v(L[i + 1], mid(y0b, y1b), side), v(L[i], mid(y0a, y1a), side)];
    const lt = [v(L[i], mid(y0a, y1a), top), v(L[i + 1], mid(y0b, y1b), top), v(L[i + 1], y1b, top), v(L[i], y1a, top)];
    const r = [v(R[i + 1], y0b, side), v(R[i], y0a, side), v(R[i], mid(y0a, y1a), side), v(R[i + 1], mid(y0b, y1b), side)];
    const rt = [v(R[i + 1], mid(y0b, y1b), top), v(R[i], mid(y0a, y1a), top), v(R[i], y1a, top), v(R[i + 1], y1b, top)];
    const cap = [v(L[i], y1a, top), v(R[i], y1a, top), v(R[i + 1], y1b, top), v(L[i + 1], y1b, top)];
    mesh.quad(l[0], l[1], l[2], l[3]);
    mesh.quad(lt[0], lt[1], lt[2], lt[3]);
    mesh.quad(r[0], r[1], r[2], r[3]);
    mesh.quad(rt[0], rt[1], rt[2], rt[3]);
    mesh.quad(cap[0], cap[3], cap[2], cap[1]);
  }
  // End caps.
  const end = (i: number, flip: boolean) => {
    const y0 = base[i] - sink, y1 = base[i] + height;
    const e = [v(L[i], y0, side), v(R[i], y0, side), v(R[i], y1, top), v(L[i], y1, top)];
    if (flip) mesh.quad(e[1], e[0], e[3], e[2]);
    else mesh.quad(e[0], e[1], e[2], e[3]);
  };
  end(0, true);
  end(s.length - 1, false);
}

/**
 * Local-frame builder: parts are placed relative to an origin and a yaw, in metres with +z the
 * prop's front, +x its right and +y up. `y` is the height of the ground under the origin.
 */
export class Kit {
  private readonly c: number;
  private readonly s: number;

  constructor(readonly mesh: MeshData, readonly x: number, readonly y: number, readonly z: number, readonly yaw = 0) {
    this.c = Math.cos(yaw);
    this.s = Math.sin(yaw);
  }

  /** Local offset (u right, w forward) to world x/z. */
  wx(u: number, w: number) { return this.x + u * this.c + w * this.s; }
  wz(u: number, w: number) { return this.z - u * this.s + w * this.c; }

  private append(geo: THREE.BufferGeometry, u: number, h: number, w: number, color: THREE.Color, yaw = 0, rx = 0, rz = 0) {
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, this.yaw + yaw, rz, 'YXZ'));
    this.mesh.append(geo, new THREE.Matrix4().compose(new THREE.Vector3(this.wx(u, w), this.y + h, this.wz(u, w)), q, new THREE.Vector3(1, 1, 1)), color);
    geo.dispose();
  }

  /** A box centred at (u, h, w) above the ground, sized (sx, sy, sz), turned `yaw` more than the prop. */
  box(u: number, h: number, w: number, sx: number, sy: number, sz: number, color: THREE.Color, yaw = 0, rx = 0, rz = 0) {
    this.append(new THREE.BoxGeometry(sx, sy, sz), u, h, w, color, yaw, rx, rz);
  }

  /** A box standing on `y0` (height above ground) with its base there. */
  post(u: number, w: number, y0: number, sx: number, sy: number, sz: number, color: THREE.Color, yaw = 0) {
    this.box(u, y0 + sy / 2, w, sx, sy, sz, color, yaw);
  }

  /** A vertical cylinder / frustum from y0 to y1 (radius r0 at the bottom, r1 at the top). */
  cyl(u: number, w: number, y0: number, y1: number, r0: number, r1: number, color: THREE.Color, seg = 10) {
    this.append(new THREE.CylinderGeometry(r1, r0, y1 - y0, seg, 1, false), u, (y0 + y1) / 2, w, color);
  }

  /** An ellipsoid centred at (u, h, w). */
  ball(u: number, h: number, w: number, rx: number, ry: number, rz: number, color: THREE.Color, seg = 8, yaw = 0) {
    const g = new THREE.SphereGeometry(1, seg, Math.max(4, Math.round(seg * 0.75)));
    g.scale(rx, ry, rz);
    this.append(g, u, h, w, color, yaw);
  }

  /** A rod between two local points (u, h, w). */
  rod(a: [number, number, number], b: [number, number, number], r: number, color: THREE.Color, seg = 6) {
    const A = new THREE.Vector3(this.wx(a[0], a[2]), this.y + a[1], this.wz(a[0], a[2]));
    const B = new THREE.Vector3(this.wx(b[0], b[2]), this.y + b[1], this.wz(b[0], b[2]));
    const dir = B.clone().sub(A);
    const len = dir.length();
    if (len < 1e-4) return;
    const geo = new THREE.CylinderGeometry(r, r, len, seg, 1, false);
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
    this.mesh.append(geo, new THREE.Matrix4().compose(A.add(B).multiplyScalar(0.5), q, new THREE.Vector3(1, 1, 1)), color);
    geo.dispose();
  }

  /** A square or round tapering stack: a frustum with a square plan (stepped plinths, obelisks). */
  pyramid(u: number, w: number, y0: number, y1: number, baseSize: number, topSize: number, color: THREE.Color) {
    const g = new THREE.CylinderGeometry((topSize / 2) * Math.SQRT2, (baseSize / 2) * Math.SQRT2, y1 - y0, 4, 1, false);
    g.rotateY(Math.PI / 4);
    this.append(g, u, (y0 + y1) / 2, w, color);
  }

  /** A gabled roof: ridge along the local x, `span` front to back, `rise` above y0, `length` wide. */
  gable(u: number, w: number, y0: number, length: number, span: number, rise: number, color: THREE.Color, overhang = 0.2) {
    const hl = length / 2 + overhang;
    const hs = span / 2 + overhang;
    const v = (du: number, h: number, dw: number) => this.mesh.vert(this.wx(u + du, w + dw), this.y + y0 + h, this.wz(u + du, w + dw), color);
    const ridgeA = v(-hl, rise, 0), ridgeB = v(hl, rise, 0);
    const eaveFA = v(-hl, 0, hs), eaveFB = v(hl, 0, hs);
    const eaveBA = v(-hl, 0, -hs), eaveBB = v(hl, 0, -hs);
    // Front and back slopes (seen from above and from below).
    this.mesh.quad(eaveFA, eaveFB, ridgeB, ridgeA);
    this.mesh.quad(eaveFA, ridgeA, ridgeB, eaveFB);
    this.mesh.quad(eaveBB, eaveBA, ridgeA, ridgeB);
    this.mesh.quad(eaveBB, ridgeB, ridgeA, eaveBA);
    // Gable ends.
    this.mesh.tri(eaveFA, ridgeA, eaveBA);
    this.mesh.tri(eaveFA, eaveBA, ridgeA);
    this.mesh.tri(eaveFB, eaveBB, ridgeB);
    this.mesh.tri(eaveFB, ridgeB, eaveBB);
  }
}
