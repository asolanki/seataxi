import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { DriveInput } from './input';
import { DESKTOP_TIER, PHONE_TIER } from './perf';

/**
 * Arcade raycast car: a single rigid body held up by four spring raycasts.
 * Grip, drive and braking are applied as impulses at each grounded contact,
 * lifted toward the center of mass so cornering doesn't roll the car over.
 * Local axes: +Z forward, +Y up, +X is the driver's left.
 */

/** World gravity (m/s²): stronger than Earth's so the car sits planted and bumps land snappily. */
export const GRAVITY = 20;

// ---- Airtime: the three numbers to tune after playing ------------------------------------------
/**
 * Gravity while all four wheels are off the ground, as a share of GRAVITY. The ground keeps the
 * full 20 m/s² (handling, bumps and kerbs are unchanged); only a real launch floats. 0.6 gives
 * ~1.5 s off Madison westbound at 40 m/s and ~2.5 s at 55; lower is floatier, 1 is the old hop.
 */
export const AIR_GRAVITY = 0.6;
/**
 * At lift-off the car keeps this share of the vertical speed the ramp it left was giving it,
 * so a crest throws the car instead of the springs swallowing the kick. 0 = whatever the
 * suspension leaves, 1 = the full ramp speed.
 */
export const LAUNCH_KEEP = 0.9;
/**
 * How fast the nose swings onto the flight path in the air (1/s): higher tracks the arc tightly,
 * lower floats level for longer before tipping over the top.
 */
export const AIR_NOSE_FOLLOW = 2.4;
// --------------------------------------------------------------------------------------------------

/** The air gravity eases in over this long after the last wheel leaves, and out before touchdown. */
const AIR_GRAVITY_EASE = 0.15; // s
/** Player air control: a pitch lean (rad of offset from the flight path) and a yaw rate (rad/s). */
const AIR_PITCH_LEAN = 0.45;
const AIR_PITCH_RATE = 0.9; // rad/s the lean builds while the stick is held
const AIR_YAW_RATE = 0.6;
/** Roll into a yaw input, like a board leaning into a spin (rad at full steer). */
const AIR_ROLL_LEAN = 0.18;
/** Attitude limits in the air relative to the flight path: the car never tumbles on its own. */
const AIR_PITCH_LIMIT = 0.6;
/** The nose follows the flight path only this far (rad): a slow drop off a ledge is no nose dive. */
const AIR_PATH_LIMIT = 0.42;
/** Rate gain of the air attitude controller (1/s): how hard it damps wobble around the target. */
const AIR_RATE_GAIN = 7;
/** The last stretch before touchdown blends the target attitude onto the landing surface. */
const AIR_LAND_BLEND = 0.38; // s of predicted fall
export const MASS = 1200;
/** Collision box half extents (m): x across, y up, z along. */
export const HALF = new THREE.Vector3(0.95, 0.5, 2.15);
const COM_DROP = 0.35;
/** Principal inertia of a solid box with HALF extents. */
const INERTIA = new THREE.Vector3(
  (MASS / 3) * (HALF.y ** 2 + HALF.z ** 2),
  (MASS / 3) * (HALF.x ** 2 + HALF.z ** 2),
  (MASS / 3) * (HALF.x ** 2 + HALF.y ** 2),
);
const WHEEL_RADIUS = 0.38;
export const SUSPENSION_REST = 0.45;
export const RAY_LENGTH = SUSPENSION_REST + WHEEL_RADIUS;
export const SPRING = 32000;
export const DAMPER = 3200;

/**
 * Single-speed EV drivetrain. Full motor torque from a standstill up to BASE_SPEED (an instant,
 * flat shove: 0-30 mph in ~0.8 s), then constant power: pull falls off as 1/speed and aero drag
 * closes it out at MAX_SPEED (measured on Alaskan Way: 0-60 mph 1.9 s, 0-100 mph 6.2 s). Lifting
 * off regenerates: a firm, steady slow-down like one-pedal driving that blends into a hold.
 */
const MAX_SPEED = 56; // m/s, about 125 mph
const LAUNCH_ACCEL = 19; // m/s² at full torque
const BASE_SPEED = 14; // m/s (~31 mph): the motor runs out of torque and into its power limit here
const POWER_ACCEL = LAUNCH_ACCEL * BASE_SPEED; // accel × speed (m²/s³) along the power limit
/** Aero drag coefficient (1/m) that exactly balances full power at MAX_SPEED. */
const AERO = POWER_ACCEL / MAX_SPEED ** 3;
/** Override boost: extra shove (m/s²) fading to zero at BOOST_TOP_SPEED, with less aero drag. */
const BOOST_ACCEL = 9;
const BOOST_TOP_SPEED = 72; // m/s (~160 mph)
const BOOST_AERO = 0.55;
const REGEN_DECEL = 2.6; // m/s² lift-off regen
const REGEN_FADE_SPEED = 5; // regen eases out below this, where the hold takes over
const BRAKE_ACCEL = 24;
const REVERSE_SPEED = 12;
const REVERSE_ACCEL = 11;
const HOLD_SPEED = 2; // below this with no input, the car holds still (no rolling downhill)
/** How loud regen sounds relative to full drive torque (it is a gentler load on the motor). */
const REGEN_TORQUE = 0.45;

// Rear grips harder than front so the car straightens out on its own unless drifting.
const GRIP_FRONT = 1.8;
const GRIP_REAR = 2.0;
/** All tires while drifting: low, so the scripted drift below steers the car, not the tires. */
const GRIP_DRIFT = 0.3;
/** How far contact forces are lifted from the tire toward the COM (1 = no roll torque). */
const ANTI_ROLL = 0.75;

export const WHEELBASE = 2.7;
/** Steering is capped so a full-lock turn never asks for more sideways accel than this (m/s²). */
const MAX_TURN_ACCEL = 32;
const MAX_STEER = 0.6; // rad
const STEER_RATE = 7;
/**
 * Drifting is scripted, not simulated: the travel direction turns at steer × DRIFT_TURN_RATE,
 * the nose holds DRIFT_ANGLE into the turn, and speed lost to tire scrub is mostly refunded.
 * A handbrake tap latches the slide briefly, and releasing it blends grip back over
 * DRIFT_EXIT_TIME with an alignment assist, so the exit is a clean arc instead of a snap.
 */
const DRIFT_MIN_SPEED = 6;
const DRIFT_TURN_RATE = 1.4; // rad/s
const DRIFT_ANGLE = THREE.MathUtils.degToRad(37);
const DRIFT_ANGLE_GAIN = 4.5; // 1/s: how hard the nose is pulled toward DRIFT_ANGLE
const DRIFT_YAW_GAIN = 6.5; // 1/s: how quickly yaw rate tracks its target
const DRIFT_SPEED_KEEP = 0.88;
/** A tap keeps the slide alive this long after the button comes up (s). */
const DRIFT_TAP_HOLD = 0.3;
/** At speed, a hard brake plus steering also breaks the rear loose (s of combo needed). */
const BRAKE_DRIFT_TIME = 0.13;
const BRAKE_DRIFT_MIN_SPEED = 14; // m/s
/** Grip blends back over this long, and the nose is pulled onto its travel direction. */
const DRIFT_EXIT_TIME = 0.42;
const DRIFT_EXIT_ALIGN = 6; // 1/s
/**
 * Gentle stability control for keyboard driving: once the nose is more than ~7° off its
 * travel, a capped yaw torque helps it point where the car is actually going. It never
 * fights a deliberate handbrake drift, and it makes a spin recover instead of sticking.
 */
const ASSIST_SLIP = THREE.MathUtils.degToRad(7);
const ASSIST_GAIN = 3.2;
const ASSIST_MAX_YAW = 1.6; // rad/s of assist authority
/**
 * Wall glance. A contact within ~29° of the wall face slides: keep nearly all tangent speed,
 * gently point the nose down the wall, and report only the normal-component jolt so a
 * barrier brush does not read as a crash.
 */
const WALL_MIN_SPEED = 6;
const WALL_SHALLOW = 0.55; // normal speed ÷ tangent speed; tan(29°)
const WALL_KEEP = 0.96;
const WALL_REPORT = 0.22;
const WALL_ALIGN = 5; // 1/s nose alignment along the wall
/** Keep a wall grind planted: a small outward nudge and no lift off the barrier face. */
const WALL_PUSH = 0.15; // m/s away from the wall
const WALL_PLANT = 0.2; // m/s of upward velocity allowed to survive the contact
/** Damp roll while grinding so the sloped face cannot slowly tip the body over the barrier. */
const WALL_ROLL_DAMP = 4; // 1/s
/**
 * A steeper hit is answered by hand instead of by the solver (which stops the car dead and lets
 * the box ride up the face): the car rebounds off the face at a share of its normal speed,
 * loses tangent speed to friction that grows with the angle, stays flat, and stays planted.
 */
const HIT_BOUNCE = 0.2; // share of the normal speed handed back
const HIT_BOUNCE_MAX = 6; // m/s
/** Friction on the tangent speed (× normal impulse), eased in from the glance limit to ~40°. */
const HIT_FRICTION = 0.3;
const HIT_FRICTION_FULL = 0.85; // normal ÷ tangent speed (tan 40°) where friction is full
/** Seconds of extra pitch/roll damping after a hit, and the yaw rate a hit may leave behind. */
const HIT_SETTLE = 0.45;
const HIT_SETTLE_DAMP = 14; // 1/s
const HIT_MAX_YAW = 2.2; // rad/s
/** Below this normal speed (m/s) a wall contact is a lean, left to the solver. */
const HIT_MIN_NORMAL = 3;
/**
 * Corner clip: when only the outer part of the bumper meets the obstacle (a building corner, a
 * tree, a pole), slide the car off it instead of stopping it: rays along the travel direction
 * measure how much of the bumper overlaps, and the car is pushed sideways and yawed away.
 */
const CLIP_OVERLAP = 0.85; // m of bumper: more than this and it is a real head-on
const CLIP_REPORT = 0.3; // share of the velocity change reported: a clip is a brush, not a crash
const CLIP_KEEP = 0.8; // share of the forward speed kept
const CLIP_PUSH = 9; // 1/s: sideways speed per metre of overlap
const CLIP_YAW = 0.5; // rad/s away from the obstacle (more swings the tail into the corner)
const CLIP_TIME = 0.3; // s the clip owns the contact (no head-on response while it slides off)
const CLIP_REACH = 0.8; // m past the bumper the rays look
/** Clip rays across the swept width (× half of it), a sixth of it apart. */
const CLIP_RAYS = [-1, -5 / 6, -4 / 6, -3 / 6, -2 / 6, -1 / 6, 0, 1 / 6, 2 / 6, 3 / 6, 4 / 6, 5 / 6, 1];
/** Street furniture knocks the nose away from the pole (rad/s of yaw). */
const PROP_TWITCH = 0.25;
/** Kinds of hit, for sound and shake. */
export type HitKind = 'wall' | 'car' | 'prop' | 'land' | 'scrape';
/**
 * Collision groups (membership << 16 | filter). The taxi and every ray that stands in for it
 * (wheels, flight path, cameras) are group 1; knocked-over street furniture is group 2, and the
 * two ignore each other, so debris tumbles off buildings and the road but never jolts the taxi.
 */
export const SOLID_GROUPS = 0x0001_fffd;
export const DEBRIS_GROUPS = 0x0002_fffe;

/** The flight is marched in this many chords of ARC_DT seconds to find the landing. */
const ARC_CHORDS = 10;
const ARC_DT = 0.25;
/** Body centre to where the wheels first touch (m): the point the landing prediction tracks. */
const TOUCH_DROP = 0.15 + RAY_LENGTH;
/** Attitude gain (1/s) onto the landing surface in the last moments of a flight. */
const AIR_LAND_FOLLOW = 8;
const LANDING_DAMP_TIME = 0.22;
/**
 * Landing squash (looks only): the body drops onto its wheels and springs back, a cartoon beat on
 * top of the real suspension. Metres of drop per m/s of landing speed, its cap, and the spring.
 */
const SQUASH_PER_SPEED = 0.012;
const SQUASH_MAX = 0.16;
const SQUASH_SPRING = 260; // 1/s²
const SQUASH_DAMP = 17; // 1/s
/** Share of the drop also taken off the body's height, and given to its width and length. */
const SQUASH_SCALE = 0.9;
const LANDING_DAMP = 2.6;
/** Bump stop: the last part of the suspension travel stiffens so a big landing does not bottom out. */
export const BUMP_STOP = 0.72; // share of travel where it starts
export const BUMP_STOP_RATE = 9; // × SPRING over the stop
/** Rear wheels free-rev in the air under throttle (m/s of tread speed above the road speed). */
const FREE_REV = 26;

const SAFE_INTERVAL = 0.5;
const STUCK_RESET_TIME = 2;

export const BRAND_TEAL = '#1fb5a8';
/** The fleet's body paint (the liveries repaint it). */
const FLEET_WHITE = '#f7f8f8';
const BRAKE_IDLE = new THREE.Color('#6e1d1a');
const BRAKE_ON = new THREE.Color('#ff3b30');
const LIDAR_SPIN = 9; // rad/s
const BOOST_LIGHT = new THREE.Color('#ff9a1f'); // OVERRIDE: status ring and light bars, hot gold
const BOOST_SPIN = 3.4; // × LIDAR_SPIN while boosting: the roof sensor hunts like it means it

/** Each render tier's cut for taxi shadow casters; merged parts never straddle one (see buildMesh). */
const SHADOW_CUTS = [DESKTOP_TIER.shadowMinPart, PHONE_TIER.shadowMinPart];

/** Roof status ring colors (robotaxi states). */
export const STATUS_COLORS = { available: '#1fb5a8', enRoute: '#f2b33d', occupied: '#4f8cff' } as const;
export type TaxiStatus = keyof typeof STATUS_COLORS;

/** What the rest of the game (effects, audio, scoring) reads about the car each frame. */
export interface CarTelemetry {
  speed: number;
  forwardSpeed: number;
  throttle: number;
  /** Brake pedal while rolling forward, or handbrake. */
  braking: boolean;
  /** Override boost active this step. */
  boosting: boolean;
  drifting: boolean;
  /** Sideways speed of the rear axle (m/s): 0 when gripping, ~5-20 when sliding. */
  slipSpeed: number;
  /** Angle between heading and travel (radians, unsigned). */
  slipAngle: number;
  /** Wheels touching the ground (0-4). */
  grounded: number;
  /** Rear tire contact patches, left then right. */
  rear: { x: number; y: number; z: number; grounded: boolean }[];
  /** Motor load, -1..1: drive torque positive, regen and blended braking negative. */
  torque: number;
  /** Seconds since the last wheel left the ground (0 while any wheel touches). */
  airTime: number;
  /** Rear tread speed (m/s): the road speed on the ground; free-revs in the air under throttle. */
  wheelSpin: number;
  /** 0..1 while the body grinds along a wall. */
  scrape: number;
  /** Touchdowns so far (counts up once per landing) and the vertical speed of the latest one (m/s). */
  landings: number;
  landSpeed: number;
  /** Where the car will come down, predicted while airborne. */
  landAt: { x: number; y: number; z: number };
  /** Seconds to that touchdown, predicted while airborne (0 on the ground, Infinity if out of the prediction's reach). */
  landIn: number;
}

/** Velocity jolts the car's own tires didn't cause, since the last takeJolts(). */
export interface Jolts {
  /**
   * Largest horizontal velocity change from hitting something solid (m/s): walls, trees and
   * traffic. A wall the car slides along reports only its normal-component brush, and street
   * furniture it knocks over reports nothing here (it is not a crash).
   */
  impact: number;
  /** Largest upward velocity change from landing (m/s). */
  landing: number;
  /** Strength of the hardest hit of any kind, 0..1, for sound, shake and rumble. */
  hit: number;
  /** What that hit was. */
  kind: HitKind | null;
}

/** Street furniture the taxi ran through this step (see Surroundings.step). */
export interface PropStrike {
  /** Share of horizontal speed it cost (0.03-0.1). */
  cost: number;
  /** Which side of the taxi's centreline it was on: +1 right, -1 left. */
  side: number;
}

/** How the taxi reaches the world's movable things (wired once by main). */
export interface CarHooks {
  /** A kinematic body the taxi touched: if it is a traffic car, make it a dynamic body and say so. */
  knock?(collider: RAPIER.Collider): boolean;
  /**
   * Every step: the world around the taxi gets to react (trunks, knocked furniture), and returns
   * the street furniture the taxi's footprint ran into, or null.
   */
  props?(dt: number, x: number, z: number, fx: number, fz: number, vx: number, vz: number): PropStrike | null;
}

interface Wheel {
  mount: THREE.Vector3;
  front: boolean;
  compression: number;
  grounded: boolean;
  spin: number;
  mesh: THREE.Object3D;
  contact: THREE.Vector3;
}

export class Car {
  readonly mesh = new THREE.Group();
  /** The taxi's shadow casters and their size (m across): a phone keeps only the big ones (see RenderTier.shadowMinPart). */
  readonly shadowParts: { mesh: THREE.Mesh; size: number }[] = [];
  readonly body: RAPIER.RigidBody;
  private readonly collider: RAPIER.Collider;
  private readonly wheels: Wheel[];
  private lidar!: THREE.Group;
  private statusLight!: THREE.MeshBasicMaterial;
  private brakeLights!: THREE.MeshBasicMaterial;
  /** Per-vertex paint of the merged parts and the colours they were built with, for setLivery. */
  private readonly paint: { attr: THREE.BufferAttribute; base: Float32Array }[] = [];
  /** The side wordmark's canvas, redrawn in the livery's colour. */
  private wordmark!: { ctx: CanvasRenderingContext2D; texture: THREE.CanvasTexture };
  private status: TaxiStatus = 'available';
  private boostOn = false;
  /** Accumulated lidar spin (rad), so the boost can speed it up without a phase jump. */
  private lidarSpin = 0;
  private lastSyncMs = performance.now();
  private steerAngle = 0;
  /** Seconds left on a latched handbrake tap, and on the post-drift grip blend. */
  private driftLatch = 0;
  private driftExit = 0;
  private brakeDrift = 0;
  private wasDrifting = false;
  /** Seconds of extra suspension damping after a hard landing. */
  private landingDamp = 0;
  private readonly wallNormal = new THREE.Vector3();
  private readonly wallTorque = new THREE.Vector3();
  private safe = { position: new THREE.Vector3(), yaw: 0 };
  private safeTimer = 0;
  private stuckTimer = 0;
  // Pose at the start of the latest physics step, for render interpolation.
  private readonly prevPos = new THREE.Vector3();
  private readonly prevQuat = new THREE.Quaternion();
  private readonly currPos = new THREE.Vector3();
  private readonly currQuat = new THREE.Quaternion();
  private snapPose = true;
  /** Velocity right after our own tire impulses, to spot what the world did to us next step. */
  private readonly lastVel = new THREE.Vector3();
  private readonly lastAngVel = new THREE.Vector3();
  private jolts: Jolts = { impact: 0, landing: 0, hit: 0, kind: null };
  /** Seconds left of post-hit pitch/roll damping, and of a corner clip owning the contact. */
  private hitSettle = 0;
  private clipTime = 0;
  /** Player pitch lean in the air (rad), built up while the stick is held. */
  private airLean = 0;
  /** Average ground normal under the wheels on the latest grounded step (the ramp a jump leaves). */
  private readonly groundNormal = new THREE.Vector3(0, 1, 0);
  private gravityScale = 1;
  /** The world's movable things (traffic, street furniture); main wires them once. */
  hooks: CarHooks = {};
  readonly telemetry: CarTelemetry = {
    speed: 0, forwardSpeed: 0, throttle: 0, braking: false, boosting: false, drifting: false, slipSpeed: 0, slipAngle: 0, grounded: 0, torque: 0,
    rear: [{ x: 0, y: 0, z: 0, grounded: false }, { x: 0, y: 0, z: 0, grounded: false }],
    airTime: 0, wheelSpin: 0, scrape: 0, landings: 0, landSpeed: 0, landAt: { x: 0, y: 0, z: 0 }, landIn: 0,
  };
  /** Everything but the wheels: the landing squash moves it. */
  private readonly shell = new THREE.Group();
  /** Landing squash (m of drop) and its rate, and a landing speed waiting for the next sync. */
  private squash = 0;
  private squashRate = 0;
  private squashKick = 0;

  // Scratch values reused every step.
  private readonly q = new THREE.Quaternion();
  private readonly pos = new THREE.Vector3();
  private readonly up = new THREE.Vector3();
  private readonly fwd = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });

  constructor(
    private readonly physics: RAPIER.World,
    scene: THREE.Scene,
    gradient: THREE.Texture,
    /** position.y only bounds the ground search from above; the car is dropped onto whatever is below. */
    spawn: { position: THREE.Vector3; yaw: number },
  ) {
    this.body = physics.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setCcdEnabled(true).setAngularDamping(0.6).setLinearDamping(0.02),
    );
    // The body box slides off whatever it touches (min rule: the box's 0.15, not the ground's
    // 0.85): a hard landing or a brushed face must not grab the car and eat its speed.
    this.collider = physics.createCollider(
      RAPIER.ColliderDesc.cuboid(HALF.x, HALF.y, HALF.z)
        .setMassProperties(MASS, { x: 0, y: -COM_DROP, z: 0 }, INERTIA, { x: 0, y: 0, z: 0, w: 1 })
        .setFriction(0.15)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min)
        .setCollisionGroups(SOLID_GROUPS),
      this.body,
    );

    this.wheels = this.buildMesh(gradient);
    scene.add(this.mesh);
    this.safe = { position: spawn.position.clone(), yaw: spawn.yaw };
    this.respawn();
  }

  get speed(): number {
    const v = this.body.linvel();
    return Math.hypot(v.x, v.y, v.z);
  }

  step(dt: number, input: DriveInput): void {
    const t0 = this.body.translation();
    const r0 = this.body.rotation();
    this.prevPos.set(t0.x, t0.y, t0.z);
    this.prevQuat.set(r0.x, r0.y, r0.z, r0.w);
    if (input.reset) return this.respawn();

    const body = this.body;
    const t = body.translation();
    const r = body.rotation();
    this.pos.set(t.x, t.y, t.z);
    this.q.set(r.x, r.y, r.z, r.w);
    const up = this.up.set(0, 1, 0).applyQuaternion(this.q);
    const fwd = this.fwd.set(0, 0, 1).applyQuaternion(this.q);
    const right = this.right.set(-1, 0, 0).applyQuaternion(this.q);
    const wasAirborne = this.telemetry.grounded === 0;
    const fellAt = this.lastVel.y;
    this.landingDamp = Math.max(0, this.landingDamp - dt);
    this.driftExit = Math.max(0, this.driftExit - dt);

    // Handbrake tap or brake-then-steer latches a slide; the latch keeps it alive after a tap.
    const handbrakeDrift = input.handbrake && this.speed > DRIFT_MIN_SPEED;
    if (handbrakeDrift) {
      this.driftLatch = DRIFT_TAP_HOLD;
      this.driftExit = 0;
    } else {
      this.driftLatch = Math.max(0, this.driftLatch - dt);
    }
    if (!handbrakeDrift && input.brake > 0.6 && Math.abs(input.steer) > 0.3
      && this.speed > BRAKE_DRIFT_MIN_SPEED && this.telemetry.grounded > 0) {
      this.brakeDrift += dt;
      if (this.brakeDrift >= BRAKE_DRIFT_TIME) {
        this.driftLatch = Math.max(this.driftLatch, DRIFT_TAP_HOLD);
        this.brakeDrift = 0;
      }
    } else {
      this.brakeDrift = 0;
    }
    const drifting = (handbrakeDrift || this.driftLatch > 0) && this.speed > DRIFT_MIN_SPEED;
    if (this.wasDrifting && !drifting) this.driftExit = DRIFT_EXIT_TIME;
    this.wasDrifting = drifting;

    let lv = body.linvel();
    this.hitSettle = Math.max(0, this.hitSettle - dt);
    this.clipTime = Math.max(0, this.clipTime - dt);
    // A traffic car we just touched becomes a dynamic body. Undo the solver's stop against its
    // immovable kinematic self: the next step settles the crash between two real masses.
    if (this.knockTraffic()) {
      body.setLinvel(this.lastVel, true);
      body.setAngvel(this.lastAngVel, true);
      lv = body.linvel();
    }
    // Anything that changed our velocity since our last impulses (minus gravity) hit us.
    const rawImpact = Math.hypot(lv.x - this.lastVel.x, lv.z - this.lastVel.z);
    const wallImpact = this.collide(dt, input.steer);
    if (wallImpact !== null) lv = body.linvel();
    const impact = wallImpact === null ? rawImpact : Math.min(rawImpact, wallImpact);
    this.jolts.impact = Math.max(this.jolts.impact, impact);
    if (impact > 1) this.noteHit(impact / 15, this.touchKind ?? 'wall');
    const landing = lv.y - this.lastVel.y + GRAVITY * this.gravityScale * dt;
    this.jolts.landing = Math.max(this.jolts.landing, landing);
    if (landing > 4) this.noteHit((landing * 0.4) / 15, 'land');

    // Street furniture snaps off: a share of the speed and a twitch away from the pole.
    const strike = this.hooks.props?.(dt, this.pos.x, this.pos.z, fwd.x, fwd.z, lv.x, lv.z);
    if (strike) {
      const keep = 1 - strike.cost;
      body.setLinvel({ x: lv.x * keep, y: lv.y, z: lv.z * keep }, true);
      body.applyTorqueImpulse(this.wallTorque.copy(up).multiplyScalar(INERTIA.y * PROP_TWITCH * strike.side), true);
      lv = body.linvel();
      this.noteHit(Math.min(0.6, 0.12 + this.speed / 70), 'prop');
    }
    const forwardSpeed = lv.x * fwd.x + lv.y * fwd.y + lv.z * fwd.z;

    const steerLimit = Math.min(MAX_STEER, Math.atan((MAX_TURN_ACCEL * WHEELBASE) / Math.max(1, forwardSpeed * forwardSpeed)));
    const targetSteer = -input.steer * steerLimit;
    this.steerAngle += THREE.MathUtils.clamp(targetSteer - this.steerAngle, -STEER_RATE * dt, STEER_RATE * dt);

    let driveForce = 0;
    let torque = 0;
    if (input.throttle > 0) {
      const pull = Math.min(LAUNCH_ACCEL, POWER_ACCEL / Math.max(this.speed, 0.1));
      driveForce += MASS * pull * input.throttle;
      torque = (pull / LAUNCH_ACCEL) * input.throttle;
    }
    if (input.brake > 0) {
      if (forwardSpeed > 0.5) {
        driveForce -= MASS * BRAKE_ACCEL * input.brake;
        torque = -input.brake; // blended braking: the motor regenerates as hard as it can
      } else if (forwardSpeed > -REVERSE_SPEED) {
        driveForce -= MASS * REVERSE_ACCEL * input.brake;
        torque = 0.6 * input.brake;
      }
    }
    if (input.throttle === 0 && input.brake === 0 && this.speed > HOLD_SPEED) {
      torque = -REGEN_TORQUE * Math.min(1, this.speed / REGEN_FADE_SPEED);
    }
    // Override: the safety limiter off. A shove past the motor's power limit and a slipperier
    // aero curve, so the top speed climbs from ~125 to ~150 mph while it lasts.
    if (input.boost) {
      driveForce += MASS * BOOST_ACCEL * Math.max(0, 1 - Math.max(0, forwardSpeed) / BOOST_TOP_SPEED);
      torque = 1;
    }
    driveForce -= MASS * AERO * (input.boost ? BOOST_AERO : 1) * forwardSpeed * Math.abs(forwardSpeed);

    const com = this.pos.clone().addScaledVector(up, -COM_DROP);
    const wheelFwd = new THREE.Vector3();
    const side = new THREE.Vector3();
    const n = new THREE.Vector3();
    const contact = new THREE.Vector3();
    const origin = new THREE.Vector3();
    const quarterMass = MASS / 4;
    const scrub = new THREE.Vector3(); // summed lateral tire impulse this step
    // Rapier applies impulses to velocity immediately; queue them so every wheel reads the same
    // pre-step velocity. Applying in-loop made FL→RR order leak into a slow yaw drift.
    const pending: { impulse: THREE.Vector3; point: THREE.Vector3 }[] = [];
    let grounded = 0;
    let rearSpeed = 0;
    let nx = 0, ny = 0, nz = 0; // summed ground normals
    // 0 while fully slid, 1 when grip is back. Squared so the first instant of the exit still
    // carries slip, then the tires take over quickly without the old one-frame snap.
    const gripBlend = this.driftExit > 0 ? 1 - (this.driftExit / DRIFT_EXIT_TIME) ** 2 : 1;
    const damper = DAMPER * (1 + (LANDING_DAMP - 1) * (this.landingDamp / LANDING_DAMP_TIME));

    for (const w of this.wheels) {
      origin.copy(w.mount).applyQuaternion(this.q).add(this.pos);
      this.ray.origin = origin;
      // Rapier's heightfield misses perfectly vertical rays, so every ground ray leans slightly.
      this.ray.dir = { x: -up.x + 0.006, y: -up.y, z: -up.z + 0.006 };
      const hit = this.physics.castRayAndGetNormal(this.ray, RAY_LENGTH, true, undefined, SOLID_GROUPS, undefined, body);
      const prev = w.compression;
      w.grounded = hit !== null;
      if (!hit) {
        w.compression = 0;
        continue;
      }
      grounded++;
      w.compression = RAY_LENGTH - hit.timeOfImpact;
      const stop = Math.max(0, w.compression - BUMP_STOP * SUSPENSION_REST) * SPRING * BUMP_STOP_RATE;
      const springForce = Math.max(0, SPRING * w.compression + stop + damper * ((w.compression - prev) / dt));
      pending.push({ impulse: up.clone().multiplyScalar(springForce * dt), point: origin.clone() });

      n.set(hit.normal.x, hit.normal.y, hit.normal.z);
      nx += n.x; ny += n.y; nz += n.z;
      contact.copy(origin).addScaledVector(up, -hit.timeOfImpact);
      w.contact.copy(contact);
      wheelFwd.copy(fwd);
      if (w.front) wheelFwd.applyAxisAngle(up, this.steerAngle);
      wheelFwd.addScaledVector(n, -wheelFwd.dot(n)).normalize();
      side.crossVectors(n, wheelFwd).normalize();

      // Apply tire forces near COM height so they steer the car instead of rolling it.
      const lift = com.clone().sub(contact).dot(up) * ANTI_ROLL;
      const point = contact.clone().addScaledVector(up, lift);
      const pv = body.velocityAtPoint(point);
      const sideSpeed = pv.x * side.x + pv.y * side.y + pv.z * side.z;
      const wheelSpeed = pv.x * wheelFwd.x + pv.y * wheelFwd.y + pv.z * wheelFwd.z;
      const load = Math.max(springForce, quarterMass * 6);
      const grip = drifting ? GRIP_DRIFT : THREE.MathUtils.lerp(GRIP_DRIFT, w.front ? GRIP_FRONT : GRIP_REAR, gripBlend);
      const maxLateral = grip * load * dt;
      const lateral = THREE.MathUtils.clamp(-sideSpeed * quarterMass, -maxLateral, maxLateral);

      let longitudinal = (driveForce / 4) * dt;
      if (input.throttle === 0 && input.brake === 0) {
        // Lift-off regen: steady deceleration, easing out into the standstill hold.
        longitudinal -= Math.abs(wheelSpeed) < HOLD_SPEED
          ? THREE.MathUtils.clamp(wheelSpeed * quarterMass, -maxLateral, maxLateral)
          : Math.sign(wheelSpeed) * quarterMass * REGEN_DECEL * Math.min(1, Math.abs(wheelSpeed) / REGEN_FADE_SPEED) * dt;
      }
      if (input.handbrake && !drifting && !w.front) longitudinal -= THREE.MathUtils.clamp(wheelSpeed * quarterMass, -maxLateral, maxLateral);

      scrub.addScaledVector(side, lateral);
      pending.push({ impulse: side.clone().multiplyScalar(lateral).addScaledVector(wheelFwd, longitudinal), point });
      w.spin += (wheelSpeed / WHEEL_RADIUS) * dt;
      if (!w.front) rearSpeed += Math.abs(wheelSpeed) / 2;
    }
    for (const { impulse, point } of pending) body.applyImpulseAtPoint(impulse, point, true);

    // A hard touchdown gets one long suspension breath instead of pogoing off the bump stops.
    if (grounded > 0 && wasAirborne && fellAt < -4) this.landingDamp = LANDING_DAMP_TIME;
    const tel = this.telemetry;
    if (grounded > 0) {
      if (wasAirborne && tel.airTime > 0.12) {
        tel.landings++;
        tel.landSpeed = Math.max(0, -fellAt);
        this.squashKick = Math.max(this.squashKick, tel.landSpeed);
      }
      tel.airTime = 0;
      tel.landIn = 0;
      this.airLean = 0;
      if (ny > 0) this.groundNormal.set(nx, ny, nz).normalize();
    } else {
      if (tel.airTime === 0) this.launch();
      tel.airTime += dt;
    }

    if (grounded > 0 && drifting) {
      const travel = new THREE.Vector3(lv.x, lv.y, lv.z).addScaledVector(up, -(lv.x * up.x + lv.y * up.y + lv.z * up.z));
      const pathRate = -input.steer * DRIFT_TURN_RATE; // steering right is negative yaw
      body.applyImpulse(travel.clone().applyAxisAngle(up, pathRate * dt).sub(travel).multiplyScalar(MASS), true);

      travel.normalize();
      const noseAngle = Math.atan2(new THREE.Vector3().crossVectors(travel, fwd).dot(up), travel.dot(fwd));
      const targetAngle = -input.steer * DRIFT_ANGLE;
      const av = body.angvel();
      const yawRate = av.x * up.x + av.y * up.y + av.z * up.z;
      const targetYawRate = pathRate + (targetAngle - noseAngle) * DRIFT_ANGLE_GAIN;
      body.applyTorqueImpulse(up.clone().multiplyScalar(INERTIA.y * (targetYawRate - yawRate) * DRIFT_YAW_GAIN * dt), true);

      const lost = -scrub.dot(travel);
      if (lost > 0) body.applyImpulse(travel.multiplyScalar(lost * DRIFT_SPEED_KEEP), true);
    }

    // On the way out of a drift (or after a knock), point the nose where the car is actually
    // going. During the exit the tires still have some slip; the assist turns that ending into
    // a controlled arc. Once grip is back it is just stability control, capped so it can never
    // outmuscle the steering.
    if (grounded > 0 && !drifting) {
      const travel = new THREE.Vector3(lv.x, 0, lv.z);
      const planarSpeed = travel.length();
      if (planarSpeed > 2) {
        travel.divideScalar(planarSpeed);
        const noseAngle = Math.atan2(new THREE.Vector3().crossVectors(travel, fwd).dot(up), travel.dot(fwd));
        const av = body.angvel();
        const yawRate = av.x * up.x + av.y * up.y + av.z * up.z;
        if (this.driftExit > 0) {
          const targetYawRate = THREE.MathUtils.clamp(-noseAngle * DRIFT_EXIT_ALIGN, -2.5, 2.5);
          body.applyTorqueImpulse(up.clone().multiplyScalar(INERTIA.y * (targetYawRate - yawRate) * 4 * dt), true);
          const lost = -scrub.dot(travel);
          if (lost > 0) body.applyImpulse(travel.clone().multiplyScalar(lost * 0.8), true);
        } else if (Math.abs(noseAngle) > ASSIST_SLIP) {
          const targetYawRate = THREE.MathUtils.clamp(-noseAngle * ASSIST_GAIN, -ASSIST_MAX_YAW, ASSIST_MAX_YAW);
          body.applyTorqueImpulse(up.clone().multiplyScalar(INERTIA.y * (targetYawRate - yawRate) * 3 * dt), true);
        }
      }
    }

    // Air: lighter gravity, the nose following the arc, gentle player lean and spin. Near
    // touchdown everything blends onto the landing surface so the wheels meet it square.
    let gravityScale = 1;
    if (grounded === 0) {
      const tLand = this.fly(dt, input);
      tel.landIn = tLand;
      const easeIn = THREE.MathUtils.smoothstep(tel.airTime, 0, AIR_GRAVITY_EASE);
      const easeOut = THREE.MathUtils.smoothstep(tLand, 0.03, AIR_GRAVITY_EASE + 0.03);
      gravityScale = 1 + (AIR_GRAVITY - 1) * easeIn * easeOut;
      for (const w of this.wheels) w.spin += ((w.front ? forwardSpeed : tel.wheelSpin) / WHEEL_RADIUS) * dt;
      const target = Math.abs(forwardSpeed) + input.throttle * FREE_REV;
      tel.wheelSpin += THREE.MathUtils.clamp(target - tel.wheelSpin, -20 * dt, 45 * dt);
    } else {
      tel.wheelSpin = Math.abs(forwardSpeed);
    }
    if (gravityScale !== this.gravityScale) {
      this.gravityScale = gravityScale;
      body.setGravityScale(gravityScale, true);
    }

    // After a hit: kill the pitch and roll the impact left and keep the car off the face.
    if (this.hitSettle > 0) {
      const av = body.angvel();
      const k = 1 - Math.exp(-HIT_SETTLE_DAMP * dt);
      const pitchRate = av.x * right.x + av.y * right.y + av.z * right.z;
      const rollRate = av.x * fwd.x + av.y * fwd.y + av.z * fwd.z;
      this.wallTorque.copy(right).multiplyScalar(-pitchRate * INERTIA.x * k).addScaledVector(fwd, -rollRate * INERTIA.z * k);
      body.applyTorqueImpulse(this.wallTorque, true);
      const v = body.linvel();
      const lift = this.plantedLift(v.x, v.z) + WALL_PLANT * 2;
      if (v.y > lift) body.applyImpulse({ x: 0, y: (lift - v.y) * MASS, z: 0 }, true);
    }

    // Telemetry for effects, audio and scoring.
    const rearAxle = this.pos.clone().addScaledVector(fwd, -1.35);
    const rv = body.velocityAtPoint(rearAxle);
    const slipSpeed = Math.abs(rv.x * right.x + rv.y * right.y + rv.z * right.z);
    tel.speed = this.speed;
    tel.forwardSpeed = forwardSpeed;
    tel.throttle = input.throttle;
    tel.braking = (input.brake > 0 && forwardSpeed > 0.5) || (input.handbrake && this.speed > 1);
    tel.drifting = (drifting || this.driftExit > 0) && grounded > 0;
    tel.slipSpeed = grounded > 0 ? slipSpeed : 0;
    tel.slipAngle = Math.atan2(slipSpeed, Math.abs(forwardSpeed));
    tel.grounded = grounded;
    tel.torque = torque;
    tel.boosting = input.boost;
    // Wheels are ordered FL, FR, RL, RR (+x is the driver's left).
    for (const [i, w] of [this.wheels[2], this.wheels[3]].entries()) {
      tel.rear[i].x = w.contact.x;
      tel.rear[i].y = w.contact.y;
      tel.rear[i].z = w.contact.z;
      tel.rear[i].grounded = w.grounded;
    }

    const after = body.linvel();
    this.lastVel.set(after.x, after.y, after.z);
    const spin = body.angvel();
    this.lastAngVel.set(spin.x, spin.y, spin.z);
    this.trackSafety(dt, grounded, up);
  }

  /**
   * Walls, trees and anything else fixed that the solver just pushed us off, answered the
   * Crazy Taxi way:
   * - a glance (within ~29° of the face) slides: nearly all tangent speed kept, the nose pointed
   *   down the wall, only the normal-component brush reported, so a barrier brush is no crash;
   * - a steeper hit rebounds: HIT_BOUNCE of the normal speed back off the face, tangent speed
   *   lost to friction that grows with the angle, pitch and roll killed, no climbing the face;
   * - if only the outer part of the bumper met it (a building corner, a trunk), the car is slid
   *   off it sideways instead of stopped.
   *
   * A trimesh barrier can produce several manifolds at once, including sloped ones; the flattest
   * with the most contacts is the wall face. Moving bodies (knocked traffic) are left to the
   * solver. Returns the jolt to report, or null to report the raw velocity change.
   */
  private collide(dt: number, steer: number): number | null {
    this.touchKind = null;
    this.telemetry.scrape = Math.max(0, this.telemetry.scrape - dt * 6);
    const prev = this.lastVel;
    this.wallBest = 0;
    this.wallHit = null;
    this.physics.contactPairsWith(this.collider, this.visitContact);
    const wall = this.wallHit as RAPIER.Collider | null;
    if (!wall) return null;
    this.touchKind = 'wall';
    const prevSpeed = Math.hypot(prev.x, prev.z);
    if (prevSpeed < WALL_MIN_SPEED) return null;
    const nx = this.wallNormal.x;
    const nz = this.wallNormal.z;
    const pvn = prev.x * nx + prev.z * nz; // negative: into the face
    if (pvn > -0.5) return null;
    const lv = this.body.linvel();
    const ptx = prev.x - nx * pvn;
    const ptz = prev.z - nz * pvn;
    const prevTangent = Math.hypot(ptx, ptz);
    const steepness = -pvn / Math.max(prevTangent, 1e-3);
    const report = -pvn * WALL_REPORT;
    // Only forward glances slide; reversing along a wall is rare and reads as a scrape.
    if (steepness < WALL_SHALLOW && prevTangent > 1 && (ptx * this.fwd.x + ptz * this.fwd.z) / prevTangent > 0.5) {
      return this.slide(dt, steer, nx, nz, ptx / prevTangent, ptz / prevTangent, prevTangent, report);
    }
    // A slow lean on the wall stays with the solver.
    if (-pvn < HIT_MIN_NORMAL) return Math.hypot(lv.x, lv.z) > prevSpeed * 0.72 ? report : null;
    // A clip keeps sliding off its corner; while it does, anything else is the solver's.
    const clip = this.measureClip(wall, prev.x / prevSpeed, prev.z / prevSpeed);
    if (clip !== 0) return this.clipOff(clip, prev.x / prevSpeed, prev.z / prevSpeed, prevSpeed);
    if (this.clipTime > 0) return Math.hypot(lv.x, lv.z) > prevSpeed * 0.72 ? report : null;

    // Rebound: the face hands back a share of the normal speed and friction eats tangent speed,
    // more the squarer the hit. Flat and planted: pitch and roll are killed, no lift survives.
    const vin = -pvn;
    const out = Math.min(HIT_BOUNCE_MAX, vin * HIT_BOUNCE);
    const friction = HIT_FRICTION * THREE.MathUtils.smoothstep(steepness, WALL_SHALLOW, HIT_FRICTION_FULL);
    const keep = prevTangent > 1e-3 ? Math.max(0, prevTangent - friction * (vin + out)) / prevTangent : 0;
    const vx = nx * out + ptx * keep;
    const vz = nz * out + ptz * keep;
    this.body.setLinvel({ x: vx, y: Math.min(lv.y, prev.y, this.plantedLift(vx, vz)), z: vz }, true);
    this.keepYawOnly(HIT_MAX_YAW);
    this.hitSettle = HIT_SETTLE;
    return Math.hypot(vx - prev.x, vz - prev.z);
  }

  // Contact visitors for collide() and knockTraffic(): stable callbacks, no per-step closures.
  private wallBest = 0;
  private wallHit: RAPIER.Collider | null = null;
  private wallOther: RAPIER.Collider | null = null;
  private touchKind: HitKind | null = null;
  private readonly scratchNormal = { x: 0, y: 0, z: 0 };
  private readonly visitManifold = (manifold: RAPIER.TempContactManifold) => {
    const other = this.wallOther!;
    const points = manifold.numContacts();
    if (other.parent()?.isDynamic()) {
      if (points > 0) this.touchKind = 'car';
      return;
    }
    // A flat trimesh barrier or a round trunk can show the car one point; boxes need a face.
    // (shapeType reads the world; `shape` would copy a whole trimesh into JS and keep it.)
    const shape = other.shapeType();
    const minPoints = shape === RAPIER.ShapeType.TriMesh || shape === RAPIER.ShapeType.Cylinder ? 1 : 2;
    if (points < minPoints) return;
    const n = manifold.normal(this.scratchNormal);
    const flatness = 1 - Math.abs(n.y);
    if (flatness < 0.5) return; // ground, curb or slope, not a wall
    const prev = this.lastVel;
    const vn = prev.x * n.x + prev.z * n.z;
    if (Math.abs(vn) < 0.5) return;
    const score = Math.min(points, 4) + flatness * 2;
    if (score <= this.wallBest) return;
    // Make the normal horizontal and point it from the wall into the car (against the approach).
    const s = (vn > 0 ? -1 : 1) / Math.hypot(n.x, n.z);
    this.wallNormal.set(n.x * s, 0, n.z * s);
    this.wallBest = score;
    this.wallHit = other;
  };
  private readonly visitContact = (other: RAPIER.Collider) => {
    if (other.isSensor()) return;
    this.wallOther = other;
    this.physics.contactPair(this.collider, other, this.visitManifold);
  };

  /** Glance: slide along the face (see collide). */
  private slide(dt: number, steer: number, nx: number, nz: number, dx: number, dz: number, prevTangent: number, report: number): number {
    const body = this.body;
    const lv = body.linvel();
    const vn = lv.x * nx + lv.z * nz;
    const tangent = Math.hypot(lv.x - nx * vn, lv.z - nz * vn);
    const keep = Math.max(tangent, prevTangent * WALL_KEEP);
    const desiredX = dx * keep;
    const desiredZ = dz * keep;
    if (Math.hypot(desiredX - lv.x, desiredZ - lv.z) > 0.2) {
      body.applyImpulse({ x: (desiredX - lv.x) * MASS, y: 0, z: (desiredZ - lv.z) * MASS }, true);
    }
    this.telemetry.scrape = Math.max(this.telemetry.scrape, THREE.MathUtils.clamp(keep / 25, 0.25, 1));
    if (report > 1) this.noteHit(Math.min(0.5, report / 15), 'scrape');

    // A jersey face is not vertical: a fast grind would walk the body up the slope until the
    // taxi is riding the barrier. Nudge off the face and kill the lift, but leave roll to the
    // suspension — an extra righting torque here was enough to flip the car over the wall.
    if (this.telemetry.grounded > 0) {
      const v = body.linvel();
      const most = this.plantedLift(v.x, v.z);
      if (v.y > most) body.applyImpulse({ x: 0, y: (most - v.y) * MASS, z: 0 }, true);
      body.applyImpulse({ x: nx * WALL_PUSH * MASS, y: 0, z: nz * WALL_PUSH * MASS }, true);
      const av = body.angvel();
      const rollRate = av.x * this.fwd.x + av.y * this.fwd.y + av.z * this.fwd.z;
      if (Math.abs(rollRate) > 0.05) {
        this.wallTorque.copy(this.fwd).multiplyScalar(-INERTIA.z * rollRate * WALL_ROLL_DAMP * dt);
        body.applyTorqueImpulse(this.wallTorque, true);
      }
    }

    // Line the nose up with the wall so the next contact is parallel, not another bite.
    if (Math.abs(steer) < 0.6) {
      const noseAngle = Math.atan2(dz * this.fwd.x - dx * this.fwd.z, dx * this.fwd.x + dz * this.fwd.z);
      if (Math.abs(noseAngle) > 0.04) {
        const av = body.angvel();
        const yawRate = av.x * this.up.x + av.y * this.up.y + av.z * this.up.z;
        const targetYawRate = THREE.MathUtils.clamp(-noseAngle * WALL_ALIGN, -1.5, 1.5);
        this.wallTorque.copy(this.up).multiplyScalar(INERTIA.y * (targetYawRate - yawRate) * 3 * dt);
        body.applyTorqueImpulse(this.wallTorque, true);
      }
    }
    return report;
  }

  /**
   * How much of the bumper meets `wall`, from rays cast along the travel direction (dx, dz)
   * across the car's swept width. 0: a real head-on (the middle of the bumper is in it, both
   * edges are, or the rays found nothing). Otherwise the overlap in metres, signed +right/-left.
   */
  private measureClip(wall: RAPIER.Collider, dx: number, dz: number): number {
    const rx = -dz;
    const rz = dx;
    const f = this.fwd;
    const r = this.right;
    // The footprint seen along the travel direction: half its depth and half its width.
    const reach = Math.abs(HALF.z * (f.x * dx + f.z * dz)) + Math.abs(HALF.x * (r.x * dx + r.z * dz)) + CLIP_REACH;
    const width = Math.abs(HALF.x * (r.x * rx + r.z * rz)) + Math.abs(HALF.z * (f.x * rx + f.z * rz));
    const t = this.body.translation();
    let inner = Infinity;
    let side = 0;
    this.clipTarget = wall.handle;
    for (const k of CLIP_RAYS) {
      const o = k * width;
      this.ray.origin = { x: t.x + rx * o, y: t.y - 0.2, z: t.z + rz * o };
      this.ray.dir = { x: dx, y: 0, z: dz };
      const hit = this.physics.castRay(this.ray, reach, true, undefined, undefined, undefined, this.body, this.onlyClipTarget);
      if (!hit) continue;
      if (Math.abs(k) < 0.3) return 0;
      if (side !== 0 && Math.sign(k) !== side) return 0;
      side = Math.sign(k);
      inner = Math.min(inner, Math.abs(o));
    }
    if (side === 0) return 0;
    // The obstacle's edge is somewhere in the half-gap inside the innermost ray that hit it.
    const overlap = width - inner + width / 12 + 0.05;
    return overlap > CLIP_OVERLAP ? 0 : side * overlap;
  }
  private clipTarget = -1;
  private readonly onlyClipTarget = (c: RAPIER.Collider) => c.handle === this.clipTarget;

  /**
   * Corner clip: step the car sideways off the corner (by the measured overlap, so the solver
   * has nothing left to stop), keep most of the forward speed with a shove away from it, and
   * yaw the nose away (see collide).
   */
  private clipOff(clip: number, dx: number, dz: number, prevSpeed: number): number {
    const prev = this.lastVel;
    const side = Math.sign(clip);
    const rx = -dz;
    const rz = dx;
    const t = this.body.translation();
    this.body.setTranslation({ x: t.x - rx * clip, y: t.y, z: t.z - rz * clip }, true);
    const push = THREE.MathUtils.clamp(Math.abs(clip) * CLIP_PUSH, 2, 6);
    // A second bite at the same corner (the clip is still running) costs no more speed.
    const along = prevSpeed * (this.clipTime > 0 ? 1 : CLIP_KEEP);
    const vx = dx * along - rx * side * push;
    const vz = dz * along - rz * side * push;
    this.body.setLinvel({ x: vx, y: Math.min(this.body.linvel().y, prev.y, this.plantedLift(vx, vz)), z: vz }, true);
    // An obstacle on the right turns the nose left (positive yaw), and vice versa.
    this.body.setAngvel({ x: 0, y: side * CLIP_YAW, z: 0 }, true);
    this.clipTime = CLIP_TIME;
    this.hitSettle = HIT_SETTLE * 0.6;
    return Math.hypot(vx - prev.x, vz - prev.z) * CLIP_REPORT;
  }

  /** Most upward speed (m/s) a hit may leave at (vx, vz): the climb of the road under the wheels, plus WALL_PLANT. */
  private plantedLift(vx: number, vz: number): number {
    const g = this.groundNormal;
    return Math.max(0, -(g.x * vx + g.z * vz) / g.y) + WALL_PLANT;
  }

  /** Keep only the yaw part of the spin (capped): an impact must not pitch or roll the car. */
  private keepYawOnly(maxYaw: number) {
    const av = this.body.angvel();
    const up = this.up;
    const yaw = THREE.MathUtils.clamp(av.x * up.x + av.y * up.y + av.z * up.z, -maxYaw, maxYaw);
    this.body.setAngvel({ x: up.x * yaw, y: up.y * yaw, z: up.z * yaw }, true);
  }

  /**
   * A kinematic traffic car we are touching becomes a dynamic body (traffic owns that), so the
   * crash is settled by the solver between two real masses. True if one was knocked this step.
   * The body changes type outside the contact query: Rapier's world is borrowed inside it.
   */
  private knockTraffic(): boolean {
    if (!this.hooks.knock) return false;
    this.knockTarget = null;
    this.physics.contactPairsWith(this.collider, this.visitKnock);
    return this.knockTarget !== null && this.hooks.knock(this.knockTarget);
  }
  private knockTarget: RAPIER.Collider | null = null;
  private knockOther: RAPIER.Collider | null = null;
  private readonly visitKnockManifold = (m: RAPIER.TempContactManifold) => {
    if (m.numContacts() > 0) this.knockTarget = this.knockOther;
  };
  private readonly visitKnock = (other: RAPIER.Collider) => {
    if (this.knockTarget || !other.parent()?.isKinematic()) return;
    this.knockOther = other;
    this.physics.contactPair(this.collider, other, this.visitKnockManifold);
  };

  /** The step the last wheel leaves: keep the vertical speed the ramp was giving the car. */
  private launch() {
    const g = this.groundNormal;
    if (g.y < 0.5) return;
    const v = this.body.linvel();
    // On a surface with normal g, travelling at (vx, vz) climbs at -(g·v_h) / g.y.
    const ramp = -(g.x * v.x + g.z * v.z) / g.y;
    const want = ramp * LAUNCH_KEEP;
    if (ramp > 0.5 && v.y < want) this.body.setLinvel({ x: v.x, y: want, z: v.z }, true);
  }

  /**
   * Airborne attitude. The arc is marched in chords to find where and when the wheels will meet
   * the ground (and its slope); the nose follows the flight path with a little lag, the player
   * adds a gentle lean, roll and spin, and over the last AIR_LAND_BLEND seconds the target
   * becomes the landing surface. Returns the predicted time to touchdown (s, Infinity if none).
   */
  private fly(dt: number, input: DriveInput): number {
    const body = this.body;
    const v = body.linvel();
    const fwd = this.fwd;
    const right = this.right;
    const up = this.up;
    const g = GRAVITY * AIR_GRAVITY;
    const land = this.telemetry.landAt;
    let tLand = Infinity;
    let px = this.pos.x;
    let py = this.pos.y - TOUCH_DROP;
    let pz = this.pos.z;
    land.x = px + v.x; land.y = py; land.z = pz + v.z;
    for (let i = 1; i <= ARC_CHORDS; i++) {
      const t = i * ARC_DT;
      const qx = this.pos.x + v.x * t;
      const qy = this.pos.y - TOUCH_DROP + v.y * t - 0.5 * g * t * t;
      const qz = this.pos.z + v.z * t;
      const len = Math.hypot(qx - px, qy - py, qz - pz);
      const o = this.arcRay.origin;
      const dir = this.arcRay.dir;
      o.x = px; o.y = py; o.z = pz;
      dir.x = (qx - px) / len + 0.0001; dir.y = (qy - py) / len; dir.z = (qz - pz) / len + 0.0001;
      const hit = this.physics.castRayAndGetNormal(this.arcRay, len, true, undefined, SOLID_GROUPS, undefined, body);
      if (hit) {
        tLand = (i - 1 + hit.timeOfImpact / len) * ARC_DT;
        land.x = px + dir.x * hit.timeOfImpact; land.y = py + dir.y * hit.timeOfImpact; land.z = pz + dir.z * hit.timeOfImpact;
        this.landNormal.set(hit.normal.x, hit.normal.y, hit.normal.z);
        break;
      }
      px = qx;
      py = qy;
      pz = qz;
    }

    // Flight path angle along the heading; a car falling straight down just stays level.
    const along = v.x * fwd.x + v.z * fwd.z;
    const path = THREE.MathUtils.clamp(Math.abs(along) < 4 ? 0 : along > 0 ? Math.atan2(v.y, along) : -Math.atan2(v.y, -along), -AIR_PATH_LIMIT, AIR_PATH_LIMIT);
    this.airLean = THREE.MathUtils.clamp(this.airLean + (input.brake - input.throttle) * AIR_PITCH_RATE * dt, -AIR_PITCH_LEAN, AIR_PITCH_LEAN);
    let pitchTarget = THREE.MathUtils.clamp(path + this.airLean, path - AIR_PITCH_LIMIT, path + AIR_PITCH_LIMIT);
    let rollTarget = input.steer * AIR_ROLL_LEAN;
    // A wall or a building ahead is not a landing: only drivable ground sets the touchdown attitude.
    const near = this.landNormal.y > 0.7 ? 1 - THREE.MathUtils.smoothstep(tLand, 0.06, AIR_LAND_BLEND) : 0;
    if (near > 0) {
      const n = this.landNormal;
      const fl = Math.hypot(fwd.x, fwd.z) || 1;
      const fx = fwd.x / fl;
      const fz = fwd.z / fl;
      const surfacePitch = -Math.atan2(n.x * fx + n.z * fz, n.y);
      const surfaceRoll = Math.atan2(n.x * -fz + n.z * fx, n.y);
      pitchTarget += (surfacePitch - pitchTarget) * near;
      rollTarget += (surfaceRoll - rollTarget) * near;
    }
    const pitch = Math.asin(THREE.MathUtils.clamp(fwd.y, -1, 1));
    const roll = Math.asin(THREE.MathUtils.clamp(-right.y, -1, 1));
    const pitchRate = (pitchTarget - pitch) * (AIR_NOSE_FOLLOW + (AIR_LAND_FOLLOW - AIR_NOSE_FOLLOW) * near);
    const rollRate = (rollTarget - roll) * AIR_LAND_FOLLOW;
    const yawRate = -input.steer * AIR_YAW_RATE * (1 - near);
    const av = body.angvel();
    const k = AIR_RATE_GAIN * dt;
    this.wallTorque
      .copy(right).multiplyScalar(INERTIA.x * (pitchRate - (av.x * right.x + av.y * right.y + av.z * right.z)) * k)
      .addScaledVector(fwd, INERTIA.z * (rollRate - (av.x * fwd.x + av.y * fwd.y + av.z * fwd.z)) * k)
      .addScaledVector(up, INERTIA.y * (yawRate - (av.x * up.x + av.y * up.y + av.z * up.z)) * k);
    body.applyTorqueImpulse(this.wallTorque, true);
    return tLand;
  }
  private readonly landNormal = new THREE.Vector3(0, 1, 0);
  private readonly arcRay = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });

  /** Remember the hardest hit since the last takeJolts(), for sound and shake. */
  private noteHit(strength: number, kind: HitKind) {
    if (strength > this.jolts.hit) {
      this.jolts.hit = Math.min(1, strength);
      this.jolts.kind = kind;
    }
  }

  /** Collision/landing jolts accumulated since the last call (then reset). */
  takeJolts(): Jolts {
    const j = this.jolts;
    this.jolts = { impact: 0, landing: 0, hit: 0, kind: null };
    return j;
  }

  /**
   * Place the visible model between the last two physics poses. Physics runs at a fixed 60 Hz
   * but displays refresh at 60-144 Hz; without this the car (and the camera chasing it) moves
   * on some frames and not others, which reads as the whole city juddering.
   * `alpha` is how far the render time is into the next physics step (0..1).
   */
  sync(alpha: number): void {
    const t = this.body.translation();
    const r = this.body.rotation();
    this.currPos.set(t.x, t.y, t.z);
    this.currQuat.set(r.x, r.y, r.z, r.w);
    if (this.snapPose) {
      this.prevPos.copy(this.currPos);
      this.prevQuat.copy(this.currQuat);
      this.snapPose = false;
    }
    this.mesh.position.lerpVectors(this.prevPos, this.currPos, alpha);
    this.mesh.quaternion.slerpQuaternions(this.prevQuat, this.currQuat, alpha);
    for (const w of this.wheels) {
      const drop = w.grounded ? RAY_LENGTH - w.compression - WHEEL_RADIUS : SUSPENSION_REST;
      w.mesh.position.set(w.mount.x, w.mount.y - drop, w.mount.z);
      w.mesh.rotation.set(w.spin, w.front ? this.steerAngle : 0, 0, 'YXZ');
    }
    // The lidar spins on wall-clock time, boosted while OVERRIDE fires. Accumulating (rather
    // than reading the clock directly) lets the rate change without a phase jump.
    const now = performance.now();
    const frame = Math.min(0.1, Math.max(0, (now - this.lastSyncMs) / 1000));
    this.lidarSpin += LIDAR_SPIN * (this.boostOn ? BOOST_SPIN : 1) * frame;
    this.lastSyncMs = now;
    this.springSquash(frame);
    this.lidar.rotation.y = this.lidarSpin;
    this.brakeLights.color.copy(this.boostOn ? BOOST_LIGHT : this.telemetry.braking ? BRAKE_ON : BRAKE_IDLE);
  }

  /** The landing squash: a kick from the latest touchdown, sprung back on the frame clock. */
  private springSquash(dt: number) {
    if (this.squashKick > 0) {
      this.squashRate += Math.min(SQUASH_MAX, this.squashKick * SQUASH_PER_SPEED) * 14;
      this.squashKick = 0;
    }
    if (this.squash === 0 && this.squashRate === 0) return;
    // Sub-stepped: a 100 ms frame must not blow the stiff spring up.
    for (let left = dt; left > 0; left -= 1 / 120) {
      const h = Math.min(left, 1 / 120);
      this.squashRate += (-SQUASH_SPRING * this.squash - SQUASH_DAMP * this.squashRate) * h;
      this.squash += this.squashRate * h;
    }
    if (Math.abs(this.squash) < 1e-4 && Math.abs(this.squashRate) < 1e-3) this.squash = this.squashRate = 0;
    const s = THREE.MathUtils.clamp(this.squash, -SQUASH_MAX * 0.5, SQUASH_MAX);
    const k = (s * SQUASH_SCALE) / (HALF.y * 2);
    this.shell.position.y = -s;
    this.shell.scale.set(1 + k * 0.5, 1 - k, 1 + k * 0.3);
  }

  /** Turn the wheels as if the taxi had rolled `distance` metres: a replay moves the mesh, not the body. */
  roll(distance: number): void {
    for (const w of this.wheels) w.spin += distance / WHEEL_RADIUS;
  }

  setStatus(status: TaxiStatus) {
    this.status = status;
    if (!this.boostOn) this.statusLight.color.set(STATUS_COLORS[status]);
  }

  /**
   * OVERRIDE costume: while the boost fires, the roof status ring and the rear light bars burn
   * hot gold and the lidar spins 3.4× faster; releasing restores the taxi's status colour.
   * Materials and spin only: no geometry, no extra draw calls.
   */
  setBoost(on: boolean): void {
    if (on === this.boostOn) return;
    this.boostOn = on;
    this.statusLight.color.set(on ? BOOST_LIGHT : STATUS_COLORS[this.status]);
  }

  /**
   * Repaint the taxi (the career's liveries): the white body becomes `body`, the teal stripe
   * `stripe`, the wordmark `word`. Everything else keeps its colour.
   */
  setLivery(body: string, stripe: string, word: string) {
    // The built colours as the Float32 paint holds them, so they compare exactly.
    const from = [new THREE.Color(FLEET_WHITE), new THREE.Color(BRAND_TEAL)].map((c) => [Math.fround(c.r), Math.fround(c.g), Math.fround(c.b)]);
    const to = [new THREE.Color(body), new THREE.Color(stripe)];
    for (const { attr, base } of this.paint) {
      const rgb = attr.array as Float32Array;
      for (let i = 0; i < base.length; i += 3) {
        const k = from.findIndex(([r, g, b]) => r === base[i] && g === base[i + 1] && b === base[i + 2]);
        if (k >= 0) to[k].toArray(rgb, i);
      }
      attr.needsUpdate = true;
    }
    this.drawWordmark(word);
  }

  private drawWordmark(color: string) {
    const { ctx, texture } = this.wordmark;
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    ctx.fillStyle = color;
    ctx.font = 'bold 40px "Helvetica Neue", Arial, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText('SeaTaxi', 8, 34);
    texture.needsUpdate = true;
  }

  private trackSafety(dt: number, grounded: number, up: THREE.Vector3) {
    const t = this.body.translation();
    if (t.y < -1.5) return this.respawn();

    const upright = up.y > 0.9;
    this.safeTimer += dt;
    if (grounded === 4 && upright && this.safeTimer > SAFE_INTERVAL) {
      this.safeTimer = 0;
      this.safe.position.set(t.x, t.y, t.z);
      this.safe.yaw = Math.atan2(this.fwd.x, this.fwd.z);
    }

    this.stuckTimer = !upright && this.speed < 2 ? this.stuckTimer + dt : 0;
    if (this.stuckTimer > STUCK_RESET_TIME) this.respawn();
  }

  /** Set the taxi down at (x, y, z) heading `yaw`, at rest; it becomes the safe spot a later respawn returns to. */
  placeAt(x: number, y: number, z: number, yaw: number) {
    this.safe.position.set(x, y, z);
    this.safe.yaw = yaw;
    this.safeTimer = 0;
    this.respawn();
  }

  private respawn() {
    const p = this.safe.position;
    this.ray.origin = { x: p.x, y: p.y + 3, z: p.z };
    this.ray.dir = { x: 0.006, y: -1, z: 0.006 };
    const hit = this.physics.castRay(this.ray, 1200, true, undefined, SOLID_GROUPS, undefined, this.body);
    const y = (hit ? p.y + 3 - hit.timeOfImpact : p.y) + 1.2;
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), this.safe.yaw);
    this.body.setTranslation({ x: p.x, y, z: p.z }, true);
    this.body.setRotation(q, true);
    this.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.steerAngle = 0;
    this.stuckTimer = 0;
    this.driftLatch = 0;
    this.driftExit = 0;
    this.brakeDrift = 0;
    this.wasDrifting = false;
    this.landingDamp = 0;
    this.snapPose = true;
    this.lastVel.set(0, 0, 0);
    this.lastAngVel.set(0, 0, 0);
    this.jolts = { impact: 0, landing: 0, hit: 0, kind: null };
    this.hitSettle = 0;
    this.clipTime = 0;
    this.airLean = 0;
    this.telemetry.airTime = 0;
    this.gravityScale = 1;
    this.body.setGravityScale(1, true);
    for (const w of this.wheels) w.compression = 0;
  }

  /**
   * SeaTaxi robotaxi: a white EV crossover with a glass cabin, a spinning roof lidar, fender and
   * bumper sensors, a teal brand stripe, and light bars front and rear.
   *
   * Parts that never move against each other share a draw: each carries its colour per vertex on
   * one shared toon (or unlit) material, and merges with the rest of its rigid piece (the body,
   * the lidar head, each wheel). The status ring and brake bar change colour, so they keep their
   * own materials.
   */
  private buildMesh(gradient: THREE.Texture): Wheel[] {
    let ranks = 0;
    type Paint = { color: THREE.Color; rank: number };
    /** A part colour, ranked in the order its own material used to be made (and drawn: three sorts opaque draws by material id). */
    const mat = (color: string): Paint => ({ color: new THREE.Color(color), rank: ranks++ });
    type Piece = { geo: THREE.BufferGeometry; rank: number; size: number };
    const toon = new THREE.MeshToonMaterial({ gradientMap: gradient, vertexColors: true });
    const unlit = new THREE.MeshBasicMaterial({ vertexColors: true });
    /** A part moved into its parent's frame and painted per vertex; its size (m across) picks its shadow class. */
    const piece = (geo: THREE.BufferGeometry, paint: Paint | null, x = 0, y = 0, z = 0): Piece => {
      geo.computeBoundingSphere();
      const size = geo.boundingSphere!.radius * 2;
      const g = (geo.index ? geo.toNonIndexed() : geo).translate(x, y, z);
      if (paint) {
        g.deleteAttribute('uv');
        const rgb = new Float32Array(g.getAttribute('position').count * 3);
        for (let i = 0; i < rgb.length; i += 3) paint.color.toArray(rgb, i);
        g.setAttribute('color', new THREE.BufferAttribute(rgb, 3));
      }
      return { geo: g, rank: paint?.rank ?? 0, size };
    };
    const cast = (mesh: THREE.Mesh, size: number) => {
      mesh.castShadow = true;
      this.shadowParts.push({ mesh, size });
    };
    /**
     * One draw per shadow class for parts that never move against each other. A class holds the
     * parts every render tier treats alike (cast or not), so each tier keeps the casters it had
     * when every part was its own mesh. Parts stay in their old draw order, so faces that touch
     * resolve the same way.
     */
    const merge = (pieces: Piece[], material: THREE.Material, parent: THREE.Object3D) => {
      const classes = new Map<number, Piece[]>();
      for (const p of pieces) {
        const k = SHADOW_CUTS.reduce((n, cut) => n + (p.size >= cut ? 1 : 0), 0);
        const group = classes.get(k);
        if (group) group.push(p);
        else classes.set(k, [p]);
      }
      for (const group of classes.values()) {
        group.sort((a, b) => a.rank - b.rank);
        const geo = group.length === 1 ? group[0].geo : mergeGeometries(group.map((p) => p.geo))!;
        if (group.length > 1) for (const p of group) p.geo.dispose();
        const mesh = new THREE.Mesh(geo, material);
        parent.add(mesh);
        const color = geo.getAttribute('color') as THREE.BufferAttribute | undefined;
        if (color) this.paint.push({ attr: color, base: (color.array as Float32Array).slice() });
        cast(mesh, Math.min(...group.map((p) => p.size)));
      }
    };
    /** A part with a material of its own (its colour changes at run time). */
    const add = (geo: THREE.BufferGeometry, material: THREE.Material, x: number, y: number, z: number) => {
      const m = new THREE.Mesh(geo, material);
      m.position.set(x, y, z);
      this.shell.add(m);
      geo.computeBoundingSphere();
      cast(m, geo.boundingSphere!.radius * 2);
    };
    /** Extrude a side profile drawn in (z, y) across the car's width, centered on x = 0. */
    const profile = (width: number, bevel: number, draw: (s: THREE.Shape) => void) => {
      const shape = new THREE.Shape();
      draw(shape);
      const depth = width - bevel * 2;
      return new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: bevel > 0, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 3, curveSegments: 12 })
        .rotateY(-Math.PI / 2)
        .translate(depth / 2, 0, 0);
    };
    const poly = (pts: [number, number][]) => (s: THREE.Shape) => {
      s.moveTo(pts[0][0], pts[0][1]);
      for (const [z, y] of pts.slice(1)) s.lineTo(z, y);
      s.closePath();
    };

    const white = mat(FLEET_WHITE);
    const black = mat('#1e2328');
    const glass = mat('#1b2630');
    /** The body's toon parts and its unlit trim (front light bar, brand stripes). */
    const shell: Piece[] = [];
    const trim: Piece[] = [];
    const ARCH = 0.48;
    const AXLE_Y = -0.41;
    // Body: short hood, tall beltline, crossover stance.
    shell.push(piece(
      profile(HALF.x * 2 - 0.04, 0.08, (s) => {
        s.moveTo(-2.12, -0.45);
        for (const zc of [-1.35, 1.35]) {
          s.lineTo(zc - ARCH, -0.45);
          s.absarc(zc, AXLE_Y, ARCH, Math.PI, 0, true);
          s.lineTo(zc + ARCH, -0.45);
        }
        s.lineTo(2.08, -0.45);
        s.quadraticCurveTo(2.24, -0.42, 2.22, -0.12);
        s.quadraticCurveTo(2.2, 0.16, 1.85, 0.27);
        s.lineTo(1.0, 0.37);
        s.lineTo(-1.7, 0.37);
        s.quadraticCurveTo(-2.15, 0.33, -2.2, 0.05);
        s.lineTo(-2.2, -0.3);
        s.closePath();
      }),
      white,
    ));
    // Black lower cladding over the arches reads as an EV crossover.
    shell.push(piece(
      profile(HALF.x * 2 + 0.01, 0.02, poly([[-2.16, -0.45], [2.12, -0.45], [2.14, -0.3], [-2.18, -0.3]])),
      black,
    ));
    // Glass cabin, white roof, black pillars.
    shell.push(piece(profile(1.68, 0.05, poly([[1.0, 0.35], [0.3, 0.88], [-1.25, 0.9], [-1.82, 0.35]])), glass));
    shell.push(piece(new THREE.BoxGeometry(1.62, 0.07, 1.45), white, 0, 0.93, -0.47));
    shell.push(piece(new THREE.BoxGeometry(1.7, 0.52, 0.1), white, 0, 0.62, -0.3));

    // Roof sensor stack: base, spinning lidar with a teal status ring, white cap.
    shell.push(piece(new THREE.CylinderGeometry(0.34, 0.38, 0.1, 20), black, 0, 1.01, -0.45));
    this.lidar = new THREE.Group();
    this.lidar.position.set(0, 1.18, -0.45);
    this.shell.add(this.lidar);
    merge([
      piece(new THREE.CylinderGeometry(0.27, 0.29, 0.24, 20), mat('#2a3138')),
      piece(new THREE.BoxGeometry(0.1, 0.12, 0.05), mat('#5f7d8c'), 0, 0.01, 0.27), // the spinning emitter window
    ], toon, this.lidar);
    this.statusLight = new THREE.MeshBasicMaterial({ color: STATUS_COLORS.available });
    add(new THREE.CylinderGeometry(0.295, 0.295, 0.035, 24), this.statusLight, 0, 1.08, -0.45);
    shell.push(piece(new THREE.SphereGeometry(0.22, 18, 8, 0, Math.PI * 2, 0, Math.PI / 2), white, 0, 1.3, -0.45));
    // Fender pods, front and rear bumper sensors.
    for (const x of [-1, 1]) {
      shell.push(piece(new THREE.CylinderGeometry(0.08, 0.09, 0.16, 12), black, x * 0.96, 0.3, 1.55));
      shell.push(piece(new THREE.BoxGeometry(0.06, 0.12, 0.2), black, x * 0.95, 0.42, 0.75)); // mirror-cam
      shell.push(piece(new THREE.BoxGeometry(0.2, 0.1, 0.06), black, x * 0.55, -0.24, 2.31));
      shell.push(piece(new THREE.BoxGeometry(0.2, 0.1, 0.06), black, x * 0.6, -0.2, -2.3));
    }
    shell.push(piece(new THREE.BoxGeometry(0.42, 0.14, 0.06), black, 0, -0.12, 2.31)); // grille radar

    // Light bars: a full-width white front strip, a red rear strip that brightens on the brakes.
    trim.push(piece(new THREE.BoxGeometry(1.5, 0.07, 0.05), mat('#f4fbff'), 0, 0.12, 2.3));
    this.brakeLights = new THREE.MeshBasicMaterial({ color: BRAKE_IDLE });
    add(new THREE.BoxGeometry(1.6, 0.09, 0.05), this.brakeLights, 0, 0.14, -2.29);

    // Teal brand stripe and SeaTaxi wordmark on both sides.
    const teal = mat(BRAND_TEAL);
    for (const x of [-1, 1]) trim.push(piece(new THREE.BoxGeometry(0.02, 0.05, 3.7), teal, x * (HALF.x - 0.005), 0.3, -0.05));
    this.mesh.add(this.shell);
    merge(shell, toon, this.shell);
    merge(trim, unlit, this.shell);
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 64;
    const word = new THREE.CanvasTexture(c);
    word.colorSpace = THREE.SRGBColorSpace;
    word.anisotropy = 4;
    this.wordmark = { ctx: c.getContext('2d')!, texture: word };
    this.drawWordmark(BRAND_TEAL);
    // No depth write: a decal shouldn't get its own ink outline from the post pass. The two
    // sides share a draw: each faces away from where the other can be seen.
    const wordMat = new THREE.MeshBasicMaterial({ map: word, transparent: true, depthWrite: false });
    merge([
      piece(new THREE.PlaneGeometry(1.2, 0.3).rotateY(Math.PI / 2), null, HALF.x + 0.006, 0.0, -0.35),
      piece(new THREE.PlaneGeometry(1.2, 0.3).rotateY(-Math.PI / 2), null, -HALF.x - 0.006, 0.0, -0.35),
    ], wordMat, this.shell);

    // Wheels: black tires, aero discs, one spoke so you can see them turn.
    const tireGeo = new THREE.CylinderGeometry(WHEEL_RADIUS, WHEEL_RADIUS, 0.3, 20).rotateZ(Math.PI / 2);
    const discGeo = new THREE.CylinderGeometry(WHEEL_RADIUS * 0.68, WHEEL_RADIUS * 0.68, 0.32, 18).rotateZ(Math.PI / 2);
    const spokeGeo = new THREE.BoxGeometry(0.33, 0.06, WHEEL_RADIUS * 1.2);
    const tire = mat('#1b1d20');
    const disc = mat('#d9dcdd');
    const spoke = mat('#8a9094');
    return [
      [0.82, 1.35, true],
      [-0.82, 1.35, true],
      [0.82, -1.35, false],
      [-0.82, -1.35, false],
    ].map(([x, z, front]) => {
      const wheel = new THREE.Group();
      merge([piece(tireGeo, tire), piece(discGeo, disc), piece(spokeGeo, spoke)], toon, wheel);
      this.mesh.add(wheel);
      return { mount: new THREE.Vector3(x as number, -0.15, z as number), front: front as boolean, compression: 0, grounded: false, spin: 0, mesh: wheel, contact: new THREE.Vector3() };
    });
  }
}
