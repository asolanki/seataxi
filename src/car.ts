import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { DriveInput } from './input';

/**
 * Arcade raycast car: a single rigid body held up by four spring raycasts.
 * Grip, drive and braking are applied as impulses at each grounded contact,
 * lifted toward the center of mass so cornering doesn't roll the car over.
 * Local axes: +Z forward, +Y up, +X is the driver's left.
 */

/** World gravity (m/s²): stronger than Earth's so jumps land snappily. */
export const GRAVITY = 20;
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
 * barrier brush does not read as a crash. A head-on hit is untouched and still stops you.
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
const WORLD_UP = new THREE.Vector3(0, 1, 0);
/** Near the ground, the air assist levels the car and suppresses player pitch. */
const LANDING_PROBE = 4; // m
const LANDING_DAMP_TIME = 0.22;
const LANDING_DAMP = 2.6;
const LANDING_LEVEL = 2.2; // extra self-right strength as the ground comes up

const AIR_PITCH = 2200;
const AIR_YAW = 2600;
const SELF_RIGHT = 9000;

const SAFE_INTERVAL = 0.5;
const STUCK_RESET_TIME = 2;

export const BRAND_TEAL = '#1fb5a8';
const BRAKE_IDLE = new THREE.Color('#6e1d1a');
const BRAKE_ON = new THREE.Color('#ff3b30');
const LIDAR_SPIN = 9; // rad/s
const BOOST_LIGHT = new THREE.Color('#ff9a1f'); // OVERRIDE: status ring and light bars, hot gold
const BOOST_SPIN = 3.4; // × LIDAR_SPIN while boosting: the roof sensor hunts like it means it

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
}

/** Velocity jolts the car's own tires didn't cause, since the last takeJolts(). */
export interface Jolts {
  /**
   * Largest horizontal velocity change from hitting something (m/s). A wall that the car
   * slides along reports only its normal-component brush, not the tangent speed it kept.
   */
  impact: number;
  /** Largest upward velocity change from landing (m/s). */
  landing: number;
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
  readonly body: RAPIER.RigidBody;
  private readonly collider: RAPIER.Collider;
  private readonly wheels: Wheel[];
  private lidar!: THREE.Group;
  private statusLight!: THREE.MeshBasicMaterial;
  private brakeLights!: THREE.MeshBasicMaterial;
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
  private jolts: Jolts = { impact: 0, landing: 0 };
  readonly telemetry: CarTelemetry = {
    speed: 0, forwardSpeed: 0, throttle: 0, braking: false, boosting: false, drifting: false, slipSpeed: 0, slipAngle: 0, grounded: 0, torque: 0,
    rear: [{ x: 0, y: 0, z: 0, grounded: false }, { x: 0, y: 0, z: 0, grounded: false }],
  };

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
    this.collider = physics.createCollider(
      RAPIER.ColliderDesc.cuboid(HALF.x, HALF.y, HALF.z)
        .setMassProperties(MASS, { x: 0, y: -COM_DROP, z: 0 }, INERTIA, { x: 0, y: 0, z: 0, w: 1 })
        .setFriction(0.15),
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
    // Anything that changed our velocity since our last impulses (minus gravity) hit us.
    const rawImpact = Math.hypot(lv.x - this.lastVel.x, lv.z - this.lastVel.z);
    const wallImpact = this.slideAlongWall(dt, input.steer);
    if (wallImpact !== null) lv = body.linvel();
    const forwardSpeed = lv.x * fwd.x + lv.y * fwd.y + lv.z * fwd.z;
    const impact = wallImpact === null ? rawImpact : Math.min(rawImpact, wallImpact);
    this.jolts.impact = Math.max(this.jolts.impact, impact);
    this.jolts.landing = Math.max(this.jolts.landing, lv.y - this.lastVel.y + GRAVITY * dt);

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
    // 0 while fully slid, 1 when grip is back. Squared so the first instant of the exit still
    // carries slip, then the tires take over quickly without the old one-frame snap.
    const gripBlend = this.driftExit > 0 ? 1 - (this.driftExit / DRIFT_EXIT_TIME) ** 2 : 1;
    const damper = DAMPER * (1 + (LANDING_DAMP - 1) * (this.landingDamp / LANDING_DAMP_TIME));

    for (const w of this.wheels) {
      origin.copy(w.mount).applyQuaternion(this.q).add(this.pos);
      this.ray.origin = origin;
      // Rapier's heightfield misses perfectly vertical rays, so every ground ray leans slightly.
      this.ray.dir = { x: -up.x + 0.006, y: -up.y, z: -up.z + 0.006 };
      const hit = this.physics.castRayAndGetNormal(this.ray, RAY_LENGTH, true, undefined, undefined, undefined, body);
      const prev = w.compression;
      w.grounded = hit !== null;
      if (!hit) {
        w.compression = 0;
        continue;
      }
      grounded++;
      w.compression = RAY_LENGTH - hit.timeOfImpact;
      const springForce = Math.max(0, SPRING * w.compression + damper * ((w.compression - prev) / dt));
      pending.push({ impulse: up.clone().multiplyScalar(springForce * dt), point: origin.clone() });

      n.set(hit.normal.x, hit.normal.y, hit.normal.z);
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
    }
    for (const { impulse, point } of pending) body.applyImpulseAtPoint(impulse, point, true);

    // A hard touchdown gets one long suspension breath instead of pogoing off the bump stops.
    if (grounded > 0 && wasAirborne && fellAt < -4) this.landingDamp = LANDING_DAMP_TIME;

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

    if (grounded === 0) {
      // The last few metres before touchdown are the player's least useful: level the car and
      // fade their pitch input out, so a crest landing is a thump, not a nose-dive.
      this.ray.origin = { x: this.pos.x, y: this.pos.y - COM_DROP, z: this.pos.z };
      this.ray.dir = { x: 0.006, y: -1, z: 0.006 };
      const below = this.physics.castRay(this.ray, LANDING_PROBE + 20, true, undefined, undefined, undefined, body);
      const near = 1 - THREE.MathUtils.smoothstep(below ? below.timeOfImpact : Infinity, 0.5, LANDING_PROBE);
      const rightingAxis = new THREE.Vector3().crossVectors(up, WORLD_UP);
      const torque = rightingAxis
        .multiplyScalar(SELF_RIGHT * (1 + near * LANDING_LEVEL))
        .addScaledVector(right, (input.throttle - input.brake) * -AIR_PITCH * (1 - near * 0.85))
        .addScaledVector(up, -input.steer * AIR_YAW)
        .multiplyScalar(dt);
      body.applyTorqueImpulse(torque, true);
    }

    // Telemetry for effects, audio and scoring.
    const tel = this.telemetry;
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
    this.trackSafety(dt, grounded, up);
  }

  /**
   * Crazy Taxi wall brush: if the car hit a fixed, wall-like surface within ~29° of its face,
   * put the tangent speed back to what it had before impact (less 4%), point the nose down the
   * wall, and return the normal-component jolt that should be reported. Head-on hits and
   * dynamic bodies (traffic) are left to the physics engine.
   *
   * A trimesh barrier can produce several manifolds at once, including sloped ones; the flattest
   * with the most contacts is the wall face. If even that is too steep to be called a glance but
   * the car kept most of its speed, the contact is still reported as a brush rather than a crash
   * (stunts reads the returned jolt). A car that actually stops gets the full hit.
   */
  private slideAlongWall(dt: number, steer: number): number | null {
    if (this.speed < WALL_MIN_SPEED) return null;
    const lv = this.body.linvel();
    const prev = this.lastVel;
    const prevSpeed = Math.hypot(prev.x, prev.z);
    if (prevSpeed < WALL_MIN_SPEED) return null;
    const n = this.wallNormal;
    let nx = 0;
    let nz = 0;
    let bestScore = 0;
    this.physics.contactPairsWith(this.collider, (other) => {
      if (other.isSensor() || other.parent()?.isDynamic()) return;
      this.physics.contactPair(this.collider, other, (manifold) => {
        // A flat trimesh barrier can show the car one point; smaller props need a real face.
        // (shapeType reads the world; `shape` would copy a whole trimesh into JS and keep it.)
        const minPoints = other.shapeType() === RAPIER.ShapeType.TriMesh ? 1 : 2;
        const points = manifold.numContacts();
        if (points < minPoints) return;
        manifold.normal(n);
        const flatness = 1 - Math.abs(n.y);
        if (flatness < 0.5) return; // ground, curb or slope, not a wall
        const vn = prev.x * n.x + prev.z * n.z;
        if (Math.abs(vn) < 0.5) return;
        const score = Math.min(points, 4) + flatness * 2;
        if (score <= bestScore) return;
        // Make the normal point from the wall into the car, i.e. against the incoming velocity.
        nx = vn > 0 ? -n.x : n.x;
        nz = vn > 0 ? -n.z : n.z;
        bestScore = score;
      });
    });
    if (bestScore === 0) return null;

    const pvn = prev.x * nx + prev.z * nz;
    if (pvn > -0.5) return null;
    const ptx = prev.x - nx * pvn;
    const ptz = prev.z - nz * pvn;
    const prevTangent = Math.hypot(ptx, ptz);
    const vn = lv.x * nx + lv.z * nz;
    const tx = lv.x - nx * vn;
    const tz = lv.z - nz * vn;
    const tangent = Math.hypot(tx, tz);
    const report = -pvn * WALL_REPORT;
    // A head-on eats the speed; a slice keeps enough to call it a brush even if the face is
    // steep enough that we leave the physics alone.
    const keptSpeed = Math.hypot(lv.x, lv.z) > prevSpeed * 0.72;
    if (prevTangent < 1 || tangent < 1) return keptSpeed ? report : null;
    if (-pvn > prevTangent * WALL_SHALLOW) return keptSpeed ? report : null;

    const dx = tx / tangent;
    const dz = tz / tangent;
    // Only forward glances slide; reversing along a wall is rare and reads as a scrape.
    if (dx * this.fwd.x + dz * this.fwd.z < 0.5) return keptSpeed ? report : null;

    const keep = Math.max(tangent, prevTangent * WALL_KEEP);
    const desiredX = dx * keep;
    const desiredZ = dz * keep;
    if (Math.hypot(desiredX - lv.x, desiredZ - lv.z) > 0.2) {
      this.body.applyImpulse({ x: (desiredX - lv.x) * MASS, y: 0, z: (desiredZ - lv.z) * MASS }, true);
    }

    // A jersey face is not vertical: a fast grind would walk the body up the slope until the
    // taxi is riding the barrier. Nudge off the face and kill the lift, but leave roll to the
    // suspension — an extra righting torque here was enough to flip the car over the wall.
    if (this.telemetry.grounded > 0) {
      const lift = this.body.linvel().y;
      if (lift > WALL_PLANT) this.body.applyImpulse({ x: 0, y: (WALL_PLANT - lift) * MASS, z: 0 }, true);
      this.body.applyImpulse({ x: nx * WALL_PUSH * MASS, y: 0, z: nz * WALL_PUSH * MASS }, true);
      const av = this.body.angvel();
      const rollRate = av.x * this.fwd.x + av.y * this.fwd.y + av.z * this.fwd.z;
      if (Math.abs(rollRate) > 0.05) {
        this.wallTorque.copy(this.fwd).multiplyScalar(-INERTIA.z * rollRate * WALL_ROLL_DAMP * dt);
        this.body.applyTorqueImpulse(this.wallTorque, true);
      }
    }

    // Line the nose up with the wall so the next contact is parallel, not another bite.
    if (Math.abs(steer) < 0.6) {
      const noseAngle = Math.atan2(dz * this.fwd.x - dx * this.fwd.z, dx * this.fwd.x + dz * this.fwd.z);
      if (Math.abs(noseAngle) > 0.04) {
        const av = this.body.angvel();
        const yawRate = av.x * this.up.x + av.y * this.up.y + av.z * this.up.z;
        const targetYawRate = THREE.MathUtils.clamp(-noseAngle * WALL_ALIGN, -1.5, 1.5);
        this.wallTorque.copy(this.up).multiplyScalar(INERTIA.y * (targetYawRate - yawRate) * 3 * dt);
        this.body.applyTorqueImpulse(this.wallTorque, true);
      }
    }

    return report;
  }

  /** Collision/landing jolts accumulated since the last call (then reset). */
  takeJolts(): Jolts {
    const j = this.jolts;
    this.jolts = { impact: 0, landing: 0 };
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
    this.lidarSpin += LIDAR_SPIN * (this.boostOn ? BOOST_SPIN : 1) * Math.min(0.1, Math.max(0, (now - this.lastSyncMs) / 1000));
    this.lastSyncMs = now;
    this.lidar.rotation.y = this.lidarSpin;
    this.brakeLights.color.copy(this.boostOn ? BOOST_LIGHT : this.telemetry.braking ? BRAKE_ON : BRAKE_IDLE);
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

  private respawn() {
    const p = this.safe.position;
    this.ray.origin = { x: p.x, y: p.y + 3, z: p.z };
    this.ray.dir = { x: 0.006, y: -1, z: 0.006 };
    const hit = this.physics.castRay(this.ray, 1200, true, undefined, undefined, undefined, this.body);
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
    this.jolts = { impact: 0, landing: 0 };
    for (const w of this.wheels) w.compression = 0;
  }

  /**
   * SeaTaxi robotaxi: a white EV crossover with a glass cabin, a spinning roof lidar, fender and
   * bumper sensors, a teal brand stripe, and light bars front and rear.
   */
  private buildMesh(gradient: THREE.Texture): Wheel[] {
    const mat = (color: string) => new THREE.MeshToonMaterial({ color, gradientMap: gradient });
    const add = (geo: THREE.BufferGeometry, material: THREE.Material, x = 0, y = 0, z = 0, parent: THREE.Object3D = this.mesh) => {
      const m = new THREE.Mesh(geo, material);
      m.position.set(x, y, z);
      m.castShadow = true;
      parent.add(m);
      return m;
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

    const white = mat('#f7f8f8');
    const black = mat('#1e2328');
    const ARCH = 0.48;
    const AXLE_Y = -0.41;
    // Body: short hood, tall beltline, crossover stance.
    add(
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
    );
    // Black lower cladding over the arches reads as an EV crossover.
    add(
      profile(HALF.x * 2 + 0.01, 0.02, poly([[-2.16, -0.45], [2.12, -0.45], [2.14, -0.3], [-2.18, -0.3]])),
      black,
    );
    // Glass cabin, white roof, black pillars.
    add(profile(1.68, 0.05, poly([[1.0, 0.35], [0.3, 0.88], [-1.25, 0.9], [-1.82, 0.35]])), mat('#1b2630'));
    add(new THREE.BoxGeometry(1.62, 0.07, 1.45), white, 0, 0.93, -0.47);
    add(new THREE.BoxGeometry(1.7, 0.52, 0.1), white, 0, 0.62, -0.3);

    // Roof sensor stack: base, spinning lidar with a teal status ring, white cap.
    add(new THREE.CylinderGeometry(0.34, 0.38, 0.1, 20), black, 0, 1.01, -0.45);
    this.lidar = new THREE.Group();
    this.lidar.position.set(0, 1.18, -0.45);
    this.mesh.add(this.lidar);
    add(new THREE.CylinderGeometry(0.27, 0.29, 0.24, 20), mat('#2a3138'), 0, 0, 0, this.lidar);
    add(new THREE.BoxGeometry(0.1, 0.12, 0.05), mat('#5f7d8c'), 0, 0.01, 0.27, this.lidar); // the spinning emitter window
    this.statusLight = new THREE.MeshBasicMaterial({ color: STATUS_COLORS.available });
    add(new THREE.CylinderGeometry(0.295, 0.295, 0.035, 24), this.statusLight, 0, 1.08, -0.45);
    add(new THREE.SphereGeometry(0.22, 18, 8, 0, Math.PI * 2, 0, Math.PI / 2), white, 0, 1.3, -0.45);
    // Fender pods, front and rear bumper sensors.
    for (const x of [-1, 1]) {
      add(new THREE.CylinderGeometry(0.08, 0.09, 0.16, 12), black, x * 0.96, 0.3, 1.55);
      add(new THREE.BoxGeometry(0.06, 0.12, 0.2), black, x * 0.95, 0.42, 0.75); // mirror-cam
      add(new THREE.BoxGeometry(0.2, 0.1, 0.06), black, x * 0.55, -0.24, 2.31);
      add(new THREE.BoxGeometry(0.2, 0.1, 0.06), black, x * 0.6, -0.2, -2.3);
    }
    add(new THREE.BoxGeometry(0.42, 0.14, 0.06), black, 0, -0.12, 2.31); // grille radar

    // Light bars: a full-width white front strip, a red rear strip that brightens on the brakes.
    add(new THREE.BoxGeometry(1.5, 0.07, 0.05), new THREE.MeshBasicMaterial({ color: '#f4fbff' }), 0, 0.12, 2.3);
    this.brakeLights = new THREE.MeshBasicMaterial({ color: BRAKE_IDLE });
    add(new THREE.BoxGeometry(1.6, 0.09, 0.05), this.brakeLights, 0, 0.14, -2.29);

    // Teal brand stripe and SeaTaxi wordmark on both sides.
    const teal = new THREE.MeshBasicMaterial({ color: BRAND_TEAL });
    for (const x of [-1, 1]) add(new THREE.BoxGeometry(0.02, 0.05, 3.7), teal, x * (HALF.x - 0.005), 0.3, -0.05);
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 64;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#1fb5a8';
    ctx.font = 'bold 40px "Helvetica Neue", Arial, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText('SeaTaxi', 8, 34);
    const word = new THREE.CanvasTexture(c);
    word.colorSpace = THREE.SRGBColorSpace;
    word.anisotropy = 4;
    // No depth write: a decal shouldn't get its own ink outline from the post pass.
    const wordMat = new THREE.MeshBasicMaterial({ map: word, transparent: true, depthWrite: false });
    add(new THREE.PlaneGeometry(1.2, 0.3).rotateY(Math.PI / 2), wordMat, HALF.x + 0.006, 0.0, -0.35);
    add(new THREE.PlaneGeometry(1.2, 0.3).rotateY(-Math.PI / 2), wordMat, -HALF.x - 0.006, 0.0, -0.35);

    // Wheels: black tires, aero discs, one spoke so you can see them turn.
    const tireGeo = new THREE.CylinderGeometry(WHEEL_RADIUS, WHEEL_RADIUS, 0.3, 20).rotateZ(Math.PI / 2);
    const discGeo = new THREE.CylinderGeometry(WHEEL_RADIUS * 0.68, WHEEL_RADIUS * 0.68, 0.32, 18).rotateZ(Math.PI / 2);
    const spokeGeo = new THREE.BoxGeometry(0.33, 0.06, WHEEL_RADIUS * 1.2);
    const tire = mat('#1b1d20');
    const disc = mat('#d9dcdd');
    return [
      [0.82, 1.35, true],
      [-0.82, 1.35, true],
      [0.82, -1.35, false],
      [-0.82, -1.35, false],
    ].map(([x, z, front]) => {
      const wheel = new THREE.Group();
      wheel.add(new THREE.Mesh(tireGeo, tire), new THREE.Mesh(discGeo, disc), new THREE.Mesh(spokeGeo, mat('#8a9094')));
      wheel.children.forEach((ch) => (ch.castShadow = true));
      this.mesh.add(wheel);
      return { mount: new THREE.Vector3(x as number, -0.15, z as number), front: front as boolean, compression: 0, grounded: false, spin: 0, mesh: wheel, contact: new THREE.Vector3() };
    });
  }
}
