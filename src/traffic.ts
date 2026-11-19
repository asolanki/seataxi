import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { StreetNetwork } from './streets';

/**
 * Counts kept alive around the taxi, per archetype. `night` (0..1) turns headlights on; it is the
 * same value the shift slot and setTimeOfDay use. Counts are clamped to internal pool sizes.
 */
export interface TrafficMix {
  sedan: number;
  delivery: number;
  wayfare: number;
  subaru: number;
  shuttle: number;
  bus: number;
  gig: number;
  night: number;
}

/** What the taxi is doing, as Traffic needs it (same shape StreetLife takes). */
export interface TrafficCarState {
  position: THREE.Vector3;
  velocity: THREE.Vector3;
  heading: THREE.Vector3;
}

interface TerrainGrid {
  cols: number;
  rows: number;
  cell: number;
  x0: number;
  z0: number;
}

const enum Arch {
  Sedan = 0,
  Delivery = 1,
  Wayfare = 2,
  Subaru = 3,
  Shuttle = 4,
  Bus = 5,
  Gig = 6,
}

const ARCH_COUNT = 7;
/** Pools are sized for the busiest shift; setMix clamps to these. */
const CAPACITY = [64, 18, 14, 16, 6, 6, 16];
const LABELS = ['sedan', 'delivery van', 'rival robotaxi', 'Subaru', 'tech shuttle', 'Metro bus', 'gig driver'];

const KEEP_RADIUS = 300;
const DESPAWN_RADIUS = 330;
const SPAWN_MIN_RADIUS = 120;
const INITIAL_MIN_RADIUS = 18;
const SPAWN_TRIES = 24;
const SPAWN_PER_FRAME = 4;
const INITIAL_PER_FRAME = 40;
const SPAWN_AHEAD_SHARE = 0.65;
const TELEPORT_DISTANCE = 90;
const SPAWN_GAP = 11;
/**
 * Cars never stop (double park, stuck pod, bus stop) on a bridge or within this many metres of
 * either end of a road, so junctions, ramps and tunnel or passage mouths stay clear.
 */
const STOP_END_CLEARANCE = 30;

const SEG_CELL = 40;
const NODE_CELL = 12;
const NODE_MERGE = 6;
const INTERIOR_LINK = 7.5;

/** Kinematic bodies exist only for the nearest cars, so the taxi can hit them for real. */
const PHYS_CARS = 12;
const PHYS_RADIUS = 60;
const PHYS_RADIUS_SQ = PHYS_RADIUS * PHYS_RADIUS;

const NEAR_MISS_GAP = 1.0;
const NEAR_MISS_SPEED = 8;
const NEAR_MISS_COOLDOWN = 4;
const TAXI_HALF_W = 0.95;
const TAXI_HALF_L = 2.15;

const SIGNAL_RADIUS = 15;
const SIGNAL_SEARCH = 0.55;
const LIGHT_CYCLE = 24;
const GREEN_TIME = 10;
const YELLOW_TIME = 2;

const STOP_MARGIN = 2.6;
const SIGNAL_LOOKAHEAD = 30;
const BRAKE_COMFORT = 3.4;

const FOLLOW_GAP = 1.4;
const BLOCK_HONK_TIME = 2;
const HONK_INTERVAL = 2.6;
const SWAY_SPEED = 5;
const SWAY_CLEARANCE = 0.45;

/** Speed limit by road rank (m/s): service up to motorway. */
const RANK_SPEED = [0, 4, 9, 11, 13, 16, 21, 26];

interface ArchSpec {
  label: string;
  halfW: number;
  halfL: number;
  height: number;
  minRank: number;
  maxRank: number;
  accel: number;
  brake: number;
  pace: [number, number];
  colors: number[];
}

/** Lookalikes, never real liveries. Silhouettes and half extents are shared with the colliders. */
const SPECS: ArchSpec[] = [
  {
    label: LABELS[Arch.Sedan], halfW: 0.92, halfL: 2.3, height: 1.5, minRank: 2, maxRank: 7,
    accel: 3.4, brake: 5.5, pace: [0.9, 1.12],
    colors: [0x8b8f92, 0xb7bcc0, 0x24272b, 0xe4e2dc, 0x35493d, 0x5c3037],
  },
  {
    label: LABELS[Arch.Delivery], halfW: 1.03, halfL: 2.9, height: 2.55, minRank: 2, maxRank: 5,
    accel: 2.9, brake: 5.0, pace: [0.72, 0.92],
    colors: [0x2f3d4d, 0x36424f],
  },
  {
    label: LABELS[Arch.Wayfare], halfW: 0.98, halfL: 2.25, height: 1.85, minRank: 2, maxRank: 5,
    accel: 3.0, brake: 7.0, pace: [1, 1],
    colors: [0xf1f3f4],
  },
  {
    label: LABELS[Arch.Subaru], halfW: 0.93, halfL: 2.35, height: 1.62, minRank: 2, maxRank: 5,
    accel: 3.0, brake: 5.2, pace: [0.82, 1.0],
    colors: [0x51695a, 0x77807b],
  },
  {
    label: LABELS[Arch.Shuttle], halfW: 1.25, halfL: 5.25, height: 3.3, minRank: 4, maxRank: 6,
    accel: 1.7, brake: 3.6, pace: [0.78, 0.92],
    colors: [0xeef1f2],
  },
  {
    label: LABELS[Arch.Bus], halfW: 1.28, halfL: 6.05, height: 3.25, minRank: 3, maxRank: 6,
    accel: 1.3, brake: 3.2, pace: [0.7, 0.85],
    colors: [0xeef0f0],
  },
  {
    label: LABELS[Arch.Gig], halfW: 0.89, halfL: 2.2, height: 1.45, minRank: 2, maxRank: 7,
    accel: 3.8, brake: 6.0, pace: [0.95, 1.18],
    colors: [0x6f7276, 0x2a2c30, 0xe7e5e0, 0x8f9295],
  },
];

/** Wiring data per archetype, indexed by Arch. */
const HEIGHT = SPECS.map((s) => s.height);

interface Link {
  road: number;
  /** First vertex of the segment to enter, and which way to travel from it. */
  i0: number;
  dir: number;
  dx: number;
  dz: number;
  rank: number;
  /** Distance from this junction to the entry vertex. */
  dist: number;
}

/** One traffic car. Allocated once per pool slot and reused; no allocation while driving. */
class Vehicle {
  id = 0;
  arch: Arch = Arch.Sedan;
  // Current path segment: from vertex i0 toward i0 + dir on `road`.
  road = 0;
  i0 = 0;
  dir = 1;
  ax = 0;
  az = 0;
  dx = 0;
  dz = 1;
  len = 0;
  s = 0;
  /** Lateral offset right of travel (m). */
  lat = 0;
  lane = 0;
  side = 1;
  sway = 0;
  swayTarget = 0;
  parkShift = 0;
  speed = 0;
  /** Chosen through a junction, then taken at switchAt. */
  nRoad = 0;
  nI0 = 0;
  nDir = 1;
  nNode = -1;
  switchAt = 0;
  curveLimit = 99;
  /** Subaru at a four-way: seconds still owed at the line. */
  junctionWait = 0;
  /** Generic stopped timer (double park, stuck pod, bus stop). */
  wait = 0;
  hazards = false;
  braking = false;
  blocked = 0;
  nextHonk = 0;
  timer = 0;
  phantom = 0;
  phantomHold = 0;
  pace = 1;
  // Visual state.
  x = 0;
  z = 0;
  y = 0;
  px = 0;
  pz = 0;
  py = 0;
  yaw = 0;
  corrX = 0;
  corrZ = 0;
  pitch = 0;
  roll = 0;
  paintR = 1;
  paintG = 1;
  paintB = 1;
  phase = 0;
  brakeGlow = 0;
  lastMiss = -1e9;
  physSlot = -1;
  readonly miss = { id: 0, label: '' };
}

/**
 * Per-vertex aRig = (paint slot, light slot, dome centre z, spins). Per-instance iGlow =
 * (brake, headlight, hazard, phase). Vertex colors carry the fixed lens/glass/stripe colors; the
 * body parts (slot 0) multiply in instanceColor, so one draw covers every paint job and every
 * brake-light state.
 */
const RIG_GLSL = /* glsl */ `
uniform float uTime;
attribute vec4 aPart;
attribute vec4 iGlow;
varying vec4 vPart;
varying vec3 vGlow;
float trafficSpin() { return uTime * 2.2 + iGlow.w * 6.2831853; }
`;

const BEGIN_NORMAL_GLSL = /* glsl */ `
#include <beginnormal_vertex>
if (aPart.w > 0.5) {
  float a = trafficSpin();
  float c = cos(a);
  float s = sin(a);
  vec2 n = objectNormal.xz;
  objectNormal.x = n.x * c + n.y * s;
  objectNormal.z = -n.x * s + n.y * c;
}
`;

const BEGIN_VERTEX_GLSL = /* glsl */ `
#include <begin_vertex>
if (aPart.w > 0.5) {
  float a = trafficSpin();
  float c = cos(a);
  float s = sin(a);
  vec2 p = transformed.xz - vec2(0.0, aPart.z);
  transformed.x = p.x * c + p.y * s;
  transformed.z = -p.x * s + p.y * c + aPart.z;
}
`;

const COLOR_GLSL = /* glsl */ `
vColor = vec4(1.0);
vColor.rgb *= color;
if (aPart.x < 0.5) vColor.rgb *= instanceColor.rgb;
vPart = aPart;
vGlow = iGlow.xyz;
`;

const EMISSION_GLSL = /* glsl */ `
vec3 trafficEmis = vec3(0.0);
if (vPart.y > 1.5) {
  if (vPart.y < 2.5) trafficEmis = vec3(1.0, 0.03, 0.012) * vGlow.x * 2.6;
  else if (vPart.y < 3.5) trafficEmis = vec3(1.0, 0.87, 0.68) * vGlow.y * 2.2;
  else if (vPart.y < 4.5) trafficEmis = vec3(1.0, 0.47, 0.03) * vGlow.z * 3.0;
  else trafficEmis = vColor.rgb * 1.35;
}
gl_FragColor.rgb += trafficEmis;
`;

/** Light slots baked into the geometry. */
const enum Light {
  None = 0,
  Fixed = 1,
  Brake = 2,
  Head = 3,
  Hazard = 4,
  Sign = 5,
}

const GLASS = 0x1a222a;
const TYRE = 0x14171a;
const TRIM = 0x2a2e32;
const BRAKE_LENS = 0x4a0a08;
const HEAD_LENS = 0xdfe7de;
const HAZARD_LENS = 0x8a4a00;
const RIVAL_BLUE = 0x37c7f2;
const SMILE_BLUE = 0x74c6e8;
const SHUTTLE_TEAL = 0x2fb7a3;
const METRO_BLUE = 0x1a5aa8;
const METRO_TEAL = 0x18a3a3;
const GIG_AMBER = 0xffb23a;

/** Merges transformed boxes/cylinders into one geometry with color and aPart attributes. */
class RigBuilder {
  private readonly parts: THREE.BufferGeometry[] = [];
  private readonly m = new THREE.Matrix4();
  private readonly e = new THREE.Euler();
  private readonly c = new THREE.Color();

  box(
    w: number, h: number, d: number, x: number, y: number, z: number,
    hex: number, light: Light, rotX = 0, rotZ = 0, spinZ = -1,
  ) {
    const geo = new THREE.BoxGeometry(w, h, d);
    this.m.makeRotationFromEuler(this.e.set(rotX, 0, rotZ, 'XYZ'));
    this.m.setPosition(x, y, z);
    geo.applyMatrix4(this.m);
    this.add(geo, hex, light, spinZ);
  }

  cyl(
    rTop: number, rBottom: number, h: number, seg: number, x: number, y: number, z: number,
    hex: number, light: Light, spinZ = -1,
  ) {
    const geo = new THREE.CylinderGeometry(rTop, rBottom, h, seg);
    this.m.makeTranslation(x, y, z);
    geo.applyMatrix4(this.m);
    this.add(geo, hex, light, spinZ);
  }

  private add(geo: THREE.BufferGeometry, hex: number, light: Light, spinZ: number) {
    this.c.setHex(hex);
    const paint = light === Light.None;
    const count = geo.attributes.position.count;
    const col = new Float32Array(count * 3);
    const part = new Float32Array(count * 4);
    const r = paint ? 1 : this.c.r;
    const g = paint ? 1 : this.c.g;
    const b = paint ? 1 : this.c.b;
    for (let i = 0; i < count; i++) {
      col[i * 3] = r;
      col[i * 3 + 1] = g;
      col[i * 3 + 2] = b;
      part[i * 4] = paint ? 0 : 1;
      part[i * 4 + 1] = light;
      part[i * 4 + 2] = spinZ < 0 ? 0 : spinZ;
      part[i * 4 + 3] = spinZ < 0 ? 0 : 1;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setAttribute('aPart', new THREE.BufferAttribute(part, 4));
    this.parts.push(geo);
  }

  build(): THREE.BufferGeometry {
    const merged = mergeGeometries(this.parts, false);
    for (const p of this.parts) p.dispose();
    if (!merged) throw new Error('traffic geometry merge failed');
    return merged;
  }
}

function wheels(b: RigBuilder, x: number, y: number, zs: number[], w: number, d: number) {
  for (const z of zs) {
    b.box(w, d, d + 0.06, x, y, z, TYRE, Light.Fixed);
    b.box(w, d, d + 0.06, -x, y, z, TYRE, Light.Fixed);
  }
}

function sedanGeometry(): THREE.BufferGeometry {
  const b = new RigBuilder();
  wheels(b, 0.84, 0.31, [1.42, -1.42], 0.22, 0.62);
  b.box(1.78, 0.62, 4.5, 0, 0.62, 0.1, 0xffffff, Light.None);
  b.box(1.72, 0.16, 1.15, 0, 0.95, 1.55, 0xffffff, Light.None);
  b.box(1.72, 0.18, 0.9, 0, 0.94, -1.72, 0xffffff, Light.None);
  b.box(1.6, 0.5, 2.05, 0, 1.12, -0.25, 0xffffff, Light.None);
  b.box(1.63, 0.32, 2.0, 0, 1.2, -0.25, GLASS, Light.Fixed);
  b.box(1.54, 0.1, 1.9, 0, 1.43, -0.25, 0xffffff, Light.None);
  b.box(1.42, 0.1, 0.75, 0, 1.27, 0.84, GLASS, Light.Fixed, -0.6);
  b.box(1.38, 0.1, 0.6, 0, 1.29, -1.35, GLASS, Light.Fixed, 0.5);
  b.box(1.8, 0.16, 0.22, 0, 0.44, 2.28, TRIM, Light.Fixed);
  b.box(1.8, 0.16, 0.22, 0, 0.44, -2.28, TRIM, Light.Fixed);
  b.box(0.36, 0.12, 0.06, 0.6, 0.83, 2.29, HEAD_LENS, Light.Head);
  b.box(0.36, 0.12, 0.06, -0.6, 0.83, 2.29, HEAD_LENS, Light.Head);
  b.box(0.4, 0.14, 0.06, 0.62, 0.89, -2.29, BRAKE_LENS, Light.Brake);
  b.box(0.4, 0.14, 0.06, -0.62, 0.89, -2.29, BRAKE_LENS, Light.Brake);
  b.box(0.9, 0.12, 0.05, 0, 0.62, 2.29, GLASS, Light.Fixed);
  return b.build();
}

function deliveryGeometry(): THREE.BufferGeometry {
  const b = new RigBuilder();
  wheels(b, 0.9, 0.37, [1.64, -1.66], 0.26, 0.72);
  b.box(2.02, 1.95, 3.35, 0, 1.4, -0.88, 0xffffff, Light.None);
  b.box(1.98, 1.3, 2.15, 0, 1.03, 1.55, 0xffffff, Light.None);
  b.box(1.9, 0.46, 0.7, 0, 0.72, 2.58, 0xffffff, Light.None);
  b.box(1.86, 0.7, 0.1, 0, 1.6, 2.6, GLASS, Light.Fixed, 0.08);
  b.box(0.06, 0.48, 0.95, 1.0, 1.55, 1.6, GLASS, Light.Fixed);
  b.box(0.06, 0.48, 0.95, -1.0, 1.55, 1.6, GLASS, Light.Fixed);
  b.box(1.92, 1.68, 0.1, 0, 1.36, -2.62, 0xffffff, Light.None);
  b.box(1.2, 0.5, 0.06, 0, 1.9, -2.67, GLASS, Light.Fixed);
  // The smile swoosh: an arc of light-blue plates down each flank, ends high, middle low.
  for (let i = 0; i < 7; i++) {
    const t = i / 6;
    const z = 1.15 - t * 3.45;
    const y = 1.34 - Math.sin(Math.PI * t) * 0.2;
    const angle = Math.cos(Math.PI * t) * 0.22;
    for (const side of [1, -1]) {
      b.box(0.03, 0.11, 0.62, side * 1.02, y, z, SMILE_BLUE, Light.Fixed, angle);
    }
  }
  b.box(0.14, 0.62, 0.06, 0.92, 1.5, -2.68, BRAKE_LENS, Light.Brake);
  b.box(0.14, 0.62, 0.06, -0.92, 1.5, -2.68, BRAKE_LENS, Light.Brake);
  b.box(0.34, 0.2, 0.07, 0.72, 0.86, 2.9, HEAD_LENS, Light.Head);
  b.box(0.34, 0.2, 0.07, -0.72, 0.86, 2.9, HEAD_LENS, Light.Head);
  b.box(1.94, 0.2, 0.24, 0, 0.42, 2.85, TRIM, Light.Fixed);
  b.box(0.16, 0.16, 0.06, 0.94, 0.64, 2.89, HAZARD_LENS, Light.Hazard);
  b.box(0.16, 0.16, 0.06, -0.94, 0.64, 2.89, HAZARD_LENS, Light.Hazard);
  b.box(0.16, 0.16, 0.06, 0.94, 0.64, -2.66, HAZARD_LENS, Light.Hazard);
  b.box(0.16, 0.16, 0.06, -0.94, 0.64, -2.66, HAZARD_LENS, Light.Hazard);
  return b.build();
}

function wayfareGeometry(): THREE.BufferGeometry {
  const b = new RigBuilder();
  wheels(b, 0.86, 0.32, [1.48, -1.5], 0.22, 0.64);
  b.box(1.9, 0.58, 4.1, 0, 0.55, 0, 0xffffff, Light.None);
  b.box(1.8, 0.64, 3.6, 0, 1.1, -0.06, 0xffffff, Light.None);
  b.box(1.86, 0.38, 3.3, 0, 1.07, -0.06, GLASS, Light.Fixed);
  b.box(1.7, 0.12, 3.2, 0, 1.45, -0.08, 0xffffff, Light.None);
  b.box(1.78, 0.18, 0.35, 0, 0.72, 2.02, TRIM, Light.Fixed);
  b.box(1.78, 0.18, 0.35, 0, 0.72, -2.02, TRIM, Light.Fixed);
  b.box(1.5, 0.08, 0.06, 0, 0.94, 2.06, HEAD_LENS, Light.Head);
  b.box(1.6, 0.08, 0.06, 0, 0.97, -2.06, BRAKE_LENS, Light.Brake);
  b.box(0.14, 0.14, 0.06, 0.9, 0.6, 2.04, HAZARD_LENS, Light.Hazard);
  b.box(0.14, 0.14, 0.06, -0.9, 0.6, 2.04, HAZARD_LENS, Light.Hazard);
  b.box(0.14, 0.14, 0.06, 0.9, 0.6, -2.04, HAZARD_LENS, Light.Hazard);
  b.box(0.14, 0.14, 0.06, -0.9, 0.6, -2.04, HAZARD_LENS, Light.Hazard);
  // Rival pod's spinning lidar dome and its little blue ring.
  b.cyl(0.6, 0.62, 0.16, 12, 0, 1.53, 0.12, 0x0f1318, Light.Fixed, 0.12);
  b.cyl(0.42, 0.58, 0.44, 12, 0, 1.76, 0.12, 0x14181d, Light.Fixed, 0.12);
  b.cyl(0.43, 0.43, 0.05, 12, 0, 1.56, 0.12, RIVAL_BLUE, Light.Sign, 0.12);
  return b.build();
}

function subaruGeometry(): THREE.BufferGeometry {
  const b = new RigBuilder();
  wheels(b, 0.84, 0.32, [1.44, -1.47], 0.22, 0.62);
  b.box(1.8, 0.6, 4.55, 0, 0.6, 0, 0xffffff, Light.None);
  b.box(1.74, 0.14, 1.25, 0, 0.92, 1.5, 0xffffff, Light.None);
  b.box(1.72, 0.72, 2.65, 0, 1.11, -0.55, 0xffffff, Light.None);
  b.box(1.74, 0.34, 3.05, 0, 1.2, -0.55, GLASS, Light.Fixed);
  b.box(1.62, 0.1, 3.15, 0, 1.5, -0.55, 0xffffff, Light.None);
  b.box(0.07, 0.07, 2.95, 0.66, 1.57, -0.55, TRIM, Light.Fixed);
  b.box(0.07, 0.07, 2.95, -0.66, 1.57, -0.55, TRIM, Light.Fixed);
  b.box(1.3, 0.42, 0.06, 0, 1.24, -1.92, GLASS, Light.Fixed);
  b.box(1.82, 0.18, 0.24, 0, 0.44, 2.28, TRIM, Light.Fixed);
  b.box(1.82, 0.18, 0.24, 0, 0.44, -2.3, TRIM, Light.Fixed);
  b.box(0.32, 0.16, 0.07, 0.62, 0.86, 2.3, HEAD_LENS, Light.Head);
  b.box(0.32, 0.16, 0.07, -0.62, 0.86, 2.3, HEAD_LENS, Light.Head);
  b.box(0.3, 0.28, 0.07, 0.75, 1.02, -2.31, BRAKE_LENS, Light.Brake);
  b.box(0.3, 0.28, 0.07, -0.75, 1.02, -2.31, BRAKE_LENS, Light.Brake);
  return b.build();
}

function shuttleGeometry(): THREE.BufferGeometry {
  const b = new RigBuilder();
  wheels(b, 1.05, 0.4, [3.5, -0.8, -3.6], 0.3, 0.8);
  b.box(2.5, 1.3, 9.4, 0, 1.05, -0.4, 0xffffff, Light.None);
  b.box(2.46, 1.35, 9.0, 0, 2.35, -0.4, 0xffffff, Light.None);
  b.box(2.52, 0.9, 8.1, 0, 2.16, -0.5, GLASS, Light.Fixed);
  b.box(2.53, 0.09, 9.3, 0, 1.55, -0.4, SHUTTLE_TEAL, Light.Fixed);
  b.box(2.38, 0.18, 9.0, 0, 3.06, -0.4, 0xffffff, Light.None);
  b.box(2.2, 0.92, 0.12, 0, 2.25, 4.55, GLASS, Light.Fixed);
  b.box(2.4, 0.95, 0.5, 0, 1.2, 4.6, 0xffffff, Light.None);
  b.box(0.5, 0.18, 0.08, 0.8, 0.86, 4.88, HEAD_LENS, Light.Head);
  b.box(0.5, 0.18, 0.08, -0.8, 0.86, 4.88, HEAD_LENS, Light.Head);
  b.box(0.2, 0.5, 0.08, 1.0, 1.35, -5.14, BRAKE_LENS, Light.Brake);
  b.box(0.2, 0.5, 0.08, -1.0, 1.35, -5.14, BRAKE_LENS, Light.Brake);
  return b.build();
}

function busGeometry(): THREE.BufferGeometry {
  const b = new RigBuilder();
  wheels(b, 1.1, 0.42, [3.9, -1.2, -4.2], 0.32, 0.84);
  b.box(2.55, 2.0, 11.3, 0, 1.4, 0, 0xffffff, Light.None);
  b.box(2.58, 0.95, 9.6, 0, 2.2, -0.1, GLASS, Light.Fixed);
  b.box(2.57, 0.42, 11.2, 0, 1.05, 0, METRO_BLUE, Light.Fixed);
  b.box(2.58, 0.1, 11.2, 0, 0.8, 0, METRO_TEAL, Light.Fixed);
  b.box(2.42, 0.16, 11.0, 0, 2.92, 0, 0xffffff, Light.None);
  b.box(2.3, 1.1, 0.12, 0, 2.25, 5.55, GLASS, Light.Fixed);
  b.box(2.45, 1.0, 0.4, 0, 1.1, 5.62, 0xffffff, Light.None);
  b.box(0.5, 0.22, 0.08, 0.85, 0.82, 5.84, HEAD_LENS, Light.Head);
  b.box(0.5, 0.22, 0.08, -0.85, 0.82, 5.84, HEAD_LENS, Light.Head);
  b.box(0.22, 0.5, 0.08, 1.05, 1.3, -5.66, BRAKE_LENS, Light.Brake);
  b.box(0.22, 0.5, 0.08, -1.05, 1.3, -5.66, BRAKE_LENS, Light.Brake);
  return b.build();
}

function gigGeometry(): THREE.BufferGeometry {
  const b = new RigBuilder();
  wheels(b, 0.82, 0.29, [1.35, -1.36], 0.2, 0.58);
  b.box(1.74, 0.55, 4.2, 0, 0.57, 0, 0xffffff, Light.None);
  b.box(1.68, 0.12, 1.0, 0, 0.9, 1.48, 0xffffff, Light.None);
  b.box(1.68, 0.14, 0.7, 0, 0.9, -1.62, 0xffffff, Light.None);
  b.box(1.56, 0.52, 1.9, 0, 1.03, -0.15, 0xffffff, Light.None);
  b.box(1.58, 0.34, 1.85, 0, 1.1, -0.15, GLASS, Light.Fixed);
  b.box(1.5, 0.1, 1.7, 0, 1.34, -0.15, 0xffffff, Light.None);
  b.box(0.34, 0.14, 0.06, 0, 1.28, 0.74, GIG_AMBER, Light.Sign);
  b.box(1.76, 0.15, 0.2, 0, 0.4, 2.1, TRIM, Light.Fixed);
  b.box(1.76, 0.15, 0.2, 0, 0.4, -2.1, TRIM, Light.Fixed);
  b.box(0.32, 0.12, 0.06, 0.56, 0.78, 2.11, HEAD_LENS, Light.Head);
  b.box(0.32, 0.12, 0.06, -0.56, 0.78, 2.11, HEAD_LENS, Light.Head);
  b.box(0.34, 0.13, 0.06, 0.58, 0.84, -2.11, BRAKE_LENS, Light.Brake);
  b.box(0.34, 0.13, 0.06, -0.58, 0.84, -2.11, BRAKE_LENS, Light.Brake);
  return b.build();
}

function archetypeGeometry(arch: Arch): THREE.BufferGeometry {
  switch (arch) {
    case Arch.Delivery: return deliveryGeometry();
    case Arch.Wayfare: return wayfareGeometry();
    case Arch.Subaru: return subaruGeometry();
    case Arch.Shuttle: return shuttleGeometry();
    case Arch.Bus: return busGeometry();
    case Arch.Gig: return gigGeometry();
    default: return sedanGeometry();
  }
}

/**
 * Traffic: the city's other drivers in a ring around the taxi, drawn as seven instanced archetype
 * meshes (one draw each, shadows aside). Cars follow the real street graph in the right-hand lane,
 * obey a fixed signal cycle at OSM-tagged junctions, queue behind the taxi, and commit the small
 * sins of Seattle traffic. The nearest dozen within 60 m get kinematic Rapier bodies so the taxi
 * can crash into them for real; the rest are purely visual.
 */
export class Traffic {
  /** Cars the taxi just slipped past; refreshed every update, fed to the stunt tracker. */
  readonly nearMisses: { id: number; label: string }[] = [];
  /** Times a blocked car has honked since the last read (parent wires audio, then zero it). */
  honks = 0;

  private readonly roads: StreetNetwork['roads'];
  /** Drivable for cars: no service alleys, ramps, footways or living streets. */
  private readonly eligible: Uint8Array;
  private readonly rankLimit: Float32Array;
  private readonly endNode: Int32Array;
  private readonly nodeX: number[] = [];
  private readonly nodeZ: number[] = [];
  private readonly nodeLinks: Link[][] = [];
  private nodeSignal: Uint8Array;
  private nodeRefX: Float32Array;
  private nodeRefZ: Float32Array;
  private nodePhase: Float32Array;
  /** Per road: distance along it (m) at each polyline point, for the stop rule. */
  private readonly roadCum: Float32Array[];

  private readonly segRoad: number[] = [];
  private readonly segIndex: number[] = [];
  private readonly segGrid = new Map<number, number[]>();

  private readonly buckets: (Vehicle[] | undefined)[] = [];
  private readonly usedBuckets: number[] = [];

  private readonly pools: Vehicle[][];
  private readonly live = new Int32Array(ARCH_COUNT);
  private readonly target = new Int32Array(ARCH_COUNT);
  private night = 0;
  private nextId = 1;
  private hasCar = false;
  private readonly lastCar = new THREE.Vector3();

  private readonly meshes: THREE.InstancedMesh[] = [];
  private readonly glowAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly timeUniform = { value: 0 };
  private readonly dummy = new THREE.Object3D();
  private readonly bodyEuler = new THREE.Euler();
  private readonly bodyRotation = new THREE.Quaternion();

  private readonly bodies: RAPIER.RigidBody[] = [];
  private readonly colliders: RAPIER.Collider[] = [];
  private readonly cuboids: RAPIER.Cuboid[] = [];
  private readonly slotOwner: (Vehicle | null)[] = new Array(PHYS_CARS).fill(null);
  private readonly slotArch = new Int32Array(PHYS_CARS).fill(-1);
  private readonly nearest: (Vehicle | null)[] = new Array(PHYS_CARS).fill(null);
  private readonly nearestD = new Float64Array(PHYS_CARS);
  private readonly bodyPos = { x: 0, y: -1000, z: 0 };
  private readonly paint = new THREE.Color();

  constructor(
    scene: THREE.Scene,
    physics: RAPIER.World,
    streets: StreetNetwork,
    private readonly heights: Float32Array,
    private readonly grid: TerrainGrid,
    signals: { x: number; y: number; z: number; r: number }[],
    gradient: THREE.Texture,
  ) {
    this.roads = streets.roads;
    const n = this.roads.length;
    this.eligible = new Uint8Array(n);
    this.rankLimit = new Float32Array(n);
    this.endNode = new Int32Array(n * 2).fill(-1);
    this.nodeSignal = new Uint8Array(0);
    this.nodeRefX = new Float32Array(0);
    this.nodeRefZ = new Float32Array(0);
    this.nodePhase = new Float32Array(0);
    this.roads.forEach((road, r) => {
      if (road.k < 2 || road.p.length < 4) return;
      this.eligible[r] = 1;
      this.rankLimit[r] = RANK_SPEED[road.k];
    });
    this.roadCum = this.roads.map((road) => {
      const cum = new Float32Array(road.p.length / 2);
      for (let i = 1; i < cum.length; i++) {
        cum[i] = cum[i - 1] + Math.hypot(road.p[i * 2] - road.p[i * 2 - 2], road.p[i * 2 + 1] - road.p[i * 2 - 1]);
      }
      return cum;
    });

    this.buildGraph(signals);
    this.buildSegmentGrid();
    this.pools = CAPACITY.map((cap) => Array.from({ length: cap }, () => new Vehicle()));

    const material = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient });
    material.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = this.timeUniform;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\n${RIG_GLSL}`)
        .replace('#include <beginnormal_vertex>', BEGIN_NORMAL_GLSL)
        .replace('#include <begin_vertex>', BEGIN_VERTEX_GLSL)
        .replace('#include <color_vertex>', COLOR_GLSL);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec4 vPart;\nvarying vec3 vGlow;')
        .replace('#include <opaque_fragment>', `#include <opaque_fragment>\n${EMISSION_GLSL}`);
    };
    material.customProgramCacheKey = () => 'traffic-rig';

    for (let a = 0; a < ARCH_COUNT; a++) {
      const geo = archetypeGeometry(a as Arch);
      const glow = new THREE.InstancedBufferAttribute(new Float32Array(CAPACITY[a] * 4), 4);
      glow.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('iGlow', glow);
      const mesh = new THREE.InstancedMesh(geo, material, CAPACITY[a]);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(CAPACITY[a] * 3), 3);
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      mesh.customDepthMaterial = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.count = 0;
      mesh.visible = false;
      mesh.name = `traffic-${SPECS[a].label.replace(' ', '-')}`;
      scene.add(mesh);
      this.meshes.push(mesh);
      this.glowAttrs.push(glow);
    }

    for (let s = 0; s < PHYS_CARS; s++) {
      const body = physics.createRigidBody(
        RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, -1000, 0),
      );
      const collider = physics.createCollider(
        RAPIER.ColliderDesc.cuboid(0.9, 0.8, 2.3).setFriction(0.4).setRestitution(0.05),
        body,
      );
      body.setEnabled(false);
      this.bodies.push(body);
      this.colliders.push(collider);
    }
    for (let a = 0; a < ARCH_COUNT; a++) {
      this.cuboids.push(new RAPIER.Cuboid(SPECS[a].halfW, SPECS[a].height / 2, SPECS[a].halfL));
    }

    // Weekday-afternoon default; the parent overrides per shift.
    this.setMix({ sedan: 40, delivery: 10, wayfare: 6, subaru: 8, shuttle: 3, bus: 3, gig: 8, night: 0 });
  }

  /** Cars currently kept alive around the taxi. */
  get count(): number {
    return this.live[0] + this.live[1] + this.live[2] + this.live[3] + this.live[4] + this.live[5] + this.live[6];
  }

  setMix(mix: TrafficMix) {
    const counts = [mix.sedan, mix.delivery, mix.wayfare, mix.subaru, mix.shuttle, mix.bus, mix.gig];
    for (let a = 0; a < ARCH_COUNT; a++) {
      this.target[a] = Math.max(0, Math.min(CAPACITY[a], Math.round(counts[a] || 0)));
    }
    this.setNight(mix.night);
  }

  /** 0 = day, 1 = night: headlights and lens glow. */
  setNight(n: number) {
    this.night = THREE.MathUtils.clamp(n, 0, 1);
  }

  /** Read and clear the honk counter (audio wants an edge per honk batch, not a total). */
  takeHonks(): number {
    const n = this.honks;
    this.honks = 0;
    return n;
  }

  // ---------------------------------------------------------------- street graph

  private cellKey(x: number, z: number, cell: number) {
    return (Math.floor(x / cell) + 4096) * 8192 + Math.floor(z / cell) + 4096;
  }

  private addLink(node: number, road: number, i0: number, dir: number, dist: number) {
    const p = this.roads[road].p;
    const a = i0 * 2;
    const b = (i0 + dir) * 2;
    if (b < 0 || b >= p.length) return;
    const dx = p[b] - p[a];
    const dz = p[b + 1] - p[a + 1];
    const len = Math.hypot(dx, dz) || 1;
    this.nodeLinks[node].push({ road, i0, dir, dx: dx / len, dz: dz / len, rank: this.roads[road].k, dist });
  }

  /**
   * Junction nodes are road ends merged within a few meters (OSM shares coordinates at most
   * intersections, but clipping and dual carriageways leave near misses). A road passing through
   * a junction without ending there gets a T-junction link at its nearest vertex, so cars can turn
   * onto it too. Signals are the OSM poles within 15 m of a node.
   */
  private buildGraph(signals: { x: number; y: number; z: number; r: number }[]) {
    const cells = new Map<number, number[]>();
    const findNode = (x: number, z: number) => {
      const cx = Math.floor(x / NODE_CELL);
      const cz = Math.floor(z / NODE_CELL);
      let best = -1;
      let bestD = NODE_MERGE * NODE_MERGE;
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          const list = cells.get((cx + dx + 4096) * 8192 + cz + dz + 4096);
          if (!list) continue;
          for (const id of list) {
            const d = (this.nodeX[id] - x) ** 2 + (this.nodeZ[id] - z) ** 2;
            if (d < bestD) {
              bestD = d;
              best = id;
            }
          }
        }
      }
      if (best >= 0) return best;
      const id = this.nodeX.push(x) - 1;
      this.nodeZ.push(z);
      const key = (cx + 4096) * 8192 + cz + 4096;
      const list = cells.get(key);
      if (list) list.push(id);
      else cells.set(key, [id]);
      return id;
    };

    this.roads.forEach((road, r) => {
      if (!this.eligible[r]) return;
      const p = road.p;
      for (let e = 0; e < 2; e++) {
        const j = e === 0 ? 0 : p.length - 2;
        this.endNode[r * 2 + e] = findNode(p[j], p[j + 1]);
      }
    });

    const nodes = this.nodeX.length;
    for (let i = 0; i < nodes; i++) this.nodeLinks.push([]);

    this.roads.forEach((road, r) => {
      if (!this.eligible[r]) return;
      const n = road.p.length / 2;
      const oneWay = road.o === 1;
      for (let e = 0; e < 2; e++) {
        const i0 = e === 0 ? 0 : n - 1;
        const dir = e === 0 ? 1 : -1;
        if (oneWay && dir < 0) continue;
        this.addLink(this.endNode[r * 2 + e], r, i0, dir, 0);
      }
    });

    // T junctions: roads that pass through a junction instead of ending at it.
    const vCells = new Map<number, number[]>();
    for (let r = 0; r < this.roads.length; r++) {
      if (!this.eligible[r]) continue;
      const p = this.roads[r].p;
      const n = p.length / 2;
      for (let j = 1; j < n - 1; j++) {
        const key = this.cellKey(p[j * 2], p[j * 2 + 1], NODE_CELL);
        const list = vCells.get(key);
        const code = r * 4096 + j;
        if (list) list.push(code);
        else vCells.set(key, [code]);
      }
    }
    const bestInterior = new Map<number, { j: number; dist: number }>();
    const reach = INTERIOR_LINK * INTERIOR_LINK;
    for (const [key, list] of vCells) {
      const cx = Math.floor(key / 8192) - 4096;
      const cz = (key % 8192) - 4096;
      for (const entry of list) {
        const r = Math.floor(entry / 4096);
        const j = entry % 4096;
        const p = this.roads[r].p;
        const vx = p[j * 2];
        const vz = p[j * 2 + 1];
        for (let dz = -1; dz <= 1; dz++) {
          for (let dx = -1; dx <= 1; dx++) {
            const near = cells.get((cx + dx + 4096) * 8192 + cz + dz + 4096);
            if (!near) continue;
            for (const node of near) {
              const d = (this.nodeX[node] - vx) ** 2 + (this.nodeZ[node] - vz) ** 2;
              if (d > reach) continue;
              if (this.endNode[r * 2] === node || this.endNode[r * 2 + 1] === node) continue;
              const k = node * this.roads.length + r;
              const prev = bestInterior.get(k);
              if (!prev || d < prev.dist) bestInterior.set(k, { j, dist: d });
            }
          }
        }
      }
    }
    for (const [k, best] of bestInterior) {
      const node = Math.floor(k / this.roads.length);
      const r = k % this.roads.length;
      this.addLink(node, r, best.j, 1, Math.sqrt(best.dist));
      if (this.roads[r].o !== 1) this.addLink(node, r, best.j, -1, Math.sqrt(best.dist));
    }

    this.nodeSignal = new Uint8Array(nodes);
    this.nodeRefX = new Float32Array(nodes);
    this.nodeRefZ = new Float32Array(nodes);
    this.nodePhase = new Float32Array(nodes);
    for (let i = 0; i < nodes; i++) {
      const links = this.nodeLinks[i];
      if (links.length) {
        this.nodeRefX[i] = links[0].dx;
        this.nodeRefZ[i] = links[0].dz;
      } else {
        this.nodeRefX[i] = 1;
      }
      const x = this.nodeX[i];
      const z = this.nodeZ[i];
      for (const s of signals) {
        if ((s.x - x) ** 2 + (s.z - z) ** 2 < SIGNAL_RADIUS * SIGNAL_RADIUS) {
          this.nodeSignal[i] = 1;
          break;
        }
      }
      this.nodePhase[i] = ((i * 0.61803398875) % 1) * LIGHT_CYCLE;
    }
  }

  private buildSegmentGrid() {
    this.roads.forEach((road, r) => {
      if (!this.eligible[r]) return;
      const p = road.p;
      for (let j = 0; j + 3 < p.length; j += 2) {
        const id = this.segRoad.push(r) - 1;
        this.segIndex.push(j / 2);
        const x1 = p[j];
        const z1 = p[j + 1];
        const x2 = p[j + 2];
        const z2 = p[j + 3];
        const steps = Math.max(1, Math.ceil(Math.hypot(x2 - x1, z2 - z1) / (SEG_CELL / 2)));
        let last = -1;
        for (let t = 0; t <= steps; t++) {
          const x = x1 + ((x2 - x1) * t) / steps;
          const z = z1 + ((z2 - z1) * t) / steps;
          const key = this.cellKey(x, z, SEG_CELL);
          if (key === last) continue;
          last = key;
          const list = this.segGrid.get(key);
          if (!list) this.segGrid.set(key, [id]);
          else if (list[list.length - 1] !== id) list.push(id);
        }
      }
    });
  }

  private groundY(x: number, z: number) {
    const { cols, rows, cell, x0, z0 } = this.grid;
    const fx = (x - x0) / cell;
    const fz = (z - z0) / cell;
    const c = Math.min(Math.max(Math.floor(fx), 0), cols - 2);
    const r = Math.min(Math.max(Math.floor(fz), 0), rows - 2);
    const tx = Math.min(Math.max(fx - c, 0), 1);
    const tz = Math.min(Math.max(fz - r, 0), 1);
    const k = r * cols + c;
    const hs = this.heights;
    return (hs[k] * (1 - tx) + hs[k + 1] * tx) * (1 - tz) +
      (hs[k + cols] * (1 - tx) + hs[k + cols + 1] * tx) * tz;
  }

  /** Lane centre, right of travel for a two-way road; one-way roads pick either lane. */
  private laneOf(a: Vehicle) {
    const w = this.roads[a.road].w;
    return a.side * Math.min(Math.max(w * 0.22, 1.25), 6);
  }

  private releaseBody(a: Vehicle) {
    const slot = a.physSlot;
    if (slot < 0) return;
    this.bodies[slot].setEnabled(false);
    this.slotOwner[slot] = null;
    a.physSlot = -1;
  }

  // ---------------------------------------------------------------- update

  update(dt: number, car: TrafficCarState, time: number) {
    dt = Math.min(dt, 0.1);
    this.nearMisses.length = 0;
    this.timeUniform.value = time;
    const cp = car.position;
    const fresh = !this.hasCar || Math.hypot(cp.x - this.lastCar.x, cp.z - this.lastCar.z) > TELEPORT_DISTANCE;
    this.hasCar = true;
    this.lastCar.copy(cp);
    if (fresh) {
      for (let a = 0; a < ARCH_COUNT; a++) {
        while (this.live[a] > 0) this.despawn(a, this.live[a] - 1);
      }
    }
    let budget = fresh ? INITIAL_PER_FRAME : SPAWN_PER_FRAME;
    for (let a = 0; a < ARCH_COUNT; a++) {
      const pool = this.pools[a];
      for (let i = this.live[a] - 1; i >= 0; i--) {
        const v = pool[i];
        if ((v.x - cp.x) ** 2 + (v.z - cp.z) ** 2 > DESPAWN_RADIUS * DESPAWN_RADIUS) this.despawn(a, i);
      }
      while (this.live[a] > this.target[a]) this.despawn(a, this.farthest(a, cp));
      while (budget > 0 && this.live[a] < this.target[a]) {
        if (!this.spawn(a as Arch, car, fresh ? INITIAL_MIN_RADIUS : SPAWN_MIN_RADIUS)) break;
        budget--;
      }
    }

    for (let i = 0; i < this.usedBuckets.length; i++) this.buckets[this.usedBuckets[i]]!.length = 0;
    this.usedBuckets.length = 0;
    for (let a = 0; a < ARCH_COUNT; a++) {
      const pool = this.pools[a];
      for (let i = 0; i < this.live[a]; i++) {
        const v = pool[i];
        let b = this.buckets[v.road];
        if (!b) {
          b = [];
          this.buckets[v.road] = b;
        }
        if (b.length === 0) this.usedBuckets.push(v.road);
        b.push(v);
      }
    }

    const carSpeed = Math.hypot(car.velocity.x, car.velocity.z);
    for (let a = 0; a < ARCH_COUNT; a++) {
      const pool = this.pools[a];
      const mesh = this.meshes[a];
      for (let i = 0; i < this.live[a]; i++) {
        const v = pool[i];
        this.step(v, dt, car, time);
        this.pose(v, dt);
        this.write(v, a, i, time);
        if (carSpeed > NEAR_MISS_SPEED) this.checkMiss(v, car, time);
      }
      mesh.count = this.live[a];
      mesh.visible = this.live[a] > 0;
      mesh.instanceMatrix.needsUpdate = true;
      mesh.instanceColor!.needsUpdate = true;
      this.glowAttrs[a].needsUpdate = true;
    }
    this.updateBodies(cp);
  }

  // ---------------------------------------------------------------- pool

  private despawn(arch: number, i: number) {
    const pool = this.pools[arch];
    const last = --this.live[arch];
    const v = pool[i];
    this.releaseBody(v);
    pool[i] = pool[last];
    pool[last] = v;
  }

  private farthest(arch: number, cp: THREE.Vector3) {
    let best = 0;
    let far = -1;
    const pool = this.pools[arch];
    for (let i = 0; i < this.live[arch]; i++) {
      const v = pool[i];
      const d = (v.x - cp.x) ** 2 + (v.z - cp.z) ** 2;
      if (d > far) {
        far = d;
        best = i;
      }
    }
    return best;
  }

  private setSegment(a: Vehicle, road: number, i0: number, dir: number) {
    const p = this.roads[road].p;
    a.road = road;
    a.i0 = i0;
    a.dir = dir;
    a.ax = p[i0 * 2];
    a.az = p[i0 * 2 + 1];
    const ex = p[(i0 + dir) * 2] - a.ax;
    const ez = p[(i0 + dir) * 2 + 1] - a.az;
    a.len = Math.max(Math.hypot(ex, ez), 1e-3);
    a.dx = ex / a.len;
    a.dz = ez / a.len;
  }

  private overlaps(x: number, z: number, radius: number) {
    const r2 = radius * radius;
    for (let a = 0; a < ARCH_COUNT; a++) {
      const pool = this.pools[a];
      for (let i = 0; i < this.live[a]; i++) {
        const v = pool[i];
        if ((v.x - x) ** 2 + (v.z - z) ** 2 < r2) return true;
      }
    }
    return false;
  }

  private step(a: Vehicle, dt: number, car: TrafficCarState, time: number) {
    const spec = SPECS[a.arch];
    if (a.wait > 0) a.wait = Math.max(0, a.wait - dt);
    this.behave(a, dt);
    let target = this.speedLimit(a);
    const toSwitch = a.switchAt - a.s;
    if (toSwitch < 18) target = Math.min(target, a.curveLimit);
    const toStop = toSwitch - STOP_MARGIN - spec.halfL;
    if (a.junctionWait > 0 && toStop < 1.5) {
      target = Math.min(target, this.stopSpeed(toStop));
      if (toStop < 0.8 && a.speed < 0.6) {
        a.wait = a.junctionWait;
        a.junctionWait = 0;
      }
    }
    if (a.phantomHold > 0) target = 0;
    if (a.nNode >= 0 && this.nodeSignal[a.nNode] !== 0 && toStop < SIGNAL_LOOKAHEAD && toStop > -1) {
      const node = a.nNode;
      const phase = (time + this.nodePhase[node]) % LIGHT_CYCLE;
      const along = Math.abs(a.dx * this.nodeRefX[node] + a.dz * this.nodeRefZ[node]) > SIGNAL_SEARCH;
      const green = along
        ? phase < GREEN_TIME
        : phase >= GREEN_TIME + YELLOW_TIME && phase < LIGHT_CYCLE - YELLOW_TIME;
      if (!green && !(toStop < 1 && a.speed > 3)) target = Math.min(target, this.stopSpeed(toStop));
    }
    const bucket = this.buckets[a.road];
    if (bucket) {
      for (const o of bucket) {
        if (o === a || o.dir !== a.dir) continue;
        const dx = o.px - a.px;
        const dz = o.pz - a.pz;
        const ahead = dx * a.dx + dz * a.dz;
        if (ahead <= 0.2 || ahead > 34) continue;
        if (Math.abs(o.lat - a.lat) > spec.halfW + SPECS[o.arch].halfW + 0.45) continue;
        const gap = ahead - spec.halfL - SPECS[o.arch].halfL;
        target = Math.min(target, gap < 1.2 ? 0 : Math.max(0, o.speed + (gap - FOLLOW_GAP - 0.6) * 1.5));
      }
    }
    target = Math.min(target, this.taxiLimit(a, car, dt, time));
    if (a.nNode >= 0 && toSwitch < 3 && this.entryBlocked(a, car)) target = Math.min(target, this.stopSpeed(toSwitch));
    if (a.wait > 0) target = 0;
    const rate = target < a.speed ? spec.brake : spec.accel;
    a.speed += Math.min(Math.max(target - a.speed, -rate * dt), rate * dt);
    if (a.speed < 0.03 && target < 0.03) a.speed = 0;
    a.braking = target < a.speed - 0.2 || (a.speed < 0.3 && target < 0.1);
    a.brakeGlow = a.braking ? 1 : a.hazards ? 0.3 : 0;
    a.s += a.speed * dt;
    let guard = 0;
    while (a.s >= a.switchAt && guard++ < 3) this.transition(a);
    if (a.s > a.switchAt) a.s = a.switchAt;
    const ds = a.swayTarget - a.sway;
    const ss = 1.6 * dt;
    a.sway = Math.abs(ds) <= ss ? a.swayTarget : a.sway + Math.sign(ds) * ss;
    const dl = a.lane + a.sway + a.parkShift - a.lat;
    const ls = 1.9 * dt;
    a.lat = Math.abs(dl) <= ls ? a.lat + dl : a.lat + Math.sign(dl) * ls;
  }

  private transition(a: Vehicle) {
    const carry = a.s - a.switchAt;
    const oldX = a.ax + a.dx * a.switchAt - a.dz * a.lat + a.corrX;
    const oldZ = a.az + a.dz * a.switchAt + a.dx * a.lat + a.corrZ;
    this.setSegment(a, a.nRoad, a.nI0, a.nDir);
    if (this.roads[a.nRoad].o !== 1) a.side = 1;
    a.lane = this.laneOf(a);
    a.lat = a.lane;
    a.sway = a.swayTarget = 0;
    a.s = carry;
    a.corrX += oldX - (a.ax + a.dx * a.s - a.dz * a.lat);
    a.corrZ += oldZ - (a.az + a.dz * a.s + a.dx * a.lat);
    const c = Math.hypot(a.corrX, a.corrZ);
    if (c > 8) {
      a.corrX *= 8 / c;
      a.corrZ *= 8 / c;
    }
    this.planNext(a);
  }

  /** A car already moving away on the road we mean to enter, or the taxi in the junction: wait. */
  private entryBlocked(a: Vehicle, car: TrafficCarState) {
    const p = this.roads[a.nRoad].p;
    const j = a.nI0 + a.nDir;
    const b = j * 2;
    if (b < 0 || b + 1 >= p.length) return false;
    const x = p[a.nI0 * 2];
    const z = p[a.nI0 * 2 + 1];
    const ex = p[b] - x;
    const ez = p[b + 1] - z;
    const len = Math.hypot(ex, ez) || 1;
    const nx = ex / len;
    const nz = ez / len;
    for (let k = 0; k < ARCH_COUNT; k++) {
      const pool = this.pools[k];
      for (let i = 0; i < this.live[k]; i++) {
        const v = pool[i];
        if (v === a || v.road !== a.nRoad) continue;
        const dx = v.px - x;
        const dz = v.pz - z;
        const along = dx * nx + dz * nz;
        if (along >= -1 && along < 14 && (dx * dx + dz * dz) < 100) return true;
      }
    }
    const dx = car.position.x - x;
    const dz = car.position.z - z;
    const along = dx * nx + dz * nz;
    return along >= -1 && along < 12 && dx * dx + dz * dz < 100;
  }

  /** Archetype comedy: double parking, phantom braking, random stuck pods and bus stops. */
  private behave(a: Vehicle, dt: number) {
    if (a.wait > 0) {
      if (a.arch === Arch.Delivery || a.arch === Arch.Wayfare) a.hazards = true;
      return;
    }
    if (a.arch === Arch.Delivery) {
      a.hazards = false;
      a.parkShift = 0;
      a.timer -= dt;
      if (a.timer <= 0 && this.canStop(a)) {
        a.wait = 20 + Math.random() * 40;
        a.timer = 15 + Math.random() * 30;
        a.hazards = true;
        a.parkShift = 0.5;
      }
    } else if (a.arch === Arch.Wayfare) {
      a.hazards = false;
      a.phantom = Math.max(0, a.phantom - dt);
      a.phantomHold = Math.max(0, a.phantomHold - dt);
      if (a.phantom <= 0) {
        a.phantom = 22 + Math.random() * 12;
        a.phantomHold = 1.4 + Math.random();
      }
      a.timer -= dt;
      if (a.timer <= 0 && this.canStop(a)) {
        a.wait = 30 + Math.random() * 60;
        a.timer = 45 + Math.random() * 40;
        a.hazards = true;
      }
    } else if (a.arch === Arch.Bus) {
      a.timer -= dt;
      if (a.timer <= 0 && this.canStop(a)) {
        a.wait = 8;
        a.timer = 30 + Math.random() * 45;
      }
    }
  }

  /** Off bridges, and where the car comes to rest is clear of the road's ends (STOP_END_CLEARANCE). */
  private canStop(a: Vehicle) {
    if (this.roads[a.road].b) return false;
    const cum = this.roadCum[a.road];
    const total = cum[cum.length - 1];
    const along = a.dir > 0 ? cum[a.i0] + a.s : cum[a.i0] - a.s;
    const rest = along + a.dir * (a.speed * a.speed) / (2 * SPECS[a.arch].brake);
    const clear = (d: number) => d >= STOP_END_CLEARANCE && total - d >= STOP_END_CLEARANCE;
    return clear(along) && clear(rest);
  }

  private speedLimit(a: Vehicle) {
    return a.arch === Arch.Wayfare ? 11 : this.rankLimit[a.road] * a.pace;
  }

  private stopSpeed(d: number) {
    return d <= 0.05 ? 0 : Math.sqrt(2 * BRAKE_COMFORT * Math.max(0, d - 0.25));
  }

  private taxiLimit(a: Vehicle, car: TrafficCarState, dt: number, time: number): number {
    const spec = SPECS[a.arch];
    const dx = car.position.x - a.px;
    const dz = car.position.z - a.pz;
    const ahead = dx * a.dx + dz * a.dz;
    const lateral = dx * -a.dz + dz * a.dx;
    if (a.sway !== 0 && ahead < -spec.halfL - 1) a.swayTarget = 0;
    if (ahead <= 0 || ahead > 32 || Math.abs(lateral) > spec.halfW + TAXI_HALF_W + 0.3) {
      a.blocked = 0;
      return a.sway !== 0 ? SWAY_SPEED : 99;
    }
    const gap = ahead - spec.halfL - TAXI_HALF_L;
    if (gap < 4 && a.speed < 0.6) a.blocked += dt;
    else a.blocked = 0;
    if (a.blocked > BLOCK_HONK_TIME) {
      if (time >= a.nextHonk) {
        this.honks++;
        a.nextHonk = time + HONK_INTERVAL;
      }
      if (a.swayTarget === 0) this.pickSway(a, lateral, gap);
    }
    const limit = this.stopSpeed(gap - 0.4);
    return a.sway !== 0 ? Math.min(limit, SWAY_SPEED) : limit;
  }

  /** Steer around a taxi parked in the lane, if there is a clear lane on one side. */
  private pickSway(a: Vehicle, taxiLat: number, gap: number) {
    const spec = SPECS[a.arch];
    const half = this.roads[a.road].w / 2;
    const limit = Math.max(0, half - spec.halfW - 0.35);
    const need = spec.halfW + TAXI_HALF_W + SWAY_CLEARANCE;
    const first = taxiLat >= 0 ? -1 : 1;
    const here = a.lat + taxiLat;
    for (let k = 0; k < 2; k++) {
      const dir = k === 0 ? first : -first;
      const target = here + dir * need;
      if (Math.abs(target) > limit) continue;
      if (!this.laneClear(a, target, gap)) continue;
      a.swayTarget = target - a.lane;
      return;
    }
  }

  private laneClear(a: Vehicle, targetLat: number, gap: number) {
    const bucket = this.buckets[a.road];
    if (!bucket) return true;
    const spec = SPECS[a.arch];
    for (const o of bucket) {
      if (o === a) continue;
      const dx = o.px - a.px;
      const dz = o.pz - a.pz;
      const ahead = dx * a.dx + dz * a.dz;
      if (ahead < -6 || ahead > Math.max(32, gap + 8)) continue;
      const rel = o.dir === a.dir ? o.lat : -o.lat;
      if (Math.abs(rel - targetLat) < spec.halfW + SPECS[o.arch].halfW + 0.5) return false;
    }
    return true;
  }

  /** Kill the physics for everything but the nearest dozen within 60 m of the taxi. */
  private updateBodies(cp: THREE.Vector3) {
    const nearest = this.nearest;
    const nearD = this.nearestD;
    let count = 0;
    for (let a = 0; a < ARCH_COUNT; a++) {
      const pool = this.pools[a];
      for (let i = 0; i < this.live[a]; i++) {
        const v = pool[i];
        const dx = v.px - cp.x;
        const dz = v.pz - cp.z;
        const d2 = dx * dx + dz * dz;
        if (d2 > PHYS_RADIUS_SQ) continue;
        let at: number;
        if (count < PHYS_CARS) at = count++;
        else if (d2 < nearD[PHYS_CARS - 1]) at = PHYS_CARS - 1;
        else continue;
        nearest[at] = v;
        nearD[at] = d2;
        while (at > 0 && nearD[at - 1] > nearD[at]) {
          const tv = nearest[at - 1];
          nearest[at - 1] = nearest[at];
          nearest[at] = tv;
          const td = nearD[at - 1];
          nearD[at - 1] = nearD[at];
          nearD[at] = td;
          at--;
        }
      }
    }
    for (let s = 0; s < PHYS_CARS; s++) {
      const owner = this.slotOwner[s];
      if (!owner) continue;
      let keep = false;
      for (let i = 0; i < count; i++) {
        if (nearest[i] === owner) {
          keep = true;
          break;
        }
      }
      if (!keep) this.releaseBody(owner);
    }
    for (let i = 0; i < count; i++) {
      const v = nearest[i]!;
      let slot = v.physSlot;
      if (slot < 0) {
        slot = -1;
        for (let s = 0; s < PHYS_CARS; s++) {
          if (!this.slotOwner[s]) {
            slot = s;
            break;
          }
        }
        if (slot < 0) continue;
        v.physSlot = slot;
        this.slotOwner[slot] = v;
        this.bodies[slot].setEnabled(true);
        if (this.slotArch[slot] !== v.arch) {
          this.colliders[slot].setShape(this.cuboids[v.arch]);
          this.slotArch[slot] = v.arch;
        }
        this.bodyPos.x = v.px;
        this.bodyPos.y = v.py + HEIGHT[v.arch] / 2;
        this.bodyPos.z = v.pz;
        this.bodies[slot].setTranslation(this.bodyPos, true);
      }
      const body = this.bodies[slot];
      this.bodyPos.x = v.px;
      this.bodyPos.y = v.py + HEIGHT[v.arch] / 2;
      this.bodyPos.z = v.pz;
      this.bodyEuler.set(v.pitch, v.yaw, v.roll, 'YXZ');
      this.bodyRotation.setFromEuler(this.bodyEuler);
      body.setNextKinematicTranslation(this.bodyPos);
      body.setNextKinematicRotation(this.bodyRotation);
    }
  }

  /** Choose the segment after this one and how fast the car may take the corner into it. */
  private planNext(a: Vehicle) {
    const p = this.roads[a.road].p;
    const n = p.length / 2;
    const i1 = a.i0 + a.dir;
    a.junctionWait = 0;
    a.nNode = -1;
    a.nRoad = a.road;
    a.nI0 = i1;
    a.nDir = a.dir;
    a.switchAt = a.len;
    a.curveLimit = 99;
    if (i1 > 0 && i1 < n - 1) {
      a.curveLimit = this.bendLimit(a, a.road, i1, a.dir);
      return;
    }
    const node = this.endNode[a.road * 2 + (a.dir > 0 ? 1 : 0)];
    a.nNode = node;
    if (a.arch === Arch.Gig && this.roads[a.road].o !== 1 && Math.random() < 0.22) {
      a.nRoad = a.road;
      a.nI0 = i1;
      a.nDir = -a.dir;
      a.junctionWait = 1;
      a.curveLimit = 3;
    } else {
      const link = this.chooseLink(a, node);
      if (link) {
        a.nRoad = link.road;
        a.nI0 = link.i0;
        a.nDir = link.dir;
        if (a.arch === Arch.Subaru && !this.nodeSignal[node] && this.nodeLinks[node].length >= 3) {
          a.junctionWait = 2 + Math.random() * 2;
        }
      } else {
        a.nRoad = a.road;
        a.nI0 = i1;
        a.nDir = -a.dir;
        a.curveLimit = 3;
      }
    }
    a.curveLimit = Math.min(a.curveLimit, this.bendLimit(a, a.nRoad, a.nI0, a.nDir));
  }

  /** A random onward road, weighted straight ahead, restricted to what this archetype drives on. */
  private chooseLink(a: Vehicle, node: number): Link | null {
    const spec = SPECS[a.arch];
    let total = 0;
    let chosen: Link | null = null;
    let fallback: Link | null = null;
    let fallbackScore = -1;
    for (const l of this.nodeLinks[node]) {
      if (l.road === a.road) continue;
      const straight = l.dx * a.dx + l.dz * a.dz;
      if (l.rank >= spec.minRank && l.rank <= spec.maxRank) {
        const w = 1 + Math.max(0, straight) * 1.8;
        total += w;
        if (Math.random() * total < w) chosen = l;
      }
      const score = Math.max(0, straight) * 2 + l.rank * 0.1;
      if (score > fallbackScore) {
        fallbackScore = score;
        fallback = l;
      }
    }
    return chosen ?? fallback;
  }

  private bendLimit(a: Vehicle, road: number, i0: number, dir: number) {
    const p = this.roads[road].p;
    const b = i0 + dir;
    if (b < 0 || b * 2 + 1 >= p.length) return 3;
    const e = b * 2;
    const s = i0 * 2;
    const ex = p[e] - p[s];
    const ez = p[e + 1] - p[s + 1];
    const len = Math.hypot(ex, ez) || 1;
    const dot = THREE.MathUtils.clamp((ex * a.dx + ez * a.dz) / len, -1, 1);
    return Math.max(3, 11 - Math.acos(dot) * 4.5);
  }

  /** Snap the visual pose to the road: yaw easing, hills under the wheels, and a little lean. */
  private pose(v: Vehicle, dt: number) {
    const decay = Math.exp(-dt * 7);
    v.corrX *= decay;
    v.corrZ *= decay;
    v.x = v.ax + v.dx * v.s - v.dz * v.lat;
    v.z = v.az + v.dz * v.s + v.dx * v.lat;
    v.px = v.x + v.corrX;
    v.pz = v.z + v.corrZ;
    let d = Math.atan2(v.dx, v.dz) - v.yaw;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    const turn = 5.5 * dt;
    v.yaw += Math.min(Math.max(d, -turn), turn);
    const spec = SPECS[v.arch];
    const fx = Math.sin(v.yaw);
    const fz = Math.cos(v.yaw);
    const rx = -fz;
    const rz = fx;
    const hw = spec.halfW;
    const hl = spec.halfL;
    const yF = this.groundY(v.px + fx * hl, v.pz + fz * hl);
    const yB = this.groundY(v.px - fx * hl, v.pz - fz * hl);
    const yR = this.groundY(v.px + rx * hw, v.pz + rz * hw);
    const yL = this.groundY(v.px - rx * hw, v.pz - rz * hw);
    v.py = this.groundY(v.px, v.pz);
    v.pitch = THREE.MathUtils.clamp(-Math.atan2(yF - yB, 2 * hl), -0.28, 0.28);
    v.roll = THREE.MathUtils.clamp(Math.atan2(yL - yR, 2 * hw), -0.24, 0.24);
  }

  private write(v: Vehicle, arch: number, i: number, time: number) {
    const o = this.dummy;
    o.position.set(v.px, v.py, v.pz);
    o.rotation.set(v.pitch, v.yaw, v.roll, 'YXZ');
    o.scale.setScalar(1);
    o.updateMatrix();
    const mesh = this.meshes[arch];
    mesh.setMatrixAt(i, o.matrix);
    const col = mesh.instanceColor!.array as Float32Array;
    col[i * 3] = v.paintR;
    col[i * 3 + 1] = v.paintG;
    col[i * 3 + 2] = v.paintB;
    const glow = this.glowAttrs[arch].array as Float32Array;
    const blink = v.hazards && ((time * 1.5 + v.phase) % 1) < 0.5 ? 1 : 0;
    glow[i * 4] = v.brakeGlow;
    glow[i * 4 + 1] = this.night;
    glow[i * 4 + 2] = blink;
    glow[i * 4 + 3] = v.phase;
  }

  private checkMiss(v: Vehicle, car: TrafficCarState, time: number) {
    const dx = car.position.x - v.px;
    const dz = car.position.z - v.pz;
    const c = Math.cos(v.yaw);
    const s = Math.sin(v.yaw);
    const lx = dx * c - dz * s;
    const lz = dx * s + dz * c;
    const spec = SPECS[v.arch];
    const gx = Math.max(Math.abs(lx) - (spec.halfW + TAXI_HALF_W), 0);
    const gz = Math.max(Math.abs(lz) - (spec.halfL + TAXI_HALF_L), 0);
    const gap = Math.hypot(gx, gz);
    if (gap > 0.05 && gap < NEAR_MISS_GAP && time - v.lastMiss > NEAR_MISS_COOLDOWN) {
      v.lastMiss = time;
      this.nearMisses.push(v.miss);
    }
  }

  private spawn(arch: Arch, car: TrafficCarState, minR: number): boolean {
    const cp = car.position;
    const spec = SPECS[arch];
    const moving = Math.hypot(car.velocity.x, car.velocity.z) > 2;
    const fx = moving ? car.velocity.x : car.heading.x;
    const fz = moving ? car.velocity.z : car.heading.z;
    const forward = Math.atan2(fx, fz);
    for (let t = 0; t < SPAWN_TRIES; t++) {
      const angle = Math.random() < SPAWN_AHEAD_SHARE
        ? forward + (Math.random() - 0.5) * 2.4
        : Math.random() * Math.PI * 2;
      const r = minR + Math.sqrt(Math.random()) * (KEEP_RADIUS - minR);
      const list = this.segGrid.get(this.cellKey(cp.x + Math.sin(angle) * r, cp.z + Math.cos(angle) * r, SEG_CELL));
      if (!list) continue;
      const seg = list[Math.floor(Math.random() * list.length)];
      const road = this.segRoad[seg];
      const rank = this.roads[road].k;
      if (rank < spec.minRank || rank > spec.maxRank) continue;
      const oneWay = this.roads[road].o === 1;
      const dir = oneWay ? 1 : Math.random() < 0.5 ? 1 : -1;
      const vi = this.segIndex[seg];
      const v = this.pools[arch][this.live[arch]];
      this.setSegment(v, road, dir > 0 ? vi : vi + 1, dir);
      v.s = Math.random() * v.len;
      v.arch = arch;
      v.side = oneWay && this.roads[road].w > 9 && Math.random() < 0.5 ? -1 : 1;
      v.lane = this.laneOf(v);
      v.lat = v.lane;
      v.sway = v.swayTarget = v.parkShift = 0;
      v.speed = 0;
      v.wait = 0;
      v.hazards = false;
      v.braking = false;
      v.blocked = 0;
      v.nextHonk = 0;
      v.junctionWait = 0;
      v.curveLimit = 99;
      v.phantom = 0;
      v.phantomHold = 0;
      v.timer = 0;
      v.physSlot = -1;
      v.lastMiss = -1e9;
      v.corrX = v.corrZ = 0;
      v.phase = Math.random();
      v.id = this.nextId++;
      v.pace = spec.pace[0] + Math.random() * (spec.pace[1] - spec.pace[0]);
      v.miss.id = v.id;
      v.miss.label = spec.label;
      this.paint.setHex(spec.colors[Math.floor(Math.random() * spec.colors.length)]);
      v.paintR = this.paint.r;
      v.paintG = this.paint.g;
      v.paintB = this.paint.b;
      if (arch === Arch.Delivery) v.timer = 8 + Math.random() * 22;
      else if (arch === Arch.Wayfare) {
        v.phantom = 18 + Math.random() * 14;
        v.timer = 35 + Math.random() * 55;
      } else if (arch === Arch.Bus) v.timer = 25 + Math.random() * 45;
      v.x = v.ax + v.dx * v.s - v.dz * v.lat;
      v.z = v.az + v.dz * v.s + v.dx * v.lat;
      const d2 = (v.x - cp.x) ** 2 + (v.z - cp.z) ** 2;
      if (d2 < minR * minR * 0.8 || d2 > KEEP_RADIUS * KEEP_RADIUS) continue;
      if (this.overlaps(v.x, v.z, SPAWN_GAP)) continue;
      v.yaw = Math.atan2(v.dx, v.dz);
      this.pose(v, 1);
      this.planNext(v);
      this.live[arch]++;
      return true;
    }
    return false;
  }
}
