import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { ChaseCamera } from './camera';
import { Car, GRAVITY, MAX_SPEED } from './car';
import { Input } from './input';
import { buildMap, loadMap } from './map';
import { toonGradient } from './materials';
import { Minimap } from './minimap';
import { PostFX } from './post';
import { createSky } from './sky';
import { TireEffects } from './effects';
import { compass, StreetLookup } from './streets';

const STEP = 1 / 60;
const MAX_STEPS_PER_FRAME = 5;
const MS_TO_MPH = 2.23694;

const [, map] = await Promise.all([RAPIER.init(), loadMap()]);

const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
// Post-processing is per-pixel; 1.5x keeps Retina crisp without quadrupling the fill cost.
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
// Clear autumn afternoon: low sun from the southwest over the Sound, haze toward the horizon.
const HORIZON = new THREE.Color('#d9e3ea');
scene.background = HORIZON;
scene.fog = new THREE.Fog(HORIZON, 380, 2300);
const SUN_DIR = new THREE.Vector3(-0.62, 0.52, 0.58).normalize();

scene.add(new THREE.HemisphereLight('#d4e3ef', '#6e6a5c', 1.3));
const sun = new THREE.DirectionalLight('#ffe7c4', 2.3);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.bias = -0.0005;
sun.shadow.normalBias = 0.04;
Object.assign(sun.shadow.camera, { left: -120, right: 120, top: 120, bottom: -120, near: 1, far: 900 });
scene.add(sun, sun.target);
const SUN_DISTANCE = 400;
// Shadow-map texel grid in light space. The shadow frustum follows the car; snapping its
// center to whole texels stops shadow edges from crawling across walls as you drive.
const SHADOW_TEXEL = (sun.shadow.camera.right - sun.shadow.camera.left) / sun.shadow.mapSize.x;
const LIGHT_RIGHT = new THREE.Vector3().crossVectors(SUN_DIR, new THREE.Vector3(0, 1, 0)).normalize();
const LIGHT_UP = new THREE.Vector3().crossVectors(LIGHT_RIGHT, SUN_DIR).normalize();
const shadowFocus = new THREE.Vector3();
const snapToTexel = (axis: THREE.Vector3) => {
  const d = shadowFocus.dot(axis);
  shadowFocus.addScaledVector(axis, Math.round(d / SHADOW_TEXEL) * SHADOW_TEXEL - d);
};

const gradient = toonGradient();
const sky = createSky(SUN_DIR, gradient);
scene.add(sky.group);

const physics = new RAPIER.World({ x: 0, y: -GRAVITY, z: 0 });
physics.timestep = STEP;
const world = buildMap(scene, physics, gradient, renderer, map, SUN_DIR, HORIZON);
// One empty step registers the static map with scene queries before the car raycasts for ground.
physics.step();
const { spawn } = map.meta;
const car = new Car(physics, scene, gradient, { position: new THREE.Vector3(spawn.x, 1000, spawn.z), yaw: spawn.yaw });
document.getElementById('attribution')!.textContent = map.meta.attribution;

const camera = new THREE.PerspectiveCamera(62, innerWidth / innerHeight, 0.3, 4000);
const chase = new ChaseCamera(camera);
const input = new Input(window);
const post = new PostFX(renderer);
const speedEl = document.getElementById('speed')!.firstChild as Text;
const speedBar = document.querySelector<HTMLElement>('#speed-bar > i')!;
const streets = new StreetLookup(map.meta.streets, map.meta.neighborhoods);
const minimap = new Minimap(document.getElementById('minimap') as HTMLCanvasElement, map.meta.terrain, world.heights, world.ground, world.footprints, map.meta.streets);
const streetName = document.getElementById('street-name')!;
const streetSub = document.getElementById('street-sub')!;
const streetNext = document.getElementById('street-next')!;
const heading = new THREE.Vector3();
const effects = new TireEffects(scene);

/** Drift meter: angle while sliding, points banked = angle x speed over time. */
const driftEl = document.getElementById('drift')!;
const driftAngle = document.getElementById('drift-angle')!;
const driftBar = document.querySelector<HTMLElement>('#drift-bar > i')!;
const driftScore = document.getElementById('drift-score')!;
const DRIFT_SHOW_AFTER = 0.25; // seconds of sliding before the meter appears
const DRIFT_BANK_HOLD = 1.4; // seconds the banked total stays up
let driftTime = 0;
let driftPoints = 0;
let bankedFor = 0;
function updateDriftHud(dt: number) {
  const t = car.telemetry;
  const sliding = t.drifting || (t.grounded > 0 && t.slipSpeed > 6 && t.speed > 8);
  if (sliding) {
    driftTime += dt;
    const deg = THREE.MathUtils.radToDeg(t.slipAngle);
    driftPoints += deg * t.speed * dt * 0.1;
    driftAngle.textContent = `${Math.round(deg)}°`;
    driftBar.style.width = `${Math.min(100, (deg / 50) * 100).toFixed(0)}%`;
    driftScore.textContent = String(Math.round(driftPoints));
    driftEl.classList.toggle('on', driftTime > DRIFT_SHOW_AFTER);
    bankedFor = 0;
  } else if (driftTime > 0) {
    // Slide over: keep the total up briefly, then reset.
    bankedFor += dt;
    driftScore.textContent = `+${Math.round(driftPoints)}`;
    if (bankedFor > DRIFT_BANK_HOLD || driftTime <= DRIFT_SHOW_AFTER) {
      driftEl.classList.remove('on');
      driftTime = 0;
      driftPoints = 0;
    }
  }
}

/** Street HUD: refreshed a few times a second; a new name has to persist briefly before it shows. */
const STREET_REFRESH = 0.15;
const STREET_SETTLE = 0.35;
let streetTimer = 0;
let shown: string | null = '';
let candidate: string | null = null;
let candidateFor = 0;
function updateStreetHud(dt: number) {
  streetTimer += dt;
  if (streetTimer < STREET_REFRESH) return;
  const step = streetTimer;
  streetTimer = 0;
  const p = car.mesh.position;
  const name = streets.streetAt(p.x, p.z, heading.x, heading.z);
  if (name !== candidate) {
    candidate = name;
    candidateFor = 0;
  }
  candidateFor += step;
  if (candidateFor >= STREET_SETTLE && candidate !== shown) {
    shown = candidate;
    streetName.textContent = shown ?? 'Off street';
    streetName.classList.toggle('off', shown === null);
  }
  streetSub.textContent = `${streets.neighborhood(p.x, p.z)} · heading ${compass(heading.x, heading.z)}`;
  const next = shown ? streets.nextCross(p.x, p.z, heading.x, heading.z, shown) : null;
  streetNext.textContent = next ? `Next: ${next}` : '';
}

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  post.setSize(innerWidth, innerHeight);
});

/** Dev-only free camera for captures: the game keeps simulating underneath. */
let freeCam: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
function setFreeCam(pos: [number, number, number] | null, target: [number, number, number] = [0, 0, 0]) {
  freeCam = pos ? { pos: new THREE.Vector3(...pos), target: new THREE.Vector3(...target) } : null;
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
  car.sync(accumulator / STEP);
  if (freeCam) {
    camera.position.copy(freeCam.pos);
    camera.lookAt(freeCam.target);
  } else {
    chase.update(frameDt, car);
  }

  // Keep the shadow frustum centered on what the camera is looking at.
  const focus = freeCam ? freeCam.target : car.mesh.position;
  shadowFocus.copy(focus);
  snapToTexel(LIGHT_RIGHT);
  snapToTexel(LIGHT_UP);
  sun.target.position.copy(shadowFocus);
  sun.position.copy(shadowFocus).addScaledVector(SUN_DIR, SUN_DISTANCE);
  sky.update(camera, now / 1000);
  world.water.update(now / 1000);
  world.updateProps(camera.position);

  speedEl.data = String(Math.round(car.speed * MS_TO_MPH));
  speedBar.style.width = `${Math.min(100, (car.speed / MAX_SPEED) * 100).toFixed(1)}%`;
  heading.set(0, 0, 1).applyQuaternion(car.mesh.quaternion).setY(0).normalize();
  updateStreetHud(frameDt);
  updateDriftHud(frameDt);
  effects.update(frameDt, car.telemetry, now / 1000);
  minimap.draw(car.mesh.position.x, car.mesh.position.z, heading.x, heading.z, car.speed);
  post.render(scene, camera);
});

if (import.meta.env.DEV) Object.assign(window, { __game: { car, physics, scene, camera, renderer, setFreeCam } });
