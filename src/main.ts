import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { ChaseCamera } from './camera';
import { Car } from './car';
import { Input } from './input';
import { buildMap, loadMap } from './map';
import { skyDome, toonGradient } from './materials';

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
// Late-afternoon over Elliott Bay: warm sun from the west, cool blue above, haze at the horizon.
const HORIZON = new THREE.Color('#dfe5e2');
scene.background = HORIZON;
scene.fog = new THREE.Fog(HORIZON, 320, 2100);
scene.add(skyDome('#7aa7cf', '#e6e9e3'));

scene.add(new THREE.HemisphereLight('#cfe0ef', '#6f6d60', 1.35));
const sun = new THREE.DirectionalLight('#ffeccc', 2.1);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.bias = -0.0006;
Object.assign(sun.shadow.camera, { left: -110, right: 110, top: 110, bottom: -110, near: 1, far: 700 });
scene.add(sun, sun.target);
const SUN_OFFSET = new THREE.Vector3(-150, 210, 90);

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

// Dev-only free camera for capture/verification; the game loop keeps running.
const freeCam: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
function setFreeCam(pos: [number, number, number] | null, target?: [number, number, number]) {
  if (!pos) {
    (window as unknown as { __freeCam: typeof freeCam }).__freeCam = null;
    return;
  }
  (window as unknown as { __freeCam: typeof freeCam }).__freeCam = { pos: new THREE.Vector3(...pos), target: new THREE.Vector3(...(target ?? [0, 0, 0])) };
}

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
  const free = (window as unknown as { __freeCam?: { pos: THREE.Vector3; target: THREE.Vector3 } }).__freeCam;
  if (free) {
    camera.position.copy(free.pos);
    camera.lookAt(free.target);
    camera.updateProjectionMatrix();
  } else {
    chase.update(frameDt, car);
  }

  // Keep the shadow frustum centered on the car.
  sun.target.position.copy(car.mesh.position);
  sun.position.copy(car.mesh.position).add(SUN_OFFSET);

  speedEl.data = String(Math.round(car.speed * MS_TO_MPH));
  renderer.render(scene, camera);
});

// Dev hook for automated checks from the browser console.
if (import.meta.env.DEV) Object.assign(window, { __game: { car, physics, scene, camera, renderer, setFreeCam, freeCam } });
