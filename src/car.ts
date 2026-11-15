import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { DriveInput } from './input';

/**
 * Arcade raycast car: a single rigid body held up by four spring raycasts.
 * Grip, drive and braking are applied as impulses at each grounded contact,
 * lifted toward the center of mass so cornering doesn't roll the car over.
 * Local axes: +Z forward, +Y up, +X is the driver's left.
 */

const MASS = 1200;
const HALF = new THREE.Vector3(0.95, 0.5, 2.15);
const COM_DROP = 0.35;
/** Principal inertia of a solid box with HALF extents. */
const INERTIA = new THREE.Vector3(
  (MASS / 3) * (HALF.y ** 2 + HALF.z ** 2),
  (MASS / 3) * (HALF.x ** 2 + HALF.z ** 2),
  (MASS / 3) * (HALF.x ** 2 + HALF.y ** 2),
);
const WHEEL_RADIUS = 0.38;
const SUSPENSION_REST = 0.45;
const RAY_LENGTH = SUSPENSION_REST + WHEEL_RADIUS;
const SPRING = 32000;
const DAMPER = 3200;

/**
 * Engine pull fades linearly to zero at MAX_SPEED, so speed approaches it exponentially
 * (time constant MAX_SPEED / ENGINE_ACCEL ≈ 3 s): 0-60 mph in ~2 s, 100 mph after ~5 s,
 * 115 mph only after ~8 s of clean driving. Losing speed is expensive; that's the challenge.
 */
const MAX_SPEED = 56; // m/s, about 125 mph
const ENGINE_ACCEL = 18;
const BRAKE_ACCEL = 24;
const REVERSE_SPEED = 12;
const ROLLING_DRAG = 0.12; // fraction of forward speed lost per second when coasting
const HOLD_SPEED = 2; // below this with no input, the car holds still (no rolling downhill)

// Rear grips harder than front so the car straightens out on its own unless drifting.
const GRIP_FRONT = 1.8;
const GRIP_REAR = 2.0;
/** All tires while drifting: low, so the scripted drift below steers the car, not the tires. */
const GRIP_DRIFT = 0.3;
/** How far contact forces are lifted from the tire toward the COM (1 = no roll torque). */
const ANTI_ROLL = 0.75;

const WHEELBASE = 2.7;
/** Steering is capped so a full-lock turn never asks for more sideways accel than this (m/s²). */
const MAX_TURN_ACCEL = 28;
const MAX_STEER = 0.6; // rad
const STEER_RATE = 5;
/**
 * Drifting is scripted, not simulated: the travel direction turns at steer × DRIFT_TURN_RATE,
 * the nose holds DRIFT_ANGLE into the turn, and speed lost to tire scrub is mostly refunded.
 * Releasing the handbrake restores grip and snaps travel to wherever the nose points.
 */
const DRIFT_MIN_SPEED = 6;
const DRIFT_TURN_RATE = 1.4; // rad/s
const DRIFT_ANGLE = THREE.MathUtils.degToRad(35);
const DRIFT_ANGLE_GAIN = 4; // 1/s: how hard the nose is pulled toward DRIFT_ANGLE
const DRIFT_YAW_GAIN = 6; // 1/s: how quickly yaw rate tracks its target
const DRIFT_SPEED_KEEP = 0.85;

const AIR_PITCH = 2200;
const AIR_YAW = 2600;
const SELF_RIGHT = 9000;

const SAFE_INTERVAL = 0.5;
const STUCK_RESET_TIME = 2;

interface Wheel {
  mount: THREE.Vector3;
  front: boolean;
  compression: number;
  grounded: boolean;
  spin: number;
  mesh: THREE.Object3D;
}

export class Car {
  readonly mesh = new THREE.Group();
  readonly body: RAPIER.RigidBody;
  private readonly wheels: Wheel[];
  private steerAngle = 0;
  private safe = { position: new THREE.Vector3(), yaw: 0 };
  private safeTimer = 0;
  private stuckTimer = 0;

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
    physics.createCollider(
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
    if (input.reset) return this.respawn();

    const body = this.body;
    const t = body.translation();
    const r = body.rotation();
    this.pos.set(t.x, t.y, t.z);
    this.q.set(r.x, r.y, r.z, r.w);
    const up = this.up.set(0, 1, 0).applyQuaternion(this.q);
    const fwd = this.fwd.set(0, 0, 1).applyQuaternion(this.q);
    const right = this.right.set(-1, 0, 0).applyQuaternion(this.q);
    const lv = body.linvel();
    const forwardSpeed = lv.x * fwd.x + lv.y * fwd.y + lv.z * fwd.z;
    const drifting = input.handbrake && this.speed > DRIFT_MIN_SPEED;

    const steerLimit = Math.min(MAX_STEER, Math.atan((MAX_TURN_ACCEL * WHEELBASE) / Math.max(1, forwardSpeed * forwardSpeed)));
    const targetSteer = -input.steer * steerLimit;
    this.steerAngle += THREE.MathUtils.clamp(targetSteer - this.steerAngle, -STEER_RATE * dt, STEER_RATE * dt);

    let driveForce = 0;
    if (input.throttle > 0) {
      const headroom = Math.max(0, 1 - this.speed / MAX_SPEED);
      driveForce += MASS * ENGINE_ACCEL * input.throttle * headroom;
    }
    if (input.brake > 0) {
      if (forwardSpeed > 0.5) driveForce -= MASS * BRAKE_ACCEL * input.brake;
      else if (forwardSpeed > -REVERSE_SPEED) driveForce -= MASS * ENGINE_ACCEL * 0.6 * input.brake;
    }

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
      const springForce = Math.max(0, SPRING * w.compression + DAMPER * ((w.compression - prev) / dt));
      pending.push({ impulse: up.clone().multiplyScalar(springForce * dt), point: origin.clone() });

      n.set(hit.normal.x, hit.normal.y, hit.normal.z);
      contact.copy(origin).addScaledVector(up, -hit.timeOfImpact);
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
      const grip = drifting ? GRIP_DRIFT : w.front ? GRIP_FRONT : GRIP_REAR;
      const maxLateral = grip * load * dt;
      const lateral = THREE.MathUtils.clamp(-sideSpeed * quarterMass, -maxLateral, maxLateral);

      let longitudinal = (driveForce / 4) * dt;
      if (input.throttle === 0 && input.brake === 0) {
        longitudinal -= Math.abs(wheelSpeed) < HOLD_SPEED
          ? THREE.MathUtils.clamp(wheelSpeed * quarterMass, -maxLateral, maxLateral)
          : wheelSpeed * quarterMass * ROLLING_DRAG * dt;
      }
      if (input.handbrake && !drifting && !w.front) longitudinal -= THREE.MathUtils.clamp(wheelSpeed * quarterMass, -maxLateral, maxLateral);

      scrub.addScaledVector(side, lateral);
      pending.push({ impulse: side.clone().multiplyScalar(lateral).addScaledVector(wheelFwd, longitudinal), point });
      w.spin += (wheelSpeed / WHEEL_RADIUS) * dt;
    }
    for (const { impulse, point } of pending) body.applyImpulseAtPoint(impulse, point, true);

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
    if (grounded === 0) {
      const rightingAxis = new THREE.Vector3().crossVectors(up, new THREE.Vector3(0, 1, 0));
      const torque = rightingAxis
        .multiplyScalar(SELF_RIGHT)
        .addScaledVector(right, (input.throttle - input.brake) * -AIR_PITCH)
        .addScaledVector(up, -input.steer * AIR_YAW)
        .multiplyScalar(dt);
      body.applyTorqueImpulse(torque, true);
    }

    this.trackSafety(dt, grounded, up);
  }

  /** Copy the physics state onto the visible model. */
  sync(): void {
    const t = this.body.translation();
    const r = this.body.rotation();
    this.mesh.position.set(t.x, t.y, t.z);
    this.mesh.quaternion.set(r.x, r.y, r.z, r.w);
    for (const w of this.wheels) {
      const drop = w.grounded ? RAY_LENGTH - w.compression - WHEEL_RADIUS : SUSPENSION_REST;
      w.mesh.position.set(w.mount.x, w.mount.y - drop, w.mount.z);
      w.mesh.rotation.set(w.spin, w.front ? this.steerAngle : 0, 0, 'YXZ');
    }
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
    for (const w of this.wheels) w.compression = 0;
  }

  private buildMesh(gradient: THREE.Texture): Wheel[] {
    const mat = (color: string) => new THREE.MeshToonMaterial({ color, gradientMap: gradient });
    const part = (w: number, h: number, d: number, y: number, z: number, color: string) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat(color));
      m.position.set(0, y, z);
      m.castShadow = true;
      this.mesh.add(m);
    };
    part(HALF.x * 2, 0.62, HALF.z * 2, -0.18, 0, '#ffc629');
    part(1.7, 0.55, 2.1, 0.4, -0.25, '#ffc629');
    part(1.72, 0.4, 2.0, 0.42, -0.25, '#3b4a5a'); // windows band
    part(0.7, 0.24, 0.32, 0.8, -0.25, '#ffffff'); // roof sign
    part(1.6, 0.18, 0.05, -0.05, HALF.z + 0.01, '#fff6d5'); // headlights

    const tireGeo = new THREE.CylinderGeometry(WHEEL_RADIUS, WHEEL_RADIUS, 0.32, 16).rotateZ(Math.PI / 2);
    const hubGeo = new THREE.BoxGeometry(0.34, 0.18, 0.5);
    return [
      [0.85, 1.35, true],
      [-0.85, 1.35, true],
      [0.85, -1.35, false],
      [-0.85, -1.35, false],
    ].map(([x, z, front]) => {
      const wheel = new THREE.Group();
      wheel.add(new THREE.Mesh(tireGeo, mat('#222222')), new THREE.Mesh(hubGeo, mat('#bbbbbb')));
      wheel.children.forEach((c) => (c.castShadow = true));
      this.mesh.add(wheel);
      return { mount: new THREE.Vector3(x as number, -0.15, z as number), front: front as boolean, compression: 0, grounded: false, spin: 0, mesh: wheel };
    });
  }
}
