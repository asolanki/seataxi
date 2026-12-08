import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * Park furniture and play equipment, as small low-poly kits. The build (scripts/lib/parks.ts) places
 * them as `[kind, x, y, z, yaw, size]` tuples; the map build (scripts/lib/scenery.ts) turns each into
 * an instance of its kit's template (`parkPropKey`) in its 300 m prop cell, which the scenery draws
 * instanced. A prop's front is +z and its origin sits on the ground. Keep the ids in step with
 * `Prop` in scripts/lib/parktypes.ts.
 */
export const enum ParkProp {
  Bench = 0, Table = 1, Grill = 2, Bubbler = 3, Globe = 4,
  Swings = 5, Tower = 6, Rider = 7, Hoop = 8, Goal = 9, Net = 10, Backstop = 11, Chess = 12, Boulder = 13,
}

export interface PropPart { geo: THREE.BufferGeometry; color: THREE.Color; glow: boolean }

const c = (hex: string) => new THREE.Color(hex);
const WOOD = c('#a0703f');
const WOOD_DARK = c('#7a5230');
const IRON = c('#25282c');
const STEEL = c('#9097a0');
const CONCRETE = c('#b8b4aa');
const CONCRETE_DARK = c('#8d8a82');
const WHITE = c('#e9e7df');
/** Play equipment colour schemes: posts and roof, slide and seats, accents. */
const SCHEMES = [
  ['#2f6fb5', '#e8b82a', '#3f9a52'],
  ['#c8402f', '#2f9aa0', '#e8b82a'],
  ['#3f9a52', '#e07b2c', '#2f6fb5'],
  ['#6a4fa0', '#e8b82a', '#2f9aa0'],
].map((s) => s.map(c));

/** An axis-aligned box of the given size centred at (x, y, z), tilted by the Euler angles in radians. */
export function box(sx: number, sy: number, sz: number, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(sx, sy, sz);
  if (rx || ry || rz) g.applyMatrix4(new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(rx, ry, rz, 'YXZ')));
  return g.translate(x, y, z);
}

/** A vertical cylinder from y to y + h. */
export function post(r0: number, r1: number, h: number, x: number, y: number, z: number, seg = 6): THREE.BufferGeometry {
  return new THREE.CylinderGeometry(r1, r0, h, seg).translate(x, y + h / 2, z);
}

/** A thin cylinder between two points. */
export function rod(a: [number, number, number], b: [number, number, number], r: number, seg = 5): THREE.BufferGeometry {
  const A = new THREE.Vector3(...a), B = new THREE.Vector3(...b);
  const dir = B.clone().sub(A);
  const g = new THREE.CylinderGeometry(r, r, dir.length(), seg);
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize()));
  const mid = A.add(B).multiplyScalar(0.5);
  return g.translate(mid.x, mid.y, mid.z);
}

export function ball(rx: number, ry: number, rz: number, x: number, y: number, z: number, seg = 8): THREE.BufferGeometry {
  return new THREE.SphereGeometry(1, seg, Math.max(4, seg - 2)).scale(rx, ry, rz).translate(x, y, z);
}

/** Collects parts and merges every colour into one geometry. */
export class Kit {
  private readonly groups = new Map<THREE.Color, { geos: THREE.BufferGeometry[]; glow: boolean }>();

  add(geo: THREE.BufferGeometry, color: THREE.Color, glow = false): this {
    const group = this.groups.get(color);
    if (group) group.geos.push(geo);
    else this.groups.set(color, { geos: [geo], glow });
    return this;
  }

  build(): PropPart[] {
    return [...this.groups].map(([color, { geos, glow }]) => ({ geo: mergeGeometries(geos) ?? geos[0], color, glow }));
  }
}

function bench(): PropPart[] {
  const k = new Kit();
  k.add(box(1.8, 0.05, 0.44, 0, 0.46, 0.03), WOOD);
  k.add(box(1.8, 0.11, 0.03, 0, 0.74, -0.2, -0.16), WOOD).add(box(1.8, 0.11, 0.03, 0, 0.9, -0.23, -0.16), WOOD);
  for (const s of [-1, 1]) {
    for (const z of [-0.17, 0.2]) k.add(box(0.05, 0.46, 0.05, s * 0.82, 0.23, z), IRON);
    k.add(box(0.045, 0.04, 0.46, s * 0.82, 0.68, 0.02), IRON);
    k.add(box(0.045, 0.52, 0.045, s * 0.82, 0.65, -0.22, -0.16), IRON);
  }
  return k.build();
}

function table(): PropPart[] {
  const k = new Kit();
  for (const z of [-0.24, 0, 0.24]) k.add(box(1.8, 0.04, 0.22, 0, 0.75, z), WOOD);
  for (const z of [-0.62, 0.62]) k.add(box(1.8, 0.04, 0.22, 0, 0.46, z), WOOD);
  for (const s of [-1, 1]) {
    for (const z of [-0.3, 0.3]) k.add(box(0.07, 0.8, 0.07, s * 0.72, 0.4, z), WOOD_DARK);
    k.add(box(0.06, 0.06, 1.4, s * 0.72, 0.3, 0), WOOD_DARK);
  }
  return k.build();
}

function grill(): PropPart[] {
  const k = new Kit();
  k.add(post(0.045, 0.045, 0.8, 0, 0, 0), IRON);
  k.add(box(0.6, 0.12, 0.45, 0, 0.86, 0, 0.12), IRON);
  k.add(box(0.54, 0.02, 0.4, 0, 0.94, 0.01, 0.12), STEEL);
  k.add(rod([-0.3, 0.9, 0.1], [-0.3, 1.1, 0.1], 0.02), IRON).add(rod([0.3, 0.9, 0.1], [0.3, 1.1, 0.1], 0.02), IRON);
  return k.build();
}

function bubbler(): PropPart[] {
  const k = new Kit();
  k.add(box(0.26, 0.9, 0.26, 0, 0.45, 0), CONCRETE_DARK);
  k.add(box(0.34, 0.07, 0.34, 0, 0.93, 0), CONCRETE);
  k.add(post(0.025, 0.025, 0.14, 0.05, 0.96, 0.08), STEEL);
  return k.build();
}

/** A park lantern: a black post and a glowing globe (the globe carries the night glow). */
function globe(): PropPart[] {
  const k = new Kit();
  k.add(post(0.14, 0.11, 0.5, 0, 0, 0, 8), IRON);
  k.add(post(0.06, 0.05, 3.3, 0, 0.5, 0, 6), IRON);
  k.add(post(0.13, 0.1, 0.12, 0, 3.75, 0, 8), IRON);
  k.add(post(0.1, 0, 0.18, 0, 4.45, 0, 8), IRON);
  k.add(ball(0.26, 0.26, 0.26, 0, 4.1, 0, 8), WHITE, true);
  return k.build();
}

function swings(scheme: number): PropPart[] {
  const [frame] = SCHEMES[scheme % 4];
  const k = new Kit();
  // Beam 3.0 m long at 2.3 m, on two A-frames.
  k.add(rod([-1.5, 2.3, 0], [1.5, 2.3, 0], 0.05), frame);
  for (const s of [-1, 1]) {
    k.add(rod([s * 1.5, 2.3, 0], [s * 1.5, 0, 0.8], 0.045), frame);
    k.add(rod([s * 1.5, 2.3, 0], [s * 1.5, 0, -0.8], 0.045), frame);
  }
  for (const x of [-0.6, 0.6]) {
    k.add(box(0.42, 0.04, 0.17, x, 0.55, 0), IRON);
    for (const dx of [-0.2, 0.2]) k.add(rod([x + dx, 2.3, 0], [x + dx, 0.57, 0], 0.008, 4), STEEL);
  }
  return k.build();
}

/** A play structure: a 1.2 m deck on four posts under a hip roof, a slide off the front and a ladder behind. */
function tower(scheme: number): PropPart[] {
  const [roof, slide, accent] = SCHEMES[scheme % 4];
  const k = new Kit();
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) k.add(box(0.1, 2.5, 0.1, sx * 0.8, 1.25, sz * 0.8), STEEL);
  k.add(box(1.8, 0.07, 1.8, 0, 1.2, 0), IRON);
  // Guard rails on three sides, open where the slide starts.
  k.add(box(1.7, 0.4, 0.04, 0, 1.5, -0.84), accent).add(box(0.04, 0.4, 1.7, -0.84, 1.5, 0), accent).add(box(0.04, 0.4, 1.7, 0.84, 1.5, 0), accent);
  k.add(new THREE.CylinderGeometry(0, 1.55, 0.75, 4).rotateY(Math.PI / 4).translate(0, 2.86, 0), roof);
  k.add(box(0.5, 0.05, 2.9, 0, 0.62, 2.0, 0.4), slide);
  for (const s of [-1, 1]) k.add(box(0.05, 0.2, 2.9, s * 0.27, 0.72, 2.0, 0.4), slide);
  k.add(box(0.75, 0.06, 1.5, 0, 0.62, -1.45, -0.55), accent);
  return k.build();
}

function rider(scheme: number): PropPart[] {
  const [body, , accent] = SCHEMES[scheme % 4];
  const k = new Kit();
  k.add(post(0.07, 0.07, 0.4, 0, 0, 0, 6), STEEL);
  k.add(box(0.5, 0.04, 0.3, 0, 0.02, 0), STEEL);
  k.add(ball(0.2, 0.2, 0.42, 0, 0.65, 0, 8), body);
  k.add(ball(0.15, 0.15, 0.17, 0, 0.83, 0.42, 8), body);
  k.add(box(0.5, 0.04, 0.04, 0, 0.98, 0.3), accent);
  k.add(box(0.05, 0.04, 0.2, 0.2, 0.5, 0.05), accent).add(box(0.05, 0.04, 0.2, -0.2, 0.5, 0.05), accent);
  return k.build();
}

function hoop(): PropPart[] {
  const k = new Kit();
  k.add(post(0.09, 0.07, 3.1, 0, 0, 0, 6), IRON);
  k.add(box(0.07, 0.07, 1.0, 0, 3.0, 0.5), IRON);
  k.add(box(1.8, 1.05, 0.05, 0, 3.4, 1.0), WHITE);
  k.add(new THREE.TorusGeometry(0.23, 0.016, 4, 12).rotateX(Math.PI / 2).translate(0, 3.05, 1.27), c('#d96a2b'));
  return k.build();
}

/** A goal 7.32 m wide and 2.44 m tall; the scenery scales it to the field's goal width. */
function goal(): PropPart[] {
  const k = new Kit();
  for (const s of [-1, 1]) {
    k.add(post(0.06, 0.06, 2.44, s * 3.66, 0, 0, 6), WHITE);
    k.add(rod([s * 3.66, 2.44, 0], [s * 3.66, 0, -1.9], 0.025), STEEL);
  }
  k.add(rod([-3.66, 2.44, 0], [3.66, 2.44, 0], 0.06, 6), WHITE);
  k.add(rod([-3.66, 0.03, -1.9], [3.66, 0.03, -1.9], 0.025), STEEL);
  k.add(rod([-3.66, 2.44, 0], [-3.66, 0, 0], 0.01, 3), STEEL);
  return k.build();
}

/** A tennis or volleyball net, 10.97 m between its posts; the scenery scales the length. */
function net(): PropPart[] {
  const k = new Kit();
  for (const s of [-1, 1]) k.add(post(0.06, 0.05, 1.07, s * 5.6, 0, 0, 6), IRON);
  k.add(box(11.2, 0.84, 0.012, 0, 0.55, 0), c('#cfcdc5'));
  k.add(box(11.2, 0.07, 0.03, 0, 0.99, 0), WHITE);
  return k.build();
}

/** An open chain-link backstop: three posts and rails 4.6 m high, with two angled wings. */
function backstop(): PropPart[] {
  const k = new Kit();
  const rail = c('#4b5258');
  for (const x of [-3.2, 0, 3.2]) k.add(post(0.06, 0.06, 4.6, x, 0, 0, 5), rail);
  k.add(box(6.4, 0.05, 0.05, 0, 4.6, 0), rail).add(box(6.4, 0.05, 0.05, 0, 2.3, 0), rail).add(box(6.4, 0.05, 0.05, 0, 0.12, 0), rail);
  for (const s of [-1, 1]) {
    k.add(rod([s * 3.2, 4.5, 0], [s * 5.6, 3.6, 2.4], 0.035), rail);
    k.add(rod([s * 5.6, 3.6, 2.4], [s * 5.6, 0, 2.4], 0.05), rail);
  }
  return k.build();
}

/** A concrete chess table with a checked top and two stools. */
function chess(): PropPart[] {
  const k = new Kit();
  k.add(post(0.2, 0.2, 0.68, 0, 0, 0, 8), CONCRETE_DARK);
  k.add(box(0.95, 0.07, 0.95, 0, 0.71, 0), CONCRETE);
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) if ((i + j) % 2 === 0) k.add(box(0.2, 0.012, 0.2, -0.3 + i * 0.2, 0.752, -0.3 + j * 0.2), c('#34383c'));
  for (const z of [-0.78, 0.78]) k.add(post(0.2, 0.18, 0.45, 0, 0, z, 8), CONCRETE_DARK);
  return k.build();
}

/** A boulder: a rough lump about a metre across, the scenery scales it. */
function boulder(): PropPart[] {
  const g = new THREE.IcosahedronGeometry(0.5, 1);
  const p = g.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < p.count; i++) {
    const n = Math.sin(i * 12.9898) * 43758.5453;
    const k = 0.84 + (n - Math.floor(n)) * 0.3;
    p.setXYZ(i, p.getX(i) * k * 1.15, Math.max(p.getY(i), -0.3) * k * 0.8 + 0.28, p.getZ(i) * k);
  }
  g.computeVertexNormals();
  return [{ geo: g, color: c('#8f8b80'), glow: false }];
}

/**
 * The kit a placed prop draws as: `kind * 8` plus, for play equipment, its colour scheme (picked
 * by `size`). Null for a kind this client has no kit for.
 */
export function parkPropKey(kind: number, size: number): number | null {
  if (!Number.isInteger(kind) || kind < ParkProp.Bench || kind > ParkProp.Boulder) return null;
  const scheme = Math.abs(Math.round(size)) % 4;
  return kind * 8 + (kind === ParkProp.Tower || kind === ParkProp.Rider || kind === ParkProp.Swings ? scheme : 0);
}

/** The merged parts (one per colour) of a kit (`parkPropKey`); build each key once. */
export function parkPropParts(key: number): PropPart[] {
  const scheme = key & 7;
  switch (key >> 3) {
    case ParkProp.Bench: return bench();
    case ParkProp.Table: return table();
    case ParkProp.Grill: return grill();
    case ParkProp.Bubbler: return bubbler();
    case ParkProp.Globe: return globe();
    case ParkProp.Swings: return swings(scheme);
    case ParkProp.Tower: return tower(scheme);
    case ParkProp.Rider: return rider(scheme);
    case ParkProp.Hoop: return hoop();
    case ParkProp.Goal: return goal();
    case ParkProp.Net: return net();
    case ParkProp.Backstop: return backstop();
    case ParkProp.Chess: return chess();
    default: return boulder();
  }
}

/** How a placed prop's `size` stretches its kit: lengths for benches, tables, goals and nets, bays for swings. */
export function parkPropScale(kind: number, size: number): THREE.Vector3 {
  switch (kind) {
    case ParkProp.Bench:
    case ParkProp.Table: return new THREE.Vector3(size / 1.8, 1, 1);
    case ParkProp.Goal: return new THREE.Vector3(size / 7.32, THREE.MathUtils.clamp(size / 7.32, 0.8, 1), 1);
    case ParkProp.Net: return new THREE.Vector3(size / 10.97, 1, 1);
    case ParkProp.Swings: return new THREE.Vector3(size >= 3 ? 1.5 : 1, 1, 1);
    case ParkProp.Boulder: return new THREE.Vector3(size, size, size);
    default: return new THREE.Vector3(1, 1, 1);
  }
}
