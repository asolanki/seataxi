import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { Districts } from './districts';
import type { HeightSampler } from './streamtiles';
import { LIGHT_CYCLE, roadCum, TRAFFIC_CELL, type DistrictTables } from './tables';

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

/** A car waits this long at a real dead end, then creeps round at this speed. */
const U_TURN_PAUSE = 0.8;
const U_TURN_SPEED = 2.5;
/** A city bridge whose deck never stands this far above the ground is a street: keep it grounded. */
const DECK_LIFT = 2;

/** Kinematic bodies exist only for the nearest cars, so the taxi can hit them for real. */
const PHYS_CARS = 12;
const PHYS_RADIUS = 60;
const PHYS_RADIUS_SQ = PHYS_RADIUS * PHYS_RADIUS;

const NEAR_MISS_GAP = 1.0;
const NEAR_MISS_SPEED = 8;
const NEAR_MISS_COOLDOWN = 4;
const TAXI_HALF_W = 0.95;
const TAXI_HALF_L = 2.15;
/** A pass only counts as a near miss once the taxi has not hit the car for this long (s). */
const MISS_CONFIRM = 0.25;
/**
 * Knocked cars: the taxi (1200 kg) shoves cars lighter than itself and bounces off vans,
 * shuttles and buses. A wreck slides and spins (no pitch or roll: it never flips), then is
 * removed once it has sat a while out of sight.
 */
const WRECK_MASS = [750, 2600, 1000, 950, 6500, 11000, 800];
/** Collider friction while a car drives; a knocked car skids on locked-up tyres instead. */
const DRIVING_FRICTION = 0.4;
const WRECK_FRICTION = 0.15;
const WRECK_DAMPING = 0.45; // 1/s linear
const WRECK_SPIN_DAMPING = 1.2; // 1/s angular
const WRECK_MIN_TIME = 5; // s before a wreck may be cleared
const WRECK_HIDE = 45; // m from the taxi: out of sight enough to clear it

const SIGNAL_SEARCH = 0.55;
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

/**
 * Freeways: lane geometry, speed and the wider ring the taxi's 60 mph needs. Region roads are
 * exported with rank 1 (city traffic skips them), so the motorway tag picks the freeways out.
 */
const FREEWAY_LANE = 3.6;
const FREEWAY_MAX_LANES = 5;
/**
 * At 27 m/s a 300 m ring is 11 s of road, so freeway cars appear 500 m ahead, well past the
 * distance where a car is more than a few pixels, and stay until 820 m behind.
 */
const FREEWAY_SPAWN_MIN = 500;
const FREEWAY_SPAWN_MAX = 730;
const FREEWAY_DESPAWN_RADIUS = 820;
/** A teleport onto the freeway fills the empty road around the taxi instead of only ahead. */
const FREEWAY_INITIAL_MIN = 60;
/**
 * Freeway share of each archetype's target. The ring is 2.5x the city's, so the same cars are
 * spread thinner; sedans and Subarus dominate, with a few buses, shuttles and vans.
 */
const FREEWAY_SHARE = [0.85, 0.4, 0.34, 0.85, 0.67, 0.67, 0.75];
/** Same-lane space a newly spawned freeway car must have; it starts at traffic speed. */
const FREEWAY_SPAWN_GAP = 30;
/** Freeway spawns need many more ring rolls: the forward cone only clips a thin road corridor. */
const FREEWAY_SPAWN_TRIES = 64;
/**
 * While cruising, half the freeway cars start behind the taxi where the chase camera cannot see
 * them appear; faster cars then overtake into view instead of popping in 500 m ahead.
 */
const FREEWAY_BEHIND_SHARE = 0.5;
const FREEWAY_BEHIND_MIN = 90;
const FREEWAY_BEHIND_MAX = 320;
const FREEWAY_AHEAD_CONE = 0.35;
const FREEWAY_BEHIND_CONE = 0.6;
/** Top speed a freeway car will pick, so a pace-1.18 gig car stays near 65 mph (m/s). */
const FREEWAY_TOP_SPEED = 30;
/**
 * Deck probes per frame: a new road costs one raycast per vertex (~40 us), and the initial fill
 * needs a few dozen roads, so this is the floor of how fast freeway traffic can appear.
 */
const DECK_PROBES_PER_FRAME = 8;
const DECK_SKY_Y = 400;
const DECK_SKY_DIST = 800;
/** A stacked deck reads as one step; anything taller per vertex is another road or a lid. */
const DECK_STEP = 2.5;
/** Near a merge, a freeway car eases off this far back when the lane it enters is occupied. */
const MERGE_LOOKAHEAD = 45;
const MERGE_SPEED = 13;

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

/** One traffic car. Allocated once per pool slot and reused; no allocation while driving. */
class Vehicle {
  id = 0;
  arch: Arch = Arch.Sedan;
  // Current path segment: from vertex i0 toward i0 + dir on `road`.
  road = 0;
  i0 = 0;
  dir = 1;
  /** Distance from vertex i0 to where this segment starts (a junction inside a polyline run). */
  s0 = 0;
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
  /** Freeway car: stays on motorways, holds a lane index (0 = rightmost) and never stops. */
  free = false;
  laneIdx = 0;
  /** Freeway car that ran out of motorway (barricade or closed exit): removed at the road end. */
  leave = false;
  sway = 0;
  swayTarget = 0;
  parkShift = 0;
  speed = 0;
  /** Chosen through a junction, then taken at switchAt. */
  nRoad = 0;
  nI0 = 0;
  nDir = 1;
  /** Entry point of the planned segment, as a distance from vertex nI0. */
  nEntry = 0;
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
  /** Seconds since the taxi knocked this car into a dynamic body (-1: driving). */
  wreck = -1;
  /** Time a near miss started (confirmed MISS_CONFIRM later unless the taxi hit it), -1: none. */
  pendingMiss = -1;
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
 * can crash into them for real; the rest are purely visual. The junction graph and spawn grid are
 * the loaded districts' tables (src/tables.ts, built with the map): a car keeps its road by global
 * id, spawns on loaded roads and leaves with its road.
 */
export class Traffic {
  /** Cars the taxi just slipped past; refreshed every update, fed to the stunt tracker. */
  readonly nearMisses: { id: number; label: string }[] = [];
  /** Times a blocked car has honked since the last read (parent wires audio, then zero it). */
  honks = 0;

  /** Cars on each road, by road id, rebuilt every update. */
  private readonly buckets: (Vehicle[] | undefined)[] = [];
  private readonly usedBuckets: number[] = [];

  /** Road surface height (m) at each polyline vertex of a deck, by road id, probed off fixed colliders while the road is loaded. */
  private readonly deckY = new Map<number, Float32Array>();
  /** A district left, maybe with roads cars are on: drop those before the next step. */
  private reap = false;
  private readonly deckRay = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
  private readonly fixedOnly = (collider: RAPIER.Collider) => collider.parent()?.isFixed() === true;
  private deckBudget = 0;
  private freewayNear = false;
  /** A link's heading (unit x, z), set by `linkHeading`. */
  private linkDx = 0;
  private linkDz = 0;

  private readonly pools: Vehicle[][];
  private readonly live = new Int32Array(ARCH_COUNT);
  /** Freeway cars alive per archetype, and the share of each target that may ride the freeways. */
  private readonly liveFree = new Int32Array(ARCH_COUNT);
  private readonly freeCap = new Int32Array(ARCH_COUNT);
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
    private readonly physics: RAPIER.World,
    private readonly districts: Districts,
    private readonly terrain: HeightSampler,
    gradient: THREE.Texture,
  ) {
    this.pools = CAPACITY.map((cap) => Array.from({ length: cap }, () => new Vehicle()));
    districts.onChange((_, attached) => {
      if (!attached) this.reap = true;
    });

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
        RAPIER.ColliderDesc.cuboid(0.9, 0.8, 2.3).setFriction(DRIVING_FRICTION).setRestitution(0.05),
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
      this.freeCap[a] = Math.max(0, Math.min(CAPACITY[a], Math.round(this.target[a] * FREEWAY_SHARE[a])));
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

  /** Every live car's plan position, for the autopilot's look ahead (autopilot.ts). */
  cars(visit: (x: number, z: number) => void) {
    for (let a = 0; a < this.pools.length; a++) {
      const pool = this.pools[a];
      for (let i = 0; i < this.live[a]; i++) visit(pool[i].x, pool[i].z);
    }
  }

  // ---------------------------------------------------------------- street graph
  // Roads by global id (loaded ones only); a junction in the district its id names (src/tables.ts).

  /** Speed limit (m/s), 0 where no car drives. */
  private limit(road: number) {
    const ref = this.districts.roadRef[road];
    return this.districts.tables[ref >>> 16]!.traffic.limit[ref & 0xffff];
  }

  /** Roads outside the city that are motorways: their own cars, lanes, speeds and deck heights. */
  private freeway(road: number) {
    const ref = this.districts.roadRef[road];
    return this.districts.tables[ref >>> 16]!.traffic.freeway[ref & 0xffff];
  }

  /** The junction at a road end (end 0 = its first point), or -1. */
  private junction(road: number, end: number) {
    const ref = this.districts.roadRef[road];
    return this.districts.tables[ref >>> 16]!.traffic.endNode[(ref & 0xffff) * 2 + end];
  }

  /** A city car arriving at this road end has no way on but to turn around. */
  private closedEnd(road: number, end: number) {
    const ref = this.districts.roadRef[road];
    return this.districts.tables[ref >>> 16]!.traffic.closedEnd[(ref & 0xffff) * 2 + end];
  }

  /** Another freeway road leaves this freeway road end (used to skip dead-end ramps and stubs). */
  private escape(road: number, end: number) {
    const ref = this.districts.roadRef[road];
    return this.districts.tables[ref >>> 16]!.traffic.escape[(ref & 0xffff) * 2 + end];
  }

  /** Per point: distance along the road (m), for the stop rule and freeway spawns. */
  private cum(road: number) {
    const ref = this.districts.roadRef[road];
    return roadCum(this.districts.tables[ref >>> 16]!, ref & 0xffff);
  }

  /** The loaded district holding a junction (its links, signal and phase), or null. */
  private junctionTables(node: number): DistrictTables | null {
    return node < 0 ? null : this.districts.tables[node >>> 16];
  }

  /** Into linkDx, linkDz: the unit heading of link k of `t` (along its road from the entry vertex). */
  private linkHeading(t: DistrictTables, k: number) {
    const a = (t.start[t.traffic.linkRoad[k]] + t.traffic.linkI0[k]) * 2;
    const b = a + t.traffic.linkDir[k] * 2;
    const dx = t.pts[b] - t.pts[a];
    const dz = t.pts[b + 1] - t.pts[a + 1];
    const len = Math.hypot(dx, dz) || 1;
    this.linkDx = dx / len;
    this.linkDz = dz / len;
  }

  /** Drop the cars on, or about to turn onto, a road that has left, and the decks of roads that left. */
  private reapDead() {
    this.reap = false;
    const ref = this.districts.roadRef;
    for (const id of this.deckY.keys()) if (ref[id] < 0) this.deckY.delete(id);
    for (let a = 0; a < ARCH_COUNT; a++) {
      const pool = this.pools[a];
      for (let i = this.live[a] - 1; i >= 0; i--) {
        if (ref[pool[i].road] < 0 || ref[pool[i].nRoad] < 0) this.despawn(a, i);
      }
    }
  }

  /** Lane centre, right of travel for a two-way road; one-way roads pick either lane. */
  private laneOf(a: Vehicle) {
    if (a.free) return this.freewayLat(a.road, a.laneIdx);
    const w = this.districts.width(a.road);
    return a.side * Math.min(Math.max(w * 0.22, 1.25), 6);
  }

  /** Freeway lanes across the full OSM width: 3.6 m each, shoulders left over. */
  private lanesOf(road: number) {
    return Math.min(FREEWAY_MAX_LANES, Math.max(1, Math.floor(this.districts.width(road) / FREEWAY_LANE)));
  }

  /** Lanes for the direction of travel; a two-way freeway halves its width between directions. */
  private lanesFor(road: number) {
    const lanes = this.lanesOf(road);
    return this.districts.oneway(road) === 1 ? lanes : Math.max(1, Math.floor(lanes / 2));
  }

  /** Lane centre right of travel: lane 0 is the right lane, whichever way the road runs. */
  private freewayLat(road: number, lane: number) {
    const lanes = this.lanesOf(road);
    const k = Math.min(lane, this.lanesFor(road) - 1);
    if (this.districts.oneway(road) === 1) return ((lanes - 1) / 2 - k) * FREEWAY_LANE;
    return (k + 0.5) * (this.districts.width(road) / 2 / this.lanesFor(road));
  }

  /** Freeway lane at spawn: buses, coaches and vans keep right; cars spread with a right bias. */
  private pickLane(arch: Arch, road: number) {
    const lanes = this.lanesFor(road);
    if (lanes <= 1 || arch === Arch.Bus || arch === Arch.Shuttle || arch === Arch.Delivery) return 0;
    return Math.min(lanes - 1, Math.floor(Math.pow(Math.random(), 1.7) * lanes));
  }

  /** True when a freeway segment runs within a couple of 40 m cells of the point. */
  private nearFreeway(x: number, z: number) {
    const cx = Math.floor(x / TRAFFIC_CELL);
    const cz = Math.floor(z / TRAFFIC_CELL);
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        // A cell ships with every district it overlaps: ask the one holding its centre.
        const t = this.districts.at((cx + dx + 0.5) * TRAFFIC_CELL, (cz + dz + 0.5) * TRAFFIC_CELL);
        const c = t ? t.traffic.grid.cell(cx + dx, cz + dz) : -1;
        if (c >= 0 && t!.traffic.gridFreeway[c]) return true;
      }
    }
    return false;
  }

  private probeDeck(x: number, z: number, from: number, dist: number) {
    this.deckRay.origin.x = x;
    this.deckRay.origin.y = from;
    this.deckRay.origin.z = z;
    const hit = this.physics.castRay(
      this.deckRay, dist, true, undefined, undefined, undefined, undefined, this.fixedOnly,
    );
    return hit ? from - hit.timeOfImpact : NaN;
  }

  /**
   * Deck heights for a road whose surface is not the terrain grid (a freeway deck, or a city
   * street OSM marks as a bridge), one vertical probe per vertex against fixed colliders.
   * A probe from above is exact except where something is stacked over the road (another deck, a
   * lid, a building), so the profile is walked from both ends and the pass without a cliff that
   * still matches the most probes wins. Cached: sampling costs one raycast per vertex, once.
   */
  private deckOf(road: number): Float32Array | null {
    const cached = this.deckY.get(road);
    if (cached) return cached;
    if (this.deckBudget <= 0) return null;
    this.deckBudget--;
    const p = this.districts.points(road);
    const n = p.length >> 1;
    const sky = new Float32Array(n);
    let hits = 0;
    for (let i = 0; i < n; i++) {
      const h = this.probeDeck(p[i * 2], p[i * 2 + 1], DECK_SKY_Y, DECK_SKY_DIST);
      if (isFinite(h)) {
        sky[i] = h;
        hits++;
      } else {
        sky[i] = i > 0 ? sky[i - 1] : NaN;
      }
    }
    if (hits * 2 < n) {
      // Region colliders are built after the first frame, so an early probe mostly misses; a
      // profile stitched from the one or two hits would be cached wrong forever.
      this.deckBudget = 0;
      return null;
    }
    for (let i = 0; i < n; i++) if (!isFinite(sky[i])) sky[i] = i > 0 ? sky[i - 1] : 0;
    // A road ends on the same deck as the road it joins; a cached neighbour is the best seed.
    const joinY = (e: number) => {
      const node = this.junction(road, e);
      const t = this.junctionTables(node);
      if (!t) return NaN;
      const nl = node & 0xffff;
      for (let k = t.traffic.linkFirst[nl]; k < t.traffic.linkFirst[nl + 1]; k++) {
        const other = t.roadId[t.traffic.linkRoad[k]];
        if (other === road) continue;
        const ys = this.deckY.get(other);
        if (ys) return ys[t.traffic.linkI0[k]];
      }
      return NaN;
    };
    const startJoin = joinY(0);
    const endJoin = joinY(1);
    const forward = new Float32Array(n);
    const backward = new Float32Array(n);
    forward[0] = isFinite(startJoin) ? startJoin : sky[0];
    for (let i = 1; i < n; i++) forward[i] = sky[i] > forward[i - 1] + DECK_STEP ? forward[i - 1] : sky[i];
    backward[n - 1] = isFinite(endJoin) ? endJoin : sky[n - 1];
    for (let i = n - 2; i >= 0; i--) backward[i] = sky[i] > backward[i + 1] + DECK_STEP ? backward[i + 1] : sky[i];
    let fJump = 0;
    let bJump = 0;
    let fMatch = 0;
    let bMatch = 0;
    for (let i = 0; i < n; i++) {
      if (Math.abs(sky[i] - forward[i]) <= DECK_STEP) fMatch++;
      if (Math.abs(sky[i] - backward[i]) <= DECK_STEP) bMatch++;
      if (i > 0) {
        fJump = Math.max(fJump, Math.abs(forward[i] - forward[i - 1]));
        bJump = Math.max(bJump, Math.abs(backward[i] - backward[i - 1]));
      }
    }
    const fBad = fJump > DECK_STEP * 2;
    const bBad = bJump > DECK_STEP * 2;
    const pick = fBad !== bBad ? (fBad ? backward : forward) : bMatch > fMatch ? backward : forward;
    if (isFinite(startJoin)) pick[0] = startJoin;
    else if (n > 1 && Math.abs(pick[0] - pick[1]) > DECK_STEP) pick[0] = pick[1];
    if (isFinite(endJoin)) pick[n - 1] = endJoin;
    else if (n > 1 && Math.abs(pick[n - 1] - pick[n - 2]) > DECK_STEP) pick[n - 1] = pick[n - 2];
    this.deckY.set(road, pick);
    return pick;
  }

  /**
   * Deck profile for a city street OSM marks as a bridge. A probe taken before the terrain and
   * deck tiles under the bridge have streamed in reads the ground the bridge flies over, so the
   * profile is only kept when some span really stands above that ground; otherwise the road
   * stays on the terrain and the probe is retried later.
   */
  private cityDeckOf(road: number): Float32Array | null {
    const cached = this.deckY.get(road);
    if (cached) return cached;
    const ys = this.deckOf(road);
    if (!ys) return null;
    const p = this.districts.points(road);
    let lift = 0;
    // A deck's landings sit on the ground, so the lift shows between them, not at the ends.
    for (let i = 0; i + 1 < ys.length; i++) {
      const mx = (p[i * 2] + p[i * 2 + 2]) * 0.5;
      const mz = (p[i * 2 + 1] + p[i * 2 + 3]) * 0.5;
      lift = Math.max(lift, (ys[i] + ys[i + 1]) * 0.5 - this.terrain.heightAt(mx, mz));
    }
    if (lift < DECK_LIFT) {
      this.deckY.delete(road);
      return null;
    }
    return ys;
  }

  private releaseBody(a: Vehicle) {
    const slot = a.physSlot;
    if (slot < 0) return;
    const body = this.bodies[slot];
    if (a.wreck >= 0) {
      body.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, false);
      body.setEnabledRotations(true, true, true, false);
      this.colliders[slot].setFriction(DRIVING_FRICTION);
      this.colliders[slot].setFrictionCombineRule(RAPIER.CoefficientCombineRule.Average);
      a.wreck = -1;
    }
    body.setEnabled(false);
    this.slotOwner[slot] = null;
    a.physSlot = -1;
  }

  /**
   * The taxi touched this kinematic collider: if it is one of ours, the car becomes a dynamic
   * body carrying its own driving velocity, so the crash is settled between two real masses.
   */
  knock(collider: RAPIER.Collider): boolean {
    for (let s = 0; s < PHYS_CARS; s++) {
      const v = this.slotOwner[s];
      if (!v || this.colliders[s].handle !== collider.handle) continue;
      const body = this.bodies[s];
      body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
      this.colliders[s].setMass(WRECK_MASS[v.arch]);
      this.colliders[s].setFriction(WRECK_FRICTION);
      this.colliders[s].setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min);
      body.setEnabledRotations(false, true, false, true);
      body.setLinearDamping(WRECK_DAMPING);
      body.setAngularDamping(WRECK_SPIN_DAMPING);
      body.setLinvel({ x: Math.sin(v.yaw) * v.speed, y: 0, z: Math.cos(v.yaw) * v.speed }, true);
      body.setAngvel({ x: 0, y: 0, z: 0 }, true);
      v.wreck = 0;
      v.speed = 0;
      v.hazards = true;
      v.braking = false;
      v.brakeGlow = 0;
      v.pendingMiss = -1;
      return true;
    }
    return false;
  }

  /** A wreck goes where its body goes: position and heading from physics, wheels on the ground. */
  private wreckPose(v: Vehicle, dt: number) {
    v.wreck += dt;
    const body = this.bodies[v.physSlot];
    const t = body.translation();
    const r = body.rotation();
    v.px = v.x = t.x;
    v.pz = v.z = t.z;
    v.py = t.y - HEIGHT[v.arch] / 2;
    v.yaw = Math.atan2(2 * (r.x * r.z + r.w * r.y), 1 - 2 * (r.x * r.x + r.y * r.y));
  }

  // ---------------------------------------------------------------- update

  update(dt: number, car: TrafficCarState, time: number) {
    dt = Math.min(dt, 0.1);
    if (this.reap) this.reapDead();
    this.nearMisses.length = 0;
    this.timeUniform.value = time;
    this.deckBudget = DECK_PROBES_PER_FRAME;
    const cp = car.position;
    this.freewayNear = this.nearFreeway(cp.x, cp.z);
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
        const reach = v.free ? FREEWAY_DESPAWN_RADIUS : DESPAWN_RADIUS;
        // A non-finite pose would compare false forever and leak a pool slot for the whole run.
        if (!Number.isFinite(v.x) || !Number.isFinite(v.z) ||
          (v.x - cp.x) ** 2 + (v.z - cp.z) ** 2 > reach * reach) {
          this.despawn(a, i);
        }
      }
      while (this.live[a] > this.target[a]) this.despawn(a, this.farthest(a, cp));
      const minR = fresh ? INITIAL_MIN_RADIUS : SPAWN_MIN_RADIUS;
      while (budget > 0 && this.live[a] < this.target[a]) {
        if (this.freewayNear && this.liveFree[a] < this.freeCap[a] &&
          this.spawn(a as Arch, car, minR, true, fresh)) {
          budget--;
          continue;
        }
        if (!this.spawn(a as Arch, car, minR, false, fresh)) break;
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
        if (v.wreck >= 0 && v.physSlot >= 0) {
          this.wreckPose(v, dt);
          if ((v.wreck > WRECK_MIN_TIME && Math.hypot(v.px - cp.x, v.pz - cp.z) > WRECK_HIDE) || v.py < -100) {
            this.despawn(a, i);
            i--;
            continue;
          }
          this.write(v, a, i, time);
          continue;
        }
        this.step(v, dt, car, time);
        // A freeway car out of motorway has reached a barricade at a closed end: drop it there
        // instead of turning it around into oncoming traffic.
        if (v.leave && v.s >= v.switchAt) {
          this.despawn(a, i);
          i--;
          continue;
        }
        this.pose(v, dt);
        this.write(v, a, i, time);
        if (carSpeed > NEAR_MISS_SPEED) this.checkMiss(v, car, time);
        if (v.pendingMiss >= 0 && time - v.pendingMiss > MISS_CONFIRM) {
          v.pendingMiss = -1;
          this.nearMisses.push(v.miss);
        }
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
    if (v.free) this.liveFree[arch]--;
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

  /**
   * Start a car on `road`, travelling `dir` from vertex i0. `s0` moves the start along the
   * segment: a junction inside a polyline run enters the road partway between two vertices.
   */
  private setSegment(a: Vehicle, road: number, i0: number, dir: number, s0 = 0) {
    const p = this.districts.points(road);
    a.road = road;
    a.i0 = i0;
    a.dir = dir;
    a.s0 = s0;
    const ex = p[(i0 + dir) * 2] - p[i0 * 2];
    const ez = p[(i0 + dir) * 2 + 1] - p[i0 * 2 + 1];
    const full = Math.max(Math.hypot(ex, ez), 1e-3);
    a.dx = ex / full;
    a.dz = ez / full;
    a.ax = p[i0 * 2] + a.dx * s0;
    a.az = p[i0 * 2 + 1] + a.dz * s0;
    a.len = Math.max(full - s0, 1e-3);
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
    // At freeway speed the curve limit must arrive while there is still road to brake on.
    const look = a.free ? 18 + a.speed * 1.4 : 18;
    if (toSwitch < look) target = Math.min(target, a.curveLimit);
    const toStop = toSwitch - STOP_MARGIN - spec.halfL;
    if (!a.free && a.junctionWait > 0 && toStop < 1.5) {
      target = Math.min(target, this.stopSpeed(toStop));
      if (toStop < 0.8 && a.speed < 0.6) {
        a.wait = a.junctionWait;
        a.junctionWait = 0;
      }
    }
    if (!a.free && a.phantomHold > 0) target = 0;
    const junction = a.free ? null : this.junctionTables(a.nNode);
    if (junction && junction.traffic.signal[a.nNode & 0xffff] !== 0 && toStop < SIGNAL_LOOKAHEAD && toStop > -1) {
      const node = a.nNode & 0xffff;
      const phase = (time + junction.traffic.phase[node]) % LIGHT_CYCLE;
      const along = Math.abs(a.dx * junction.traffic.ref[node * 2] + a.dz * junction.traffic.ref[node * 2 + 1]) > SIGNAL_SEARCH;
      const green = along
        ? phase < GREEN_TIME
        : phase >= GREEN_TIME + YELLOW_TIME && phase < LIGHT_CYCLE - YELLOW_TIME;
      if (!green && !(toStop < 1 && a.speed > 3)) target = Math.min(target, this.stopSpeed(toStop));
    }
    const bucket = this.buckets[a.road];
    if (bucket) {
      const reach = a.free ? 80 : 34;
      for (const o of bucket) {
        if (o === a || o.dir !== a.dir) continue;
        const dx = o.px - a.px;
        const dz = o.pz - a.pz;
        const ahead = dx * a.dx + dz * a.dz;
        if (ahead <= 0.2 || ahead > reach) continue;
        if (Math.abs(o.lat - a.lat) > spec.halfW + SPECS[o.arch].halfW + 0.45) continue;
        const gap = ahead - spec.halfL - SPECS[o.arch].halfL;
        if (a.free) {
          // Time headway instead of the city's bumper gap: 60 mph needs ~50 m of notice.
          const headway = 6 + a.speed * 0.9;
          target = Math.min(target, o.speed + (gap - headway) * 0.7);
        } else {
          target = Math.min(target, gap < 1.2 ? 0 : Math.max(0, o.speed + (gap - FOLLOW_GAP - 0.6) * 1.5));
        }
      }
    }
    target = Math.min(target, this.taxiLimit(a, car, dt, time));
    // Ease off before a freeway merge if the lane being entered is occupied; a ramp is one-way
    // and stopping at 60 mph is not an option.
    if (a.free && a.nRoad !== a.road && toSwitch < MERGE_LOOKAHEAD && this.mergeBlocked(a)) {
      target = Math.min(target, MERGE_SPEED);
    }
    if (!a.free && a.nNode >= 0 && toSwitch < 3 && this.entryBlocked(a, car)) {
      target = Math.min(target, this.stopSpeed(toSwitch));
    }
    if (a.wait > 0) target = 0;
    const rate = target < a.speed ? spec.brake : spec.accel;
    a.speed += Math.min(Math.max(target - a.speed, -rate * dt), rate * dt);
    if (a.speed < 0.03 && target < 0.03) a.speed = 0;
    a.braking = target < a.speed - 0.2 || (a.speed < 0.3 && target < 0.1);
    a.brakeGlow = a.braking ? 1 : a.hazards ? 0.3 : 0;
    a.s += a.speed * dt;
    let guard = 0;
    while (a.s >= a.switchAt && guard++ < 3) {
      if (a.leave) {
        a.s = a.switchAt;
        break;
      }
      this.transition(a);
    }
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
    this.setSegment(a, a.nRoad, a.nI0, a.nDir, a.nEntry);
    if (a.free) {
      // Keep the lane counted from the right, so a ramp's right lane merges into the right lane.
      a.laneIdx = Math.min(a.laneIdx, this.lanesFor(a.nRoad) - 1);
    } else if (this.districts.oneway(a.nRoad) !== 1) {
      a.side = 1;
    }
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
    const p = this.districts.points(a.nRoad);
    const j = a.nI0 + a.nDir;
    const b = j * 2;
    if (b < 0 || b + 1 >= p.length) return false;
    const ex = p[b] - p[a.nI0 * 2];
    const ez = p[b + 1] - p[a.nI0 * 2 + 1];
    const len = Math.hypot(ex, ez) || 1;
    const nx = ex / len;
    const nz = ez / len;
    const x = p[a.nI0 * 2] + nx * a.nEntry;
    const z = p[a.nI0 * 2 + 1] + nz * a.nEntry;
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

  /**
   * Is the freeway lane a merging car is about to enter occupied just ahead of the entry vertex?
   * Checked only in the last MERGE_LOOKAHEAD metres, so it is one bucket scan at a gore point.
   */
  private mergeBlocked(a: Vehicle) {
    const bucket = this.buckets[a.nRoad];
    if (!bucket) return false;
    const p = this.districts.points(a.nRoad);
    const j = a.nI0;
    const b = (j + a.nDir) * 2;
    const ex = p[b] - p[j * 2];
    const ez = p[b + 1] - p[j * 2 + 1];
    const len = Math.hypot(ex, ez) || 1;
    const nx = ex / len;
    const nz = ez / len;
    const x = p[j * 2] + nx * a.nEntry;
    const z = p[j * 2 + 1] + nz * a.nEntry;
    for (const o of bucket) {
      const dx = o.px - x;
      const dz = o.pz - z;
      const along = dx * nx + dz * nz;
      if (along < -4 || along > MERGE_LOOKAHEAD) continue;
      if (Math.abs(dx * -nz + dz * nx) < 5) return true;
    }
    return false;
  }

  /** Archetype comedy: double parking, phantom braking, random stuck pods and bus stops. */
  private behave(a: Vehicle, dt: number) {
    // Freeway traffic has no comedy stops: no double parking, no phantom braking, no pods.
    if (a.free) {
      a.hazards = false;
      a.parkShift = 0;
      return;
    }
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
    if (a.free || this.districts.bridge(a.road)) return false;
    const cum = this.cum(a.road);
    const total = cum[cum.length - 1];
    const from = cum[a.i0];
    const along = a.dir > 0 ? from + a.s0 + a.s : from - a.s0 - a.s;
    const rest = along + a.dir * (a.speed * a.speed) / (2 * SPECS[a.arch].brake);
    const clear = (d: number) => d >= STOP_END_CLEARANCE && total - d >= STOP_END_CLEARANCE;
    return clear(along) && clear(rest);
  }

  private speedLimit(a: Vehicle) {
    if (a.arch === Arch.Wayfare && !a.free) return 11;
    const limit = this.limit(a.road) * a.pace;
    return a.free ? Math.min(FREEWAY_TOP_SPEED, limit) : limit;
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
    // 60 mph needs 100 m of a stopped taxi to ease down; city cars only ever see the next bay.
    const reach = a.free ? 120 : 32;
    if (!a.free && a.sway !== 0 && ahead < -spec.halfL - 1) a.swayTarget = 0;
    if (ahead <= 0 || ahead > reach || Math.abs(lateral) > spec.halfW + TAXI_HALF_W + 0.3) {
      a.blocked = 0;
      return !a.free && a.sway !== 0 ? SWAY_SPEED : 99;
    }
    const gap = ahead - spec.halfL - TAXI_HALF_L;
    if (gap < 4 && a.speed < 0.6) a.blocked += dt;
    else a.blocked = 0;
    if (!a.free && a.blocked > BLOCK_HONK_TIME) {
      if (time >= a.nextHonk) {
        this.honks++;
        a.nextHonk = time + HONK_INTERVAL;
      }
      if (a.swayTarget === 0) this.pickSway(a, lateral, gap);
    }
    const limit = this.stopSpeed(gap - 0.4);
    return !a.free && a.sway !== 0 ? Math.min(limit, SWAY_SPEED) : limit;
  }

  /** Steer around a taxi parked in the lane, if there is a clear lane on one side. */
  private pickSway(a: Vehicle, taxiLat: number, gap: number) {
    const spec = SPECS[a.arch];
    const half = this.districts.width(a.road) / 2;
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
      if (!owner || owner.wreck >= 0) continue;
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
      if (v.wreck >= 0) continue;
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
    const p = this.districts.points(a.road);
    const n = p.length / 2;
    const i1 = a.i0 + a.dir;
    a.junctionWait = 0;
    a.nNode = -1;
    a.nRoad = a.road;
    a.nI0 = i1;
    a.nDir = a.dir;
    a.nEntry = 0;
    a.switchAt = a.len;
    a.curveLimit = 99;
    if (i1 > 0 && i1 < n - 1) {
      a.curveLimit = this.bendLimit(a, a.road, i1, a.dir);
      return;
    }
    // The junction at this road end lives in the district holding it; past the loaded districts
    // (beyond where cars are kept) a road end has no way on.
    const node = this.junction(a.road, a.dir > 0 ? 1 : 0);
    const t = this.junctionTables(node);
    a.nNode = t ? node : -1;
    if (a.free) {
      const k = t ? this.chooseLink(a, t, node & 0xffff) : -1;
      if (k >= 0) {
        a.nRoad = t!.roadId[t!.traffic.linkRoad[k]];
        a.nI0 = t!.traffic.linkI0[k];
        a.nDir = t!.traffic.linkDir[k];
        a.nEntry = t!.traffic.linkS[k];
      } else {
        // Out of motorway: the road ends at a barricade, and the car leaves the service area
        // there rather than turning around into oncoming traffic.
        a.leave = true;
        a.curveLimit = 14;
      }
    } else if (a.arch === Arch.Gig && this.districts.oneway(a.road) !== 1 && Math.random() < 0.22) {
      a.nRoad = a.road;
      a.nI0 = i1;
      a.nDir = -a.dir;
      a.junctionWait = 1;
      a.curveLimit = 3;
    } else {
      const k = t ? this.chooseLink(a, t, node & 0xffff) : -1;
      if (k >= 0) {
        const nl = node & 0xffff;
        a.nRoad = t!.roadId[t!.traffic.linkRoad[k]];
        a.nI0 = t!.traffic.linkI0[k];
        a.nDir = t!.traffic.linkDir[k];
        a.nEntry = t!.traffic.linkS[k];
        if (a.arch === Arch.Subaru && !t!.traffic.signal[nl] && t!.traffic.linkFirst[nl + 1] - t!.traffic.linkFirst[nl] >= 3) {
          a.junctionWait = 2 + Math.random() * 2;
        }
      } else if (this.districts.oneway(a.road) === 1) {
        // Nothing ahead on a one-way street: turning back would drive into oncoming traffic, so
        // the car leaves at the closed end (spawns never aim at one).
        a.leave = true;
        a.curveLimit = 14;
      } else {
        // A real dead end (cul-de-sac, map edge, barricade): stop at the line and turn round.
        a.nRoad = a.road;
        a.nI0 = i1;
        a.nDir = -a.dir;
        a.junctionWait = U_TURN_PAUSE;
        a.curveLimit = U_TURN_SPEED;
      }
    }
    if (!a.leave) a.curveLimit = Math.min(a.curveLimit, this.bendLimit(a, a.nRoad, a.nI0, a.nDir));
  }

  /** A random onward link of junction `node` in `t` (or -1), weighted straight ahead, restricted to what this archetype drives on. */
  private chooseLink(a: Vehicle, t: DistrictTables, node: number): number {
    const spec = SPECS[a.arch];
    const { linkFirst, linkRoad, linkDir, freeway, escape } = t.traffic;
    let total = 0;
    let chosen = -1;
    let fallback = -1;
    let fallbackScore = -1;
    for (let k = linkFirst[node]; k < linkFirst[node + 1]; k++) {
      const r = linkRoad[k];
      // Never reverse onto the road just used. A loop road (both ends at one node) still offers
      // its own onward link, so cars drive round the loop instead of turning around on it.
      if (t.roadId[r] === a.road && linkDir[k] === -a.dir) continue;
      // City cars never merge onto the freeway and freeway cars never leave it for a city street.
      if ((freeway[r] === 1) !== a.free) continue;
      this.linkHeading(t, k);
      const straight = this.linkDx * a.dx + this.linkDz * a.dz;
      // A freeway link counts only if the road it enters still has motorway at its far end.
      const onward = a.free ? escape[r * 2 + (linkDir[k] > 0 ? 1 : 0)] : 0;
      const rank = t.rank[r];
      const ok = a.free ? onward === 1 : rank >= spec.minRank && rank <= spec.maxRank;
      if (ok) {
        const w = 1 + Math.max(0, straight) * 1.8;
        total += w;
        if (Math.random() * total < w) chosen = k;
      }
      const score = Math.max(0, straight) * 2 + (a.free ? onward * 2 : rank * 0.1);
      if (score > fallbackScore) {
        fallbackScore = score;
        fallback = k;
      }
    }
    return chosen >= 0 ? chosen : fallback;
  }

  private bendLimit(a: Vehicle, road: number, i0: number, dir: number) {
    const p = this.districts.points(road);
    const b = i0 + dir;
    if (b < 0 || b * 2 + 1 >= p.length) return 3;
    const e = b * 2;
    const s = i0 * 2;
    const ex = p[e] - p[s];
    const ez = p[e + 1] - p[s + 1];
    const len = Math.hypot(ex, ez) || 1;
    const dot = THREE.MathUtils.clamp((ex * a.dx + ez * a.dz) / len, -1, 1);
    const turn = Math.acos(dot);
    // Freeway curves are long and shallow: a 5° bend should not drop a 60 mph car to city speed.
    if (a.free) return Math.max(9, 28 - turn * 26);
    return Math.max(3, 11 - turn * 4.5);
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
    // The deck profile replaces the terrain grid: a bridge deck is not the ground it flies over
    // (Madison St over I-5 is 70.4 m while the freeway under it is 59.7 m), and the profile is
    // where the road surface actually is. Freeway roads always use it; city streets only when
    // OSM marks them a bridge (a low one probes back to the ground and is unchanged).
    const ys = v.free ? (this.deckY.get(v.road) ?? this.deckOf(v.road))
      : this.districts.bridge(v.road) === 1 ? this.cityDeckOf(v.road) : null;
    if (ys) {
      const i1 = v.i0 + v.dir;
      const t = Math.min(1, v.s / v.len);
      const deck = ys[i1] - ys[v.i0];
      const full = v.len + v.s0;
      const t0 = full > 0 ? v.s0 / full : 0;
      const y0 = ys[v.i0] + deck * t0;
      const y1 = ys[v.i0] + deck;
      v.py = y0 + (y1 - y0) * t;
      v.pitch = THREE.MathUtils.clamp(-Math.atan2((deck / (full || 1)) * v.dir, 1), -0.28, 0.28);
      v.roll = 0;
      return;
    }
    const spec = SPECS[v.arch];
    const fx = Math.sin(v.yaw);
    const fz = Math.cos(v.yaw);
    const rx = -fz;
    const rz = fx;
    const hw = spec.halfW;
    const hl = spec.halfL;
    const yF = this.terrain.heightAt(v.px + fx * hl, v.pz + fz * hl);
    const yB = this.terrain.heightAt(v.px - fx * hl, v.pz - fz * hl);
    const yR = this.terrain.heightAt(v.px + rx * hw, v.pz + rz * hw);
    const yL = this.terrain.heightAt(v.px - rx * hw, v.pz - rz * hw);
    v.py = this.terrain.heightAt(v.px, v.pz);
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
    if (v.pendingMiss < 0 && gap > 0.05 && gap < NEAR_MISS_GAP && time - v.lastMiss > NEAR_MISS_COOLDOWN) {
      v.lastMiss = time;
      v.pendingMiss = time;
    }
  }

  /**
   * The freeway segment the taxi is on: road, the direction its heading takes along the polyline,
   * and where it sits on the current segment. Ring spawns otherwise scatter cars across every
   * parallel ramp, leaving the player's own lanes empty.
   */
  private heroFreeway(x: number, z: number, hx: number, hz: number) {
    const cx = Math.floor(x / TRAFFIC_CELL);
    const cz = Math.floor(z / TRAFFIC_CELL);
    let best: { road: number; i0: number; dir: number; s: number; score: number } | null = null;
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        // A cell ships with every district it overlaps: ask the one holding its centre.
        const t = this.districts.at((cx + dx + 0.5) * TRAFFIC_CELL, (cz + dz + 0.5) * TRAFFIC_CELL);
        const grid = t?.traffic.grid;
        const c = grid ? grid.cell(cx + dx, cz + dz) : -1;
        if (c < 0) continue;
        for (let k = grid!.start[c]; k < grid!.start[c + 1]; k++) {
          const seg = grid!.items[k];
          const r = t!.point[seg];
          if (!t!.traffic.freeway[r]) continue;
          const p = t!.pts;
          const x1 = p[seg * 2];
          const z1 = p[seg * 2 + 1];
          const ex = p[seg * 2 + 2] - x1;
          const ez = p[seg * 2 + 3] - z1;
          const len = Math.hypot(ex, ez) || 1;
          const s = Math.max(0, Math.min(1, ((x - x1) * ex + (z - z1) * ez) / (len * len)));
          const d = Math.hypot(x - (x1 + ex * s), z - (z1 + ez * s));
          if (d > 45) continue;
          const align = (ex * hx + ez * hz) / len;
          if (Math.abs(align) < 0.35) continue;
          const score = d + (1 - Math.abs(align)) * 30;
          if (!best || score < best.score) {
            best = { road: t!.roadId[r], i0: seg - t!.start[r], dir: align > 0 ? 1 : -1, s: s * len, score };
          }
        }
      }
    }
    return best;
  }

  /** A point `delta` metres along the road from (i0, s0) in travel direction `dir`, same road. */
  private onRoadAt(road: number, i0: number, dir: number, s0: number, delta: number) {
    const cum = this.cum(road);
    const total = cum[cum.length - 1];
    const along = cum[i0] + dir * (s0 + delta);
    if (along < 0 || along > total) return null;
    let j = 0;
    while (j < cum.length - 2 && cum[j + 1] < along) j++;
    return dir > 0
      ? { road, i0: j, dir: 1, s: along - cum[j] }
      : { road, i0: j + 1, dir: -1, s: cum[j + 1] - along };
  }

  /**
   * A point `dist` metres ahead of the taxi on its freeway: walks the road, then follows escaped
   * motorway links at way boundaries, so a car 600 m ahead can sit on a later road.
   */
  private aheadFreeway(road: number, i0: number, dir: number, s0: number, dist: number) {
    let left = dist;
    for (let hop = 0; hop < 8; hop++) {
      const cum = this.cum(road);
      const total = cum[cum.length - 1];
      const along = cum[i0] + dir * s0;
      const toEnd = dir > 0 ? total - along : along;
      if (left <= toEnd) return this.onRoadAt(road, i0, dir, s0, left);
      left -= toEnd;
      const node = this.junction(road, dir > 0 ? 1 : 0);
      const t = this.junctionTables(node);
      if (!t) return null;
      const p = this.districts.points(road);
      const n = p.length >> 1;
      const tx = dir > 0 ? p[(n - 1) * 2] - p[(n - 2) * 2] : p[0] - p[2];
      const tz = dir > 0 ? p[(n - 1) * 2 + 1] - p[(n - 2) * 2 + 1] : p[1] - p[3];
      const tl = Math.hypot(tx, tz) || 1;
      const { linkFirst, linkRoad, linkDir, freeway, escape } = t.traffic;
      const nl = node & 0xffff;
      let next = -1;
      let bestStraight = -2;
      for (let k = linkFirst[nl]; k < linkFirst[nl + 1]; k++) {
        const r = linkRoad[k];
        if (t.roadId[r] === road || !freeway[r] || escape[r * 2 + (linkDir[k] > 0 ? 1 : 0)] === 0) continue;
        this.linkHeading(t, k);
        const straight = (this.linkDx * tx + this.linkDz * tz) / tl;
        if (straight > bestStraight) {
          bestStraight = straight;
          next = k;
        }
      }
      if (next < 0 || bestStraight < -0.5) return null;
      road = t.roadId[linkRoad[next]];
      i0 = t.traffic.linkI0[next];
      dir = linkDir[next];
      s0 = t.traffic.linkS[next];
    }
    return null;
  }

  private spawn(arch: Arch, car: TrafficCarState, minR: number, free: boolean, fresh: boolean): boolean {
    const cp = car.position;
    const speed = Math.hypot(car.velocity.x, car.velocity.z);
    const moving = speed > 2;
    const fx = moving ? car.velocity.x : car.heading.x;
    const fz = moving ? car.velocity.z : car.heading.z;
    const forward = Math.atan2(fx, fz);
    const cruising = free && !fresh && speed > 6;
    const near = free ? (fresh ? FREEWAY_INITIAL_MIN : FREEWAY_SPAWN_MIN) : minR;
    const far = free ? FREEWAY_SPAWN_MAX : KEEP_RADIUS;
    // Keep the player's own freeway populated first: the ring alone scatters cars across every
    // parallel ramp in range and leaves the near lanes empty. A teleport fills the lanes the
    // player is about to look down; a cruising taxi gets far-ahead and close-behind cars only.
    if (free) {
      const hl = speed || 1;
      const hero = this.heroFreeway(cp.x, cp.z, fx / hl, fz / hl);
      if (hero && !(this.districts.oneway(hero.road) === 1 && hero.dir < 0)) {
        // Two tries: close behind (out of the chase camera's view, where a car can appear) and
        // far ahead (never visible as a pop). A stopped taxi still gets the behind passers by.
        for (let k = 0; k < 2; k++) {
          const behind = k === 0 && (fresh ? Math.random() < 0.25 : !cruising || Math.random() < FREEWAY_BEHIND_SHARE);
          const dist = behind
            ? (fresh ? 80 + Math.random() * 260 : FREEWAY_BEHIND_MIN + Math.random() * (FREEWAY_BEHIND_MAX - FREEWAY_BEHIND_MIN))
            : fresh && k === 0
              ? 90 + Math.random() * 380
              : FREEWAY_SPAWN_MIN + Math.random() * (FREEWAY_SPAWN_MAX - FREEWAY_SPAWN_MIN);
          const pt = behind
            ? this.onRoadAt(hero.road, hero.i0, hero.dir, hero.s, -dist)
            : this.aheadFreeway(hero.road, hero.i0, hero.dir, hero.s, dist);
          if (pt && this.placeCar(arch, car, pt.road, pt.i0, pt.dir, pt.s, true, behind, dist * 0.6, dist * 1.4)) {
            return true;
          }
        }
      }
    }
    for (let t = 0, tries = free ? FREEWAY_SPAWN_TRIES : SPAWN_TRIES; t < tries; t++) {
      let angle: number;
      let r = 0;
      let lo = near;
      let hi = far;
      let behind = false;
      if (free) {
        if (!fresh && cruising && Math.random() < FREEWAY_BEHIND_SHARE) {
          behind = true;
          angle = forward + Math.PI + (Math.random() - 0.5) * FREEWAY_BEHIND_CONE * 2;
          lo = FREEWAY_BEHIND_MIN;
          hi = FREEWAY_BEHIND_MAX;
          r = lo + Math.random() * (hi - lo);
        } else if (fresh) {
          // A teleport onto the freeway populates the empty road all around the taxi at once.
          angle = forward + (Math.random() - 0.5) * Math.PI * 2;
          r = near + Math.sqrt(Math.random()) * (far - near);
        } else {
          // Far ahead, in a narrow cone: at 60 mph a car appearing at 300 m is a visible pop.
          angle = forward + (Math.random() - 0.5) * FREEWAY_AHEAD_CONE * 2;
          r = near + Math.sqrt(Math.random()) * (far - near);
        }
      } else {
        angle = Math.random() < SPAWN_AHEAD_SHARE
          ? forward + (Math.random() - 0.5) * 2.4
          : Math.random() * Math.PI * 2;
        r = near + Math.sqrt(Math.random()) * (far - near);
      }
      const px = cp.x + Math.sin(angle) * r;
      const pz = cp.z + Math.cos(angle) * r;
      const d = this.districts.at(px, pz);
      const grid = d?.traffic.grid;
      const c = grid ? grid.cell(Math.floor(px / TRAFFIC_CELL), Math.floor(pz / TRAFFIC_CELL)) : -1;
      if (c < 0) continue;
      const seg = grid!.items[grid!.start[c] + Math.floor(Math.random() * (grid!.start[c + 1] - grid!.start[c]))];
      const local = d!.point[seg];
      const road = d!.roadId[local];
      const vi = seg - d!.start[local];
      const oneWay = d!.oneway[local] === 1;
      const dir = oneWay ? 1 : Math.random() < 0.5 ? 1 : -1;
      if (this.placeCar(arch, car, road, dir > 0 ? vi : vi + 1, dir, -1, free, behind, lo, hi)) return true;
    }
    return false;
  }

  /** Put a car on (road, i0, dir) at `s` (or anywhere on the segment for s < 0), if it fits. */
  private placeCar(
    arch: Arch, car: TrafficCarState, road: number, i0: number, dir: number, s: number,
    free: boolean, behind: boolean, lo: number, hi: number,
  ): boolean {
    const spec = SPECS[arch];
    if ((this.freeway(road) === 1) !== free) return false;
    const rank = this.districts.rank(road);
    if (!free && (rank < spec.minRank || rank > spec.maxRank)) return false;
    // A freeway car needs its road's deck; probing is budgeted, so a fresh road may wait a frame.
    if (free && this.deckOf(road) === null) return false;
    // Never start a car aimed at a closed end: it would have to vanish (or turn around) there.
    // A two-way dead end is a real cul-de-sac, so cars may still drive in and turn round; a
    // one-way one would send them back against traffic, so nothing is spawned at it.
    if (free && this.escape(road, dir > 0 ? 1 : 0) === 0) return false;
    const oneWay = this.districts.oneway(road) === 1;
    if (!free && oneWay && this.closedEnd(road, dir > 0 ? 1 : 0) === 1) return false;
    const v = this.pools[arch][this.live[arch]];
    this.setSegment(v, road, i0, dir);
    v.s = s < 0 ? Math.random() * v.len : Math.min(s, v.len);
    v.arch = arch;
    v.free = free;
    v.leave = false;
    v.laneIdx = free ? this.pickLane(arch, road) : 0;
    if (behind) v.laneIdx = Math.max(1, v.laneIdx);
    v.side = !free && oneWay && this.districts.width(road) > 9 && Math.random() < 0.5 ? -1 : 1;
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
    v.wreck = -1;
    v.pendingMiss = -1;
    v.lastMiss = -1e9;
    v.corrX = v.corrZ = 0;
    v.phase = Math.random();
    v.id = this.nextId++;
    v.pace = spec.pace[0] + Math.random() * (spec.pace[1] - spec.pace[0]);
    if (behind && arch !== Arch.Bus && arch !== Arch.Shuttle && arch !== Arch.Delivery) {
      v.pace = Math.max(v.pace, 1.06);
    }
    // Freeway cars appear at traffic speed: a 0 m/s car in a 60 mph lane is a hazard.
    if (free) v.speed = Math.min(FREEWAY_TOP_SPEED, this.limit(road) * v.pace * (0.9 + Math.random() * 0.12));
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
    const d2 = (v.x - car.position.x) ** 2 + (v.z - car.position.z) ** 2;
    if (d2 < lo * lo * 0.8 || d2 > hi * hi) return false;
    if (this.overlaps(v.x, v.z, free ? FREEWAY_SPAWN_GAP + spec.halfL * 2 : SPAWN_GAP)) return false;
    v.yaw = Math.atan2(v.dx, v.dz);
    this.pose(v, 1);
    this.planNext(v);
    this.live[arch]++;
    if (free) this.liveFree[arch]++;
    return true;
  }
}
