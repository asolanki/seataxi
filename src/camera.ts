import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import type { Car } from './car';

const DISTANCE = 8.5;
const HEIGHT = 3.2;
const BASE_FOV = 62;
const SPEED_FOV = 26;

/** Chase camera that trails the car's direction of travel and widens with speed. */
export class ChaseCamera {
  private readonly heading = new THREE.Vector3(0, 0, 1);
  private readonly target = new THREE.Vector3();
  private readonly desired = new THREE.Vector3();
  private readonly carFwd = new THREE.Vector3();
  private readonly velDir = new THREE.Vector3();
  private readonly desiredHeading = new THREE.Vector3();
  private readonly sight = new THREE.Vector3();
  private readonly previousCar = new THREE.Vector3(Infinity, Infinity, Infinity);
  private readonly ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });

  constructor(readonly camera: THREE.PerspectiveCamera, private readonly physics: RAPIER.World) {}

  update(dt: number, car: Car): void {
    const p = car.mesh.position;
    this.carFwd.set(0, 0, 1).applyQuaternion(car.mesh.quaternion).setY(0).normalize();
    const v = car.body.linvel();
    this.velDir.set(v.x, 0, v.z);
    const speed = this.velDir.length();

    // Follow the car's nose at low speed; follow its travel direction when sliding fast.
    const travelWeight = THREE.MathUtils.smoothstep(speed, 4, 18) * (car.telemetry.drifting ? 0.85 : 0.5);
    const desiredHeading = this.desiredHeading.copy(this.carFwd);
    if (speed > 1 && this.velDir.normalize().dot(this.carFwd) > 0) desiredHeading.lerp(this.velDir, travelWeight).normalize();
    const snap = this.previousCar.distanceToSquared(p) > 50 * 50;
    this.previousCar.copy(p);
    if (snap) this.heading.copy(desiredHeading);
    else this.heading.lerp(desiredHeading, 1 - Math.exp(-6 * dt)).normalize();

    this.desired.copy(p).addScaledVector(this.heading, -(DISTANCE + Math.min(speed / 20, 2)));
    this.desired.y = p.y + HEIGHT + Math.min(speed / 50, 1);
    if (snap) this.camera.position.copy(this.desired);
    else this.camera.position.lerp(this.desired, 1 - Math.exp(-10 * dt));
    this.target.copy(p);
    this.target.y += 1;
    this.sight.subVectors(this.camera.position, this.target);
    const length = this.sight.length();
    if (length > 0.01) {
      this.sight.divideScalar(length);
      Object.assign(this.ray.origin, this.target);
      Object.assign(this.ray.dir, this.sight);
      const hit = this.physics.castRay(this.ray, length + 0.4, true, undefined, undefined, undefined, car.body);
      if (hit) this.camera.position.copy(this.target).addScaledVector(this.sight, Math.max(0.3, hit.timeOfImpact - 0.4));
    }
    this.target.addScaledVector(this.heading, 4 + Math.min(speed / 15, 3));
    this.camera.lookAt(this.target);

    const fov = BASE_FOV + SPEED_FOV * THREE.MathUtils.smoothstep(speed, 8, 55);
    this.camera.fov += (fov - this.camera.fov) * (1 - Math.exp(-4 * dt));
    this.camera.updateProjectionMatrix();
  }
}
