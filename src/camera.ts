import * as THREE from 'three';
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

  constructor(readonly camera: THREE.PerspectiveCamera) {}

  update(dt: number, car: Car): void {
    const p = car.mesh.position;
    this.carFwd.set(0, 0, 1).applyQuaternion(car.mesh.quaternion).setY(0).normalize();
    const v = car.body.linvel();
    this.velDir.set(v.x, 0, v.z);
    const speed = this.velDir.length();

    // Follow the car's nose at low speed; follow its travel direction when sliding fast.
    const travelWeight = THREE.MathUtils.smoothstep(speed, 4, 18) * 0.5;
    const desiredHeading = this.carFwd.clone();
    if (speed > 1 && this.velDir.normalize().dot(this.carFwd) > 0) desiredHeading.lerp(this.velDir, travelWeight).normalize();
    this.heading.lerp(desiredHeading, 1 - Math.exp(-6 * dt)).normalize();

    this.desired.copy(p).addScaledVector(this.heading, -DISTANCE);
    this.desired.y = p.y + HEIGHT;
    this.camera.position.lerp(this.desired, 1 - Math.exp(-10 * dt));
    this.target.copy(p).addScaledVector(this.heading, 4);
    this.target.y = p.y + 1;
    this.camera.lookAt(this.target);

    const fov = BASE_FOV + SPEED_FOV * THREE.MathUtils.smoothstep(speed, 8, 55);
    this.camera.fov += (fov - this.camera.fov) * (1 - Math.exp(-4 * dt));
    this.camera.updateProjectionMatrix();
  }
}
