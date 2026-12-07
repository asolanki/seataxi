import * as THREE from 'three';
import type { Districts } from './districts';
import { FLAG, InstanceSet, POSE, STREETLIFE_UNIFORMS, blobMesh, humanFarGeometry, humanGeometry, packLook, rigMaterial, rigMesh, vehicleGeometry } from './streetlife-rig';
import type { CrowdLine } from './map';
import type { HeightSampler } from './streamtiles';
import { LIFE_CELL, LIFE_SHARED, type DistrictTables } from './tables';

/**
 * Someone the taxi met this frame. `pass`: it went by within PASS_GAP of their own path and would
 * have missed. `jump`: they leapt clear and the taxi would have missed them anyway. `hit`: they
 * leapt clear of a taxi that would have hit them (the swept body crossed where they were going).
 */
export type Encounter = 'pass' | 'jump' | 'hit';
/**
 * Where they were when it happened, from the street they walk: a crossing that started at a
 * corner (`crosswalk`) or mid-block (`jaywalk`), stepping off the kerb into the roadway as the
 * taxi came (`kerb`: on the sidewalk or plaza when they saw it, in the roadway where it would
 * have hit them), their sidewalk, a pedestrian or living street (`plaza`), or riding in the
 * roadway (`road`: scooters and bikes at the road edge).
 */
export type Footing = 'crosswalk' | 'jaywalk' | 'kerb' | 'sidewalk' | 'plaza' | 'road';
export interface PersonEvent { id: number; label: string; event: Encounter; where: Footing }

export interface StreetLifeMix {
  /** Target counts kept alive around the taxi (within ~220 m). */
  pedestrians: number;
  scooters: number;
  cyclists: number;
  robots: number;
  /** 0..1: share of pedestrians drawn as the night crowd (Capitol Hill bar scene) vs daytime (lanyards, tourists). */
  night: number;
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
/** Pool size per kind; mix counts are clamped to these (pedestrians also take a busy street's crowd and the stall lines). */
const CAPACITY = [700, 60, 60, 40];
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

// ---- crowds where the streets are busy ----
/**
 * A road's busyness (its footfall per 100 m: shops, food, markets; scripts/lib/footfall.ts) at
 * which it pulls BUSY_PULL times a quiet street's walkers to it.
 */
const BUSY_FULL = 40;
const BUSY_PULL = 10;
/**
 * The crowd the busy streets around the taxi add: this many walkers per metre of a road at full
 * busyness, SHARED_GAIN times as many on a shared street, thinning to CROWD_EDGE of that at the
 * ring's edge (what the camera sees is near), at most CROWD_MAX.
 */
const CROWD_DENSITY = 0.12;
const SHARED_GAIN = 5;
const CROWD_EDGE = 0.25;
const CROWD_MAX = 400;
/** At night the crowds thin to this share (the stall lines too), never to nobody. */
const CROWD_NIGHT = 0.4;
/** The busy streets around the taxi are re-measured this often (s). */
const CROWD_EVERY = 0.5;
/** Out of the camera's sight, a refill may appear this close (m) to the taxi. */
const HIDDEN_MIN_RADIUS = 25;
/** On a road at full busyness, this many more stop to look, and cross mid-block. */
const BUSY_STANDER = 0.3;
const BUSY_JAYWALK = 0.35;

// ---- shared streets (LIFE_SHARED: living and pedestrian streets, busy alleys) ----
/** Every few seconds (s) a walker there picks a new line across the street, and may drift over to the far side or stop. */
const WANDER_TIME: [number, number] = [3, 9];
const WANDER_CROSS = 0.3;
const WANDER_STOP = 0.15;
/** Crossing a shared street keeps this share of walking pace: diagonally, not square to the kerb. */
const SHARED_CROSS_FORWARD = 0.75;

// ---- lines at the Dick's windows and the Market's stalls ----
/** People stand this far apart in a line, the first this far from the glass. */
const QUEUE_SPACING = 0.8;
const QUEUE_FIRST = 0.45;
/** Browsers along a stall row or a wall stand in groups (sizes drawn from this list), BROWSE_MATE apart within one, BROWSE_GAP between. */
const BROWSE_GROUP = [1, 2, 2, 2, 3, 3, 4];
const BROWSE_MATE = 0.6;
const BROWSE_GAP: [number, number] = [1.1, 2.4];
/** Slots per line (one bit each in a 32-bit mask); a longer stall row is cut into several. */
const QUEUE_MAX = 16;
/** Share of each line filled at noon; the rest fills in with the night (Dick's is open to 2 AM). */
const QUEUE_DAY = 0.45;
/** Share of a stall line filled by day; at night, CROWD_NIGHT of it. */
const STALL_DAY = 0.85;
/** Line spots filled per frame once the city is populated. */
const QUEUE_PER_FRAME = 2;

// ---- movement ----
const SPEED: [number, number][] = [[1.1, 1.55], [5.5, 6.6], [4.5, 5.5], [1.5, 1.7]];
const JOG_SPEED: [number, number] = [2.7, 3.4];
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
/**
 * Jaywalking: on entering a sidewalk segment longer than twice JAYWALK_END, a pedestrian may
 * cross it mid-block, at least JAYWALK_END from either end.
 */
const JAYWALK_CHANCE = 0.04;
const JAYWALK_END = 12;

// ---- the taxi ----
const CAR_HALF_WIDTH = 0.95;
const CAR_HALF_LENGTH = 2.15;
/** The taxi's body centre rides this high (m) over the road under its wheels (car.ts: mounts 0.15 m under it, 0.83 m rays, ~0.09 m sag). */
const CAR_RIDE = 0.9;
/**
 * Feet within this (m) of the road under the taxi are on its surface: only there can it reach
 * them. A street under or over the freeway it drives, or beside it on a bank or down in its cut,
 * is not; a taxi in the air this high clears their heads.
 */
const SAME_SURFACE = 1.2;
const AGENT_RADIUS = [0.3, 0.45, 0.5, 0.45];

/** Someone whose feet are at height `feet` stands on the surface the taxi (body centre at `carY`) drives on. */
export const sameSurface = (feet: number, carY: number) => Math.abs(feet + CAR_RIDE - carY) < SAME_SURFACE;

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

// ---- encounters ----
/** Close passes count from this taxi speed (18 mph, where bounties start). */
const PASS_SPEED = 8;
/** A close pass: the gap between the body's side and the person, along their own path (m). */
const PASS_GAP = 1;
const PASS_COOLDOWN = 5;
/** "Would have hit": the body plus the person's radius plus this (m) reaches their path. */
const HIT_MARGIN = 0.1;
/** How long after a leap their undodged path is watched for the taxi's body (s). */
const GHOST_TIME = DODGE_LOOKAHEAD + 0.5;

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
const BACKPACK = [0x1f2226, 0x2b2f36, 0x3a4a5c, 0x4a3a2a];
const LIME = 0x5fd400;
const SCOOTER_HELMET = [0x222222, 0xffffff, LIME];
const BIKE_HELMET = [0xffffff, 0x222222, 0xff4f2a, 0x2a9df4];
/** Seattle layers: fleece and puffer vests (the tech uniform) and rain shells. */
const FLEECE = [0x1f2a3d, 0x2b2b2e, 0x4a5240, 0x5b6470, 0x2e4057, 0x6b3a2a];
const SHELL = [0x1d6b6b, 0xe2672a, 0x24272c, 0xd6b52a, 0xb3322b, 0x3b5f8a, 0x4a5240];
const BEANIE = [0x2b2b2e, 0x6b3a2a, 0xc23b3b, 0x2e4057, 0xd6b52a, 0x4a5240, 0xe9e0c9];
const UMBRELLA = [0x1a1a1e, 0xc23b3b, 0x2a9df4, 0xf2c230, 0x69be28, 0x002244, 0x7b4bd6];

/** Agents farther than this from the camera draw as the low-detail figure. */
const LOD_RADIUS = 40;
/** Off screen and farther than this (m) from the taxi, an agent is not drawn and is simulated only every THIN_STEP s. */
const SIM_NEAR = 35;
const THIN_STEP = 0.25;
/** Radius (m) of the sphere about an agent's waist tested against the camera's view. */
const VIEW_RADIUS = 1.6;
/** Taxi speeds (m/s) over which heads start, then fully, turning to look at it. */
const LOOK_SPEED: [number, number] = [2, 7];
/** Blob shadow half sizes (width, length) per kind. */
const BLOB: [number, number][] = [[0.34, 0.34], [0.3, 0.55], [0.32, 0.85], [0.42, 0.5]];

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
  /** This crossing started mid-block (jaywalking), not at a corner. */
  jay = false;
  /** Distance along the segment where a planned jaywalk starts; -1 for none. */
  jayAt = -1;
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
  /** Path velocity over the last frame (m/s). */
  vx = 0;
  vz = 0;
  px = 0;
  pz = 0;
  py = 0;
  yaw = 0;
  lastMiss = -1e9;
  // Ghost: where they would have gone had they not leapt, watched for GHOST_TIME after a leap.
  gx = 0;
  gz = 0;
  gvx = 0;
  gvz = 0;
  /** Seconds left to watch the ghost; 0 when there is none. */
  gT = 0;
  /** The taxi went by within PASS_GAP while the ghost was still being watched. */
  gPass = false;
  /** They were off the roadway (sidewalk or plaza) when the leap started. */
  gKerb = false;
  // Looks: colours are sRGB 0xRRGGBB, the outfit word is packLook (see streetlife-rig.ts).
  phase = 0;
  legAmp = 0;
  top = 0;
  pants = 0;
  skin = 0;
  hair = 0;
  hat = 0;
  gear = 0;
  accent = 0;
  outfit = 0;
  frame = 0;
  readonly passEvent: PersonEvent = { id: 0, label: '', event: 'pass', where: 'road' };
  readonly leapEvent: PersonEvent = { id: 0, label: '', event: 'jump', where: 'road' };
  /** The window line this agent stands in (-1: none), and its place in it. */
  queue = -1;
  slot = 0;
  /** On a shared street (LIFE_SHARED): walkers wander across it. */
  shared = false;
  /** Seconds to the next wander on a shared street, and this one's offset from its group's line across it. */
  wander = 0;
  edgeOff = 0;
  /** Standing with a group: the way they face (toward its middle); NaN otherwise. */
  faceYaw = NaN;
  /** Seconds of simulation owed while thinned off screen. */
  lag = 0;
}

const pick = <T>(list: readonly T[]) => list[Math.floor(Math.random() * list.length)];
const range = (r: readonly [number, number]) => r[0] + Math.random() * (r[1] - r[0]);
const chance = (p: number) => Math.random() < p;

/**
 * Street life: pedestrians on the sidewalks (daytime lanyards and tourists, or the Capitol Hill
 * night crowd), Lime scooters and cyclists at the road edge, and six-wheeled delivery robots,
 * kept alive in a ring around the taxi. Agents walk the real street polylines at sidewalk or
 * bike-lane offsets, turn corners onto connected roads, wait at crossings (now and then cross
 * mid-block), and comedically leap out of the taxi's way — they can't be hit and have no
 * colliders. Each leap is judged against where they would have gone had they not leapt: see
 * `encounters`. Busy streets (their footfall: shops, food, markets, from the map's tables) draw
 * more of the walkers, add a crowd by the metre of them around the taxi, and see more people stop
 * and cross mid-block; thinner at night. On a shared street (living and pedestrian streets, busy
 * alleys: LIFE_SHARED) people walk anywhere across it, wander from side to side, cross on the
 * diagonal and stand in it, mostly in twos and threes. Near a Dick's, some of the pedestrians
 * stand in line at its windows, the line growing toward 2 AM; at the Market they queue and browse
 * in groups at the stalls by day. Four instanced draws (people, distant people past LOD_RADIUS,
 * vehicles, blob shadows); limbs, glances and rain gear are posed in the vertex shader, so the
 * per-agent CPU work is the simulation plus a few float writes, and only for what the camera sees
 * or the taxi can reach: the rest is thinned to a few steps a second and not drawn. The walking
 * graph and spawn grid are the loaded districts' tables (src/tables.ts, built with the map): an
 * agent keeps its road by global id and leaves with it.
 */
export class StreetLife {
  /** Close passes and resolved leaps this frame (see PersonEvent). Reset each update. */
  readonly encounters: PersonEvent[] = [];

  /** A district left, maybe with roads agents are on: drop those before the next step. */
  private reap = false;

  private readonly pools: Agent[][];
  private readonly live = [0, 0, 0, 0];
  private readonly target = [0, 0, 0, 0];
  /** This frame's targets: the shift's, pedestrians plus the crowd and the lines around the taxi. */
  private readonly want = [0, 0, 0, 0];
  /** Walkers the busy streets around the taxi add, and when they are next measured (s). */
  private crowd = 0;
  private crowdClock = 0;
  /**
   * The busy stretches around the taxi (a district and a segment, its first point), with the
   * running total of the walkers each draws: spawnCrowd picks one in proportion.
   */
  private crowdDist: DistrictTables[] = [];
  private crowdSeg = new Int32Array(1024);
  private crowdSum = new Float64Array(1024);
  private crowdN = 0;
  private night = 0;
  private nextId = 1;
  private hasCar = false;
  private readonly lastCar = new THREE.Vector3();
  /** This frame's camera: what it sees is drawn and simulated in full. */
  private readonly view = new THREE.Frustum();
  private readonly viewMatrix = new THREE.Matrix4();
  private readonly viewSphere = new THREE.Sphere(new THREE.Vector3(), VIEW_RADIUS);
  private readonly eye = new THREE.Vector3();

  private readonly near: InstanceSet;
  private readonly far: InstanceSet;
  private readonly vehicles: InstanceSet;
  private readonly blobs: InstanceSet;

  /**
   * The lines people stand in: a Dick's window line (`late`: it grows toward 2 AM) or a stall
   * row's queue or browsers (busiest by day). The line's start, unit direction along it, the way
   * its people face, and its places (along it and off it, m) in the order they fill.
   */
  private readonly queues: { hx: number; hz: number; dx: number; dz: number; slots: number; fx: number; fz: number; late: boolean; along: Float32Array; off: Float32Array }[] = [];
  /** Per line, a bit per occupied slot. */
  private readonly queueTaken: Uint32Array;

  constructor(
    scene: THREE.Scene,
    private readonly districts: Districts,
    private readonly terrain: HeightSampler,
    gradient: THREE.Texture,
    /** Lines at order windows, [headX, headZ, tailX, tailZ] each (the map's Dick's sites). */
    queues: readonly number[][] = [],
    /** Where people stand at the Market's stalls and walls (the map's hero records). */
    crowds: readonly CrowdLine[] = [],
  ) {
    const inLine = (n: number) => Float32Array.from({ length: n }, (_, i) => i * QUEUE_SPACING);
    for (const [hx, hz, tx, tz] of queues) {
      const len = Math.hypot(tx - hx, tz - hz) || 1;
      const dx = (tx - hx) / len, dz = (tz - hz) / len;
      const slots = Math.min(QUEUE_MAX, Math.floor((len - QUEUE_FIRST) / QUEUE_SPACING) + 1);
      this.queues.push({ hx: hx + dx * QUEUE_FIRST, hz: hz + dz * QUEUE_FIRST, dx, dz, slots, fx: -dx, fz: -dz, late: true, along: inLine(slots), off: new Float32Array(slots) });
    }
    for (const { line: [ax, az, bx, bz], kind, face } of crowds) {
      const len = Math.hypot(bx - ax, bz - az);
      const dx = (bx - ax) / len, dz = (bz - az) / len;
      if (kind === 'queue') {
        // One line from its head, facing it.
        const slots = Math.min(QUEUE_MAX, Math.max(1, Math.floor(len / QUEUE_SPACING)));
        const head = QUEUE_SPACING / 2;
        this.queues.push({ hx: ax + dx * head, hz: az + dz * head, dx, dz, slots, fx: -dx, fz: -dz, late: false, along: inLine(slots), off: new Float32Array(slots) });
        continue;
      }
      // Browsers: groups of one to four along the row, each person [along, off].
      const groups: number[][] = [];
      for (let s = BROWSE_GAP[0] / 2; ; ) {
        const size = pick(BROWSE_GROUP);
        if (s + (size - 1) * BROWSE_MATE > len) break;
        const group: number[] = [];
        for (let m = 0; m < size; m++) group.push(s + m * BROWSE_MATE, (Math.random() - 0.5) * 0.5);
        groups.push(group);
        s += (size - 1) * BROWSE_MATE + range(BROWSE_GAP);
      }
      // Lines of whole groups, at most QUEUE_MAX people each, filling group by group spread out along the row (golden-ratio order).
      for (let g = 0; g < groups.length; ) {
        const take: number[][] = [];
        for (let n = 0; g < groups.length && n + groups[g].length / 2 <= QUEUE_MAX; g++) {
          n += groups[g].length / 2;
          take.push(groups[g]);
        }
        const places = take.map((_, k) => k).sort((i, j) => ((i * 0.618034) % 1) - ((j * 0.618034) % 1)).flatMap((k) => take[k]);
        const slots = places.length / 2;
        this.queues.push({
          hx: ax, hz: az, dx, dz, slots, fx: face[0], fz: face[1], late: false,
          along: Float32Array.from({ length: slots }, (_, i) => places[i * 2]), off: Float32Array.from({ length: slots }, (_, i) => places[i * 2 + 1]),
        });
      }
    }
    this.queueTaken = new Uint32Array(this.queues.length);

    this.pools = CAPACITY.map((cap) => Array.from({ length: cap }, () => new Agent()));
    districts.onChange((_, attached) => {
      if (!attached) this.reap = true;
    });

    const material = rigMaterial(gradient, true);
    const humanLayout = { iPos: 4, iAnim: 4, iPalA: 4, iPalB: 4 };
    this.near = new InstanceSet(rigMesh(humanGeometry().geometry, material, 'streetlife-people'), humanLayout, HUMAN_CAPACITY);
    this.far = new InstanceSet(rigMesh(humanFarGeometry().geometry, material, 'streetlife-people-far'), humanLayout, HUMAN_CAPACITY);
    this.vehicles = new InstanceSet(rigMesh(vehicleGeometry(), rigMaterial(gradient, false), 'streetlife-vehicles'), { iPos: 4, iVeh: 4 }, VEHICLE_CAPACITY);
    this.blobs = new InstanceSet(blobMesh(), { iBlob: 4, iBlobSize: 2 }, HUMAN_CAPACITY + CAPACITY[Kind.Robot]);
    scene.add(this.near.mesh, this.far.mesh, this.vehicles.mesh, this.blobs.mesh);
  }

  setMix(mix: StreetLifeMix) {
    const counts = [mix.pedestrians, mix.scooters, mix.cyclists, mix.robots];
    for (let k = 0; k < 4; k++) this.want[k] = this.target[k] = Math.max(0, Math.min(CAPACITY[k], Math.round(counts[k])));
    this.night = THREE.MathUtils.clamp(mix.night, 0, 1);
  }

  /** Step and draw everyone; `camera` is this frame's (what it sees is drawn and simulated in full). */
  update(dt: number, car: CarState, time: number, camera: THREE.Camera) {
    dt = Math.min(dt, 0.1);
    if (this.reap) this.reapDead();
    this.encounters.length = 0;
    this.view.setFromProjectionMatrix(this.viewMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    this.eye.setFromMatrixPosition(camera.matrixWorld);
    const cp = car.position;
    const fresh = !this.hasCar || Math.hypot(cp.x - this.lastCar.x, cp.z - this.lastCar.z) > TELEPORT_DISTANCE;
    this.hasCar = true;
    this.lastCar.copy(cp);
    if (fresh) {
      this.live.fill(0);
      this.queueTaken.fill(0);
      this.crowdClock = 0;
    }
    this.crowdClock -= dt;
    if (this.crowdClock <= 0) {
      this.crowdClock = CROWD_EVERY;
      this.measureCrowd(cp);
    }
    this.want[Kind.Ped] = Math.min(CAPACITY[Kind.Ped], this.target[Kind.Ped] + this.crowd + this.lineWant(cp));
    // The crowd's share of the walkers spawns on the busy streets, by the metre (spawnCrowd).
    const crowdShare = this.crowd / Math.max(1, this.target[Kind.Ped] + this.crowd);

    for (let k = 0; k < 4; k++) {
      const pool = this.pools[k];
      // Despawn the far ones, then trim down to the target from the far end.
      for (let i = this.live[k] - 1; i >= 0; i--) {
        const a = pool[i];
        if ((a.x - cp.x) ** 2 + (a.z - cp.z) ** 2 > DESPAWN_RADIUS * DESPAWN_RADIUS) this.despawn(k, i);
      }
      if (this.live[k] > this.want[k]) this.despawn(k, this.farthest(k, cp));
      if (k === Kind.Ped) this.fillQueues(cp, fresh);
      // The first fill fills to the target at once, from right by the taxi.
      const budget = fresh ? this.want[k] : SPAWN_PER_FRAME;
      const minR = fresh ? INITIAL_MIN_RADIUS : SPAWN_MIN_RADIUS;
      for (let s = 0; s < budget && this.live[k] < this.want[k]; s++) {
        if (!(k === Kind.Ped && Math.random() < crowdShare ? this.spawnCrowd(car, minR) : this.spawn(k as Kind, car, minR))) break;
      }
    }

    const speed = Math.hypot(car.velocity.x, car.velocity.z);
    STREETLIFE_UNIFORMS.slTaxi.value.set(cp.x, cp.y, cp.z, THREE.MathUtils.smoothstep(speed, LOOK_SPEED[0], LOOK_SPEED[1]));
    const eye = this.eye;
    let n = 0;
    let f = 0;
    let v = 0;
    let b = 0;
    for (let k = 0; k < 4; k++) {
      const pool = this.pools[k];
      for (let i = 0; i < this.live[k]; i++) {
        const a = pool[i];
        const seen = this.inView(a.px, a.py, a.pz);
        let t = dt;
        if (!seen && (a.px - cp.x) ** 2 + (a.pz - cp.z) ** 2 > SIM_NEAR * SIM_NEAR) {
          // Out of sight and out of the taxi's reach: a step every THIN_STEP, and nothing to draw.
          a.lag += dt;
          if (a.lag < THIN_STEP) continue;
          t = a.lag;
        } else t += a.lag;
        a.lag = 0;
        if (a.queue < 0) this.step(a, t);
        this.react(a, t, car, speed, time);
        this.animate(a, t);
        if (!seen) continue;
        const hop = a.hopT < 1 ? 4 * DODGE_HOP * a.hopT * (1 - a.hopT) : 0;
        if (k !== Kind.Robot) {
          if ((a.px - eye.x) ** 2 + (a.pz - eye.z) ** 2 > LOD_RADIUS * LOD_RADIUS) this.writeHuman(a, this.far, f++, hop);
          else this.writeHuman(a, this.near, n++, hop);
        }
        if (k !== Kind.Ped) this.writeVehicle(a, v++, hop);
        this.writeBlob(a, b++, hop);
      }
    }
    this.near.commit(n);
    this.far.commit(f);
    this.vehicles.commit(v);
    this.blobs.commit(b);
  }

  /** A sphere about the waist of someone standing at (x, y, z) is in the camera's view. */
  private inView(x: number, y: number, z: number) {
    this.viewSphere.center.set(x, y + 0.9, z);
    return this.view.intersectsSphere(this.viewSphere);
  }

  // ---------------------------------------------------------------- the walking graph
  // Roads by global id (loaded ones only); a walking node in the district its id names (src/tables.ts).

  /** Sidewalk width per side (m). */
  private sidewalk(road: number) {
    const ref = this.districts.roadRef[road];
    return this.districts.tables[ref >>> 16]!.life.sidewalk[ref & 0xffff];
  }

  /** 0..1: how busy a road is (its footfall, scripts/lib/footfall.ts), full at BUSY_FULL. */
  private busy(road: number) {
    const ref = this.districts.roadRef[road];
    return Math.min(1, this.districts.tables[ref >>> 16]!.life.busy[ref & 0xffff] / BUSY_FULL);
  }

  /**
   * The busy streets around the taxi: every walked stretch in the ring with footfall, as a running
   * total of the walkers it draws (CROWD_DENSITY per metre at full busyness, SHARED_GAIN times that
   * on a shared street) for spawnCrowd, and their sum, thinner at night, as the crowd.
   */
  private measureCrowd(cp: THREE.Vector3) {
    let n = 0;
    let total = 0;
    const r2 = KEEP_RADIUS * KEEP_RADIUS;
    const c0x = Math.floor((cp.x - KEEP_RADIUS) / LIFE_CELL), c1x = Math.floor((cp.x + KEEP_RADIUS) / LIFE_CELL);
    const c0z = Math.floor((cp.z - KEEP_RADIUS) / LIFE_CELL), c1z = Math.floor((cp.z + KEEP_RADIUS) / LIFE_CELL);
    for (let cz = c0z; cz <= c1z; cz++) {
      const nz = Math.max(cz * LIFE_CELL, Math.min(cp.z, (cz + 1) * LIFE_CELL)) - cp.z;
      for (let cx = c0x; cx <= c1x; cx++) {
        const nx = Math.max(cx * LIFE_CELL, Math.min(cp.x, (cx + 1) * LIFE_CELL)) - cp.x;
        if (nx * nx + nz * nz > r2) continue;
        // Each cell from the loaded district holding it.
        const d = this.districts.at((cx + 0.5) * LIFE_CELL, (cz + 0.5) * LIFE_CELL);
        const grid = d?.life.grid;
        const c = grid ? grid.cell(cx, cz) : -1;
        if (c < 0) continue;
        const { mask, busy } = d!.life;
        const p = d!.pts;
        const near = 1 - (1 - CROWD_EDGE) * Math.min(1, Math.hypot((cx + 0.5) * LIFE_CELL - cp.x, (cz + 0.5) * LIFE_CELL - cp.z) / KEEP_RADIUS);
        for (let i = grid!.start[c]; i < grid!.start[c + 1]; i++) {
          const seg = grid!.items[i];
          const road = d!.point[seg];
          if (!busy[road] || !(mask[road] & (1 << Kind.Ped))) continue;
          const j = seg * 2;
          // A long segment is listed in every cell it crosses: a cell's worth of it in each.
          const len = Math.min(LIFE_CELL, Math.hypot(p[j + 2] - p[j], p[j + 3] - p[j + 1]));
          total += len * near * Math.min(1, busy[road] / BUSY_FULL) * (mask[road] & LIFE_SHARED ? SHARED_GAIN : 1);
          if (n === this.crowdSeg.length) {
            const seg2 = new Int32Array(n * 2);
            const sum2 = new Float64Array(n * 2);
            seg2.set(this.crowdSeg);
            sum2.set(this.crowdSum);
            this.crowdSeg = seg2;
            this.crowdSum = sum2;
          }
          this.crowdDist[n] = d!;
          this.crowdSeg[n] = seg;
          this.crowdSum[n++] = total;
        }
      }
    }
    this.crowdN = n;
    this.crowd = Math.round(Math.min(CROWD_MAX, total * CROWD_DENSITY) * (1 - (1 - CROWD_NIGHT) * this.night));
  }

  /** Share of a line's places taken now: a Dick's line longer toward 2 AM, a stall line by day. */
  private lineShare(late: boolean) {
    return late ? QUEUE_DAY + (1 - QUEUE_DAY) * this.night : STALL_DAY * (1 - (1 - CROWD_NIGHT) * this.night);
  }

  /** People the lines near the taxi want now. */
  private lineWant(cp: THREE.Vector3) {
    let want = 0;
    for (const line of this.queues) {
      if ((line.hx - cp.x) ** 2 + (line.hz - cp.z) ** 2 > KEEP_RADIUS * KEEP_RADIUS) continue;
      want += Math.round(line.slots * this.lineShare(line.late));
    }
    return want;
  }

  /** Bit `1 << Kind` set when that kind may use the road (scripts/lib/tables.ts lifeTables). */
  private mask(road: number) {
    const ref = this.districts.roadRef[road];
    return this.districts.tables[ref >>> 16]!.life.mask[ref & 0xffff];
  }

  /** The walking node at a road end (end 0 = its first point), or -1. */
  private walkingNode(road: number, end: number) {
    const ref = this.districts.roadRef[road];
    return this.districts.tables[ref >>> 16]!.life.endNode[(ref & 0xffff) * 2 + end];
  }

  /** Drop the agents on, or about to turn onto, a road that has left (window lines walk no road), and the busy stretches measured on it. */
  private reapDead() {
    this.reap = false;
    this.crowdN = 0;
    this.crowdClock = 0;
    const ref = this.districts.roadRef;
    for (let k = 0; k < 4; k++) {
      const pool = this.pools[k];
      for (let i = this.live[k] - 1; i >= 0; i--) {
        const a = pool[i];
        if (a.queue < 0 && (ref[a.road] < 0 || ref[a.nRoad] < 0)) this.despawn(k, i);
      }
    }
  }

  // ---------------------------------------------------------------- pool

  private despawn(kind: number, i: number) {
    const pool = this.pools[kind];
    const last = --this.live[kind];
    const a = pool[i];
    if (a.queue >= 0) this.queueTaken[a.queue] &= ~(1 << a.slot);
    a.queue = -1;
    pool[i] = pool[last];
    pool[last] = a;
  }

  /**
   * Keep the lines near the taxi stood up: the Dick's windows longer the later it gets, the
   * Market's stalls fuller by day (queues from the counter, browsers in groups along the row). By
   * night their people wear the late crowd's clothes. They count toward the pedestrians (lineWant).
   */
  private fillQueues(cp: THREE.Vector3, fresh: boolean) {
    const pool = this.pools[Kind.Ped];
    let budget = fresh ? Infinity : QUEUE_PER_FRAME;
    for (let q = 0; q < this.queues.length && budget > 0; q++) {
      const line = this.queues[q];
      if ((line.hx - cp.x) ** 2 + (line.hz - cp.z) ** 2 > KEEP_RADIUS * KEEP_RADIUS) continue;
      const want = Math.round(line.slots * this.lineShare(line.late));
      for (let s = 0; s < want && budget > 0 && this.live[Kind.Ped] < this.want[Kind.Ped]; s++) {
        if (this.queueTaken[q] & (1 << s)) continue;
        const a = pool[this.live[Kind.Ped]++];
        const along = line.along[s];
        const off = line.off[s] + (Math.random() - 0.5) * 0.15;
        // Facing the window or the stalls, give or take a glance at their company.
        const turn = (Math.random() - 0.5) * (line.fx === -line.dx && line.fz === -line.dz ? 0.3 : 0.8);
        const cos = Math.cos(turn);
        const sin = Math.sin(turn);
        a.kind = Kind.Ped;
        a.onWalk = true;
        a.shared = false;
        // The walking fields stay idle (step() skips people in line).
        a.dx = line.fx * cos + line.fz * sin;
        a.dz = line.fz * cos - line.fx * sin;
        a.road = 0;
        a.lat = 0;
        a.side = 1;
        a.moving = 0;
        this.resetAgent(a, Kind.Ped, line.hx + line.dx * along - line.dz * off, line.hz + line.dz * along + line.dx * off);
        a.speed = 0;
        a.queue = q;
        a.slot = s;
        this.queueTaken[q] |= 1 << s;
        this.dressPed(a, Math.random() < this.night ? Look.Night : Math.random() < (line.late ? 0.55 : 0.35) ? Look.Tech : Look.Tourist);
        budget--;
      }
    }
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

  /**
   * One agent of `kind` on a usable road in the ring, mostly ahead. Pedestrians take the busiest of
   * the tries, by chance weighted with each road's pull (1, up to BUSY_PULL at full busyness).
   */
  private spawn(kind: Kind, car: CarState, minR: number): boolean {
    const cp = car.position;
    const moving = Math.hypot(car.velocity.x, car.velocity.z) > 2;
    const fx = moving ? car.velocity.x : car.heading.x;
    const fz = moving ? car.velocity.z : car.heading.z;
    const forward = Math.atan2(fx, fz);
    const bit = 1 << kind;
    let d: DistrictTables | null = null;
    let seg = -1;
    let best = -1;
    for (let t = 0; t < SPAWN_TRIES; t++) {
      const angle = Math.random() < SPAWN_AHEAD_SHARE ? forward + (Math.random() - 0.5) * 2.4 : Math.random() * Math.PI * 2;
      // The first fill puts as many walkers per metre out near the taxi as further on: the spawn's surroundings are the first thing anyone sees.
      const r = minR + (kind === Kind.Ped && minR === INITIAL_MIN_RADIUS ? Math.random() : Math.sqrt(Math.random())) * (KEEP_RADIUS - minR);
      const px = cp.x + Math.sin(angle) * r;
      const pz = cp.z + Math.cos(angle) * r;
      const there = this.districts.at(px, pz);
      const grid = there?.life.grid;
      const c = grid ? grid.cell(Math.floor(px / LIFE_CELL), Math.floor(pz / LIFE_CELL)) : -1;
      if (c < 0) continue;
      const item = grid!.items[grid!.start[c] + Math.floor(Math.random() * (grid!.start[c + 1] - grid!.start[c]))];
      const local = there!.point[item];
      if (!(there!.life.mask[local] & bit)) continue;
      // Weighted reservoir: the largest u^(1/w) is a draw in proportion to w.
      const key = kind === Kind.Ped ? Math.random() ** (1 / (1 + (BUSY_PULL - 1) * Math.min(1, there!.life.busy[local] / BUSY_FULL))) : 1;
      if (key > best) {
        best = key;
        d = there;
        seg = item;
      }
      if (kind !== Kind.Ped) break;
    }
    if (seg < 0) return false;
    return this.place(kind, d!, seg, car, minR);
  }

  /** One of the busy streets' crowd: a walker on one of the stretches measureCrowd found, drawn in proportion to the walkers it draws. */
  private spawnCrowd(car: CarState, minR: number): boolean {
    const n = this.crowdN;
    if (!n) return false;
    for (let t = 0; t < SPAWN_TRIES; t++) {
      const u = Math.random() * this.crowdSum[n - 1];
      let lo = 0;
      let hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.crowdSum[mid] > u) hi = mid;
        else lo = mid + 1;
      }
      if (this.place(Kind.Ped, this.crowdDist[lo], this.crowdSeg[lo], car, minR)) return true;
    }
    return false;
  }

  /**
   * Start an agent of `kind` somewhere along segment `seg` (its first point) of district `d`, if
   * that is in the ring and at least minR from the taxi, or HIDDEN_MIN_RADIUS where the camera
   * can't see it.
   */
  private place(kind: Kind, d: DistrictTables, seg: number, car: CarState, minR: number): boolean {
    const cp = car.position;
    const local = d.point[seg];
    const road = d.roadId[local];
    const a = this.pools[kind][this.live[kind]];
    a.kind = kind;
    a.onWalk = kind === Kind.Ped || kind === Kind.Robot || (kind === Kind.Scooter && Math.random() < SCOOTER_SIDEWALK_SHARE && d.life.sidewalk[local] > 0 && (d.life.mask[local] & (1 << Kind.Ped)) !== 0);
    const rider = !a.onWalk;
    const dir = rider && d.oneway[local] === 1 ? 1 : Math.random() < 0.5 ? 1 : -1;
    const j = seg - d.start[local];
    this.setSegment(a, road, dir > 0 ? j : j + 1, dir);
    a.s = Math.random() * a.len;
    a.side = rider ? 1 : Math.random() < 0.5 ? 1 : -1;
    if (!rider && this.closedSide(road, a.i0, dir, a.side)) a.side = -a.side;
    a.edge = kind === Kind.Robot ? ROBOT_EDGE : Math.random();
    a.lat = a.side * this.latMagnitude(a, road);
    const x = a.ax + a.dx * a.s - a.dz * a.lat;
    const z = a.az + a.dz * a.s + a.dx * a.lat;
    const d2 = (x - cp.x) ** 2 + (z - cp.z) ** 2;
    if (d2 > KEEP_RADIUS * KEEP_RADIUS) return false;
    if (d2 < minR * minR * 0.8 && (d2 < HIDDEN_MIN_RADIUS * HIDDEN_MIN_RADIUS || this.inView(x, this.terrain.heightAt(x, z), z))) return false;
    this.initAgent(a, kind, x, z);
    this.live[kind]++;
    if (kind === Kind.Ped) this.spawnGroup(a);
    return true;
  }

  /** The state every fresh agent starts from, standing at (x, z) along its heading (dx, dz). */
  private resetAgent(a: Agent, kind: Kind, x: number, z: number) {
    a.id = this.nextId++;
    a.rng = (Math.random() * 0x7fffffff) | 0;
    a.speed = range(SPEED[kind]);
    a.wait = 0;
    this.resetEncounters(a, kind);
    a.corrX = a.corrZ = a.offX = a.offZ = a.tgtX = a.tgtZ = 0;
    a.leap = a.hold = a.up = a.roll = 0;
    a.hopT = 1;
    a.x = a.px = x;
    a.z = a.pz = z;
    a.yaw = Math.atan2(a.dx, a.dz);
    a.phase = Math.random() * Math.PI * 2;
    a.queue = -1;
    a.lag = 0;
    a.edgeOff = 0;
    a.faceYaw = NaN;
    a.wander = Math.random() * WANDER_TIME[0];
  }

  private initAgent(a: Agent, kind: Kind, x: number, z: number) {
    this.resetAgent(a, kind, x, z);
    this.dress(a, kind);
    this.planNext(a);
    // Standers: more of them where the street is busy (window shoppers, people at the stalls); on a
    // shared street they stand where they are, in the middle as often as not, elsewhere at the corner ahead.
    if (kind === Kind.Ped && Math.random() < STANDER_SHARE + BUSY_STANDER * this.busy(a.road)) {
      if (!a.shared) a.s = Math.max(0, a.switchAt - 0.05);
      a.wait = range([4, 15]);
    }
  }

  /**
   * Night crowds and tourists travel in small groups that make the same choices at corners, and on
   * a shared street most people come in twos and threes. A group standing faces its middle.
   */
  private spawnGroup(leader: Agent) {
    const size = leader.look === Look.Jogger ? 1 : leader.shared ? pick([1, 2, 2, 3, 4])
      : leader.look === Look.Night ? pick([1, 2, 2, 3, 3, 4]) : leader.look === Look.Tourist ? pick([1, 1, 2, 3]) : 1;
    const pool = this.pools[Kind.Ped];
    const first = this.live[Kind.Ped];
    for (let m = 1; m < size && this.live[Kind.Ped] < this.want[Kind.Ped]; m++) {
      const a = pool[this.live[Kind.Ped]];
      a.kind = Kind.Ped;
      a.onWalk = true;
      this.setSegment(a, leader.road, leader.i0, leader.dir);
      a.s = Math.max(0, leader.s - 0.9 * m);
      a.side = leader.side;
      a.edgeOff = (m % 2 ? 0.35 : -0.35) * Math.ceil(m / 2);
      a.edge = THREE.MathUtils.clamp(leader.edge + a.edgeOff, 0, 1);
      a.lat = a.side * this.latMagnitude(a, a.road);
      const x = a.ax + a.dx * a.s - a.dz * a.lat;
      const z = a.az + a.dz * a.s + a.dx * a.lat;
      a.id = this.nextId++;
      a.speed = leader.speed;
      a.wait = leader.wait;
      a.wander = leader.wander;
      a.lag = 0;
      a.faceYaw = NaN;
      this.resetEncounters(a, Kind.Ped);
      a.corrX = a.corrZ = a.offX = a.offZ = a.tgtX = a.tgtZ = 0;
      a.leap = a.hold = a.up = a.roll = 0;
      a.hopT = 1;
      a.x = a.px = x;
      a.z = a.pz = z;
      a.yaw = leader.yaw;
      a.queue = -1;
      a.phase = Math.random() * Math.PI * 2;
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
    const end = this.live[Kind.Ped];
    if (leader.wait <= 0 || end === first) return;
    // Standing together: everyone turns to the group's middle.
    let mx = leader.x;
    let mz = leader.z;
    for (let i = first; i < end; i++) {
      mx += pool[i].x;
      mz += pool[i].z;
    }
    mx /= end - first + 1;
    mz /= end - first + 1;
    leader.faceYaw = Math.atan2(mx - leader.x, mz - leader.z);
    for (let i = first; i < end; i++) pool[i].faceYaw = Math.atan2(mx - pool[i].x, mz - pool[i].z);
  }

  /** A fresh spawn: not crossing, no ghost, no recent pass. */
  private resetEncounters(a: Agent, kind: Kind) {
    a.crossing = a.jay = a.gPass = false;
    a.jayAt = -1;
    a.vx = a.vz = a.gT = 0;
    a.lastMiss = -1e9;
    a.passEvent.label = a.leapEvent.label = LABELS[kind];
  }

  // ---------------------------------------------------------------- looks

  private dress(a: Agent, kind: Kind) {
    if (kind === Kind.Ped) {
      const r = Math.random();
      this.dressPed(a, Math.random() < this.night ? Look.Night : r < 0.5 ? Look.Tech : r < 0.85 ? Look.Tourist : Look.Jogger);
      return;
    }
    a.skin = pick(SKIN);
    a.hair = pick(HAIR);
    a.gear = pick(BACKPACK);
    a.accent = 0;
    let flags = 0;
    if (kind === Kind.Scooter) {
      a.look = Look.ScooterRider;
      const night = Math.random() < this.night;
      a.top = night ? pick(NIGHT_SHIRT) : chance(0.3) ? pick(SHELL) : pick(chance(0.5) ? TECH_SHIRT : TOURIST_SHIRT);
      a.pants = pick(night ? NIGHT_PANTS : TECH_PANTS);
      a.hat = pick(SCOOTER_HELMET);
      if (chance(0.35)) flags |= FLAG.beanie;
      if (chance(0.5)) flags |= FLAG.backpack;
      if (chance(0.3)) flags |= FLAG.hoodie;
      if (chance(0.6)) flags |= FLAG.longSleeves;
      this.outfit(a, flags, POSE.scooter);
    } else if (kind === Kind.Cyclist) {
      a.look = Look.CyclistRider;
      a.top = pick(JERSEY);
      a.pants = 0x1a1a1e;
      a.hat = pick(BIKE_HELMET);
      a.frame = pick(BIKE_FRAME);
      flags = FLAG.beanie;
      if (chance(0.3)) flags |= FLAG.backpack;
      if (chance(0.5)) flags |= FLAG.shorts;
      if (chance(0.4)) flags |= FLAG.longSleeves;
      this.outfit(a, flags, POSE.cyclist);
    } else {
      a.look = Look.Robot;
    }
  }

  private dressPed(a: Agent, look: Look) {
    a.look = look;
    a.skin = pick(SKIN);
    a.hair = pick(HAIR);
    a.gear = pick(BACKPACK);
    a.hat = pick(BEANIE);
    a.accent = 0;
    let flags = 0;
    let pose: number = POSE.walk;
    if (look === Look.Tech) {
      // The South Lake Union uniform: fleece vest or rain shell, lanyard, backpack. No umbrella.
      const layer = Math.random();
      if (layer < 0.4) {
        a.top = pick(FLEECE);
        flags |= FLAG.puffer | FLAG.longSleeves;
      } else if (layer < 0.65) {
        a.top = pick(SHELL);
        flags |= FLAG.hoodie | FLAG.longSleeves;
      } else {
        a.top = pick(TECH_SHIRT);
        if (chance(0.6)) flags |= FLAG.longSleeves;
        if (chance(0.3)) flags |= FLAG.hoodie;
      }
      a.pants = pick(TECH_PANTS);
      if (chance(0.85)) {
        flags |= FLAG.lanyard;
        a.accent = pick(BADGE);
      }
      if (chance(0.7)) flags |= FLAG.backpack;
      if (chance(0.12)) flags |= FLAG.beanie;
    } else if (look === Look.Tourist) {
      if (chance(0.25)) {
        a.top = pick(SHELL);
        flags |= FLAG.puffer | FLAG.longSleeves;
      } else {
        a.top = pick(TOURIST_SHIRT);
        if (chance(0.3)) flags |= FLAG.longSleeves;
      }
      a.pants = pick(TOURIST_PANTS);
      if (chance(0.3)) flags |= FLAG.shorts;
      if (chance(0.45)) {
        flags |= FLAG.cap;
        a.hat = pick(TOURIST_HAT);
      }
      const bag = Math.random();
      if (bag < 0.3) {
        flags |= FLAG.tote;
        a.gear = pick(TOURIST_BAG);
      } else if (bag < 0.55) flags |= FLAG.backpack;
      // Visitors packed an umbrella; the locals can tell.
      if (chance(0.65)) {
        flags |= FLAG.umbrella;
        a.accent = pick(UMBRELLA);
      }
    } else if (look === Look.Jogger) {
      a.top = pick(JOG_SHIRT);
      a.pants = 0x18181c;
      if (chance(0.6)) flags |= FLAG.shorts;
      if (chance(0.3)) flags |= FLAG.longSleeves;
      if (chance(0.4)) {
        flags |= FLAG.cap;
        a.hat = pick([0x18181c, 0xffffff]);
      }
      a.speed = range(JOG_SPEED);
      pose = POSE.jog;
    } else {
      a.top = pick(NIGHT_SHIRT);
      a.pants = pick(NIGHT_PANTS);
      if (chance(0.3)) flags |= FLAG.puffer;
      if (chance(0.4)) flags |= FLAG.hoodie;
      if (chance(0.7)) flags |= FLAG.longSleeves;
      if (chance(0.35)) a.hair = pick(HAIR_DYED);
      if (chance(0.25)) flags |= FLAG.beanie;
      else if (chance(0.15)) {
        flags |= FLAG.cap;
        a.hat = pick(NIGHT_ACCENT);
      }
      if (chance(0.3)) {
        flags |= FLAG.tote;
        a.gear = pick(NIGHT_ACCENT);
      }
      // The lanyard, Capitol Hill edition: a glow-stick necklace.
      if (chance(0.4)) {
        flags |= FLAG.lanyard | FLAG.glow;
        a.accent = pick(NIGHT_ACCENT);
      }
    }
    this.outfit(a, flags, pose);
  }

  /** Pack the outfit word: some long hair, a per-person rain tolerance, and a height. */
  private outfit(a: Agent, flags: number, pose: number) {
    if (chance(0.35)) flags |= FLAG.longHair;
    a.outfit = packLook(flags, pose, Math.floor(Math.random() * 16), 3 + Math.floor(Math.random() * 13));
  }

  // ---------------------------------------------------------------- movement

  private rand(a: Agent) {
    a.rng = (a.rng + 0x6d2b79f5) | 0;
    let t = a.rng;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  private setSegment(a: Agent, road: number, i0: number, dir: number) {
    const p = this.districts.points(road);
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
    a.shared = (this.mask(road) & LIFE_SHARED) !== 0;
  }

  /**
   * The sidewalk on `side` of travel is closed (freeway shoulder, jersey wall, deck edge, water)
   * along the segment of `road` from point i0 toward i0 + dir.
   */
  private closedSide(road: number, i0: number, dir: number, side: number) {
    const ref = this.districts.roadRef[road];
    const t = this.districts.tables[ref >>> 16]!;
    return (t.life.walkClosed[t.start[ref & 0xffff] + (dir > 0 ? i0 : i0 - 1)] & (side * dir > 0 ? 1 : 2)) !== 0;
  }

  /** Distance from the centerline for this agent on this road. */
  private latMagnitude(a: Agent, road: number) {
    const half = this.districts.width(road) / 2;
    if (!a.onWalk) return Math.max(0.6, half - RIDE_EDGE);
    const sw = this.sidewalk(road);
    if (sw > 0) return half + WALK_EDGE_MIN + a.edge * Math.max(0, sw - WALK_EDGE_MIN - WALK_EDGE_PAD);
    // Shared streets (no sidewalks): anywhere across the carriageway, the middle too.
    return 0.25 + a.edge * Math.max(0, half - 0.65);
  }

  /** On a shared street: a new line across it, now and then over to the far side (on the diagonal) or a stop. */
  private wander(a: Agent) {
    a.wander = WANDER_TIME[0] + this.rand(a) * (WANDER_TIME[1] - WANDER_TIME[0]);
    a.edge = THREE.MathUtils.clamp(this.rand(a) + a.edgeOff, 0, 1);
    const r = this.rand(a);
    if (r < WANDER_CROSS) {
      if (!this.closedSide(a.road, a.i0, a.dir, -a.side)) {
        a.side = -a.side;
        this.planNext(a);
      }
    } else if (r < WANDER_CROSS + WANDER_STOP) a.wait = 2 + this.rand(a) * 8;
  }

  /**
   * Choose the next segment (same polyline, or a connected road at a road end) and where the
   * two offset paths meet, so corners are walked around instead of through the junction.
   */
  private planNext(a: Agent) {
    const n = this.districts.points(a.road).length / 2;
    const i1 = a.i0 + a.dir;
    const rider = !a.onWalk;
    let nRoad = a.road;
    let nI0 = i1;
    let nDir = a.dir;
    let corner = false;
    if (i1 <= 0 || i1 >= n - 1) {
      // The node at this road end, in the district holding it (none past the loaded districts).
      const selfEnd = i1 <= 0 ? 0 : 1;
      let node = this.walkingNode(a.road, selfEnd);
      let t = node < 0 ? null : this.districts.tables[node >>> 16];
      if (t && t.life.endsFirst[(node & 0xffff) + 1] - t.life.endsFirst[node & 0xffff] < 2) {
        const hop = t.life.hop[node & 0xffff];
        const there = hop < 0 ? null : this.districts.tables[hop >>> 16];
        if (there) {
          node = hop;
          t = there;
        }
      }
      let chosen = -1;
      let chosenEnd = 0;
      if (t) {
        const nl = node & 0xffff;
        const { endsFirst, ends, mask } = t.life;
        corner = endsFirst[nl + 1] - endsFirst[nl] >= 3;
        // Scooters on the sidewalk keep to the streets people walk.
        const bit = 1 << (a.onWalk && a.kind === Kind.Scooter ? Kind.Ped : a.kind);
        let total = 0;
        // Weighted reservoir pick, favoring straight on, and for walkers the busier street.
        for (let k = endsFirst[nl]; k < endsFirst[nl + 1]; k++) {
          const r = ends[k] >> 1;
          const end = ends[k] & 1;
          if (t.roadId[r] === a.road && end === selfEnd) continue;
          if (!(mask[r] & bit)) continue;
          if (rider && end === 1 && t.oneway[r] === 1) continue;
          const o = t.start[r] * 2;
          const last = t.start[r + 1] * 2 - 2;
          const j = end === 0 ? o : last;
          const q = end === 0 ? o + 2 : last - 2;
          const ex = t.pts[q] - t.pts[j];
          const ez = t.pts[q + 1] - t.pts[j + 1];
          let w = 1 + 1.5 * Math.max(0, (ex * a.dx + ez * a.dz) / (Math.hypot(ex, ez) || 1));
          if (a.kind === Kind.Ped) w *= 1 + (BUSY_PULL - 1) * Math.min(1, t.life.busy[r] / BUSY_FULL);
          total += w;
          if (this.rand(a) * total < w) {
            chosen = t.roadId[r];
            chosenEnd = end;
          }
        }
      }
      if (chosen >= 0) {
        nRoad = chosen;
        nDir = chosenEnd ? -1 : 1;
        nI0 = chosenEnd ? this.districts.points(nRoad).length / 2 - 1 : 0;
      } else {
        nDir = -a.dir;
      }
    }
    const p2 = this.districts.points(nRoad);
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
    let lat2 = mag2;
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
      lat2 = side2 * mag2;
      cross = a.kind === Kind.Ped && corner && this.rand(a) < CROSS_CHANCE;
      if (this.closedSide(nRoad, nI0, nDir, side2)) {
        // Nobody walks a closed sidewalk: enter the segment at its kerb and cross to the open side.
        lat2 = side2 * (this.districts.width(nRoad) / 2);
        solve(lat2, ab);
        cross = true;
      } else if (cross && this.closedSide(nRoad, nI0, nDir, -side2)) cross = false;
    }
    let trimA = ab[0];
    let trimB = ab[1];
    if (Math.abs(trimA) > MAX_TRIM || Math.abs(trimB) > MAX_TRIM || a.len + trimA < 0.1 * a.len || trimB > 0.9 * lenB) trimA = trimB = 0;
    a.nRoad = nRoad;
    a.nI0 = nI0;
    a.nDir = nDir;
    a.nLat = lat2;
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
    if (a.shared && a.kind === Kind.Ped && !a.crossing && a.wait <= 0 && !dodging && (a.wander -= dt) <= 0) this.wander(a);
    let forward = a.speed;
    if (a.wait > 0) {
      a.wait -= dt;
      forward = 0;
      if (a.wait <= 0) a.faceYaw = NaN;
    } else if (dodging) forward = a.kind === Kind.Ped || a.kind === Kind.Robot ? 0 : forward * 0.5;
    const latTarget = a.side * this.latMagnitude(a, a.road);
    if (a.crossing && forward > 0) {
      // Cross to the far curb: mostly sideways, on a shared street on the diagonal.
      const dl = latTarget - a.lat;
      const stepL = a.speed * dt;
      a.lat = Math.abs(dl) <= stepL ? latTarget : a.lat + Math.sign(dl) * stepL;
      if (a.lat === latTarget) a.crossing = false;
      forward *= a.shared ? SHARED_CROSS_FORWARD : CROSS_FORWARD;
    } else {
      // Drifting to a new line: a street that changes width, or wandering a shared one.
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
      a.jay = false;
      const room = a.switchAt - a.s - 2 * JAYWALK_END;
      // Mid-block crossings: now and then off a sidewalk, often on a busy street (a living street's shared space too).
      const jay = a.kind === Kind.Ped ? (this.sidewalk(a.road) > 0 ? JAYWALK_CHANCE : 0) + BUSY_JAYWALK * this.busy(a.road) : 0;
      a.jayAt = jay > 0 && !a.crossing && !this.closedSide(a.road, a.i0, a.dir, -a.side) && room > 0 && this.rand(a) < jay
        ? a.s + JAYWALK_END + this.rand(a) * room : -1;
      if (wait) {
        a.wait = WAIT_TIME[0] + this.rand(a) * (WAIT_TIME[1] - WAIT_TIME[0]);
        break;
      }
      a.s += carry;
    }
    if (a.s > a.switchAt) a.s = a.switchAt;
    if (a.jayAt >= 0 && a.s >= a.jayAt && !dodging && a.wait <= 0) {
      // Mid-block, straight across to the other sidewalk; the next corner is planned from there.
      a.jayAt = -1;
      a.side = -a.side;
      a.crossing = a.jay = true;
      this.planNext(a);
    }
    const decay = Math.exp(-dt * CORR_RATE);
    a.corrX *= decay;
    a.corrZ *= decay;
    const x = a.ax + a.dx * a.s - a.dz * a.lat + a.corrX;
    const z = a.az + a.dz * a.s + a.dx * a.lat + a.corrZ;
    a.vx = (x - a.x) / dt;
    a.vz = (z - a.z) / dt;
    a.x = x;
    a.z = z;
  }

  /** Dodge leaps, push-out from the taxi body, and the encounters they make (see PersonEvent). */
  private react(a: Agent, dt: number, car: CarState, speed: number, time: number) {
    const cp = car.position;
    const hx = car.heading.x;
    const hz = car.heading.z;
    const radius = AGENT_RADIUS[a.kind];
    const rx = a.px - cp.x;
    const rz = a.pz - cp.z;
    const near = rx * rx + rz * rz < DODGE_CHECK_RADIUS * DODGE_CHECK_RADIUS && sameSurface(a.py, cp.y);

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
          // People in a window line stand in a lot, off any street: they always leap aside.
          const out = Math.sign(a.lat) || 1;
          const outward = (-a.dz * qx + a.dx * qz) * out * sign * leapDist + (-a.dz * a.offX + a.dx * a.offZ) * out;
          const room = a.queue >= 0 ? Infinity : this.districts.width(a.road) / 2 + this.sidewalk(a.road) + DODGE_WALL_SLACK - Math.abs(a.lat);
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
          // Watch where they were going from here on: that, not the leap, decides a hit.
          if (a.gT <= 0) {
            a.gx = a.x;
            a.gz = a.z;
            a.gvx = a.vx;
            a.gvz = a.vz;
            a.gPass = false;
            const from = this.footing(a, a.x, a.z);
            a.gKerb = from === 'sidewalk' || from === 'plaza';
          }
          a.gT = GHOST_TIME;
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
    a.py = this.terrain.heightAt(a.px, a.pz);
    if (a.gT > 0) this.watchGhost(a, dt, car, time);
    if (!near) return;

    // Never inside the taxi: push out along the shallower axis, and keep the offset.
    const ox = a.px - cp.x;
    const oz = a.pz - cp.z;
    const lon = ox * hx + oz * hz;
    const lat = -ox * hz + oz * hx;
    const limX = CAR_HALF_WIDTH + radius;
    const limZ = CAR_HALF_LENGTH + radius;
    if (Math.abs(lat) < limX && Math.abs(lon) < limZ && sameSurface(a.py, cp.y)) {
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
      a.py = this.terrain.heightAt(a.px, a.pz);
    }

    // Close pass: measured against where they were walking, so the leap is the reward. Only on
    // the roadway (riders, people crossing): a sidewalk or plaza pass is no stunt. `near` holds
    // them to the taxi's own surface: not a street under or over the freeway it drives.
    if (speed > PASS_SPEED && time - a.lastMiss > PASS_COOLDOWN) {
      const bx = a.x - cp.x;
      const bz = a.z - cp.z;
      const blon = bx * hx + bz * hz;
      const gap = Math.abs(-bx * hz + bz * hx) - CAR_HALF_WIDTH - radius;
      if (Math.abs(blon) < CAR_HALF_LENGTH + radius && gap > HIT_MARGIN && gap < PASS_GAP) {
        a.lastMiss = time;
        const where = this.footing(a, a.x, a.z);
        if (where !== 'road' && where !== 'crosswalk' && where !== 'jaywalk') return;
        // While a leap is being judged, the pass waits for the verdict: a hit pays nothing.
        if (a.gT > 0) a.gPass = true;
        else this.pushPass(a, where);
      }
    }
  }

  /**
   * After a leap: move the ghost (where they would have walked had they not leapt) and test it
   * against the taxi's body, grown by their radius and HIT_MARGIN. Touching it is a `hit`; the
   * body getting past it, or GHOST_TIME running out, is a `jump`.
   */
  private watchGhost(a: Agent, dt: number, car: CarState, time: number) {
    const hx = car.heading.x;
    const hz = car.heading.z;
    const gx = a.gx - car.position.x;
    const gz = a.gz - car.position.z;
    const lon = gx * hx + gz * hz;
    const lat = -gx * hz + gz * hx;
    const reach = AGENT_RADIUS[a.kind] + HIT_MARGIN;
    const hit = Math.abs(lat) < CAR_HALF_WIDTH + reach && Math.abs(lon) < CAR_HALF_LENGTH + reach && sameSurface(a.py, car.position.y);
    const past = lon < -(CAR_HALF_LENGTH + reach) && car.velocity.x * hx + car.velocity.z * hz > 0;
    a.gx += a.gvx * dt;
    a.gz += a.gvz * dt;
    if (!hit && !past && (a.gT -= dt) > 0) return;
    const e = a.leapEvent;
    e.id = a.id;
    e.event = hit ? 'hit' : 'jump';
    const where = this.footing(a, a.gx, a.gz);
    e.where = a.gKerb && (where === 'crosswalk' || where === 'jaywalk') ? 'kerb' : where;
    this.encounters.push(e);
    if (hit) a.lastMiss = time;
    else if (a.gPass) this.pushPass(a, this.footing(a, a.x, a.z));
    a.gT = 0;
    a.gPass = false;
  }

  private pushPass(a: Agent, where: Footing) {
    const e = a.passEvent;
    e.id = a.id;
    e.where = where;
    this.encounters.push(e);
  }

  /**
   * Where (x, z) on this agent's street is. Pedestrian and living streets (no sidewalks) are a
   * plaza for everyone on them. Otherwise riders are in the roadway. A walker inside their own
   * street's carriageway is crossing it, at a crosswalk if the crossing began at a corner and
   * jaywalking if mid-block; beyond it they are on their sidewalk, unless that line has carried
   * them into another street's carriageway (walking on across a junction: a crosswalk).
   */
  private footing(a: Agent, x: number, z: number): Footing {
    // A window line stands in a lot, off any street.
    if (a.queue >= 0) return 'plaza';
    if (this.sidewalk(a.road) <= 0 && this.mask(a.road) & (1 << Kind.Ped)) return a.onWalk && this.inCarriageway(x, z) ? 'crosswalk' : 'plaza';
    if (!a.onWalk) return 'road';
    const lat = -(x - a.ax) * a.dz + (z - a.az) * a.dx;
    if (Math.abs(lat) < this.districts.width(a.road) / 2) return a.jay ? 'jaywalk' : 'crosswalk';
    return this.inCarriageway(x, z) ? 'crosswalk' : 'sidewalk';
  }

  /** (x, z) is on the carriageway of a street with sidewalks. Only asked when an encounter resolves. */
  private inCarriageway(x: number, z: number): boolean {
    const gx = Math.floor(x / LIFE_CELL), gz = Math.floor(z / LIFE_CELL);
    for (let cz = gz - 1; cz <= gz + 1; cz++) {
      for (let cx = gx - 1; cx <= gx + 1; cx++) {
        // Each cell from the loaded district holding it.
        const d = this.districts.at((cx + 0.5) * LIFE_CELL, (cz + 0.5) * LIFE_CELL);
        const grid = d?.life.grid;
        const c = grid ? grid.cell(cx, cz) : -1;
        if (c < 0) continue;
        const p = d!.pts;
        for (let i = grid!.start[c]; i < grid!.start[c + 1]; i++) {
          const seg = grid!.items[i];
          const road = d!.point[seg];
          if (d!.life.sidewalk[road] <= 0) continue;
          const j = seg * 2;
          const vx = p[j + 2] - p[j], vz = p[j + 3] - p[j + 1];
          const t = THREE.MathUtils.clamp(((x - p[j]) * vx + (z - p[j + 1]) * vz) / (vx * vx + vz * vz || 1), 0, 1);
          if (Math.hypot(x - p[j] - vx * t, z - p[j + 1] - vz * t) < d!.width[road] / 2) return true;
        }
      }
    }
    return false;
  }

  private animate(a: Agent, dt: number) {
    // Standing with a group, they face its middle; otherwise the way they go.
    const target = a.wait > 0 && a.faceYaw === a.faceYaw ? a.faceYaw : Math.atan2(a.dx, a.dz);
    let d = target - a.yaw;
    d -= Math.round(d / (Math.PI * 2)) * Math.PI * 2;
    a.yaw += d * Math.min(1, dt * TURN_RATE);
    const walking = a.moving > 0.05 && a.leap <= 0;
    if (a.kind === Kind.Ped) {
      if (walking) a.phase += (dt * a.moving * Math.PI) / STRIDE;
      a.legAmp += ((walking ? (a.look === Look.Jogger ? 0.8 : 0.5) : 0) - a.legAmp) * Math.min(1, dt * 8);
    } else if (a.kind === Kind.Cyclist) {
      if (a.moving > 0.05) a.phase += dt * a.moving * 1.6;
      a.legAmp = 0.35;
    } else if (a.kind === Kind.Scooter) {
      a.phase = Math.PI / 2;
      a.legAmp = 0.22;
    }
    // Keep the gait phase small: the shader takes its sine in 32-bit floats.
    if (a.phase > Math.PI * 2) a.phase -= Math.PI * 2;
  }

  // ---------------------------------------------------------------- drawing

  /** Pose and outfit for the person shader (pitch, lift, arm swing and bob come from the pose bits). */
  private writeHuman(a: Agent, set: InstanceSet, i: number, hop: number) {
    const pos = set.arrays[0];
    const anim = set.arrays[1];
    const palA = set.arrays[2];
    const palB = set.arrays[3];
    const j = i * 4;
    pos[j] = a.px;
    pos[j + 1] = a.py + hop;
    pos[j + 2] = a.pz;
    pos[j + 3] = a.yaw;
    anim[j] = a.phase;
    anim[j + 1] = a.legAmp;
    anim[j + 2] = a.up;
    anim[j + 3] = a.roll;
    palA[j] = a.top;
    palA[j + 1] = a.pants;
    palA[j + 2] = a.skin;
    palA[j + 3] = a.hair;
    palB[j] = a.hat;
    palB[j + 1] = a.gear;
    palB[j + 2] = a.accent;
    palB[j + 3] = a.outfit;
  }

  private writeVehicle(a: Agent, i: number, hop: number) {
    const pos = this.vehicles.arrays[0];
    const veh = this.vehicles.arrays[1];
    const j = i * 4;
    pos[j] = a.px;
    pos[j + 1] = a.py + hop;
    pos[j + 2] = a.pz;
    pos[j + 3] = a.yaw;
    veh[j] = a.roll * (a.kind === Kind.Robot ? 0.5 : 1);
    veh[j + 1] = a.kind;
    veh[j + 2] = a.frame;
  }

  /** A soft contact shadow on the ground, shrinking as the agent leaps. */
  private writeBlob(a: Agent, i: number, hop: number) {
    const blob = this.blobs.arrays[0];
    const size = this.blobs.arrays[1];
    const shrink = 1 - hop * 0.6;
    blob[i * 4] = a.px;
    blob[i * 4 + 1] = a.py;
    blob[i * 4 + 2] = a.pz;
    blob[i * 4 + 3] = a.yaw;
    size[i * 2] = BLOB[a.kind][0] * shrink;
    size[i * 2 + 1] = BLOB[a.kind][1] * shrink;
  }
}
