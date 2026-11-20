import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import type { Car } from './car';

const DISTANCE = 8.2;
const HEIGHT = 3.0;
const BASE_FOV = 62;
const SPEED_FOV = 28;
/**
 * At speed the chase pulls in and drops: a tighter, lower frame makes the road come at you and
 * the car read as planted, instead of the camera ballooning away as it did before.
 */
const SPEED_TIGHTEN = 1.0;
const SPEED_LOWER = 0.55;
/** Extra follow distance while sliding, so the drift angle stays visible. */
const DRIFT_OPEN = 0.35;
/** Camera yaw lead into a corner (rad) and how quickly it follows the yaw rate. */
const TURN_LOOK = 0.16;
const TURN_LOOK_TAU = 0.3;
/** Camera bank into a corner (rad at full effect). */
const TURN_ROLL = 0.035;
/** Minimum height above whatever is under the camera; a crest must not swallow it. */
const GROUND_CLEAR = 0.55;

/** Mouse look: radians of orbit per pixel dragged. */
const ORBIT_SENSITIVITY = 0.006;
/** Camera elevation limits while orbiting (radians above the horizon). */
const ELEVATION_MIN = 0.04;
const ELEVATION_MAX = 1.35;
/** Wheel zoom range, as a multiple of the default chase distance. */
const ZOOM_MIN = 0.55;
const ZOOM_MAX = 2.6;
const ZOOM_PER_WHEEL = 0.0012;
/** After a drag ends, a moving taxi eases the camera back behind it; a parked one keeps the view. */
const RECENTER_DELAY = 1.0;
const RECENTER_RATE = 2.2;
const RECENTER_MIN_SPEED = 4; // m/s
const DOUBLE_TAP_MS = 350;
const DOUBLE_TAP_PX = 8;
const UP = new THREE.Vector3(0, 1, 0);

/**
 * Chase camera that trails the car's direction of travel and widens with speed. Dragging with
 * the mouse (or a finger) orbits it around the taxi, the wheel zooms, double-click recenters.
 */
export class ChaseCamera {
  private readonly heading = new THREE.Vector3(0, 0, 1);
  private readonly target = new THREE.Vector3();
  private readonly desired = new THREE.Vector3();
  private readonly carFwd = new THREE.Vector3();
  private readonly velDir = new THREE.Vector3();
  private readonly desiredHeading = new THREE.Vector3();
  private readonly orbitDir = new THREE.Vector3();
  private readonly sight = new THREE.Vector3();
  private readonly previousCar = new THREE.Vector3(Infinity, Infinity, Infinity);
  private readonly ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
  private readonly floorRay = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
  /** Floor probe only: a passing bus must not lift the camera. */
  private readonly staticOnly = (collider: RAPIER.Collider) => !collider.parent()?.isDynamic();
  /** Smoothed corner lead and bank, in radians. */
  private turnLook = 0;
  private turnRoll = 0;
  private orbitYaw = 0;
  private orbitPitch = 0;
  private zoom = 1;
  private dragging: number | null = null;
  private lastX = 0;
  private lastY = 0;
  private sinceRelease = Infinity;
  private lastDown = { t: -Infinity, x: 0, y: 0 };

  constructor(readonly camera: THREE.PerspectiveCamera, private readonly physics: RAPIER.World, surface: HTMLElement) {
    surface.addEventListener('pointerdown', (e) => {
      if (this.dragging !== null || (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 2)) return;
      // Double-click or double-tap in place: back to the default chase view.
      if (e.timeStamp - this.lastDown.t < DOUBLE_TAP_MS && Math.hypot(e.clientX - this.lastDown.x, e.clientY - this.lastDown.y) < DOUBLE_TAP_PX) {
        this.orbitYaw = this.orbitPitch = 0;
        this.zoom = 1;
      }
      this.lastDown = { t: e.timeStamp, x: e.clientX, y: e.clientY };
      this.dragging = e.pointerId;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      surface.setPointerCapture(e.pointerId);
      surface.classList.add('orbiting');
    });
    surface.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.dragging) return;
      this.orbitYaw -= (e.clientX - this.lastX) * ORBIT_SENSITIVITY;
      this.orbitPitch += (e.clientY - this.lastY) * ORBIT_SENSITIVITY;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
    });
    const release = (e: PointerEvent) => {
      if (e.pointerId !== this.dragging) return;
      this.dragging = null;
      this.sinceRelease = 0;
      surface.classList.remove('orbiting');
    };
    surface.addEventListener('pointerup', release);
    surface.addEventListener('pointercancel', release);
    // Right-drag orbits too, so the browser's context menu stays out of the way.
    surface.addEventListener('contextmenu', (e) => e.preventDefault());
    surface.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.zoom = THREE.MathUtils.clamp(this.zoom * Math.exp(e.deltaY * ZOOM_PER_WHEEL), ZOOM_MIN, ZOOM_MAX);
    }, { passive: false });
  }

  update(dt: number, car: Car): void {
    const p = car.mesh.position;
    this.carFwd.set(0, 0, 1).applyQuaternion(car.mesh.quaternion).setY(0).normalize();
    const v = car.body.linvel();
    this.velDir.set(v.x, 0, v.z);
    const speed = this.velDir.length();

    // Lead the corner with a little yaw and bank, scaled by how hard the car is actually
    // rotating. At 60 mph a full-lock turn asks for the maximum; straights get none.
    const yawRate = car.body.angvel().y;
    const turnTarget = THREE.MathUtils.clamp(yawRate * speed * 0.009, -TURN_LOOK, TURN_LOOK);
    this.turnLook += (turnTarget - this.turnLook) * (1 - Math.exp(-dt / TURN_LOOK_TAU));
    const rollTarget = THREE.MathUtils.clamp(-yawRate * speed * 0.0022, -TURN_ROLL, TURN_ROLL);
    this.turnRoll += (rollTarget - this.turnRoll) * (1 - Math.exp(-dt / TURN_LOOK_TAU));

    // Follow the car's nose at low speed; follow its travel direction when sliding fast.
    const travelWeight = THREE.MathUtils.smoothstep(speed, 4, 18) * (car.telemetry.drifting ? 0.85 : 0.5);
    const desiredHeading = this.desiredHeading.copy(this.carFwd);
    if (speed > 1 && this.velDir.normalize().dot(this.carFwd) > 0) desiredHeading.lerp(this.velDir, travelWeight).normalize();
    const snap = this.previousCar.distanceToSquared(p) > 50 * 50;
    this.previousCar.copy(p);
    if (snap) {
      this.heading.copy(desiredHeading);
      this.turnLook = 0;
      this.turnRoll = 0;
    } else this.heading.lerp(desiredHeading, 1 - Math.exp(-6 * dt)).normalize();

    // Mouse orbit: once the drag ends, a moving taxi swings the camera back behind it.
    this.orbitYaw = Math.atan2(Math.sin(this.orbitYaw), Math.cos(this.orbitYaw));
    if (this.dragging === null) {
      this.sinceRelease += dt;
      if (speed > RECENTER_MIN_SPEED && this.sinceRelease > RECENTER_DELAY) {
        const k = Math.exp(-RECENTER_RATE * dt);
        this.orbitYaw *= k;
        this.orbitPitch *= k;
      }
    }
    const speedT = THREE.MathUtils.smoothstep(speed, 8, 55);
    const back = DISTANCE - SPEED_TIGHTEN * speedT + (car.telemetry.drifting ? DRIFT_OPEN : 0);
    const up = HEIGHT - SPEED_LOWER * speedT + (car.telemetry.drifting ? 0.12 : 0);
    const base = Math.atan2(up, back);
    this.orbitPitch = THREE.MathUtils.clamp(this.orbitPitch, ELEVATION_MIN - base, ELEVATION_MAX - base);
    const elevation = base + this.orbitPitch;
    const radius = Math.hypot(back, up) * this.zoom;
    this.orbitDir.copy(this.heading).applyAxisAngle(UP, this.orbitYaw + this.turnLook * Math.max(0, Math.cos(this.orbitYaw)));

    this.desired.copy(p).addScaledVector(this.orbitDir, -radius * Math.cos(elevation));
    this.desired.y = p.y + radius * Math.sin(elevation);
    // Follow the hand closely while dragging; at speed, stick tighter to the car so the frame
    // does not swim behind it.
    if (snap) this.camera.position.copy(this.desired);
    else this.camera.position.lerp(this.desired, 1 - Math.exp(-(this.dragging === null ? 10 + speedT * 5 : 30) * dt));
    this.target.copy(p);
    this.target.y += 1;
    this.sight.subVectors(this.camera.position, this.target);
    const length = this.sight.length();
    if (length > 0.01) {
      this.sight.divideScalar(length);
      Object.assign(this.ray.origin, this.target);
      Object.assign(this.ray.dir, this.sight);
      const hit = this.physics.castRay(this.ray, length + 0.4, true, undefined, undefined, undefined, car.body);
      if (hit) this.camera.position.copy(this.target).addScaledVector(this.sight, Math.max(0.5, hit.timeOfImpact - 0.45));
    }
    // A crest can drop the road away under the chase; keep the lens above the surface instead
    // of letting the near plane slice through it.
    this.floorRay.origin = { x: this.camera.position.x, y: this.camera.position.y + 0.5, z: this.camera.position.z };
    const floor = this.physics.castRay(this.floorRay, 25, true, undefined, undefined, undefined, car.body, this.staticOnly);
    if (floor) {
      const floorY = this.camera.position.y + 0.5 - floor.timeOfImpact;
      if (this.camera.position.y < floorY + GROUND_CLEAR) this.camera.position.y = floorY + GROUND_CLEAR;
    }
    // Look ahead of the taxi along the view direction, less so when looking back at it.
    const ahead = (4 + Math.min(speed / 15, 3)) * Math.max(0, Math.cos(this.orbitYaw));
    this.target.addScaledVector(this.orbitDir, ahead);
    this.camera.lookAt(this.target);
    if (this.turnRoll !== 0) this.camera.rotateZ(this.turnRoll);

    const fov = BASE_FOV + SPEED_FOV * THREE.MathUtils.smoothstep(speed, 8, 55);
    this.camera.fov += (fov - this.camera.fov) * (1 - Math.exp(-4 * dt));
    this.camera.updateProjectionMatrix();
  }
}
