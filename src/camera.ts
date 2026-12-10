import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { SOLID_GROUPS, type Car } from './car';

const DISTANCE = 8.2;
const HEIGHT = 3.0;
const BASE_FOV = 62;
const SPEED_FOV = 28;
/**
 * The lens is set for a 16:10 screen: one narrower (a portrait phone, a 4:3 tablet) keeps that
 * screen's horizontal field and sees more above and below, instead of a keyhole of the middle.
 */
const LENS_ASPECT = 1.6;

/** The vertical fov (degrees) that shows `aspect` the width a LENS_ASPECT screen sees at `fov`. */
export function screenFov(fov: number, aspect: number): number {
  if (aspect >= LENS_ASPECT) return fov;
  return THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(fov) / 2) * LENS_ASPECT / aspect));
}

/**
 * How large the lens draws the city on a `width` x `height` screen against a landscape screen of
 * the same short side, which the render tiers are tuned for: 1 down to LENS_ASPECT's width, then
 * smaller (a portrait phone draws it at 1 / LENS_ASPECT).
 */
export function lensScale(width: number, height: number): number {
  return Math.min(1, width / (LENS_ASPECT * Math.min(width, height)));
}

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
/**
 * The aim sits this far (m) above the look-ahead point: a flatter look that frames the skyline (a
 * start's landmark, its top included) over the taxi instead of the street just ahead of it.
 */
const LOOK_RISE = 1.0;
/**
 * Air: the chase pulls back and drops a little, the lens widens, and the aim slides toward where
 * the car will land. Each scales with how long and how fast the flight is (0 on a kerb hop).
 */
const AIR_BACK = 2.6; // m
const AIR_DROP = 0.5; // m
const AIR_FOV = 9; // degrees
const AIR_LOOK = 0.4; // share of the aim moved toward the landing point
const AIR_IN = 0.15; // s of airtime before the air framing starts
const AIR_TAU = 0.35; // s to ease in and out
/** Touchdown: a short dip (m per m/s of landing speed) that springs back. */
const DIP_PER_SPEED = 0.045;
const DIP_MAX = 0.7;
const DIP_SPRING = 90; // 1/s²
const DIP_DAMP = 13; // 1/s

/**
 * Bullet time on a big jump: the chase swings round to a three-quarter side view (rad off the
 * travel line), pulls back and down a little and frames the car itself, not where it will land.
 */
const CINE_YAW = 1.1;
const CINE_BACK = 2.2; // m
const CINE_DROP = 1.1; // m
const CINE_FOV = -6; // degrees: a longer lens reads as slow
const CINE_FOV_RATE = 9; // 1/s: the lens follows the swing, not the slow chase zoom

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
  /** 0..1 air framing, and the touchdown dip (m) with its rate. */
  private air = 0;
  private dip = 0;
  private dipRate = 0;
  private landings = 0;
  private readonly aim = new THREE.Vector3();
  /** The lens (degrees, at LENS_ASPECT), eased toward the speed's. */
  private lens = BASE_FOV;
  /** 0..1 bullet-time swing (already eased by the caller) and the side it swings to (+1 left of travel). */
  private cine = 0;
  private cineSide = 1;

  /** Bullet time: swing toward the three-quarter view by `amount` (0..1, eased), on `side`. */
  cinema(amount: number, side: number): void {
    this.cine = amount;
    if (amount > 0) this.cineSide = side;
  }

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

  /** `fovKick`: degrees of lens added this frame (boost), on top of the speed's. */
  update(dt: number, car: Car, fovKick = 0): void {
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
    // Big air opens the frame; the touchdown sets off a dip that springs back.
    const tel = car.telemetry;
    const airTarget = tel.grounded === 0 ? THREE.MathUtils.smoothstep(tel.airTime, AIR_IN, AIR_IN + 0.4) * THREE.MathUtils.smoothstep(speed, 10, 40) : 0;
    this.air += (airTarget - this.air) * (1 - Math.exp(-dt / AIR_TAU));
    if (tel.landings !== this.landings) {
      this.landings = tel.landings;
      this.dipRate -= Math.min(DIP_MAX, tel.landSpeed * DIP_PER_SPEED) * 9;
    }
    this.dipRate += (-DIP_SPRING * this.dip - DIP_DAMP * this.dipRate) * dt;
    this.dip += this.dipRate * dt;
    const cine = this.cine;
    const back = DISTANCE - SPEED_TIGHTEN * speedT + (car.telemetry.drifting ? DRIFT_OPEN : 0) + AIR_BACK * this.air + CINE_BACK * cine;
    const up = HEIGHT - SPEED_LOWER * speedT + (car.telemetry.drifting ? 0.12 : 0) - AIR_DROP * this.air - CINE_DROP * cine;
    const base = Math.atan2(up, back);
    this.orbitPitch = THREE.MathUtils.clamp(this.orbitPitch, ELEVATION_MIN - base, ELEVATION_MAX - base);
    const elevation = base + this.orbitPitch;
    const radius = Math.hypot(back, up) * this.zoom;
    const yaw = this.orbitYaw + this.cineSide * CINE_YAW * cine * cine * (3 - 2 * cine);
    this.orbitDir.copy(this.heading).applyAxisAngle(UP, yaw + this.turnLook * Math.max(0, Math.cos(yaw)));

    this.desired.copy(p).addScaledVector(this.orbitDir, -radius * Math.cos(elevation));
    this.desired.y = p.y + radius * Math.sin(elevation) + this.dip;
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
      const hit = this.physics.castRay(this.ray, length + 0.4, true, undefined, SOLID_GROUPS, undefined, car.body);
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
    // Look ahead of the taxi along the view direction, and up toward the skyline, less so when
    // looking back at it.
    const forward = Math.max(0, Math.cos(yaw));
    this.target.addScaledVector(this.orbitDir, (4 + Math.min(speed / 15, 3)) * forward);
    this.target.y += LOOK_RISE * forward;
    if (this.air > 0.01) this.target.lerp(this.aim.copy(tel.landAt), AIR_LOOK * this.air * Math.max(0, Math.cos(yaw)) * (1 - cine));
    this.camera.lookAt(this.target);
    if (this.turnRoll !== 0) this.camera.rotateZ(this.turnRoll);

    const fov = BASE_FOV + SPEED_FOV * THREE.MathUtils.smoothstep(speed, 8, 55) + AIR_FOV * this.air + CINE_FOV * cine;
    this.lens += (fov - this.lens) * (1 - Math.exp(-(cine > 0 ? CINE_FOV_RATE : 4) * dt));
    this.camera.fov = screenFov(this.lens + fovKick, this.camera.aspect);
    this.camera.updateProjectionMatrix();
  }
}
