/**
 * The Fremont Troll (Steve Badanes, Will Martin, Donna Walter and Ross Whitehead, 1990): 18 ft
 * (5.5 m) of steel rebar, wire and concrete under the north end of the Aurora Bridge at N 36th St
 * and Troll Ave N, a troll's head and shoulders climbing out of the bank with its left hand on a
 * real Volkswagen Beetle and one hubcap for an eye. https://en.wikipedia.org/wiki/Fremont_Troll
 *
 * The sculpture is one concrete mass, so it is modelled the way it was sculpted: as one surface.
 * Head, brow, nose, hair locks, beard, arms, fingers and the Beetle are signed-distance shapes
 * blended into each other and into the bank, polygonised (surface nets) and simplified once at
 * build time. Proportions follow the photograph on its Wikipedia article (File:FremontTroll.jpg)
 * and Commons (File:Fremont randoms - Flickr - eliduke (1).jpg, the hand over the Beetle): hair
 * falling over the brow and over its right eye, the hubcap in its left eye, a bulbous nose over a
 * moustache and a beard that reaches the ground, the right hand's long fingers clawing the ground,
 * the left hand's fingers draped over the Beetle's front. The Beetle is a real one: 4.07 m long,
 * 1.54 m wide, 1.50 m tall (VW Type 1).
 *
 * It sits in the Aurora deck's shade, so the light the toon ramp cannot give it is baked per
 * vertex into the building shader's lit facade kind (src/materials.ts): a daylight lift on the side
 * open to Troll Ave N, occluded in its crevices, and the floodlights neighbours paid for in 1991
 * (Wikipedia, History) lighting the face from the ground at night. Nothing is computed per frame.
 */
import * as THREE from 'three';
import { MeshoptSimplifier } from 'meshoptimizer/simplifier';
import { CELL, COLS, MeshData, ROWS, sampleGrid, smoothstep, X0, Z0 } from './mapdata.ts';

/** Simplifier readiness; build-map awaits it before the landmarks. */
export const trollReady = MeshoptSimplifier.ready;

/** A ground street's centreline segment near the troll and the distance from it to its outer (sidewalk) edge. */
export interface StreetEdge { ax: number; az: number; bx: number; bz: number; edge: number }

/** Everything the builder needs about the site. */
export interface TrollSite {
  /** OSM node 2485251324. */
  x: number;
  z: number;
  /** Underside (m) of the Aurora deck over the sculpture, or Infinity. */
  ceiling: number;
  /** The ground streets around it (N 36th St, Troll Ave N): the regraded bank stops at their walks. */
  streets: StreetEdge[];
}

/** The sculpture's height over the ground at its front (Wikipedia: 18 ft). */
const HEIGHT = 5.5;
/** Clearance kept under the deck over its hair (the real one's crown all but touches the bent behind it). */
const HEADROOM = 0.12;
/** The local origin (the ground in front of the chin) sits this far north of the OSM node, which marks the head. */
const ORIGIN_NORTH = 1.0;
/** Polygonising step (m) and the simplifier's absolute error (m). */
const STEP = 0.075;
const SIMPLIFY_ERROR = 0.012;
/** Triangle budget after simplification. */
const TARGET_TRIS = 9000;
/** The most the head and shoulders come down under a low deck. */
const MAX_DROP = 1.0;
/** How far around the sculpture the bank is regraded to the surveyed ground (m), and the blend back. */
const REGRADE_R = 7;
const REGRADE_BLEND = 4;
/** The bare dusty ground the sculpture stands in, and how far it reaches in front and to the sides. */
const APRON_RX = 6.6;
const APRON_RZ = 4.6;

const CONCRETE = new THREE.Color('#8f8b82');
const HAIR = new THREE.Color('#857f75');
const CAVITY = new THREE.Color('#3a3631');
const PAINT = new THREE.Color('#c6c4cd');
const GLASS = new THREE.Color('#545a62');
const TYRE = new THREE.Color('#33312e');
const TRIM = new THREE.Color('#4a4946');
const CHROME = new THREE.Color('#c8ccd0');
const LENS = new THREE.Color('#ebe7da');
const DIRT = new THREE.Color('#8a7f6e');
const LAMP = new THREE.Color('#3b3e40');

const enum Mat { Concrete, Hair, Cavity }
const MAT_COLOR = [CONCRETE, HAIR, CAVITY];

// ---------- signed distance shapes (local metres: +x the troll's left/east, +y up, +z forward/south) ----------
type V3 = [number, number, number];

interface Prim {
  /** Signed distance (m, approximate) from the shape at (x, y, z). */
  d: (x: number, y: number, z: number) => number;
  /** Bounding box, to skip shapes far from the point. */
  lo: V3;
  hi: V3;
  /** Blend radius into what came before; negative subtracts. */
  k: number;
  sub: boolean;
  mat: Mat;
}

const len3 = (x: number, y: number, z: number) => Math.sqrt(x * x + y * y + z * z);

function ellipsoid(c: V3, r: V3, mat: Mat, k: number): Prim {
  const [cx, cy, cz] = c;
  const [rx, ry, rz] = r;
  return {
    d: (x, y, z) => {
      const px = (x - cx) / rx, py = (y - cy) / ry, pz = (z - cz) / rz;
      const k0 = len3(px, py, pz);
      const k1 = len3(px / rx, py / ry, pz / rz);
      return k1 > 1e-9 ? (k0 * (k0 - 1)) / k1 : -Math.min(rx, ry, rz);
    },
    lo: [cx - rx, cy - ry, cz - rz], hi: [cx + rx, cy + ry, cz + rz], k, sub: false, mat,
  };
}

/** A capsule from a to b whose radius runs from ra to rb. */
function capsule(a: V3, b: V3, ra: number, rb: number, mat: Mat, k: number): Prim {
  const [ax, ay, az] = a;
  const bx = b[0] - ax, by = b[1] - ay, bz = b[2] - az;
  const l2 = bx * bx + by * by + bz * bz || 1;
  const r = Math.max(ra, rb);
  return {
    d: (x, y, z) => {
      const px = x - ax, py = y - ay, pz = z - az;
      const t = Math.min(1, Math.max(0, (px * bx + py * by + pz * bz) / l2));
      return len3(px - bx * t, py - by * t, pz - bz * t) - (ra + (rb - ra) * t);
    },
    lo: [Math.min(ax, b[0]) - r, Math.min(ay, b[1]) - r, Math.min(az, b[2]) - r],
    hi: [Math.max(ax, b[0]) + r, Math.max(ay, b[1]) + r, Math.max(az, b[2]) + r],
    k, sub: false, mat,
  };
}

const cut = (p: Prim): Prim => ({ ...p, sub: true });

/** A shape moved into another frame: `toLocal` maps a point into the shape's own coordinates (a rigid motion). */
function placed(p: Prim, m: THREE.Matrix4): Prim {
  const inv = m.clone().invert().elements;
  const box = new THREE.Box3(new THREE.Vector3(...p.lo), new THREE.Vector3(...p.hi)).applyMatrix4(m);
  return {
    ...p,
    d: (x, y, z) => p.d(
      inv[0] * x + inv[4] * y + inv[8] * z + inv[12],
      inv[1] * x + inv[5] * y + inv[9] * z + inv[13],
      inv[2] * x + inv[6] * y + inv[10] * z + inv[14],
    ),
    lo: [box.min.x, box.min.y, box.min.z], hi: [box.max.x, box.max.y, box.max.z],
  };
}

const smin = (a: number, b: number, k: number) => {
  if (k <= 0) return Math.min(a, b);
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
};

/** How far the point lies outside the box (0 inside). */
const boxGap = (p: Prim, x: number, y: number, z: number) =>
  len3(Math.max(p.lo[0] - x, 0, x - p.hi[0]), Math.max(p.lo[1] - y, 0, y - p.hi[1]), Math.max(p.lo[2] - z, 0, z - p.hi[2]));

/** The blended distance of a shape list, skipping shapes whose box is too far to change it. */
function field(prims: Prim[], x: number, y: number, z: number): number {
  let d = Infinity;
  for (const p of prims) {
    const gap = boxGap(p, x, y, z);
    if (p.sub) {
      if (gap > p.k) continue;
      d = -smin(-d, p.d(x, y, z), p.k);
    } else {
      if (gap > d + p.k) continue;
      d = d === Infinity ? p.d(x, y, z) : smin(d, p.d(x, y, z), p.k);
    }
  }
  return d;
}

// ---------- the sculpture ----------
/** Deterministic jitter in [-1, 1]. */
const jit = (n: number) => {
  const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return (s - Math.floor(s)) * 2 - 1;
};

/**
 * The troll as shapes in its local frame: y = 0 is the ground in front of its chin, the head
 * centred over x = 0. Heights follow the photograph scaled to its 5.5 m: hair to 5.5 m, eyes
 * 0.85 m under it, the nose's end at 3.9 m, the mouth at 3.5 m, the beard from the chin at 3.1 m
 * to the ground. `drop` lowers the head, hair and shoulders where the deck is lower than that;
 * the arms reach from the lowered shoulders to hands that stay on the ground. `right` and `left`
 * lift the right hand and the Beetle (with the left hand on it) onto their own ground.
 */
function sculpture(right: number, left: number, drop: number): Prim[] {
  const P: Prim[] = [];
  const U: Prim[] = [];
  const C = Mat.Concrete, H = Mat.Hair;
  // Shoulders and back: a broad mound sunk in the bank behind the head.
  U.push(ellipsoid([0, 1.0, -1.9], [3.0, 2.6, 2.0], C, 0));
  for (const s of [-1, 1]) U.push(ellipsoid([1.9 * s, 2.6, -1.2], [1.0, 0.95, 0.95], C, 0.45));
  // Head: skull, the face's mass, round cheeks and a heavy chin.
  U.push(ellipsoid([0, 4.45, -0.9], [1.15, 0.95, 1.1], C, 0.4));
  U.push(ellipsoid([0, 4.05, -0.25], [1.0, 0.9, 0.75], C, 0.3));
  for (const s of [-1, 1]) U.push(ellipsoid([0.6 * s, 4.08, 0.2], [0.42, 0.34, 0.32], C, 0.32));
  U.push(ellipsoid([0, 3.2, 0.32], [0.55, 0.38, 0.4], C, 0.2));
  // Brow ridge, arched over the eyes.
  U.push(capsule([-0.82, 4.74, 0.1], [0, 4.88, 0.42], 0.22, 0.2, C, 0.15));
  U.push(capsule([0, 4.88, 0.42], [0.82, 4.74, 0.1], 0.2, 0.22, C, 0.15));
  // Eye sockets: the left one (+x) holds the hubcap; the right eye peers out under a heavy lid.
  U.push(cut(ellipsoid([0.42, 4.58, 0.3], [0.28, 0.26, 0.24], Mat.Cavity, 0.07)));
  U.push(cut(ellipsoid([-0.42, 4.58, 0.3], [0.26, 0.24, 0.22], Mat.Cavity, 0.07)));
  U.push(ellipsoid([-0.42, 4.56, 0.24], [0.17, 0.16, 0.14], C, 0.03));
  U.push(capsule([-0.68, 4.7, 0.3], [-0.2, 4.73, 0.38], 0.09, 0.08, C, 0.06));
  // The nose: long and bulbous, from between the eyes to over the moustache, with flared wings.
  U.push(capsule([0, 4.7, 0.42], [0, 4.12, 0.85], 0.16, 0.26, C, 0.12));
  U.push(ellipsoid([0, 3.95, 0.9], [0.37, 0.33, 0.34], C, 0.1));
  for (const s of [-1, 1]) U.push(ellipsoid([0.29 * s, 3.9, 0.68], [0.18, 0.17, 0.17], C, 0.08));
  for (const s of [-1, 1]) U.push(cut(ellipsoid([0.15 * s, 3.72, 0.94], [0.07, 0.05, 0.07], Mat.Cavity, 0.03)));
  // Moustache drooping either side of a wide, half-open mouth and a thick lower lip.
  for (const s of [-1, 1]) {
    U.push(capsule([0.1 * s, 3.7, 0.84], [0.48 * s, 3.57, 0.68], 0.15, 0.13, H, 0.08));
    U.push(capsule([0.48 * s, 3.57, 0.68], [0.85 * s, 3.27, 0.36], 0.13, 0.09, H, 0.06));
  }
  U.push(cut(ellipsoid([0, 3.48, 0.72], [0.42, 0.085, 0.24], Mat.Cavity, 0.05)));
  U.push(capsule([-0.3, 3.36, 0.6], [0.3, 3.36, 0.6], 0.12, 0.12, C, 0.06));
  // Hair: a shaggy mop on the crown, a fringe hanging over the brow (long enough on its right to
  // hide that eye), and a curtain of locks over the scalp, down beside the cheeks to the
  // shoulders and down its back into the bank.
  U.push(ellipsoid([0, 5.05, -0.95], [1.3, 0.45, 1.25], H, 0.25));
  const LOCKS = 46;
  for (let i = 0; i < LOCKS * 2; i++) {
    // Two layers: the outer one all round, an inner one filling out the sides between its locks.
    const inner = i >= LOCKS;
    const a = ((i % LOCKS + (inner ? 1 : 0.5)) / LOCKS) * Math.PI * 2 - Math.PI + jit(i) * 0.04;
    const sx = Math.sin(a), cz = Math.cos(a);
    if (inner && (cz > 0.5 || cz < -0.3)) continue;
    const k = inner ? 0.93 : 1;
    const r0 = 0.19 + 0.03 * jit(i + 40);
    const w = 0.06 * jit(i + 11);
    let pts: V3[];
    if (cz > 0.64) {
      // The fringe, every other lock and of uneven length: from the crown forward over the
      // forehead; on its right (-x) it hangs down over the eye.
      if (i % 2) continue;
      const hang = (sx < -0.08 ? 0.3 + 0.35 * -sx : 0.06 * (1 - sx)) + 0.12 * Math.max(0, jit(i + 5));
      pts = [
        [sx * 0.3, 5.42, -0.9 + cz * 0.3],
        [sx * 0.95, 5.25, -0.9 + cz * 0.95],
        [sx * 1.0 + w, 5.08, 0.42 + cz * 0.04],
        [sx * 1.02 + w, 4.82 - hang, 0.66 + 0.06 * jit(i + 7)],
      ];
    } else {
      // The curtain: over the scalp, beside the cheeks, down to the shoulders; at the back into the bank.
      const back = cz < -0.3;
      pts = [
        [sx * 0.3, 5.42, -0.9 + cz * 0.3],
        [sx * 0.96 * k, 5.2, -0.9 + cz * 0.93 * k],
        [sx * 1.32 * k, 4.35, -0.9 + cz * 1.27 * k],
        [sx * 1.42 * k + w, 3.4 + 0.15 * jit(i + 3), -0.9 + cz * 1.38 * k + w],
        [sx * (back ? 1.6 : 1.75) * k + w, back ? 2.1 : 2.45 + 0.25 * jit(i + 9), -0.9 + cz * (back ? 1.8 : 1.5) * k],
      ];
    }
    for (let s = 1; s < pts.length; s++) {
      const t0 = (s - 1) / (pts.length - 1), t1 = s / (pts.length - 1);
      U.push(capsule(pts[s - 1], pts[s], r0 * (1 - 0.4 * t0), r0 * (1 - 0.4 * t1), H, s === 1 ? 0.12 : 0.035));
    }
  }
  const lowered = new THREE.Matrix4().makeTranslation(0, -drop, 0);
  P.push(...U.map((p) => placed(p, lowered)));
  // The beard: a mass from the chin to the ground in front of the chest, combed into locks of
  // uneven length that splay out over the ground.
  const chin = 3.2 - drop;
  P.push(ellipsoid([0, chin / 2, -0.1], [1.2, chin / 2 + 0.2, 0.75], H, 0.3));
  for (let i = 0; i < 13; i++) {
    const u = (i / 12) * 2 - 1 + 0.03 * jit(i + 30);
    const top: V3 = [u * 0.66, chin - 0.12 * u * u, 0.34 - 0.25 * u * u];
    const mid: V3 = [u * 1.0 + 0.08 * jit(i + 20), chin * 0.5, 0.5 - 0.3 * u * u + 0.06 * jit(i + 21)];
    const end: V3 = [u * 1.5 + 0.1 * jit(i + 22), 0.05 + 0.25 * Math.max(0, jit(i + 23)), 0.72 - 0.5 * u * u];
    P.push(capsule(top, mid, 0.17, 0.16, H, 0.05));
    P.push(capsule(mid, end, 0.16, 0.12, H, 0.035));
  }
  // Right arm (-x): out from the shoulder, the hand flat on the ground with long clawed fingers.
  const elbowR: V3 = [-3.2, Math.max(1.1, 1.55 - drop * 0.5) + right * 0.5, -0.45];
  P.push(capsule([-2.15, 2.7 - drop, -1.2], elbowR, 0.62, 0.52, C, 0.35));
  P.push(capsule(elbowR, [-3.45, 0.5 + right, 0.75], 0.52, 0.42, C, 0.2));
  P.push(ellipsoid([-3.5, 0.33 + right, 1.15], [0.7, 0.3, 0.64], C, 0.2));
  const fingers = [[10, 0.95], [30, 1.05], [50, 1.0], [72, 0.85]] as const;
  for (const [deg, len] of fingers) {
    const a = (deg * Math.PI) / 180;
    const dx = -Math.sin(a), dz = Math.cos(a);
    const base: V3 = [-3.5 + dx * 0.5, 0.42 + right, 1.15 + dz * 0.5];
    const k1: V3 = [base[0] + dx * 0.45 * len, 0.58 + right, base[2] + dz * 0.45 * len];
    const k2: V3 = [k1[0] + dx * 0.42 * len, 0.42 + right, k1[2] + dz * 0.42 * len];
    const tip: V3 = [k2[0] + dx * 0.32 * len, 0.04 + right, k2[2] + dz * 0.32 * len];
    P.push(capsule(base, k1, 0.17, 0.16, C, 0.1));
    P.push(capsule(k1, k2, 0.16, 0.14, C, 0.05));
    P.push(capsule(k2, tip, 0.14, 0.07, C, 0.04));
  }
  P.push(capsule([-3.0, 0.42 + right, 0.95], [-2.6, 0.45 + right, 1.35], 0.18, 0.15, C, 0.1));
  P.push(capsule([-2.6, 0.45 + right, 1.35], [-2.3, 0.05 + right, 1.65], 0.15, 0.08, C, 0.05));
  // Left arm (+x): forward over the Beetle, the hand on its roof, fingers draped down its front.
  const elbowL: V3 = [2.85, Math.max(2.05 + left, 2.6 - drop * 0.6), -0.35];
  P.push(capsule([2.15, 2.8 - drop, -1.1], elbowL, 0.62, 0.55, C, 0.35));
  P.push(capsule(elbowL, [3.05, 1.85 + left, 0.4], 0.55, 0.46, C, 0.2));
  P.push(ellipsoid([3.08, 1.66 + left, 0.72], [0.62, 0.3, 0.55], C, 0.2));
  for (let f = 0; f < 4; f++) {
    const x = 2.62 + f * 0.3;
    const lenF = f === 0 || f === 3 ? 0.88 : 1;
    const base: V3 = [x, 1.66 + left, 1.08];
    const k1: V3 = [x + 0.03, 1.66 + left, 1.4 * lenF + 0.08];
    const k2: V3 = [x + 0.05, 1.08 + left, 1.62 * lenF + 0.12];
    const tip: V3 = [x + 0.06, 0.42 + left, 1.72 * lenF + 0.14];
    P.push(capsule(base, k1, 0.17, 0.16, C, 0.08));
    P.push(capsule(k1, k2, 0.16, 0.15, C, 0.05));
    P.push(capsule(k2, tip, 0.15, 0.08, C, 0.04));
  }
  P.push(capsule([2.55, 1.6 + left, 0.55], [2.3, 1.25 + left, 0.95], 0.18, 0.15, C, 0.1));
  P.push(capsule([2.3, 1.25 + left, 0.95], [2.22, 0.7 + left, 1.15], 0.15, 0.08, C, 0.05));
  return P;
}

// ---------- the Beetle ----------
/** The Beetle's side profile: roof height (m) along its length, rear bumper to front (VW Type 1). */
const BEETLE_PROFILE: [number, number][] = [
  [-2.03, 0.52], [-1.9, 0.7], [-1.6, 0.86], [-1.2, 1.02], [-0.85, 1.25], [-0.5, 1.42], [-0.1, 1.5],
  [0.3, 1.46], [0.6, 1.3], [0.85, 1.05], [1.2, 0.96], [1.6, 0.84], [1.9, 0.68], [2.03, 0.52],
];

/**
 * The Beetle's body lofted along its length: a rounded lower body and the narrower domed cabin
 * over the belt line, pinched shut at the bumpers. Its own frame: x across, y up from the tyres'
 * contact, z along (+ forward).
 */
function beetleBody(): THREE.BufferGeometry {
  const STATIONS = 24, RING = 24, E = 2 / 2.8, BOTTOM = 0.22, END = 2.03;
  const top = (z: number) => {
    let i = 1;
    while (i < BEETLE_PROFILE.length - 1 && BEETLE_PROFILE[i][0] < z) i++;
    const [z0, h0] = BEETLE_PROFILE[i - 1], [z1, h1] = BEETLE_PROFILE[i];
    return h0 + ((h1 - h0) * (z - z0)) / (z1 - z0);
  };
  const pos: number[] = [];
  for (let s = 0; s <= STATIONS; s++) {
    const z = -END + (2 * END * s) / STATIONS;
    const h = top(z);
    const belt = Math.min(0.74, h - 0.06);
    const cabin = smoothstep(-1.3, -0.9, z) * (1 - smoothstep(0.55, 0.95, z));
    const wUp = 0.5 + 0.08 * cabin, wLo = 0.64;
    const pinch = Math.sqrt(1 - Math.min(0.96, (Math.abs(z) / (END + 0.03)) ** 6));
    const ym = (h + BOTTOM) / 2;
    for (let r = 0; r < RING; r++) {
      const t = (r / RING) * Math.PI * 2;
      const c = Math.cos(t), sn = Math.sin(t);
      const x = Math.sign(c) * Math.abs(c) ** E * (sn >= 0 ? wUp : wLo);
      const y = sn >= 0 ? belt + (h - belt) * sn ** E : belt - (belt - BOTTOM) * (-sn) ** E;
      pos.push(x * pinch, ym + (y - ym) * pinch, z);
    }
  }
  const caps = pos.length / 3;
  pos.push(0, (top(-END) + BOTTOM) / 2, -END, 0, (top(END) + BOTTOM) / 2, END);
  const idx: number[] = [];
  for (let s = 0; s < STATIONS; s++) {
    for (let r = 0; r < RING; r++) {
      const a = s * RING + r, b = s * RING + ((r + 1) % RING), c = b + RING, d = a + RING;
      idx.push(a, b, c, a, c, d);
    }
  }
  for (let r = 0; r < RING; r++) {
    idx.push(caps, (r + 1) % RING, r);
    idx.push(caps + 1, STATIONS * RING + r, STATIONS * RING + ((r + 1) % RING));
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  return geo;
}

/** The Beetle's parts in its own frame, each with how it is painted (`p` in that frame, `n` the normal in the sculpture's). */
function beetle(): { geo: THREE.BufferGeometry; paint: (p: THREE.Vector3, n: THREE.Vector3) => THREE.Color }[] {
  const paint = (c: THREE.Color) => () => c;
  const parts = [
    // The windows: the cabin's sides, windscreen and rear window over the belt line.
    { geo: beetleBody(), paint: (p: THREE.Vector3, n: THREE.Vector3) => (p.y > 1.04 && p.z > -1.15 && p.z < 0.9 && n.y < 0.8 ? GLASS : PAINT) },
    { geo: new THREE.BoxGeometry(1.55, 0.09, 0.09).translate(0, 0.45, 2.07), paint: paint(CHROME) },
    { geo: new THREE.BoxGeometry(1.55, 0.09, 0.09).translate(0, 0.45, -2.07), paint: paint(CHROME) },
  ];
  for (const s of [-1, 1]) {
    // Swollen fenders over the wheels, headlights in chrome rings on the front ones, running boards.
    parts.push({ geo: new THREE.SphereGeometry(1, 14, 9).scale(0.2, 0.36, 0.6).translate(0.66 * s, 0.56, 1.2), paint: paint(PAINT) });
    parts.push({ geo: new THREE.SphereGeometry(1, 14, 9).scale(0.22, 0.4, 0.66).translate(0.67 * s, 0.58, -1.22), paint: paint(PAINT) });
    parts.push({
      geo: new THREE.CylinderGeometry(0.115, 0.12, 0.07, 14).rotateX(Math.PI / 2 - 0.15).translate(0.63 * s, 0.8, 1.68),
      paint: (_p: THREE.Vector3, n: THREE.Vector3) => (n.z > 0.7 ? LENS : CHROME),
    });
    parts.push({ geo: new THREE.BoxGeometry(0.14, 0.05, 1.3).translate(0.74 * s, 0.33, 0), paint: paint(TRIM) });
    for (const z of [-1.2, 1.2]) {
      parts.push({ geo: new THREE.CylinderGeometry(0.32, 0.32, 0.18, 16).rotateZ(Math.PI / 2).translate(0.7 * s, 0.32, z), paint: paint(TYRE) });
      parts.push({ geo: new THREE.CylinderGeometry(0.17, 0.17, 0.03, 14).rotateZ(Math.PI / 2).translate(0.8 * s, 0.32, z), paint: paint(CHROME) });
    }
  }
  return parts;
}

// ---------- surface nets ----------
interface Surface { pos: Float32Array; idx: Uint32Array }

/** Polygonise the zero set of `f` over the box [lo, lo + n * STEP]: one vertex per crossing cell, a quad per crossing edge. */
function surfaceNets(f: (x: number, y: number, z: number) => number, lo: V3, n: V3): Surface {
  const [nx, ny, nz] = n;
  const val = new Float32Array(nx * ny * nz);
  const at = (i: number, j: number, k: number) => (k * ny + j) * nx + i;
  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) val[at(i, j, k)] = f(lo[0] + i * STEP, lo[1] + j * STEP, lo[2] + k * STEP);
    }
  }
  const cellVert = new Int32Array((nx - 1) * (ny - 1) * (nz - 1)).fill(-1);
  const cell = (i: number, j: number, k: number) => (k * (ny - 1) + j) * (nx - 1) + i;
  const pos: number[] = [];
  const corners: V3[] = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]];
  const edges = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
  const v = new Float32Array(8);
  for (let k = 0; k < nz - 1; k++) {
    for (let j = 0; j < ny - 1; j++) {
      for (let i = 0; i < nx - 1; i++) {
        let mask = 0;
        for (let c = 0; c < 8; c++) {
          v[c] = val[at(i + corners[c][0], j + corners[c][1], k + corners[c][2])];
          if (v[c] < 0) mask |= 1 << c;
        }
        if (mask === 0 || mask === 255) continue;
        let sx = 0, sy = 0, sz = 0, m = 0;
        for (const [a, b] of edges) {
          if ((v[a] < 0) === (v[b] < 0)) continue;
          const t = v[a] / (v[a] - v[b]);
          sx += corners[a][0] + (corners[b][0] - corners[a][0]) * t;
          sy += corners[a][1] + (corners[b][1] - corners[a][1]) * t;
          sz += corners[a][2] + (corners[b][2] - corners[a][2]) * t;
          m++;
        }
        cellVert[cell(i, j, k)] = pos.length / 3;
        pos.push(lo[0] + (i + sx / m) * STEP, lo[1] + (j + sy / m) * STEP, lo[2] + (k + sz / m) * STEP);
      }
    }
  }
  const idx: number[] = [];
  const quad = (a: number, b: number, c: number, d: number, flip: boolean) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    if (flip) idx.push(a, c, b, a, d, c);
    else idx.push(a, b, c, a, c, d);
  };
  for (let k = 1; k < nz - 1; k++) {
    for (let j = 1; j < ny - 1; j++) {
      for (let i = 1; i < nx - 1; i++) {
        const inside = val[at(i, j, k)] < 0;
        if (inside !== val[at(i + 1, j, k)] < 0) {
          quad(cellVert[cell(i, j - 1, k - 1)], cellVert[cell(i, j, k - 1)], cellVert[cell(i, j, k)], cellVert[cell(i, j - 1, k)], !inside);
        }
        if (inside !== val[at(i, j + 1, k)] < 0) {
          quad(cellVert[cell(i - 1, j, k - 1)], cellVert[cell(i - 1, j, k)], cellVert[cell(i, j, k)], cellVert[cell(i, j, k - 1)], !inside);
        }
        if (inside !== val[at(i, j, k + 1)] < 0) {
          quad(cellVert[cell(i - 1, j - 1, k)], cellVert[cell(i, j - 1, k)], cellVert[cell(i, j, k)], cellVert[cell(i - 1, j, k)], !inside);
        }
      }
    }
  }
  return { pos: Float32Array.from(pos), idx: Uint32Array.from(idx) };
}

// ---------- site ----------
/** Ground streets within `reach` of (x, z), as centreline segments with their outer edge. */
export function streetEdges(roads: { bridge: boolean; pts: [number, number][]; width: number; sidewalk: number }[], x: number, z: number, reach: number): StreetEdge[] {
  const out: StreetEdge[] = [];
  for (const r of roads) {
    if (r.bridge) continue;
    for (let i = 1; i < r.pts.length; i++) {
      const [ax, az] = r.pts[i - 1];
      const [bx, bz] = r.pts[i];
      const edge = r.width / 2 + r.sidewalk;
      if (segmentGap(x, z, ax, az, bx, bz) - edge < reach) out.push({ ax, az, bx, bz, edge });
    }
  }
  return out;
}

function segmentGap(x: number, z: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax, dz = bz - az;
  const t = Math.min(1, Math.max(0, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)));
  return Math.hypot(x - ax - dx * t, z - az - dz * t);
}

/** Metres from (x, z) to the nearest street's walk edge (negative on it). */
const walkGap = (streets: StreetEdge[], x: number, z: number) =>
  streets.reduce((m, s) => Math.min(m, segmentGap(x, z, s.ax, s.az, s.bx, s.bz) - s.edge), Infinity);

/**
 * Lay the bank around the sculpture back on the surveyed ground. The street carve leaves it
 * lumpy here: the at-grade Aurora's end, which OSM stops 4 m short of the abutment, is flattened
 * on into the bank under the deck, and the shoulders blended between it and N 36th St raise a
 * 1.5 m ridge in front of the troll's hands. 3DEP's bare earth under the deck is the real bank
 * (it rises north from 35.9 m at the troll's front at about 1 in 3). The streets and their walks
 * keep the carved surface.
 */
function regrade(terrain: Float32Array, dem: (x: number, z: number) => number, site: TrollSite, cx: number, cz: number) {
  const reach = REGRADE_R + REGRADE_BLEND;
  const c0 = Math.max(0, Math.floor((cx - reach - X0) / CELL)), c1 = Math.min(COLS - 1, Math.ceil((cx + reach - X0) / CELL));
  const r0 = Math.max(0, Math.floor((cz - reach - Z0) / CELL)), r1 = Math.min(ROWS - 1, Math.ceil((cz + reach - Z0) / CELL));
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      const x = X0 + c * CELL, z = Z0 + r * CELL;
      const w = (1 - smoothstep(REGRADE_R, reach, Math.hypot(x - cx, z - cz))) * smoothstep(-0.3, 0.3, walkGap(site.streets, x, z));
      if (w <= 0) continue;
      const k = r * COLS + c;
      // Never up into the deck: the bank under it stays a deck-cut's clearance below.
      const h = Math.min(dem(x, z), site.ceiling - 0.3);
      terrain[k] += (h - terrain[k]) * w;
    }
  }
}

// ---------- baked light ----------
/** Where the light under the deck comes from by day: the open side toward Troll Ave N, a little east, where the deck edge is. */
const OPEN = new THREE.Vector3(0.45, 0.3, 1).normalize();
/** Daylight lift (fraction of the albedo) on a face turned to the open side, and on one turned away. */
const LIFT_OPEN = 0.34;
const LIFT_AWAY = 0.08;
/** Two ground floodlights in front (local), and how far their light carries. */
const FLOODS: V3[] = [[-2.2, 0.2, 3.6], [3.0, 0.2, 3.7]];
const FLOOD_RANGE = 6.5;
const FLOOD_GAIN = 1.25;

/** Packed into the lit facade's u and v (the shader reads both ×0.001). */
const LIT_SCALE = 1000;
/** Facade.Lit in city.ts, which is not imported here: city.ts reads landmarks.ts as it loads, and landmarks.ts imports this module. */
const LIT = 11;

// ---------- builder ----------
/**
 * Build the troll into the building mesh (its lit facade kind carries the baked light) and lay
 * the bank around it on the surveyed ground. `dem`: 3DEP bare earth.
 */
export function fremontTroll(mesh: MeshData, terrain: Float32Array, dem: (x: number, z: number) => number, site: TrollSite) {
  const ox = site.x, oz = site.z + ORIGIN_NORTH;
  regrade(terrain, dem, site, site.x, site.z - 1.5);
  const ground = (x: number, z: number) => sampleGrid(terrain, x, z);
  const y0 = ground(ox, oz + 0.6);
  // The sculpture stands its full 5.5 m where the deck lets it; under a lower deck its head, hair
  // and shoulders come down to keep HEADROOM under it (the hands and the Beetle keep the ground).
  const sink = Math.min(MAX_DROP, Math.max(0, y0 + HEIGHT - (site.ceiling - HEADROOM)));
  const right = ground(ox - 3.5, oz + 1.3) - y0;
  const car: V3 = [3.55, 0, 0.6];
  const left = ground(ox + car[0], oz + car[2]) - y0 - 0.15;
  const prims = sculpture(right, left, sink);
  // The Beetle: nose toward the street and a little east, nosed down and rolled into the ground.
  const carFrame = new THREE.Matrix4().compose(
    new THREE.Vector3(car[0], left, car[2]),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(0.07, 0.22, -0.06, 'YXZ')),
    new THREE.Vector3(1, 1, 1),
  );
  const groundAt = (x: number, z: number) => ground(ox + x, oz + z) - y0;
  // The sculpture, climbing out of the earth: blended into the ground a little below the terrain,
  // so the fillet rises out of it while the flat ground sheet stays hidden under the terrain.
  const body = (x: number, y: number, z: number) => field(prims, x, y, z);
  const solid = (x: number, y: number, z: number) => smin(body(x, y, z), y - (groundAt(x, z) - 0.06), 0.45);

  const lo: V3 = [-5.4, Math.min(groundAt(0, 0), groundAt(-4, 2), groundAt(4, 2)) - 0.5, -4.6];
  const n: V3 = [Math.ceil(11 / STEP), Math.ceil((HEIGHT + 0.6 - lo[1]) / STEP), Math.ceil(8.4 / STEP)];
  const raw = surfaceNets(solid, lo, n);

  // Drop the ground sheet (far from the sculpture, at the hidden ground level) and anything buried.
  const vcount = raw.pos.length / 3;
  const sheet = new Uint8Array(vcount);
  const buried = new Uint8Array(vcount);
  for (let v = 0; v < vcount; v++) {
    const x = raw.pos[v * 3], y = raw.pos[v * 3 + 1], z = raw.pos[v * 3 + 2];
    const g = groundAt(x, z);
    if (y < g - 0.2) buried[v] = 1;
    else if (y - (g - 0.06) < 0.03 && body(x, y, z) > 0.3) sheet[v] = 1;
  }
  const kept: number[] = [];
  for (let t = 0; t < raw.idx.length; t += 3) {
    const a = raw.idx[t], b = raw.idx[t + 1], c = raw.idx[t + 2];
    if ((sheet[a] || buried[a]) && (sheet[b] || buried[b]) && (sheet[c] || buried[c])) continue;
    kept.push(a, b, c);
  }

  // Materials before simplifying, so their borders survive it: the nearest shape's, the carved
  // cavities dark, the fillet earth.
  const matOf = (x: number, y: number, z: number): Mat | -1 => {
    let best = Infinity;
    let mat: Mat | -1 = Mat.Concrete;
    for (const p of prims) {
      if (boxGap(p, x, y, z) > 0.12) continue;
      const d = p.d(x, y, z);
      if (p.sub) {
        if (d < 0.035) return Mat.Cavity;
        continue;
      }
      if (d < best) { best = d; mat = p.mat; }
    }
    return best > 0.18 && y - groundAt(x, z) < 0.5 ? -1 : mat;
  };
  const mats = new Int8Array(vcount);
  const attrs = new Float32Array(vcount * 2);
  for (let v = 0; v < vcount; v++) {
    const m = matOf(raw.pos[v * 3], raw.pos[v * 3 + 1], raw.pos[v * 3 + 2]);
    mats[v] = m;
    attrs[v * 2] = m === Mat.Cavity ? 1 : 0;
    attrs[v * 2 + 1] = m === -1 ? 1 : 0;
  }
  const [simple] = MeshoptSimplifier.simplifyWithAttributes(
    Uint32Array.from(kept), raw.pos, 3, attrs, 2, [0.4, 0.2], null,
    TARGET_TRIS * 3, SIMPLIFY_ERROR, ['ErrorAbsolute', 'LockBorder'],
  );
  const used = new Uint8Array(vcount);
  for (const v of simple) used[v] = 1;

  // Bake per vertex: normal from the field, occlusion, colour, daylight lift and the floodlights.
  const grad = (x: number, y: number, z: number) => {
    const e = 0.03;
    return new THREE.Vector3(
      solid(x + e, y, z) - solid(x - e, y, z),
      solid(x, y + e, z) - solid(x, y - e, z),
      solid(x, y, z + e) - solid(x, y, z - e),
    ).normalize();
  };
  const occlusion = (x: number, y: number, z: number, nrm: THREE.Vector3) => {
    let sum = 0, w = 1;
    for (let i = 0; i < 5; i++) {
      const h = 0.05 + 0.12 * i;
      sum += (h - solid(x + nrm.x * h, y + nrm.y * h, z + nrm.z * h)) * w;
      w *= 0.7;
    }
    return THREE.MathUtils.clamp(1 - 1.5 * sum, 0, 1);
  };
  /** Soft visibility from a point toward a floodlight, marched through the field. */
  const visible = (x: number, y: number, z: number, l: V3) => {
    const dx = l[0] - x, dy = l[1] - y, dz = l[2] - z;
    const dist = len3(dx, dy, dz);
    let res = 1;
    for (let t = 0.12; t < dist - 0.3;) {
      const h = body(x + (dx * t) / dist, y + (dy * t) / dist, z + (dz * t) / dist);
      if (h < 0.002) return 0;
      res = Math.min(res, (6 * h) / t);
      t += Math.max(0.04, h);
    }
    return res;
  };
  /** The light baked into a vertex at local (x, y, z) facing `nrm`: the daylight lift and the floodlights, packed for the shader. */
  const light = (x: number, y: number, z: number, nrm: THREE.Vector3, ao: number): [number, number] => {
    const day = ao * ao * (LIFT_AWAY + (LIFT_OPEN - LIFT_AWAY) * Math.max(0, nrm.dot(OPEN)));
    let night = 0;
    for (const l of FLOODS) {
      const lx = l[0] - x, ly = l[1] - y, lz = l[2] - z;
      const d = len3(lx, ly, lz);
      const facing = (nrm.x * lx + nrm.y * ly + nrm.z * lz) / d;
      if (facing <= 0) continue;
      night += (FLOOD_GAIN * facing * visible(x, y, z, l) * (0.35 + 0.65 * ao)) / (1 + (d / FLOOD_RANGE) ** 2);
    }
    return [day * LIT_SCALE, night * LIT_SCALE];
  };
  const verts = new Int32Array(vcount).fill(-1);
  const color = new THREE.Color();
  for (let v = 0; v < vcount; v++) {
    if (!used[v]) continue;
    const x = raw.pos[v * 3], y = raw.pos[v * 3 + 1], z = raw.pos[v * 3 + 2];
    const nrm = grad(x, y, z);
    const ao = occlusion(x, y, z, nrm);
    const m = mats[v];
    color.copy(m === -1 ? DIRT : MAT_COLOR[m]);
    // Weathering: dust settles on what faces up, grime runs down in streaks and gathers in the
    // crevices and at the foot, where the earth splashes it.
    const streak = 0.5 + 0.5 * Math.sin(x * 9.1 + Math.sin(z * 3.7) * 2 + Math.sin(y * 0.7)) * Math.sin(z * 7.3 + x * 1.3);
    const foot = m === -1 ? 1 : 0.8 + 0.2 * smoothstep(0, 1.2, y - groundAt(x, z));
    color.multiplyScalar(THREE.MathUtils.clamp((0.92 + 0.1 * Math.max(0, nrm.y) - 0.07 * streak) * (0.5 + 0.5 * ao) * foot, 0.25, 1.15));
    const [day, night] = light(x, y, z, nrm, ao);
    verts[v] = mesh.vert(ox + x, y0 + y, oz + z, color, day, night, 0, LIT);
  }
  for (let t = 0; t < simple.length; t += 3) mesh.tri(verts[simple[t]], verts[simple[t + 1]], verts[simple[t + 2]]);

  /**
   * A hard-edged part (the Beetle's, the hubcap, the lamps) placed in the local frame by `m`:
   * painted per vertex (`p`, `n` in the part's own frame), darkened where the sculpture crowds it,
   * lit like the sculpture unless it carries its own `glow`.
   */
  const part = (geo: THREE.BufferGeometry, m: THREE.Matrix4, paint: (p: THREE.Vector3, n: THREE.Vector3) => THREE.Color, glow?: (p: THREE.Vector3, n: THREE.Vector3) => [number, number]) => {
    geo.computeVertexNormals();
    const pos = geo.attributes.position as THREE.BufferAttribute;
    const nrm = geo.attributes.normal as THREE.BufferAttribute;
    const normals = new THREE.Matrix3().getNormalMatrix(m);
    const base = mesh.pos.length / 3;
    const p = new THREE.Vector3(), q = new THREE.Vector3(), n0 = new THREE.Vector3(), n = new THREE.Vector3();
    for (let i = 0; i < pos.count; i++) {
      p.fromBufferAttribute(pos, i);
      q.copy(p).applyMatrix4(m);
      n0.fromBufferAttribute(nrm, i);
      n.copy(n0).applyMatrix3(normals).normalize();
      color.copy(paint(p, n0));
      let lit = glow?.(p, n0);
      if (!lit) {
        const ao = occlusion(q.x, q.y, q.z, n);
        color.multiplyScalar(0.55 + 0.45 * ao);
        lit = light(q.x, q.y, q.z, n, ao);
      }
      mesh.vert(ox + q.x, y0 + q.y, oz + q.z, color, lit[0], lit[1], 0, LIT);
    }
    const ix = geo.index!.array;
    for (let i = 0; i < ix.length; i += 3) mesh.tri(base + ix[i], base + ix[i + 1], base + ix[i + 2]);
  };

  for (const { geo, paint } of beetle()) part(geo, carFrame, paint);
  // The hubcap eye: a domed chrome disc in the left socket, its rim darker and a bright highlight
  // baked where the sky glints off it; lit brighter than the concrete by day, well lit at night.
  const glint = new THREE.Vector3(-0.35, 0.55, 0.75).normalize();
  const cap = [[0, 0.11], [0.08, 0.105], [0.15, 0.088], [0.2, 0.06], [0.235, 0.025], [0.255, 0], [0.25, -0.05], [0, -0.05]].map(([r, h]) => new THREE.Vector2(r, h));
  part(
    new THREE.LatheGeometry(cap, 24).rotateX(Math.PI / 2),
    new THREE.Matrix4().compose(new THREE.Vector3(0.42, 4.58 - sink, 0.3), new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0.28, 0.06, 1).normalize()), new THREE.Vector3(1, 1, 1)),
    (p, n) => CHROME.clone().multiplyScalar(Math.hypot(p.x, p.y) > 0.22 ? 0.62 : 0.85 + 0.15 * Math.max(0, n.z)).lerp(LENS, smoothstep(0.82, 0.97, n.dot(glint))),
    () => [0.55 * LIT_SCALE, 1.6 * LIT_SCALE],
  );
  // The floodlights: low dark housings set in the ground in front, angled up at the face, their
  // lenses (the -z face) glowing at night.
  for (const [lx, , lz] of FLOODS) {
    part(
      new THREE.BoxGeometry(0.32, 0.2, 0.26),
      new THREE.Matrix4().compose(new THREE.Vector3(lx, groundAt(lx, lz) + 0.1, lz), new THREE.Quaternion().setFromEuler(new THREE.Euler(0.5, Math.atan2(lx, lz), 0, 'YXZ')), new THREE.Vector3(1, 1, 1)),
      (_p, n) => (n.z < -0.7 ? LENS : LAMP),
      (_p, n) => (n.z < -0.7 ? [0.1 * LIT_SCALE, 3 * LIT_SCALE] : [0, 0]),
    );
  }
  apron(mesh, ox, y0, oz, groundAt, site);
}

/**
 * The bare dusty earth around the sculpture (the lawn stops short of it, as under the real
 * bridge): a ragged patch laid 8 cm over the terrain, short of the street walks, catching the
 * floodlights' pool at night.
 */
function apron(mesh: MeshData, ox: number, y0: number, oz: number, groundAt: (x: number, z: number) => number, site: TrollSite) {
  const step = 0.5;
  const nx = Math.round((APRON_RX * 2) / step), nz = Math.round((APRON_RZ * 2 + 2) / step);
  const idx = new Int32Array((nx + 1) * (nz + 1)).fill(-1);
  const inside = (x: number, z: number) => {
    const a = Math.atan2(z, x);
    const wobble = 1 + 0.08 * Math.sin(a * 5 + 1.3) + 0.05 * Math.sin(a * 11);
    const ez = z > 0 ? APRON_RZ : APRON_RZ + 1.5;
    return (x / APRON_RX) ** 2 + (z / ez) ** 2 < wobble * wobble && walkGap(site.streets, ox + x, oz + z) > 0.4;
  };
  const color = new THREE.Color();
  for (let j = 0; j <= nz; j++) {
    for (let i = 0; i <= nx; i++) {
      const x = -APRON_RX + i * step, z = -APRON_RZ - 2 + j * step;
      if (!inside(x, z)) continue;
      const g = groundAt(x, z);
      const tone = 0.9 + 0.1 * Math.sin(x * 2.3 + z * 1.7) * Math.sin(z * 3.1 - x);
      color.copy(DIRT).multiplyScalar(tone);
      let night = 0;
      for (const l of FLOODS) {
        const d = Math.hypot(l[0] - x, l[2] - z);
        night += (0.5 * FLOOD_GAIN) / (1 + (d / 2.5) ** 2);
      }
      idx[j * (nx + 1) + i] = mesh.vert(ox + x, y0 + g + 0.08, oz + z, color, 0.12 * LIT_SCALE, night * LIT_SCALE, 0, LIT);
    }
  }
  mesh.visualOnly(() => {
    for (let j = 0; j < nz; j++) {
      for (let i = 0; i < nx; i++) {
        const a = idx[j * (nx + 1) + i], b = idx[j * (nx + 1) + i + 1];
        const c = idx[(j + 1) * (nx + 1) + i + 1], d = idx[(j + 1) * (nx + 1) + i];
        if (a < 0 || b < 0 || c < 0 || d < 0) continue;
        mesh.quad(a, d, c, b);
      }
    }
  });
}
