import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { ChaseCamera } from './camera';
import { Car } from './car';
import { Input } from './input';
import { buildMap, loadMap, toonGradient } from './map';

const STEP = 1 / 60;
const MAX_STEPS_PER_FRAME = 5;
const MS_TO_MPH = 2.23694;

const [, map] = await Promise.all([RAPIER.init(), loadMap()]);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
const sky = new THREE.Color('#8fd3f4');
scene.background = sky;
scene.fog = new THREE.Fog(sky, 300, 1500);

scene.add(new THREE.HemisphereLight('#dff4ff', '#6b8f5a', 1.4));
const sun = new THREE.DirectionalLight('#fff3d6', 2.2);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -60, right: 60, top: 60, bottom: -60, near: 1, far: 300 });
scene.add(sun, sun.target);
const SUN_OFFSET = new THREE.Vector3(-80, 140, 60);

const physics = new RAPIER.World({ x: 0, y: -20, z: 0 });
physics.timestep = STEP;
const gradient = toonGradient();
buildMap(scene, physics, gradient, renderer, map);
// One empty step registers the static map with scene queries before the car raycasts for ground.
physics.step();
const { spawn } = map.meta;
const car = new Car(physics, scene, gradient, { position: new THREE.Vector3(spawn.x, 1000, spawn.z), yaw: spawn.yaw });
document.getElementById('attribution')!.textContent = map.meta.attribution;

const camera = new THREE.PerspectiveCamera(62, innerWidth / innerHeight, 0.1, 4000);
const chase = new ChaseCamera(camera);
const input = new Input(window);
const speedEl = document.getElementById('speed')!.firstChild as Text;

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

let last = performance.now();
let accumulator = 0;
renderer.setAnimationLoop((now) => {
  const frameDt = Math.min((now - last) / 1000, STEP * MAX_STEPS_PER_FRAME);
  last = now;
  accumulator += frameDt;
  while (accumulator >= STEP) {
    car.step(STEP, input.read());
    physics.step();
    accumulator -= STEP;
  }
  car.sync();
  chase.update(frameDt, car);

  // Keep the shadow frustum centered on the car.
  sun.target.position.copy(car.mesh.position);
  sun.position.copy(car.mesh.position).add(SUN_OFFSET);

  speedEl.data = String(Math.round(car.speed * MS_TO_MPH));
  renderer.render(scene, camera);
});

// Dev hook for automated checks from the browser console.
if (import.meta.env.DEV) Object.assign(window, { __game: { car, physics, scene, camera, renderer } });
