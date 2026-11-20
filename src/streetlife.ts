import * as THREE from 'three';
import type { StreetNetwork } from './streets';

export interface StreetLifeMix {
  /** Target counts kept alive around the taxi (within ~220 m). */
  pedestrians: number;
  scooters: number;
  cyclists: number;
  robots: number;
  /** 0..1: share of pedestrians drawn as the night crowd (Capitol Hill bar scene) vs daytime (lanyards, tourists). */
  night: number;
}

interface TerrainGrid {
  cols: number;
  rows: number;
  cell: number;
  x0: number;
  z0: number;
}

interface CarState {
  position: THREE.Vector3;
  velocity: THREE.Vector3;
  heading: THREE.Vector3;
}

const enum Kind {
  Ped = 0,
  Scooter = 1,
  Cyclist = 2,
  Robot = 3,
}

const enum Look {
  Tech = 0,
  Tourist = 1,
  Jogger = 2,
  Night = 3,
  ScooterRider = 4,
  CyclistRider = 5,
  Robot = 6,
}

const LABELS = ['pedestrian', 'scooter', 'cyclist', 'delivery robot'];
/** Pool size per kind; mix counts are clamped to these. */
const CAPACITY = [220, 60, 60, 40];
const HUMAN_CAPACITY = CAPACITY[0] + CAPACITY[1] + CAPACITY[2];
const VEHICLE_CAPACITY = CAPACITY[1] + CAPACITY[2] + CAPACITY[3];

// ---- recycling ----
const KEEP_RADIUS = 220;
const DESPAWN_RADIUS = 260;
/** Refills appear this far out, mostly ahead, so they don't pop in next to the taxi. */
const SPAWN_MIN_RADIUS = 120;
const INITIAL_MIN_RADIUS = 8;
const SPAWN_PER_FRAME = 4;
const SPAWN_TRIES = 10;
const SPAWN_AHEAD_SHARE = 0.7;
/** The taxi moving this far in one frame (reset, teleport) refills the city from scratch. */
const TELEPORT_DISTANCE = 80;
const GRID_CELL = 40;
/** A dead-end road end this close to another road's end hops over to it. */
const HOP_RADIUS = 8;

// ---- movement ----
const SPEED: [number, number][] = [[1.1, 1.55], [5.5, 6.6], [4.5, 5.5], [1.5, 1.7]];
const JOG_SPEED: [number, number] = [2.7, 3.4];
/** Sidewalk per side by OSM highway (mirrors scripts/lib/streets.ts); missing = no foot traffic. */
const SIDEWALK: Record<string, number> = {
  primary: 3.6, secondary: 3.4, tertiary: 3.2, unclassified: 2.8, residential: 2.8,
  living_street: 0, pedestrian: 0,
};
const CYCLE_ROADS: Record<string, true> = {
  primary: true, secondary: true, tertiary: true, unclassified: true, residential: true, living_street: true,
};
/**
 * Classes where nobody walks or rides: freeways, their ramps, and link slip lanes (a freeway
 * ramp may be tagged primary_link rather than motorway_link, and OSM decides).
 */
const NO_FOOT: Record<string, true> = {
  motorway: true, motorway_link: true, trunk: true, trunk_link: true,
  primary_link: true, secondary_link: true, tertiary_link: true,
};
/**
 * A road must lie this far inside the core heightfield for agents to use it. The street network
 * is the core plus the highway region, but the only ground this class can read is the core
 * heightfield: outside it `groundY` clamps to the map edge, so people on the region's ramp-end
 * streets already stand metres above or below the road. It covers the widest sidewalk offset
 * (a 24 m arterial plus its footway) as well as the centerline.
 */
const CORE_MARGIN = 16;
/** Walkers keep this far beyond the curb (clear of the tree/lamp line at ~1.3 m), and this far off the frontage. */
const WALK_EDGE_MIN = 1.7;
const WALK_EDGE_PAD = 0.5;
/** Riders keep this far inside the curb (bike lane / road edge). */
const RIDE_EDGE = 1.0;
const ROBOT_EDGE = 0.55;
const SCOOTER_SIDEWALK_SHARE = 0.25;
const CORNER_WAIT_CHANCE = 0.3;
const WAIT_TIME: [number, number] = [2, 8];
const CROSS_CHANCE = 0.3;
const STANDER_SHARE = 0.12;
const STRIDE = 0.75;
const CORR_RATE = 5;
const TURN_RATE = 8;
/** Max lateral drift (m/s, fraction of speed) when a street changes width under a walker. */
const LATERAL_RATE = 0.6;
const CROSS_FORWARD = 0.25;
/** Below this |sin| between two segments, a turn is treated as straight on. */
const PARALLEL = 0.3;
const MAX_TRIM = 15;

// ---- the taxi ----
const CAR_HALF_WIDTH = 0.95;
const CAR_HALF_LENGTH = 2.15;
const CAR_REACH_Y = 2.5;
const AGENT_RADIUS = [0.3, 0.45, 0.5, 0.45];

// ---- dodging ----
const DODGE_MIN_SPEED = 6;
const DODGE_LOOKAHEAD = 0.8;
const DODGE_GAP = 2.5;
const DODGE_CHECK_RADIUS = 30;
const DODGE_LEAP_TIME = 0.32;
const DODGE_HOLD = 1.1;
const DODGE_CLEARANCE = 1.3;
const DODGE_MIN_LEAP = 1.2;
const DODGE_MAX_LEAP = 3.5;
/** A dive across the taxi's path (when a wall blocks the leap) may go this far. */
const DODGE_MAX_DIVE = 5;
/** How far past the back of the sidewalk a leap may land (storefront recesses, planters). */
const DODGE_WALL_SLACK = 0.3;
const DODGE_HOP = 0.7;
const DODGE_SNAP = 14;
const DODGE_RETURN_RATE = 1.8;
const DODGE_ROLL = 0.45;

// ---- near misses ----
const NEAR_MISS_SPEED = 8;
const NEAR_MISS_GAP = 1.5;
const NEAR_MISS_COOLDOWN = 5;

// ---- palettes (sRGB hex; -1 hides an optional part) ----
const SKIN = [0xf1c7a5, 0xe0ac86, 0xc68a64, 0x9a6a4a, 0x6e4a33, 0x4a3122];
const HAIR = [0x2a211c, 0x4a3426, 0x8a6a42, 0xd8c08a, 0x9a9a9a, 0x1a1a1a];
const HAIR_DYED = [0xff5fae, 0x3fe0d0, 0x9a6bff, 0xf2f2f2, 0x62ff6a];
const TECH_SHIRT = [0x3a3f47, 0x26324a, 0x22252b, 0x4a5240, 0x5b6470, 0x2e4057];
const TECH_PANTS = [0xb9a27a, 0x2f4466, 0x55595f, 0x1f2a3d];
const BADGE = [0xff9900, 0x2f8cff, 0xffffff, 0x00a4ef, 0xe03a3a];
const TOURIST_SHIRT = [0xe8452c, 0xf2c230, 0x1fb5a8, 0x7b4bd6, 0xff7a1a, 0x2a9df4, 0x69be28, 0x002244];
const TOURIST_PANTS = [0x2f4466, 0xc9b48a, 0x6a6f75, 0x3b3b3b];
const TOURIST_HAT = [0xe9e0c9, 0x002244, 0x69be28, 0xd8d8d8];
const TOURIST_BAG = [0x5a4632, 0x2b2b2b, 0xc23b3b];
const JOG_SHIRT = [0xd7ff3a, 0xff4f7a, 0x37e2ff, 0xff8a1f, 0xffffff];
const NIGHT_SHIRT = [0x15151a, 0x1d1d22, 0x24202a, 0x2b2b2b, 0x3a1f2e];
const NIGHT_PANTS = [0x121214, 0x1c1c22, 0x2a2a36];
const NIGHT_ACCENT = [0xff3fa4, 0x39ffe0, 0xb36bff, 0xffe14a, 0xff5a36, 0x6bff7a];
const JERSEY = [0xe63b2e, 0x2a9df4, 0xffd23a, 0x1fb57a, 0xff7ac8];
const BIKE_FRAME = [0x2b2f36, 0xd63b2e, 0x1d6fd6, 0xe9e4d8, 0x2f8a5a];
const BACKPACK = 0x1f2226;
const LIME = 0x5fd400;
const SCOOTER_HELMET = [0x222222, 0xffffff, LIME];

/** Vertex slots: 0 = baked vertex color, 1 = instanceColor, 2.. = packed per-instance palette. */
const enum Slot {
  Fixed = 0,
  Shirt = 1,
  Pants = 2,
  Skin = 3,
  Hair = 4,
  Badge = 5,
  Hat = 6,
  Bag = 7,
}
const enum Limb {
  None = 0,
  LegL = 1,
  LegR = 2,
  ArmL = 3,
  ArmR = 4,
}
const HIP_Y = 0.9;
const SHOULDER_Y = 1.45;

/**
 * Per-vertex aRig = (slot, limb, pivot y, vehicle kind tag). Per-instance iAnim = (gait phase,
 * leg swing, arms-up 0..1, arm swing | vehicle kind). Humans also carry iPalA = (pants, skin,
 * hair, badge) and iPalB = (hat, bag, leg base angle, arm base angle), colors packed as sRGB
 * 0xRRGGBB, negative = part hidden. Limbs swing about X through their pivot; vehicle meshes
 * collapse the parts that don't match the instance's kind, so every kind shares one draw.
 */
const RIG_GLSL = /* glsl */ `
attribute vec4 aRig;
attribute vec4 iAnim;
#ifdef SL_HUMAN
attribute vec4 iPalA;
attribute vec4 iPalB;
#endif
float slAngle() {
  float limb = aRig.y;
  if (limb < 0.5) return 0.0;
  bool arm = limb > 2.5;
  float s = (limb < 1.5 || limb > 3.5) ? 1.0 : -1.0;
#ifdef SL_HUMAN
  float base = arm ? iPalB.w : iPalB.z;
  float amp = arm ? iAnim.w : iAnim.y;
#else
  float base = 0.0;
  float amp = iAnim.y;
#endif
  float a = base + sin(iAnim.x) * amp * s;
  return arm ? mix(a, -2.7, iAnim.z) : a;
}
vec3 slRotX(vec3 v, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec3(v.x, v.y * c - v.z * s, v.y * s + v.z * c);
}
bool slHidden() {
#ifdef SL_HUMAN
  if (aRig.x > 6.5) return iPalB.y < 0.0;
  if (aRig.x > 5.5) return iPalB.x < 0.0;
  if (aRig.x > 4.5) return iPalA.w < 0.0;
  return false;
#else
  return aRig.w > 0.5 && abs(aRig.w - iAnim.w) > 0.5;
#endif
}
vec3 slUnpack(float v) {
  float r = floor(v / 65536.0);
  float g = floor((v - r * 65536.0) / 256.0);
  float b = v - r * 65536.0 - g * 256.0;
  return pow(vec3(r, g, b) / 255.0, vec3(2.2));
}
`;

const BEGIN_GLSL = /* glsl */ `
#include <begin_vertex>
transformed = slRotX(transformed - vec3(0.0, aRig.z, 0.0), slAngle()) + vec3(0.0, aRig.z, 0.0);
if (slHidden()) transformed = vec3(0.0, 1.2, 0.0);
`;

const COLOR_GLSL = /* glsl */ `
vColor = vec4(1.0);
vColor.rgb *= color;
if (aRig.x > 0.5) {
  vec3 slc = instanceColor.rgb;
#ifdef SL_HUMAN
  if (aRig.x > 6.5) slc = slUnpack(iPalB.y);
  else if (aRig.x > 5.5) slc = slUnpack(iPalB.x);
  else if (aRig.x > 4.5) slc = slUnpack(iPalA.w);
  else if (aRig.x > 3.5) slc = slUnpack(iPalA.z);
  else if (aRig.x > 2.5) slc = slUnpack(iPalA.y);
  else if (aRig.x > 1.5) slc = slUnpack(iPalA.x);
#endif
  vColor.rgb *= slc;
}
`;

function rigMaterial<T extends THREE.Material>(material: T, human: boolean): T {
  if (human) material.defines = { SL_HUMAN: '' };
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${RIG_GLSL}`)
      .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\nobjectNormal = slRotX(objectNormal, slAngle());')
      .replace('#include <begin_vertex>', BEGIN_GLSL)
      .replace('#include <color_vertex>', COLOR_GLSL);
  };
  material.customProgramCacheKey = () => (human ? 'streetlife-human' : 'streetlife-vehicle');
  return material;
}

/** Merges posed primitives into one rigged geometry (position, normal, color, aRig). */
class RigBuilder {
  private readonly pos: number[] = [];
  private readonly nor: number[] = [];
  private readonly col: number[] = [];
  private readonly rig: number[] = [];
  private readonly idx: number[] = [];
  private readonly color = new THREE.Color();
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly v = new THREE.Vector3();

  add(geo: THREE.BufferGeometry, color: number, slot: Slot, limb = Limb.None, pivot = 0, tag = -1) {
    const base = this.pos.length / 3;
    const p = geo.getAttribute('position');
    const n = geo.getAttribute('normal');
    if (slot === Slot.Fixed) this.color.setHex(color);
    else this.color.setRGB(1, 1, 1);
    for (let i = 0; i < p.count; i++) {
      this.pos.push(p.getX(i), p.getY(i), p.getZ(i));
      this.nor.push(n.getX(i), n.getY(i), n.getZ(i));
      this.col.push(this.color.r, this.color.g, this.color.b);
      this.rig.push(slot, limb, pivot, tag);
    }
    if (geo.index) for (let i = 0; i < geo.index.count; i++) this.idx.push(base + geo.index.getX(i));
    else for (let i = 0; i < p.count; i++) this.idx.push(base + i);
    geo.dispose();
  }

  box(w: number, h: number, d: number, x: number, y: number, z: number, color: number, slot: Slot, limb = Limb.None, pivot = 0, tag = -1) {
    this.add(new THREE.BoxGeometry(w, h, d).translate(x, y, z), color, slot, limb, pivot, tag);
  }

  /** A square bar of thickness t from (x1,y1,z1) to (x2,y2,z2). */
  beam(x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, t: number, color: number, slot: Slot, tag = -1, limb = Limb.None, pivot = 0) {
    this.v.set(x2 - x1, y2 - y1, z2 - z1);
    const len = this.v.length();
    this.q.setFromUnitVectors(new THREE.Vector3(0, 0, 1), this.v.normalize());
    this.m.compose(new THREE.Vector3((x1 + x2) / 2, (y1 + y2) / 2, (z1 + z2) / 2), this.q, new THREE.Vector3(1, 1, 1));
    this.add(new THREE.BoxGeometry(t, t, len).applyMatrix4(this.m), color, slot, limb, pivot, tag);
  }

  build(): THREE.BufferGeometry {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geo.setAttribute('aRig', new THREE.Float32BufferAttribute(this.rig, 4));
    geo.setIndex(this.idx);
    return geo;
  }
}

/** A low-poly person facing +Z, feet at y = 0, standing ~1.75 m. */
function humanGeometry(): THREE.BufferGeometry {
  const b = new RigBuilder();
  const shoe = 0x2b2b2b;
  for (const [x, limb] of [[-0.1, Limb.LegL], [0.1, Limb.LegR]] as const) {
    b.box(0.15, 0.84, 0.17, x, HIP_Y - 0.42, 0, 0, Slot.Pants, limb, HIP_Y);
    b.box(0.16, 0.08, 0.26, x, 0.04, 0.04, shoe, Slot.Fixed, limb, HIP_Y);
  }
  b.box(0.42, 0.6, 0.24, 0, 1.2, 0, 0, Slot.Shirt);
  for (const [x, limb] of [[-0.27, Limb.ArmL], [0.27, Limb.ArmR]] as const) {
    b.box(0.11, 0.56, 0.12, x, SHOULDER_Y - 0.28, 0, 0, Slot.Shirt, limb, SHOULDER_Y);
    b.box(0.09, 0.1, 0.1, x, SHOULDER_Y - 0.62, 0, 0, Slot.Skin, limb, SHOULDER_Y);
  }
  b.box(0.1, 0.06, 0.1, 0, 1.52, 0, 0, Slot.Skin);
  b.box(0.22, 0.25, 0.24, 0, 1.66, 0, 0, Slot.Skin);
  b.box(0.24, 0.08, 0.26, 0, 1.8, -0.005, 0, Slot.Hair);
  b.box(0.24, 0.18, 0.06, 0, 1.71, -0.11, 0, Slot.Hair);
  b.box(0.27, 0.08, 0.29, 0, 1.84, 0, 0, Slot.Hat);
  // Lanyard: two straps from the collar down to the badge.
  b.beam(-0.08, 1.49, 0.125, 0, 1.3, 0.128, 0.022, 0, Slot.Badge);
  b.beam(0.08, 1.49, 0.125, 0, 1.3, 0.128, 0.022, 0, Slot.Badge);
  b.box(0.09, 0.12, 0.02, 0, 1.24, 0.13, 0, Slot.Badge);
  b.box(0.3, 0.36, 0.12, 0, 1.24, -0.18, 0, Slot.Bag);
  return b.build();
}

/** Scooter (tag 1), bicycle (tag 2) and delivery robot (tag 3), all facing +Z, in one geometry. */
function vehicleGeometry(): THREE.BufferGeometry {
  const b = new RigBuilder();
  const tyre = 0x1c1c1e;
  // ---- Lime scooter ----
  b.box(0.16, 0.06, 0.82, 0, 0.12, 0, LIME, Slot.Fixed, Limb.None, 0, Kind.Scooter);
  b.beam(0, 0.12, 0.38, 0, 1.0, 0.44, 0.05, LIME, Slot.Fixed, Kind.Scooter);
  b.box(0.48, 0.04, 0.04, 0, 1.0, 0.44, 0x2b2b2b, Slot.Fixed, Limb.None, 0, Kind.Scooter);
  b.box(0.06, 0.12, 0.08, 0, 0.75, 0.43, 0xffffff, Slot.Fixed, Limb.None, 0, Kind.Scooter);
  for (const z of [-0.38, 0.42]) {
    b.add(new THREE.CylinderGeometry(0.1, 0.1, 0.05, 10).rotateZ(Math.PI / 2).translate(0, 0.1, z), tyre, Slot.Fixed, Limb.None, 0, Kind.Scooter);
  }
  // ---- bicycle ----
  for (const z of [-0.52, 0.52]) {
    b.add(new THREE.TorusGeometry(0.33, 0.035, 4, 14).rotateY(Math.PI / 2).translate(0, 0.34, z), tyre, Slot.Fixed, Limb.None, 0, Kind.Cyclist);
  }
  const seat = [0, 0.86, -0.18] as const;
  const head = [0, 0.84, 0.36] as const;
  const crank = [0, 0.32, 0.02] as const;
  const frame = (a: readonly number[], c: readonly number[]) => b.beam(a[0], a[1], a[2], c[0], c[1], c[2], 0.045, 0, Slot.Shirt, Kind.Cyclist);
  frame(seat, head);
  frame(head, crank);
  frame(seat, crank);
  frame(crank, [0, 0.34, -0.52]);
  frame(seat, [0, 0.34, -0.52]);
  frame(head, [0, 0.34, 0.52]);
  b.box(0.12, 0.05, 0.24, 0, 0.92, -0.2, 0x1a1a1a, Slot.Fixed, Limb.None, 0, Kind.Cyclist);
  b.box(0.52, 0.04, 0.04, 0, 1.0, 0.4, 0x1a1a1a, Slot.Fixed, Limb.None, 0, Kind.Cyclist);
  b.beam(0, 0.84, 0.36, 0, 1.0, 0.4, 0.04, 0x1a1a1a, Slot.Fixed, Kind.Cyclist);
  // ---- six-wheeled sidewalk delivery robot with its tall safety flag ----
  b.box(0.58, 0.36, 0.72, 0, 0.42, 0, 0xf4f4f0, Slot.Fixed, Limb.None, 0, Kind.Robot);
  b.box(0.54, 0.06, 0.66, 0, 0.63, 0, 0xdcdcd6, Slot.Fixed, Limb.None, 0, Kind.Robot);
  b.box(0.4, 0.06, 0.02, 0, 0.5, 0.365, 0x22262c, Slot.Fixed, Limb.None, 0, Kind.Robot);
  for (const x of [-0.32, 0.32]) {
    for (const z of [-0.26, 0, 0.26]) {
      b.add(new THREE.CylinderGeometry(0.12, 0.12, 0.08, 10).rotateZ(Math.PI / 2).translate(x, 0.12, z), 0x2a2d33, Slot.Fixed, Limb.None, 0, Kind.Robot);
    }
  }
  b.box(0.025, 1.45, 0.025, 0.2, 1.36, -0.3, 0xdddddd, Slot.Fixed, Limb.None, 0, Kind.Robot);
  b.box(0.015, 0.22, 0.34, 0.2, 1.96, -0.47, 0xff6a00, Slot.Fixed, Limb.None, 0, Kind.Robot);
  return b.build();
}

/** One agent; allocated once per pool slot and reused across spawns. */
class Agent {
  id = 0;
  kind = Kind.Ped;
  look = Look.Tech;
  // Current segment: from point i0 toward i0 + dir on `road`.
  road = 0;
  i0 = 0;
  dir = 1;
  ax = 0;
  az = 0;
  dx = 0;
  dz = 0;
  len = 0;
  s = 0;
  /** Physical side for walkers, relative to travel (+1 right). Riders keep right. */
  side = 1;
  /** Lateral offset right of travel; eases toward `side * magnitude` for the current street. */
  lat = 0;
  /** Walkers: 0..1 across the usable sidewalk. */
  edge = 0;
  onWalk = true;
  crossing = false;
  speed = 0;
  /** Forward speed actually moved this frame. */
  moving = 0;
  wait = 0;
  rng = 1;
  // Next transition, planned when entering a segment.
  nRoad = 0;
  nI0 = 0;
  nDir = 1;
  nSide = 1;
  nLat = 0;
  nCross = false;
  nWait = false;
  switchAt = 0;
  nStart = 0;
  // Smoothing of residual jumps at transitions.
  corrX = 0;
  corrZ = 0;
  // Dodge.
  offX = 0;
  offZ = 0;
  tgtX = 0;
  tgtZ = 0;
  leap = 0;
  hold = 0;
  hopT = 1;
  roll = 0;
  up = 0;
  // Path position (no dodge) and drawn position.
  x = 0;
  z = 0;
  px = 0;
  pz = 0;
  py = 0;
  yaw = 0;
  lastMiss = -1e9;
  // Looks.
  scale = 1;
  phase = 0;
  legAmp = 0;
  armAmp = 0;
  shirtR = 1;
  shirtG = 1;
  shirtB = 1;
  pants = 0;
  skin = 0;
  hair = 0;
  badge = -1;
  hat = -1;
  bag = -1;
  legBase = 0;
  armBase = 0;
  frameR = 0;
  frameG = 0;
  frameB = 0;
  readonly miss = { id: 0, label: '' };
}

const pick = <T>(list: readonly T[]) => list[Math.floor(Math.random() * list.length)];
const range = (r: readonly [number, number]) => r[0] + Math.random() * (r[1] - r[0]);

/**
 * Street life: pedestrians on the sidewalks (daytime lanyards and tourists, or the Capitol Hill
 * night crowd), Lime scooters and cyclists at the road edge, and six-wheeled delivery robots,
 * kept alive in a ring around the taxi. Agents walk the real street polylines at sidewalk or
 * bike-lane offsets, turn corners onto connected roads, wait at crossings, and comedically leap
 * out of the taxi's way — they can't be hit and have no colliders. Two instanced draws (people,
 * vehicles), each with a matching shadow draw; limbs animate in the vertex shader.
 */
export class StreetLife {
  /** Things the taxi slipped past this frame within the near-miss gap. Reset each update. */
  readonly nearMisses: { id: number; label: string }[] = [];

  private readonly roads: StreetNetwork['roads'];
  private readonly mask: Uint8Array;
  private readonly sidewalk: Float32Array;
  /** Node id per road end (road * 2 + end), end 0 = first point. */
  private readonly endNode: Int32Array;
  private readonly nodeEnds: number[][] = [];
  /** For dead-end nodes: a nearby node to hop to, or -1. */
  private readonly nodeHop: number[] = [];
  private readonly segRoad: number[] = [];
  private readonly segIndex: number[] = [];
  private readonly segGrid = new Map<number, number[]>();

  private readonly pools: Agent[][];
  private readonly live = [0, 0, 0, 0];
  private readonly target = [0, 0, 0, 0];
  private night = 0;
  private nextId = 1;
  private hasCar = false;
  private readonly lastCar = new THREE.Vector3();

  private readonly humans: THREE.InstancedMesh;
  private readonly vehicles: THREE.InstancedMesh;
  private readonly humanAnim: THREE.InstancedBufferAttribute;
  private readonly humanPalA: THREE.InstancedBufferAttribute;
  private readonly humanPalB: THREE.InstancedBufferAttribute;
  private readonly vehicleAnim: THREE.InstancedBufferAttribute;
  private readonly dummy = new THREE.Object3D();

  constructor(
    scene: THREE.Scene,
    streets: StreetNetwork,
    private readonly heights: Float32Array,
    private readonly grid: TerrainGrid,
    gradient: THREE.Texture,
  ) {
    this.roads = streets.roads;
    const n = this.roads.length;
    this.mask = new Uint8Array(n);
    this.sidewalk = new Float32Array(n);
    this.endNode = new Int32Array(n * 2).fill(-1);
    const { cols, rows, cell, x0, z0 } = this.grid;
    const gx0 = x0 + CORE_MARGIN;
    const gx1 = x0 + (cols - 1) * cell - CORE_MARGIN;
    const gz0 = z0 + CORE_MARGIN;
    const gz1 = z0 + (rows - 1) * cell - CORE_MARGIN;
    /** The whole run must be over the heightfield: a road leaving the core has no ground to read. */
    const inCore = (p: number[]) => {
      for (let i = 0; i < p.length; i += 2) if (p[i] < gx0 || p[i] > gx1 || p[i + 1] < gz0 || p[i + 1] > gz1) return false;
      return true;
    };
    this.roads.forEach((road, r) => {
      if (road.b === 1 || road.p.length < 4 || NO_FOOT[road.h] || !inCore(road.p)) return;
      const walk = SIDEWALK[road.h];
      let m = 0;
      if (walk !== undefined) m |= 1 << Kind.Ped;
      if (walk !== undefined || road.h === 'service') m |= 1 << Kind.Scooter;
      if (CYCLE_ROADS[road.h]) m |= 1 << Kind.Cyclist;
      if (walk !== undefined && walk > 0) m |= 1 << Kind.Robot;
      this.mask[r] = m;
      this.sidewalk[r] = walk ?? 0;
    });
    this.buildNodes();
    this.buildSegmentGrid();

    this.pools = CAPACITY.map((cap) => Array.from({ length: cap }, () => new Agent()));

    const humanGeo = humanGeometry();
    this.humanAnim = new THREE.InstancedBufferAttribute(new Float32Array(HUMAN_CAPACITY * 4), 4);
    this.humanPalA = new THREE.InstancedBufferAttribute(new Float32Array(HUMAN_CAPACITY * 4), 4);
    this.humanPalB = new THREE.InstancedBufferAttribute(new Float32Array(HUMAN_CAPACITY * 4), 4);
    humanGeo.setAttribute('iAnim', this.humanAnim);
    humanGeo.setAttribute('iPalA', this.humanPalA);
    humanGeo.setAttribute('iPalB', this.humanPalB);
    this.humans = this.instanced(humanGeo, HUMAN_CAPACITY, gradient, true);
    const vehicleGeo = vehicleGeometry();
    this.vehicleAnim = new THREE.InstancedBufferAttribute(new Float32Array(VEHICLE_CAPACITY * 4), 4);
    vehicleGeo.setAttribute('iAnim', this.vehicleAnim);
    this.vehicles = this.instanced(vehicleGeo, VEHICLE_CAPACITY, gradient, false);
    scene.add(this.humans, this.vehicles);
  }

  setMix(mix: StreetLifeMix) {
    const counts = [mix.pedestrians, mix.scooters, mix.cyclists, mix.robots];
    for (let k = 0; k < 4; k++) this.target[k] = Math.max(0, Math.min(CAPACITY[k], Math.round(counts[k])));
    this.night = THREE.MathUtils.clamp(mix.night, 0, 1);
  }

  update(dt: number, car: CarState, time: number) {
    dt = Math.min(dt, 0.1);
    this.nearMisses.length = 0;
    const cp = car.position;
    const fresh = !this.hasCar || Math.hypot(cp.x - this.lastCar.x, cp.z - this.lastCar.z) > TELEPORT_DISTANCE;
    this.hasCar = true;
    this.lastCar.copy(cp);
    if (fresh) this.live.fill(0);

    for (let k = 0; k < 4; k++) {
      const pool = this.pools[k];
      // Despawn the far ones, then trim down to the target from the far end.
      for (let i = this.live[k] - 1; i >= 0; i--) {
        const a = pool[i];
        if ((a.x - cp.x) ** 2 + (a.z - cp.z) ** 2 > DESPAWN_RADIUS * DESPAWN_RADIUS) this.despawn(k, i);
      }
      if (this.live[k] > this.target[k]) this.despawn(k, this.farthest(k, cp));
      const budget = fresh ? this.target[k] : SPAWN_PER_FRAME;
      for (let s = 0; s < budget && this.live[k] < this.target[k]; s++) {
        if (!this.spawn(k as Kind, car, fresh ? INITIAL_MIN_RADIUS : SPAWN_MIN_RADIUS)) break;
      }
    }

    const speed = Math.hypot(car.velocity.x, car.velocity.z);
    let h = 0;
    let v = 0;
    for (let k = 0; k < 4; k++) {
      const pool = this.pools[k];
      for (let i = 0; i < this.live[k]; i++) {
        const a = pool[i];
        this.step(a, dt);
        this.react(a, dt, car, speed, time);
        this.animate(a, dt);
        if (k !== Kind.Robot) this.writeHuman(a, h++);
        if (k !== Kind.Ped) this.writeVehicle(a, v++);
      }
    }
    this.humans.count = h;
    this.vehicles.count = v;
    this.humans.instanceMatrix.needsUpdate = this.vehicles.instanceMatrix.needsUpdate = true;
    this.humans.instanceColor!.needsUpdate = this.vehicles.instanceColor!.needsUpdate = true;
    this.humanAnim.needsUpdate = this.humanPalA.needsUpdate = this.humanPalB.needsUpdate = this.vehicleAnim.needsUpdate = true;
  }

  // ---------------------------------------------------------------- setup

  private instanced(geo: THREE.BufferGeometry, count: number, gradient: THREE.Texture, human: boolean) {
    const material = rigMaterial(new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient }), human);
    const mesh = new THREE.InstancedMesh(geo, material, count);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(count * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.customDepthMaterial = rigMaterial(new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking }), human);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.count = 0;
    mesh.name = human ? 'streetlife-people' : 'streetlife-vehicles';
    return mesh;
  }

  private buildNodes() {
    const ids = new Map<number, number>();
    const xs: number[] = [];
    const zs: number[] = [];
    this.roads.forEach((road, r) => {
      if (!this.mask[r]) return;
      for (let end = 0; end < 2; end++) {
        const j = end === 0 ? 0 : road.p.length - 2;
        const x = road.p[j];
        const z = road.p[j + 1];
        const key = (Math.round(x * 2) + 20000) * 40000 + Math.round(z * 2) + 20000;
        let id = ids.get(key);
        if (id === undefined) {
          id = xs.push(x) - 1;
          zs.push(z);
          ids.set(key, id);
          this.nodeEnds.push([]);
        }
        this.endNode[r * 2 + end] = id;
        this.nodeEnds[id].push(r * 2 + end);
      }
    });
    const cellOf = (x: number, z: number) => (Math.floor(x / GRID_CELL) + 4096) * 8192 + Math.floor(z / GRID_CELL) + 4096;
    const cells = new Map<number, number[]>();
    xs.forEach((x, i) => {
      const key = cellOf(x, zs[i]);
      const list = cells.get(key);
      if (list) list.push(i);
      else cells.set(key, [i]);
    });
    xs.forEach((x, i) => {
      this.nodeHop.push(-1);
      if (this.nodeEnds[i].length > 1) return;
      let best = HOP_RADIUS * HOP_RADIUS;
      for (let cz = -1; cz <= 1; cz++) {
        for (let cx = -1; cx <= 1; cx++) {
          for (const j of cells.get(cellOf(x + cx * GRID_CELL, zs[i] + cz * GRID_CELL)) ?? []) {
            const d = (xs[j] - x) ** 2 + (zs[j] - zs[i]) ** 2;
            if (j !== i && d < best) {
              best = d;
              this.nodeHop[i] = j;
            }
          }
        }
      }
    });
  }

  private buildSegmentGrid() {
    this.roads.forEach((road, r) => {
      if (!this.mask[r]) return;
      for (let j = 0; j + 3 < road.p.length; j += 2) {
        const id = this.segRoad.push(r) - 1;
        this.segIndex.push(j / 2);
        const len = Math.hypot(road.p[j + 2] - road.p[j], road.p[j + 3] - road.p[j + 1]);
        // Register at points every half cell so long segments land in every cell they cross.
        const steps = Math.max(1, Math.ceil(len / (GRID_CELL / 2)));
        let last = -1;
        for (let t = 0; t <= steps; t++) {
          const x = road.p[j] + ((road.p[j + 2] - road.p[j]) * t) / steps;
          const z = road.p[j + 1] + ((road.p[j + 3] - road.p[j + 1]) * t) / steps;
          const key = this.cellKey(x, z);
          if (key === last) continue;
          last = key;
          const list = this.segGrid.get(key);
          if (!list) this.segGrid.set(key, [id]);
          else if (list[list.length - 1] !== id) list.push(id);
        }
      }
    });
  }

  private cellKey(x: number, z: number) {
    return (Math.floor(x / GRID_CELL) + 4096) * 8192 + Math.floor(z / GRID_CELL) + 4096;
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
    return (hs[k] * (1 - tx) + hs[k + 1] * tx) * (1 - tz) + (hs[k + cols] * (1 - tx) + hs[k + cols + 1] * tx) * tz;
  }

  // ---------------------------------------------------------------- pool

  private despawn(kind: number, i: number) {
    const pool = this.pools[kind];
    const last = --this.live[kind];
    const a = pool[i];
    pool[i] = pool[last];
    pool[last] = a;
  }

  private farthest(kind: number, cp: THREE.Vector3) {
    let best = 0;
    let far = -1;
    for (let i = 0; i < this.live[kind]; i++) {
      const a = this.pools[kind][i];
      const d = (a.x - cp.x) ** 2 + (a.z - cp.z) ** 2;
      if (d > far) {
        far = d;
        best = i;
      }
    }
    return best;
  }

  private spawn(kind: Kind, car: CarState, minR: number): boolean {
    const cp = car.position;
    const moving = Math.hypot(car.velocity.x, car.velocity.z) > 2;
    const fx = moving ? car.velocity.x : car.heading.x;
    const fz = moving ? car.velocity.z : car.heading.z;
    const forward = Math.atan2(fx, fz);
    const bit = 1 << kind;
    for (let t = 0; t < SPAWN_TRIES; t++) {
      const angle = Math.random() < SPAWN_AHEAD_SHARE ? forward + (Math.random() - 0.5) * 2.4 : Math.random() * Math.PI * 2;
      const r = minR + Math.sqrt(Math.random()) * (KEEP_RADIUS - minR);
      const list = this.segGrid.get(this.cellKey(cp.x + Math.sin(angle) * r, cp.z + Math.cos(angle) * r));
      if (!list) continue;
      const seg = list[Math.floor(Math.random() * list.length)];
      const road = this.segRoad[seg];
      if (!(this.mask[road] & bit)) continue;
      const a = this.pools[kind][this.live[kind]];
      a.kind = kind;
      a.onWalk = kind === Kind.Ped || kind === Kind.Robot || (kind === Kind.Scooter && Math.random() < SCOOTER_SIDEWALK_SHARE && this.sidewalk[road] > 0);
      const rider = !a.onWalk;
      const dir = rider && this.roads[road].o === 1 ? 1 : Math.random() < 0.5 ? 1 : -1;
      const j = this.segIndex[seg];
      this.setSegment(a, road, dir > 0 ? j : j + 1, dir);
      a.s = Math.random() * a.len;
      a.side = rider ? 1 : Math.random() < 0.5 ? 1 : -1;
      a.edge = kind === Kind.Robot ? ROBOT_EDGE : Math.random();
      a.lat = a.side * this.latMagnitude(a, road);
      const x = a.ax + a.dx * a.s - a.dz * a.lat;
      const z = a.az + a.dz * a.s + a.dx * a.lat;
      const d2 = (x - cp.x) ** 2 + (z - cp.z) ** 2;
      if (d2 < minR * minR * 0.8 || d2 > KEEP_RADIUS * KEEP_RADIUS) continue;
      this.initAgent(a, kind, x, z);
      this.live[kind]++;
      if (kind === Kind.Ped) this.spawnGroup(a);
      return true;
    }
    return false;
  }

  private initAgent(a: Agent, kind: Kind, x: number, z: number) {
    a.id = this.nextId++;
    a.rng = (Math.random() * 0x7fffffff) | 0;
    a.speed = range(SPEED[kind]);
    a.wait = 0;
    a.crossing = false;
    a.corrX = a.corrZ = a.offX = a.offZ = a.tgtX = a.tgtZ = 0;
    a.leap = a.hold = a.up = a.roll = 0;
    a.hopT = 1;
    a.x = a.px = x;
    a.z = a.pz = z;
    a.yaw = Math.atan2(a.dx, a.dz);
    a.lastMiss = -1e9;
    a.phase = Math.random() * Math.PI * 2;
    a.miss.label = LABELS[kind];
    this.dress(a, kind);
    this.planNext(a);
    if (kind === Kind.Ped && Math.random() < STANDER_SHARE) {
      a.s = Math.max(0, a.switchAt - 0.05);
      a.wait = range([4, 15]);
    }
  }

  /** Night crowds and tourists travel in small groups that make the same choices at corners. */
  private spawnGroup(leader: Agent) {
    const size = leader.look === Look.Night ? pick([1, 2, 2, 3, 3, 4]) : leader.look === Look.Tourist ? pick([1, 1, 2, 3]) : 1;
    for (let m = 1; m < size && this.live[Kind.Ped] < this.target[Kind.Ped]; m++) {
      const a = this.pools[Kind.Ped][this.live[Kind.Ped]];
      a.kind = Kind.Ped;
      a.onWalk = true;
      this.setSegment(a, leader.road, leader.i0, leader.dir);
      a.s = Math.max(0, leader.s - 0.9 * m);
      a.side = leader.side;
      a.edge = THREE.MathUtils.clamp(leader.edge + (m % 2 ? 0.35 : -0.35) * Math.ceil(m / 2), 0, 1);
      a.lat = a.side * this.latMagnitude(a, a.road);
      const x = a.ax + a.dx * a.s - a.dz * a.lat;
      const z = a.az + a.dz * a.s + a.dx * a.lat;
      a.id = this.nextId++;
      a.speed = leader.speed;
      a.wait = leader.wait;
      a.crossing = false;
      a.corrX = a.corrZ = a.offX = a.offZ = a.tgtX = a.tgtZ = 0;
      a.leap = a.hold = a.up = a.roll = 0;
      a.hopT = 1;
      a.x = a.px = x;
      a.z = a.pz = z;
      a.yaw = leader.yaw;
      a.lastMiss = -1e9;
      a.phase = Math.random() * Math.PI * 2;
      a.miss.label = LABELS[Kind.Ped];
      this.dressPed(a, leader.look);
      a.speed = leader.speed;
      // Same seed as the leader had before planning: identical choices at every corner.
      a.rng = leader.rng;
      a.nRoad = leader.nRoad;
      a.nI0 = leader.nI0;
      a.nDir = leader.nDir;
      a.nSide = leader.nSide;
      a.nCross = leader.nCross;
      a.nWait = leader.nWait;
      a.switchAt = leader.switchAt;
      a.nStart = leader.nStart;
      a.nLat = a.nSide * this.latMagnitude(a, a.nRoad);
      this.live[Kind.Ped]++;
    }
  }

  // ---------------------------------------------------------------- looks

  private dress(a: Agent, kind: Kind) {
    a.badge = a.hat = a.bag = -1;
    a.legBase = a.armBase = 0;
    a.scale = 0.93 + Math.random() * 0.12;
    a.skin = pick(SKIN);
    a.hair = pick(HAIR);
    if (kind === Kind.Ped) {
      const r = Math.random();
      this.dressPed(a, Math.random() < this.night ? Look.Night : r < 0.5 ? Look.Tech : r < 0.85 ? Look.Tourist : Look.Jogger);
    } else if (kind === Kind.Scooter) {
      a.look = Look.ScooterRider;
      this.shirt(a, Math.random() < this.night ? pick(NIGHT_SHIRT) : pick(Math.random() < 0.5 ? TECH_SHIRT : TOURIST_SHIRT));
      a.pants = pick(Math.random() < this.night ? NIGHT_PANTS : TECH_PANTS);
      a.hat = Math.random() < 0.35 ? pick(SCOOTER_HELMET) : -1;
      a.bag = Math.random() < 0.5 ? BACKPACK : -1;
      a.legBase = 0;
      a.armBase = -0.85;
    } else if (kind === Kind.Cyclist) {
      a.look = Look.CyclistRider;
      this.shirt(a, pick(JERSEY));
      a.pants = 0x1a1a1e;
      a.hat = pick([0xffffff, 0x222222, 0xff4f2a, 0x2a9df4]);
      a.bag = Math.random() < 0.3 ? BACKPACK : -1;
      a.legBase = -0.1;
      a.armBase = -1.15;
      this.scratchColor.setHex(pick(BIKE_FRAME));
      a.frameR = this.scratchColor.r;
      a.frameG = this.scratchColor.g;
      a.frameB = this.scratchColor.b;
    } else {
      a.look = Look.Robot;
      a.scale = 1;
    }
  }

  private dressPed(a: Agent, look: Look) {
    a.look = look;
    a.badge = a.hat = a.bag = -1;
    a.legBase = a.armBase = 0;
    a.scale = 0.93 + Math.random() * 0.12;
    a.skin = pick(SKIN);
    a.hair = pick(HAIR);
    if (look === Look.Tech) {
      this.shirt(a, pick(TECH_SHIRT));
      a.pants = pick(TECH_PANTS);
      a.badge = pick(BADGE);
      a.bag = Math.random() < 0.7 ? BACKPACK : -1;
    } else if (look === Look.Tourist) {
      this.shirt(a, pick(TOURIST_SHIRT));
      a.pants = pick(TOURIST_PANTS);
      a.hat = Math.random() < 0.45 ? pick(TOURIST_HAT) : -1;
      a.bag = Math.random() < 0.5 ? pick(TOURIST_BAG) : -1;
    } else if (look === Look.Jogger) {
      this.shirt(a, pick(JOG_SHIRT));
      a.pants = 0x18181c;
      a.hat = Math.random() < 0.4 ? pick([0x18181c, 0xffffff]) : -1;
      a.speed = range(JOG_SPEED);
      a.armBase = -0.5;
    } else {
      this.shirt(a, pick(NIGHT_SHIRT));
      a.pants = pick(NIGHT_PANTS);
      if (Math.random() < 0.35) a.hair = pick(HAIR_DYED);
      a.hat = Math.random() < 0.35 ? pick(NIGHT_ACCENT) : -1;
      a.bag = Math.random() < 0.35 ? pick(NIGHT_ACCENT) : -1;
      // The lanyard, Capitol Hill edition: a glow-stick necklace.
      a.badge = Math.random() < 0.4 ? pick(NIGHT_ACCENT) : -1;
    }
  }

  private shirt(a: Agent, hex: number) {
    this.scratchColor.setHex(hex);
    a.shirtR = this.scratchColor.r;
    a.shirtG = this.scratchColor.g;
    a.shirtB = this.scratchColor.b;
  }

  private readonly scratchColor = new THREE.Color();

  // ---------------------------------------------------------------- movement

  private rand(a: Agent) {
    a.rng = (a.rng + 0x6d2b79f5) | 0;
    let t = a.rng;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  private setSegment(a: Agent, road: number, i0: number, dir: number) {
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

  /** Distance from the centerline for this agent on this road. */
  private latMagnitude(a: Agent, road: number) {
    const half = this.roads[road].w / 2;
    if (!a.onWalk) return Math.max(0.6, half - RIDE_EDGE);
    const sw = this.sidewalk[road];
    if (sw > 0) return half + WALK_EDGE_MIN + a.edge * Math.max(0, sw - WALK_EDGE_MIN - WALK_EDGE_PAD);
    // Pedestrian streets and living streets: walk the edge of the shared space.
    return Math.max(0.5, half - 0.7 - a.edge * Math.max(0, half - 1.5));
  }

  /**
   * Choose the next segment (same polyline, or a connected road at a road end) and where the
   * two offset paths meet, so corners are walked around instead of through the junction.
   */
  private planNext(a: Agent) {
    const road = this.roads[a.road];
    const n = road.p.length / 2;
    const i1 = a.i0 + a.dir;
    const rider = !a.onWalk;
    let nRoad = a.road;
    let nI0 = i1;
    let nDir = a.dir;
    let corner = false;
    if (i1 <= 0 || i1 >= n - 1) {
      const self = a.road * 2 + (i1 <= 0 ? 0 : 1);
      let node = this.endNode[self];
      let ends = this.nodeEnds[node];
      if (ends.length < 2 && this.nodeHop[node] >= 0) {
        node = this.nodeHop[node];
        ends = this.nodeEnds[node];
      }
      corner = ends.length >= 3;
      const bit = 1 << a.kind;
      let total = 0;
      let chosen = -1;
      // Weighted reservoir pick, favoring straight on.
      for (const e of ends) {
        if (e === self) continue;
        const r = e >> 1;
        const end = e & 1;
        if (!(this.mask[r] & bit)) continue;
        if (rider && end === 1 && this.roads[r].o === 1) continue;
        const p = this.roads[r].p;
        const j = end === 0 ? 0 : p.length - 2;
        const k = end === 0 ? 2 : p.length - 4;
        const ex = p[k] - p[j];
        const ez = p[k + 1] - p[j + 1];
        const w = 1 + 1.5 * Math.max(0, (ex * a.dx + ez * a.dz) / (Math.hypot(ex, ez) || 1));
        total += w;
        if (this.rand(a) * total < w) chosen = e;
      }
      if (chosen >= 0) {
        nRoad = chosen >> 1;
        nDir = chosen & 1 ? -1 : 1;
        nI0 = chosen & 1 ? this.roads[nRoad].p.length / 2 - 1 : 0;
      } else {
        nDir = -a.dir;
      }
    }
    const p2 = this.roads[nRoad].p;
    const bx = p2[(nI0 + nDir) * 2] - p2[nI0 * 2];
    const bz = p2[(nI0 + nDir) * 2 + 1] - p2[nI0 * 2 + 1];
    const lenB = Math.max(Math.hypot(bx, bz), 1e-3);
    const ux = bx / lenB;
    const uz = bz / lenB;
    const l1 = a.side * this.latMagnitude(a, a.road);
    const mag2 = this.latMagnitude(a, nRoad);
    // Where the current offset line meets the next one: a = along current from its end, b = along next from its start.
    const solve = (l2: number, out: number[]) => {
      const qx = -uz * l2 + a.dz * l1;
      const qz = ux * l2 - a.dx * l1;
      const cross = a.dx * uz - a.dz * ux;
      if (Math.abs(cross) < PARALLEL) {
        out[0] = 0;
        out[1] = 0;
        return Math.hypot(qx, qz) * 0.5;
      }
      const det = -cross;
      out[0] = (-qx * uz + ux * qz) / det;
      out[1] = (a.dx * qz - a.dz * qx) / det;
      return Math.max(out[0], 0) + Math.max(-out[1], 0);
    };
    const ab = this.scratchA;
    let side2 = 1;
    let cross = false;
    if (rider) solve(mag2, ab);
    else {
      const right = solve(mag2, ab);
      const left = solve(-mag2, this.scratchB);
      side2 = right <= left ? 1 : -1;
      if (side2 < 0) {
        ab[0] = this.scratchB[0];
        ab[1] = this.scratchB[1];
      }
      cross = a.kind === Kind.Ped && corner && this.rand(a) < CROSS_CHANCE;
    }
    let trimA = ab[0];
    let trimB = ab[1];
    if (Math.abs(trimA) > MAX_TRIM || Math.abs(trimB) > MAX_TRIM || a.len + trimA < 0.1 * a.len || trimB > 0.9 * lenB) trimA = trimB = 0;
    a.nRoad = nRoad;
    a.nI0 = nI0;
    a.nDir = nDir;
    a.nLat = side2 * mag2;
    a.nSide = cross ? -side2 : side2;
    a.nCross = cross;
    a.nWait = a.kind === Kind.Ped && corner && this.rand(a) < CORNER_WAIT_CHANCE;
    a.switchAt = a.len + trimA;
    a.nStart = trimB;
  }

  private readonly scratchA = [0, 0];
  private readonly scratchB = [0, 0];

  private step(a: Agent, dt: number) {
    const dodging = a.leap > 0 || a.hold > 0;
    let forward = a.speed;
    if (a.wait > 0) {
      a.wait -= dt;
      forward = 0;
    } else if (dodging) forward = a.kind === Kind.Ped || a.kind === Kind.Robot ? 0 : forward * 0.5;
    const latTarget = a.side * this.latMagnitude(a, a.road);
    if (a.crossing && forward > 0) {
      // Cross the street square to the curb: mostly sideways.
      const dl = latTarget - a.lat;
      const stepL = a.speed * dt;
      a.lat = Math.abs(dl) <= stepL ? latTarget : a.lat + Math.sign(dl) * stepL;
      if (a.lat === latTarget) a.crossing = false;
      forward *= CROSS_FORWARD;
    } else {
      const dl = latTarget - a.lat;
      const stepL = Math.max(0.5, a.speed * LATERAL_RATE) * dt;
      a.lat = Math.abs(dl) <= stepL ? latTarget : a.lat + Math.sign(dl) * stepL;
    }
    a.moving = forward;
    a.s += forward * dt;
    for (let guard = 0; guard < 3 && a.s >= a.switchAt; guard++) {
      const carry = a.s - a.switchAt;
      const oldX = a.ax + a.dx * a.switchAt - a.dz * a.lat;
      const oldZ = a.az + a.dz * a.switchAt + a.dx * a.lat;
      const wait = a.nWait;
      this.setSegment(a, a.nRoad, a.nI0, a.nDir);
      a.side = a.nSide;
      a.lat = a.nLat;
      a.crossing = a.nCross;
      a.s = a.nStart;
      a.corrX += oldX - (a.ax + a.dx * a.s - a.dz * a.lat);
      a.corrZ += oldZ - (a.az + a.dz * a.s + a.dx * a.lat);
      this.planNext(a);
      if (wait) {
        a.wait = WAIT_TIME[0] + this.rand(a) * (WAIT_TIME[1] - WAIT_TIME[0]);
        break;
      }
      a.s += carry;
    }
    if (a.s > a.switchAt) a.s = a.switchAt;
    const decay = Math.exp(-dt * CORR_RATE);
    a.corrX *= decay;
    a.corrZ *= decay;
    a.x = a.ax + a.dx * a.s - a.dz * a.lat + a.corrX;
    a.z = a.az + a.dz * a.s + a.dx * a.lat + a.corrZ;
  }

  /** Dodge leaps, push-out from the taxi body, and near-miss reports. */
  private react(a: Agent, dt: number, car: CarState, speed: number, time: number) {
    const cp = car.position;
    const hx = car.heading.x;
    const hz = car.heading.z;
    const radius = AGENT_RADIUS[a.kind];
    const rx = a.px - cp.x;
    const rz = a.pz - cp.z;
    const near = rx * rx + rz * rz < DODGE_CHECK_RADIUS * DODGE_CHECK_RADIUS && Math.abs(a.py - cp.y) < CAR_REACH_Y + 1;

    if (near && speed > DODGE_MIN_SPEED && a.leap <= 0) {
      const vrx = car.velocity.x - a.dx * a.moving;
      const vrz = car.velocity.z - a.dz * a.moving;
      const vr2 = vrx * vrx + vrz * vrz;
      if (vr2 > 1) {
        const t = THREE.MathUtils.clamp((rx * vrx + rz * vrz) / vr2, 0, DODGE_LOOKAHEAD);
        const cx = rx - vrx * t;
        const cz = rz - vrz * t;
        if (t > 0 && Math.hypot(cx, cz) - CAR_HALF_WIDTH < DODGE_GAP) {
          const vr = Math.sqrt(vr2);
          const qx = -vrz / vr;
          const qz = vrx / vr;
          const lateral = cx * qx + cz * qz;
          // Dead ahead: leap toward the agent's own side of the street.
          let sign = Math.abs(lateral) < 0.2 ? Math.sign(-a.dz * a.lat * qx + a.dx * a.lat * qz) || 1 : Math.sign(lateral);
          let leapDist = THREE.MathUtils.clamp(CAR_HALF_WIDTH + DODGE_CLEARANCE + radius - Math.abs(lateral), DODGE_MIN_LEAP, DODGE_MAX_LEAP);
          // Frontage walls stand at the back of the sidewalk: with no room there, dive across the taxi's bow instead.
          const out = Math.sign(a.lat) || 1;
          const outward = (-a.dz * qx + a.dx * qz) * out * sign * leapDist + (-a.dz * a.offX + a.dx * a.offZ) * out;
          const room = this.roads[a.road].w / 2 + this.sidewalk[a.road] + DODGE_WALL_SLACK - Math.abs(a.lat);
          if (outward > room) {
            sign = -sign;
            leapDist = Math.min(CAR_HALF_WIDTH + DODGE_CLEARANCE + radius + Math.abs(lateral), DODGE_MAX_DIVE);
          }
          a.tgtX = a.offX + qx * sign * leapDist;
          a.tgtZ = a.offZ + qz * sign * leapDist;
          a.leap = DODGE_LEAP_TIME;
          a.hold = DODGE_HOLD;
          a.hopT = 0;
          // Tilt away: + roll leans toward the agent's local -x.
          const localX = Math.cos(a.yaw) * qx * sign - Math.sin(a.yaw) * qz * sign;
          a.roll = -Math.sign(localX || 1) * DODGE_ROLL;
          a.wait = 0;
        }
      }
    }

    if (a.leap > 0 || a.hold > 0) {
      const k = 1 - Math.exp(-dt * DODGE_SNAP);
      a.offX += (a.tgtX - a.offX) * k;
      a.offZ += (a.tgtZ - a.offZ) * k;
      if (a.leap > 0) a.leap -= dt;
      else a.hold -= dt;
    } else {
      const k = 1 - Math.exp(-dt * DODGE_RETURN_RATE);
      a.offX -= a.offX * k;
      a.offZ -= a.offZ * k;
    }
    if (a.hopT < 1) a.hopT = Math.min(1, a.hopT + dt / (DODGE_LEAP_TIME * 1.4));
    const dodging = a.leap > 0 || a.hold > 0;
    a.up += ((dodging ? 1 : 0) - a.up) * Math.min(1, dt * (dodging ? 18 : 4));
    if (!dodging) a.roll -= a.roll * Math.min(1, dt * 6);

    a.px = a.x + a.offX;
    a.pz = a.z + a.offZ;
    a.py = this.groundY(a.px, a.pz);
    if (!near) return;

    // Never inside the taxi: push out along the shallower axis, and keep the offset.
    const ox = a.px - cp.x;
    const oz = a.pz - cp.z;
    const lon = ox * hx + oz * hz;
    const lat = -ox * hz + oz * hx;
    const limX = CAR_HALF_WIDTH + radius;
    const limZ = CAR_HALF_LENGTH + radius;
    if (Math.abs(lat) < limX && Math.abs(lon) < limZ && Math.abs(a.py - cp.y) < CAR_REACH_Y) {
      const penX = limX - Math.abs(lat);
      const penZ = limZ - Math.abs(lon);
      let sx: number;
      let sz: number;
      if (penX <= penZ) {
        const s = (lat >= 0 ? 1 : -1) * penX;
        sx = -hz * s;
        sz = hx * s;
      } else {
        const s = (lon >= 0 ? 1 : -1) * penZ;
        sx = hx * s;
        sz = hz * s;
      }
      a.offX += sx;
      a.offZ += sz;
      a.tgtX = a.offX;
      a.tgtZ = a.offZ;
      a.hold = Math.max(a.hold, 0.6);
      a.px += sx;
      a.pz += sz;
      a.py = this.groundY(a.px, a.pz);
    }

    // Near miss: measured against where the agent was walking, so the leap is the reward.
    if (speed > NEAR_MISS_SPEED && time - a.lastMiss > NEAR_MISS_COOLDOWN) {
      const bx = a.x - cp.x;
      const bz = a.z - cp.z;
      const blon = bx * hx + bz * hz;
      const blat = -bx * hz + bz * hx;
      if (Math.abs(blon) < CAR_HALF_LENGTH + radius && Math.abs(blat) - CAR_HALF_WIDTH < NEAR_MISS_GAP) {
        a.lastMiss = time;
        a.miss.id = a.id;
        this.nearMisses.push(a.miss);
      }
    }
  }

  private animate(a: Agent, dt: number) {
    const target = Math.atan2(a.dx, a.dz);
    let d = target - a.yaw;
    d -= Math.round(d / (Math.PI * 2)) * Math.PI * 2;
    a.yaw += d * Math.min(1, dt * TURN_RATE);
    const walking = a.moving > 0.05 && a.leap <= 0;
    if (a.kind === Kind.Ped) {
      if (walking) a.phase += (dt * a.moving * Math.PI) / STRIDE;
      const jog = a.look === Look.Jogger;
      a.legAmp += ((walking ? (jog ? 0.8 : 0.5) : 0) - a.legAmp) * Math.min(1, dt * 8);
      a.armAmp += ((walking ? (jog ? 0.9 : 0.4) : 0) - a.armAmp) * Math.min(1, dt * 8);
    } else if (a.kind === Kind.Cyclist) {
      if (a.moving > 0.05) a.phase += dt * a.moving * 1.6;
      a.legAmp = 0.35;
      a.armAmp = 0;
    } else if (a.kind === Kind.Scooter) {
      a.phase = Math.PI / 2;
      a.legAmp = 0.22;
      a.armAmp = 0;
    }
  }

  // ---------------------------------------------------------------- drawing

  private hop(a: Agent) {
    return a.hopT < 1 ? 4 * DODGE_HOP * a.hopT * (1 - a.hopT) : 0;
  }

  private writeHuman(a: Agent, i: number) {
    let lift = 0;
    let pitch = 0;
    let bob = 0;
    let back = 0;
    if (a.kind === Kind.Ped) {
      bob = Math.abs(Math.sin(a.phase)) * 0.06 * (a.legAmp / 0.5);
      pitch = a.look === Look.Jogger ? 0.08 : 0;
    } else if (a.kind === Kind.Scooter) {
      lift = 0.15;
      pitch = 0.06;
    } else {
      // Hips over the saddle: the forward lean pivots at the feet, so start further back.
      lift = 0.1;
      pitch = 0.3;
      back = 0.45;
    }
    const o = this.dummy;
    o.position.set(a.px - Math.sin(a.yaw) * back, a.py + lift + bob + this.hop(a), a.pz - Math.cos(a.yaw) * back);
    o.rotation.set(pitch, a.yaw, a.roll, 'YXZ');
    o.scale.setScalar(a.scale);
    o.updateMatrix();
    this.humans.setMatrixAt(i, o.matrix);
    const color = this.humans.instanceColor!.array as Float32Array;
    color[i * 3] = a.shirtR;
    color[i * 3 + 1] = a.shirtG;
    color[i * 3 + 2] = a.shirtB;
    const anim = this.humanAnim.array as Float32Array;
    anim[i * 4] = a.phase;
    anim[i * 4 + 1] = a.legAmp;
    anim[i * 4 + 2] = a.up;
    anim[i * 4 + 3] = a.armAmp;
    const pa = this.humanPalA.array as Float32Array;
    pa[i * 4] = a.pants;
    pa[i * 4 + 1] = a.skin;
    pa[i * 4 + 2] = a.hair;
    pa[i * 4 + 3] = a.badge;
    const pb = this.humanPalB.array as Float32Array;
    pb[i * 4] = a.hat < 0 ? -1 : a.hat;
    pb[i * 4 + 1] = a.bag;
    pb[i * 4 + 2] = a.legBase;
    pb[i * 4 + 3] = a.armBase;
  }

  private writeVehicle(a: Agent, i: number) {
    const o = this.dummy;
    o.position.set(a.px, a.py + this.hop(a), a.pz);
    o.rotation.set(0, a.yaw, a.roll * (a.kind === Kind.Robot ? 0.5 : 1), 'YXZ');
    o.scale.setScalar(1);
    o.updateMatrix();
    this.vehicles.setMatrixAt(i, o.matrix);
    const color = this.vehicles.instanceColor!.array as Float32Array;
    color[i * 3] = a.frameR;
    color[i * 3 + 1] = a.frameG;
    color[i * 3 + 2] = a.frameB;
    const anim = this.vehicleAnim.array as Float32Array;
    anim[i * 4] = 0;
    anim[i * 4 + 1] = 0;
    anim[i * 4 + 2] = 0;
    anim[i * 4 + 3] = a.kind;
  }
}
