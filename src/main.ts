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
import { CarAudio, type DriveSound } from './audio';
import { FareGame } from './fares';
import { Navigation } from './navigation';
import { Router } from './routing';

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
scene.fog = new THREE.Fog(HORIZON, 480, 2500);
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
const chase = new ChaseCamera(camera, physics, renderer.domElement);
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
const router = new Router(map.meta.graph);
const game = new FareGame(router, map.meta.places);
const navigation = new Navigation(scene);
const audio = new CarAudio();
const sound: DriveSound = { speed: 0, throttle: 0, slipSpeed: 0, drifting: false, grounded: false };
let userMuted = false;
game.onEvent = (kind) => audio.chime(kind);
const startButton = document.getElementById('start-shift') as HTMLButtonElement;
const muteButton = document.getElementById('mute') as HTMLButtonElement;
const startShift = () => { audio.start(); game.start(car.mesh.position.x, car.mesh.position.z); };
startButton.addEventListener('click', startShift);
muteButton.addEventListener('click', () => {
  audio.start();
  userMuted = !userMuted;
  muteButton.textContent = userMuted ? 'Sound off' : 'Sound on';
  muteButton.setAttribute('aria-pressed', String(userMuted));
});
addEventListener('pointerdown', () => audio.start());
addEventListener('keydown', (e) => {
  audio.start();
  if (e.code === 'Enter' && !e.repeat && !(e.target instanceof HTMLButtonElement) &&
      !minimap.expanded && (game.phase === 'idle' || game.phase === 'ended')) startShift();
});
const placePins = map.meta.places.map((p) => {
  const [x, , z] = map.meta.graph.nodes[p.node];
  return { name: p.name, x, z };
});
let mapRoute: typeof game.route | null = null;
const routePoints: number[] = [];
let hudTimer = 0;
const fareTitle = document.getElementById('fare-title')!;
const objective = document.getElementById('fare-objective')!;
const clockEl = document.getElementById('shift-clock')!;
const earningsEl = document.getElementById('shift-earnings')!;
const comfortWrap = document.getElementById('comfort-wrap')!;
const comfortEl = document.getElementById('comfort') as HTMLProgressElement;
const comfortValue = document.getElementById('comfort-value')!;
const messageEl = document.getElementById('rider-message')!;
const receiptEl = document.getElementById('receipt')!;
const summaryEl = document.getElementById('run-summary')!;
const statusText = document.getElementById('status-text')!;
function updateFareHud(dt: number) {
  hudTimer -= dt;
  if (hudTimer > 0) return;
  hudTimer = 0.1;
  const active = game.phase === 'pickup' || game.phase === 'dropoff';
  const occupied = game.phase === 'dropoff';
  car.setStatus(occupied ? 'occupied' : active ? 'enRoute' : 'available');
  statusText.textContent = `SeaTaxi · ${occupied ? 'Rider aboard' : active ? 'En route' : 'Available'}`;
  fareTitle.textContent = occupied ? `${game.rider} · On board` : active ? `Pick up ${game.rider}` : game.phase === 'ended' ? 'Shift complete' : 'Your city. Your shift.';
  const remaining = Math.ceil(game.timeLeft);
  clockEl.textContent = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`;
  earningsEl.textContent = `$${game.earnings.toFixed(2)}`;
  comfortWrap.hidden = !occupied;
  comfortEl.value = game.comfort;
  comfortValue.textContent = `${Math.round(game.comfort)}%`;
  messageEl.textContent = game.message;
  receiptEl.textContent = game.lastReceipt;
  startButton.hidden = active;
  startButton.textContent = game.phase === 'ended' ? 'New shift · Enter' : 'Start shift · Enter';
  summaryEl.hidden = game.phase !== 'ended';
  summaryEl.textContent = `${game.completed} rides completed · $${game.earnings.toFixed(2)} earned`;
  const stopHint = game.inZone ? (game.stopProgress > 0 ? 'Stopping…' : 'In the ring: slow down to stop.') : 'Stop in the gold ring.';
  objective.textContent = game.target ? `${occupied ? 'Drop off' : 'Pickup'}: ${game.target.name} · ${Math.round(router.distance(game.route))} m. ${stopHint}` : 'Explore freely, or start a three-minute shift.';
  if (mapRoute !== game.route) {
    mapRoute = game.route; routePoints.length = 0;
    for (const id of game.route) { const p = map.meta.graph.nodes[id]; routePoints.push(p[0], p[2]); }
  }
  const pin = game.target ? placePins[map.meta.places.indexOf(game.target)] : null;
  minimap.setNavigation(routePoints, placePins, pin);
}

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
  const sliding = t.grounded > 0 && t.speed > 8 && (t.drifting || t.slipSpeed > 6);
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

function resize() {
  const width = Math.max(1, innerWidth), height = Math.max(1, innerHeight);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
  renderer.setSize(width, height);
  post.setSize(width, height);
}
addEventListener('resize', resize);
// Moving between displays can change density without changing CSS viewport dimensions.
let density = devicePixelRatio;

/** Dev-only free camera for captures: the game keeps simulating underneath. */
let freeCam: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
function setFreeCam(pos: [number, number, number] | null, target: [number, number, number] = [0, 0, 0]) {
  freeCam = pos ? { pos: new THREE.Vector3(...pos), target: new THREE.Vector3(...target) } : null;
}

let last = performance.now();
let accumulator = 0;
let effectTime = 0;
renderer.setAnimationLoop((now) => {
  const frameDt = Math.min((now - last) / 1000, STEP * MAX_STEPS_PER_FRAME);
  last = now;
  if (density !== devicePixelRatio) { density = devicePixelRatio; resize(); }
  const paused = document.hidden;
  const dt = paused ? 0 : frameDt;
  if (audio.muted !== (userMuted || paused)) audio.setMuted(userMuted || paused);
  accumulator += dt;
  while (accumulator >= STEP) {
    const drive = input.read();
    if (drive.reset) game.resetPenalty();
    car.step(STEP, drive);
    physics.step();
    accumulator -= STEP;
  }
  car.sync(accumulator / STEP);
  const t = car.telemetry;
  const jolts = car.takeJolts();
  const p = car.mesh.position;
  game.update(dt, p.x, p.y, p.z, t, jolts, streets.roadAt(p.x, p.z, heading.x, heading.z, 0) < 0);
  sound.speed = t.speed; sound.throttle = t.throttle; sound.slipSpeed = t.slipSpeed;
  sound.drifting = t.drifting; sound.grounded = t.grounded > 0;
  audio.update(dt, sound);
  if (!paused && (jolts.impact > 1 || jolts.landing > 4)) audio.impact(Math.max(jolts.impact, jolts.landing * 0.4) / 15);
  effectTime += dt;
  if (freeCam) {
    camera.position.copy(freeCam.pos);
    camera.lookAt(freeCam.target);
  } else {
    chase.update(dt, car);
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
  updateDriftHud(dt);
  if (dt > 0) effects.update(dt, car.telemetry, effectTime);
  updateFareHud(frameDt);
  navigation.update(car.mesh.position, camera.position, game, map.meta.graph, effectTime, dt);
  minimap.draw(car.mesh.position.x, car.mesh.position.z, heading.x, heading.z, car.speed);
  post.render(scene, camera);
});

if (import.meta.env.DEV) Object.assign(window, { __game: { car, physics, scene, camera, renderer, game, router, minimap, audio, setFreeCam } });
