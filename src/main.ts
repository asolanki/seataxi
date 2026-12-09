import './fonts';
import { track } from './telemetry';
import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { ChaseCamera, lensScale } from './camera';
import { Car, GRAVITY, SOLID_GROUPS } from './car';
import { Input } from './input';
import { buildMap, fetchVectorChunk, loadMap, onMapStale } from './map';
import { picker, type Choice } from './picker';
import { GOLDEN, toonGradient } from './materials';
import { Minimap } from './minimap';
import { PostFX } from './post';
import { createSky, DAY_SUN, daylight, MOUNTAIN_OUT_BELOW, type Daylight } from './sky';
import { TireEffects } from './effects';
import { StreetLookup } from './streets';
import { CarAudio, type DriveSound } from './audio';
import { FareGame, FOOTING_TEXT, TIP_SHARE, type RideReceipt } from './fares';
import { Navigation, TIER_COLORS } from './navigation';
import { CAMP_PASSED, CAREER_TIERS, DISPATCH, DRIVER_COSTS, DRIVER_CUT, FULL_AUTONOMY_RADIO, LIVERIES, loadAutonomy, MOUNTAIN_OUT, PARTNER_RADIO, RETRAIN_RATING, SEATTLE_MINIMUM_WAGE, SLOTS, SWEEP_NOTICES, type Slot, type SlotId } from './lore';
import { BOUNTIES, StuntTracker, STREAK_WINDOW } from './stunts';
import { LedgerFeed } from './ledger';
import type { VoidCause } from './shortcut';
import { Juice } from './juice';
import { JumpShow, makeJumpProbe } from './jumpfx';
import { ResultsScreen } from './results';
import { FlyCam } from './flycam';
import { PhotoMode } from './photomode';
import type { SceneryBetween, SceneryHide } from './clearsight';
import { cutReel, Reel, ShiftTape } from './reel';
import { WATER_LEVEL } from './water';
import { swamped } from './waterline';
import { Surroundings } from './surroundings';
import { MonorailTrains } from './monorail';
import { Ferries } from './ferries';
import { FREE_DRIVE_WEATHER, SHIFT_WEATHER, Weather } from './weather';
import { StreetLife, type PersonEvent } from './streetlife';
import { Traffic } from './traffic';
import { Encampments } from './encampments';
import { Sitters } from './sitters';
import { AdaptiveResolution, COARSE_POINTER, DESKTOP_TIER, PHONE_TIER, Profiler, scaleTier, type RenderTier } from './perf';
import { Menu, type Quality, type Settings } from './menu';
import { Wallet } from './wallet';
import { applyUiScale } from './ui';
import { Override } from './override';
import { BoostFX } from './boostfx';
import { drawPortrait } from './portraits';
import { Challenges } from './challenges';
import { BoardError, checkHandle, dailyShift, dateLabel, fetchBoard, loadHandle, postScore, saveHandle, seattleDate, stream, type DailyShift, type ScoreSubmission } from './daily';
import { fileShift, liveryUnlocked, loadDriverFile, loadout, saveDriverFile, shiftRecord, tierAt, unlocked } from './career';
import { Autopilot, blockLap } from './autopilot';

const STEP = 1 / 60;
const MAX_STEPS_PER_FRAME = 5;
const MS_TO_MPH = 2.23694;

// A deploy since this page loaded: the next map files are another build's, so ask for a reload.
onMapStale(() => {
  document.getElementById('map-update')!.hidden = false;
  document.getElementById('map-reload')!.addEventListener('click', () => location.reload(), { once: true });
});
// The map loads around the start the picker shows: the last one picked, or its pick if it beat us here.
const [, map] = await Promise.all([RAPIER.init(), loadMap(picker.start, (loaded, total) => picker.progress(loaded, total))]);

const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
// Post-processing is per-pixel: the tier (perf.ts) caps the pixel ratio (1.5 on desktop keeps Retina crisp
// without quadrupling the fill cost; phones get less). `resolution.scale` lowers it further whenever the
// GPU can't hold the frame rate.
let maxPixelRatio = DESKTOP_TIER.maxPixelRatio;
renderer.setPixelRatio(Math.min(devicePixelRatio, maxPixelRatio));
renderer.setSize(innerWidth, innerHeight);
applyUiScale(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
// The scene root never moves. With its matrix auto-updating, every frame re-derived the world matrix
// of all ~3,000 objects under it; the static parts (tiles, props, far field, region) now keep theirs.
scene.matrixAutoUpdate = false;
// Clear autumn afternoon: low sun from the southwest over the Sound, haze toward the horizon.
const HORIZON = new THREE.Color('#d9e3ea');
scene.background = HORIZON;
scene.fog = new THREE.Fog(HORIZON, 480, 2500); // retuned per frame for overcast (applyLight)
/** Toward the key light; moves with a sunset shift's sun (setTimeOfDay). Water and sky hold it by reference. */
const SUN_DIR = DAY_SUN.clone();

const hemi = new THREE.HemisphereLight('#d4e3ef', '#6e6a5c', 1.3);
scene.add(hemi);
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
let shadowTexel = (sun.shadow.camera.right - sun.shadow.camera.left) / sun.shadow.mapSize.x;
const LIGHT_RIGHT = new THREE.Vector3();
const LIGHT_UP = new THREE.Vector3();
/** The shadow map's light-space axes, after the sun moves. */
const alignShadowAxes = () => {
  LIGHT_RIGHT.crossVectors(SUN_DIR, THREE.Object3D.DEFAULT_UP).normalize();
  LIGHT_UP.crossVectors(LIGHT_RIGHT, SUN_DIR).normalize();
};
alignShadowAxes();
const shadowFocus = new THREE.Vector3();
const snapToTexel = (axis: THREE.Vector3) => {
  const d = shadowFocus.dot(axis);
  shadowFocus.addScaledVector(axis, Math.round(d / shadowTexel) * shadowTexel - d);
};

const gradient = toonGradient();
const sky = createSky(SUN_DIR, gradient);
scene.add(sky.group);

const physics = new RAPIER.World({ x: 0, y: -GRAVITY, z: 0 });
physics.timestep = STEP;
/**
 * One physics step. `World.step` follows every step by walking all body and collider handles
 * through the WASM boundary to re-sync its JS handle maps (≈1.5 ms a step on a phone with the
 * city's colliders in). Those maps already track every body and collider, because the game only
 * adds and removes them through the World's create/remove calls, so the pipeline steps alone.
 */
const stepPhysics = () => physics.physicsPipeline.step(
  physics.gravity, physics.integrationParameters, physics.islands, physics.broadPhase, physics.narrowPhase,
  physics.bodies, physics.colliders, physics.softBodies, physics.impulseJoints, physics.multibodyJoints, physics.ccdSolver,
);
const world = buildMap(scene, physics, gradient, renderer, map, SUN_DIR, HORIZON);
// One empty step registers the static map with scene queries before the car raycasts for ground.
stepPhysics();
const { spawn } = map.meta;
const car = new Car(physics, scene, gradient, { position: new THREE.Vector3(spawn.x, 1000, spawn.z), yaw: spawn.yaw });
/** Boost ignition shockwave, light trails, screen-edge heat. */
const boostFX = new BoostFX(scene, car);
let wasBoosting = false;
/** Rolling backwards faster than this (m/s) lights the R cue; it drops once the taxi is back near a stop. */
const REVERSE_ON = -1;
const REVERSE_OFF = -0.3;
let reversing = false;
document.getElementById('attribution-data')!.textContent = map.meta.attribution;
// Headlights: one spot ahead of the bumper, off by day (see setTimeOfDay).
const HEADLIGHT_INTENSITY = 260;
/**
 * Most light a surface takes from the headlight. The 1/d^1.3 falloff that still reaches the road
 * 30 m out puts several times this on a wall 10 m ahead, which the toon ramp and the night bloom
 * turn into a white disc; the spot saturates softly toward this instead (the only spot in the
 * scene, so the shared chunk is the headlight's).
 */
const HEADLIGHT_CAP = 4.0;
THREE.ShaderChunk.lights_pars_begin = THREE.ShaderChunk.lights_pars_begin.replace(
  'light.color *= getDistanceAttenuation( lightDistance, spotLight.distance, spotLight.decay );',
  `$&
			float peak = max( light.color.r, max( light.color.g, light.color.b ) );
			light.color *= ${HEADLIGHT_CAP.toFixed(2)} * ( 1.0 - exp( -peak / ${HEADLIGHT_CAP.toFixed(2)} ) ) / max( peak, 1e-4 );`,
);
const headlights = new THREE.SpotLight('#fff1d8', 0, 70, 0.55, 0.6, 1.3);
headlights.position.set(0, 0.1, 2.3);
headlights.target.position.set(0, -1.2, 14);
car.mesh.add(headlights, headlights.target);

// Far enough for the 30 km horizon ring and the sea skirt behind it; depth precision at the near
// city depends on the 0.3 m near plane, not on this.
const camera = new THREE.PerspectiveCamera(62, innerWidth / innerHeight, 0.3, 60000);
const weather = new Weather(scene, camera, sky, headlights);
weather.set(FREE_DRIVE_WEATHER);
const chase = new ChaseCamera(camera, physics, renderer.domElement);
/** Screen shake, slow-mo, speed lines, boost FOV and streak pops. */
const juice = new Juice(camera);
const input = new Input(window);
const post = new PostFX(renderer);
const speedEl = document.getElementById('speed')!.firstChild as Text;
const streets = new StreetLookup(world.districts, map.meta.neighborhoods);
const minimap = new Minimap(document.getElementById('minimap') as HTMLCanvasElement, map.meta, renderer);
// The maps' vector data streams in 2 km chunks as the minimap and full map need them.
minimap.setVectorSource(map.meta.vector, fetchVectorChunk);
const streetName = document.getElementById('street-name')!;
const streetSub = document.getElementById('street-sub')!;
const streetNext = document.getElementById('street-next')!;
const heading = new THREE.Vector3();
const effects = new TireEffects(scene);
const router = world.router;
const dicks = map.meta.dicks ?? [];
const game = new FareGame(router, map.meta.places, Math.random, dicks);
const navigation = new Navigation(scene);
const monorailTrains = new MonorailTrains(scene, map.meta.monorail ?? [], gradient);
const ferries = new Ferries(scene, gradient);
const streetLife = new StreetLife(scene, world.districts, world.terrain, gradient, dicks.flatMap((d) => d.queues), map.meta.crowds ?? []);
/** Free drive (no shift): an ordinary weekday afternoon. */
streetLife.setMix({ pedestrians: 130, scooters: 14, cyclists: 12, robots: 6, night: 0 });
const traffic = new Traffic(scene, physics, world.districts, world.terrain, gradient);
/** Traffic near misses pay like prop near misses; offset ids so they never share a prop's cooldown. */
const TRAFFIC_ID_OFFSET = 1e7;
const encampments = new Encampments(scene, physics, map.meta.encampments, gradient);
const sitters = new Sitters(scene, physics, map.meta.sitters, gradient);
// Who is out on the sidewalk: per time slot and calendar day, so the same slot on the same day matches.
const sitterSlot = (slot: string) => `${slot}:${new Date().toISOString().slice(0, 10)}`;
sitters.setSlot(sitterSlot('free'));
/** The feed notes a camp the taxi passes at most this often (s), per camp. */
const OOD_REPEAT = 30;
const oodShownAt = new Map<number, number>();
/** Every shift the city sweeps a site or two; dispatch reads one notice after the headline. */
const SWEEPS_PER_SHIFT = 2;
const carVelocity = new THREE.Vector3();
/** The taxi as street life and traffic see it; updated in place every frame. */
const carState = { position: car.mesh.position, velocity: carVelocity, heading };
const audio = new CarAudio();
const sound: DriveSound = { speed: 0, slipSpeed: 0, drifting: false, grounded: false, torque: 0, rain: 0, wet: 0 };
let userMuted = false;
/** Where each shift happens, for the results card. */
const SLOT_LABELS: Record<SlotId, string> = {
  mon: 'Monday morning, South Lake Union',
  sat: 'Saturday afternoon, Pier 66',
  fri: 'Friday night, Capitol Hill',
  sun: 'Sunday evening, Climate Pledge',
  thu: 'Thursday sunset, Queen Anne',
};
/** "Friday night from SoDo": a daily shift's slot, starting where the day says. */
const dailyLabel = (daily: DailyShift) => `${SLOT_LABELS[daily.slot.id].split(',')[0]} from ${daily.start.name}`;
/** Build id for score submissions. */
const BUILD: string = import.meta.env.VITE_BUILD_SHA ?? 'dev';
const SESSION = crypto.randomUUID();
const results = new ResultsScreen();
/** The driver file (career.ts): read at boot, and again after every shift is filed. */
let driverFile = loadDriverFile();
const applyLivery = () => {
  const l = LIVERIES[driverFile.livery];
  car.setLivery(l.body, l.stripe, l.word);
};
applyLivery();
/** The shift on tape, for the end-of-shift reel (reel.ts): the taxi's path and its highlights. */
const tape = new ShiftTape();
game.onEvent = (kind) => {
  audio.chime(kind === 'late' ? 'disengage' : kind);
  if (kind === 'dropoff') {
    // A shortcut still under way ends at the door, before the receipt lines.
    delivering = true;
    stunts.finishRide();
    delivering = false;
    if (game.lastRide) {
      logRide(game.lastRide);
      tape.fare(game.lastRide);
      const r = game.lastRide;
      track('ride', { from: r.from, to: r.place, km: r.km, seconds: r.seconds, fare: r.fare, tip: r.tips, stars: r.stars, grade: r.grade });
    }
  }
  if (kind !== 'gameover') return;
  tape.stop();
  results.recutReady = cutReel(tape).length > 0;
  const daily = dailyRun;
  track('shift_end', { slot: game.slot.id, earnings: game.earnings, rides: game.completed, clips: game.clips, crashes: game.crashes, seconds: game.elapsed, daily: daily ? 1 : 0 });
  // The career files every finished shift, the daily included (progress is not a perk).
  const career = fileShift(shiftRecord(game));
  driverFile = loadDriverFile();
  showCareerPanel();
  const takeHome = results.show({
    slotId: game.slot.id, slotLabel: daily ? `Today's shift · ${dailyLabel(daily)}` : SLOT_LABELS[game.slot.id], rides: game.completed,
    fares: game.fares, tips: game.tips, trainingData: game.trainingData, clips: game.clips, shortcuts, bestStreak: game.bestStreak,
    kept: game.kept, incidents: game.incidents, incidentData: game.incidentData, crashes: game.crashes,
    strikes: game.strikeFines, retrainings: game.retrainings, scares: game.scares, scareData: game.scareData,
    costs: game.costs, hours: game.hours, minimumWage: SEATTLE_MINIMUM_WAGE,
    rating: game.rating, autonomy: game.autonomy,
    career,
    daily: daily ? { day: dateLabel(daily.date) } : undefined,
    handle: loadHandle(),
    // The shared picture names the place and the real date, not the slot's weekday.
    place: shiftPlace,
  });
  if (!daily) return;
  // The daily board: file the take-home once, under the saved handle or after asking for one.
  unfiled = {
    board: daily.board, handle: '', score: Math.round(takeHome * 100), seed: daily.seed, v: BUILD, session: SESSION,
    stats: { rides: game.completed, earnings: Math.round((game.fares + game.tips + game.trainingData) * 100) / 100, clips: game.clips, crashes: game.crashes, seconds: Math.round(game.elapsed) },
  };
  const handle = loadHandle();
  if (handle) void fileScore(handle);
  else results.board({ state: 'sign' });
};
/** Today's shift, recomputed when Seattle's date rolls over. */
let today: DailyShift | null = null;
const todayShift = () => {
  const date = seattleDate();
  if (today?.date !== date) today = dailyShift(date);
  return today;
};
/** The daily the current (or last) shift is playing; null for a free shift. Retry replays it. */
let dailyRun: DailyShift | null = null;
/** Where the current (or last) shift began: its analytics event and the shared receipt name it. */
let shiftPlace = '';
/** The finished daily's score, until it is filed (once). */
let unfiled: ScoreSubmission | null = null;
/** Bumped per filing so a late reply never lands on a newer statement. */
let filing = 0;
async function fileScore(handle: string) {
  const score = unfiled;
  if (!score) return;
  unfiled = null;
  const id = ++filing;
  results.board({ state: 'posting', handle });
  try {
    const { rank, best } = await postScore({ ...score, handle });
    const entries = await fetchBoard(score.board, 10);
    if (id !== filing) return;
    results.board({
      state: 'ranked', handle, rank, best, score: score.score / 100,
      entries: entries.map((e) => ({ rank: e.rank, handle: e.handle, score: e.score / 100 })),
    });
  } catch (e) {
    if (id !== filing) return;
    // A rejected handle (the server's filter is stricter) gets another go; anything else is offline.
    if (e instanceof BoardError && e.status === 400) {
      unfiled = score;
      results.board({ state: 'sign', error: e.message });
    } else results.board({ state: 'offline', message: e instanceof BoardError ? e.message : 'Leaderboard offline.' });
  }
}
results.onSign = (raw) => {
  const checked = checkHandle(raw);
  if ('error' in checked) { results.board({ state: 'sign', error: checked.error }); return; }
  saveHandle(checked.handle);
  void fileScore(checked.handle);
};
const stunts = new StuntTracker();
stunts.jumps.probe = makeJumpProbe(physics, streets, world.terrain, car.body);
const jumpShow = new JumpShow(juice, chase, audio, document.getElementById('hud')!);
const override = new Override();
const surroundings = new Surroundings(physics, streets, world.stream, scene);
car.hooks = { knock: (c) => traffic.knock(c), props: (...a) => surroundings.step(...a) };
/** Every dollar (and second) in or out, one line each: see ledger.ts. */
const moneyFeed = new LedgerFeed(document.getElementById('ledger')!);
/** Route optimizations sold this shift, for the statement. */
let shortcuts = 0;
/** The drop-off is settling a shortcut: its rider tip would land after the meter closed. */
let delivering = false;
let slowMoStreak = 1;
stunts.onBank = (s) => {
  tape.stunt(s);
  const paid = game.logStunt(s);
  const aboard = game.phase === 'dropoff';
  if (!paid) {
    moneyFeed.ledger.add({ key: s.kind, amount: 0, tone: 'note', reason: `${s.label} · unpaid`, detail: 'off shift: SeaTaxi watches for free', streak: s.multiplier });
  } else {
    // Why the amount isn't just rate × streak: SeaTaxi's autonomy memos.
    const notes = game.bountyRate < 1 ? [`autonomy rate −${Math.round((1 - game.bountyRate) * 100)}%`] : [];
    const tip = aboard && !delivering ? paid * TIP_SHARE : 0;
    moneyFeed.ledger.add({ key: s.kind, amount: paid, reason: s.label, detail: s.detail, notes, streak: s.multiplier, tip });
  }
  audio.bounty(s.multiplier);
  override.feed(s.kind === 'shortcut' ? 2 : 1);
  if (s.kind === 'shortcut') {
    if (paid) shortcuts++;
    juice.pop(paid ? `SHORTCUT +$${paid.toFixed(2)}` : 'SHORTCUT!', car.mesh.position, '#43ff7a');
    juice.slowMo(0.3);
  } else if (s.multiplier >= 3) juice.pop(`×${s.multiplier}!`, car.mesh.position, '#6dff4a');
  // A jump's own bullet time was at its apex (jumpfx.ts); landing it gets the banner.
  if (s.jump) jumpShow.landed(s.jump);
  // Bullet time when a streak reaches ×4 and ×5, not on every clip after (back to back it read as lag).
  else if (s.kind !== 'shortcut' && s.multiplier >= 4 && s.multiplier > slowMoStreak) juice.slowMo(0.3, 0.45);
  slowMoStreak = s.multiplier;
};
const streakLost = (lostStreak: number) => (lostStreak > 1 ? `×${lostStreak} streak lost` : '');
// Crashes: SeaTaxi's autopilot "disengaged" just before impact, so they're always the driver's.
stunts.onCrash = (impact, lostStreak, voided) => {
  track('crash', { ...whereTaxi(), impact });
  challenges.noteCrash();
  const damage = game.crash(impact, lostStreak);
  const lost = [streakLost(lostStreak), voided ? `${BOUNTIES[voided].label.toLowerCase()} lost` : ''].filter(Boolean);
  if (damage) moneyFeed.ledger.add({ key: 'crash', amount: -damage, reason: 'Crash damage', detail: 'billed at shift end', notes: lost });
  else moneyFeed.ledger.add({ key: 'crash', amount: 0, tone: 'note', reason: 'Crash', notes: lost });
  juice.pop('CRASH!', car.mesh.position, '#ff3b3b');
  audio.chime('disengage');
};
// A person leapt clear of a taxi that would have hit them in a crosswalk or on a sidewalk:
// training data for SeaTaxi, a licence strike (a warning, then an escalating fine) for you.
stunts.onIncident = (label, where, dataValue, lostStreak, voided) => {
  track('incident', { ...whereTaxi(), label });
  challenges.noteIncident();
  const retraining = game.retrainings;
  const strikes = game.strikeFines.length;
  const fine = game.incident(label, where, dataValue);
  // Part of the incident already reported: one crowd, one strike.
  if (fine === null) return;
  const strike = game.strikeFines.length;
  const notes = [streakLost(lostStreak), voided ? `${BOUNTIES[voided].label.toLowerCase()} lost` : ''].filter(Boolean);
  const detail = `${label} ${FOOTING_TEXT[where]}`;
  if (fine) moneyFeed.ledger.add({ key: 'person', amount: -fine, reason: `Fine · licence strike ${strike}`, detail, notes, sold: dataValue });
  else if (strike > strikes) {
    // The shift's first strike: a warning, no fine.
    const fines = DRIVER_COSTS.STRIKE_FINES;
    moneyFeed.ledger.add({ key: 'warning', amount: 0, tone: 'note', reason: `Warning: strike ${strike}`, detail, notes: [...notes, `next one $${fines[Math.min(strike, fines.length - 1)]}`], sold: dataValue });
  } else moneyFeed.ledger.add({ key: 'person', amount: 0, tone: 'note', reason: 'Incident', detail, notes, sold: dataValue });
  if (game.retrainings > retraining) {
    moneyFeed.ledger.add({ key: 'retraining', amount: 0, tone: 'note', reason: 'Dispatch paused', detail: `mandatory retraining module · ${Math.round(game.retraining)} s` });
  }
  audio.chime('disengage');
};
// A person leapt clear but you weren't at fault: SeaTaxi sells the footage anyway, you get nothing.
stunts.onScare = (label, where, dataValue) => {
  game.scare(dataValue);
  moneyFeed.ledger.add({ key: 'footage', amount: 0, tone: 'note', reason: 'Jumped clear · not your fault', detail: `${label} ${FOOTING_TEXT[where]}`, sold: dataValue });
};
const VOID_REASONS: Record<VoidCause, string> = { crash: 'you crashed', person: 'you nearly hit someone on the sidewalk', reset: 'you hit reset' };
// A shortcut cut short: what it would have paid, struck through, and why.
stunts.onShortcutVoid = (cause, value, run) => {
  moneyFeed.ledger.add({
    key: 'shortcut-void', amount: value * game.bountyRate, tone: 'void',
    reason: 'Shortcut void', detail: `${VOID_REASONS[cause]} · ${Math.round(run.driven)} m in`,
  });
  if (cause === 'reset') audio.chime('disengage');
};
/** A drop-off, line by line: your cut of the fare plus tips, what SeaTaxi kept, the time bonus. */
function logRide(r: RideReceipt) {
  const fareCut = r.fare * DRIVER_CUT;
  moneyFeed.ledger.add({
    key: 'ride', amount: r.yours, reason: `Ride ${r.n} paid`,
    detail: `fare $${fareCut.toFixed(2)} (your ${Math.round(DRIVER_CUT * 100)}%) + tips $${r.tips.toFixed(2)}`,
  });
  moneyFeed.ledger.add({
    key: 'kept', amount: -r.kept, tone: 'kept', reason: "SeaTaxi's cut",
    detail: `${Math.round((1 - DRIVER_CUT) * 100)}% of the $${r.fare.toFixed(2)} fare · never reached you`,
  });
  moneyFeed.ledger.add({ key: 'time', amount: r.timeBonus, unit: 's', reason: 'Time bonus', detail: `${r.grade} drop-off` });
  if (r.deluxe) moneyFeed.ledger.add({ key: 'deluxe', amount: 0, tone: 'note', reason: `Paid in Deluxe · $${r.deluxe.toFixed(2)} of the tips`, detail: 'dropped in the lot · non-cash compensation, still taxable' });
}
const startButton = document.getElementById('start-shift') as HTMLButtonElement;
const muteButton = document.getElementById('mute') as HTMLButtonElement;
/** Radio chatter draws for the shift: seeded on a daily so the replay sounds the same. */
let shiftRandom = Math.random;
/** Put the taxi down at a street node, facing `yaw`, at rest. */
function placeCar(x: number, y: number, z: number, yaw: number) {
  car.body.setTranslation({ x, y: y + 1.2, z }, true);
  car.body.setRotation(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw), true);
  car.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
  car.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
  car.mesh.position.set(x, y + 1.2, z);
}
/** The career's last promotion: the autopilot takes the car once around the block (null otherwise). */
let lap: Autopilot | null = null;
let lapTime = 0;
/** Cruise speed of the lap (m/s): the brochure's 25 mph. */
const LAP_SPEED = 11;
/** The lap gives the car back after this long, wherever it is (s); the longest laps take about 3 minutes. */
const LAP_TIMEOUT = 240;
/**
 * Start a shift: a free one where the taxi is (in `slot`, else one dealt at random), or `daily` from
 * its start place with its seeded streams.
 */
const startShift = (daily: DailyShift | null = null, slot?: Slot) => {
  audio.start();
  // Fares are priced across the whole map: on a joined map they wait for the squares' route
  // cliques (areas.bin), which arrive moments after the first frame.
  if (!world.isComplete) {
    void world.complete.then(() => startShift(daily, slot));
    return;
  }
  challenges.cancel();
  stunts.reset();
  jumpShow.clear();
  tape.start();
  // Career perks reach free shifts only: the daily asks for the standard loadout (career.ts).
  const kit = loadout(driverFile, daily !== null);
  override.reset(kit.fullOverride);
  lap = null;
  dailyRun = daily;
  unfiled = null;
  filing++;
  if (daily) {
    const { x, y, z, yaw } = daily.start;
    placeCar(x, y, z, yaw);
    game.start(x, z, { slot: daily.slot, dispatch: daily.dispatch(), chatter: daily.chatter(), boost: daily.boost, bountyRate: 1, patience: kit.patience, heading: [Math.sin(yaw), Math.cos(yaw)] });
  } else game.start(car.mesh.position.x, car.mesh.position.z, { slot, patience: kit.patience, heading: [heading.x, heading.z] });
  shiftRandom = daily ? stream(daily.seed, 'radio') : Math.random;
  shiftPlace = daily ? daily.start.name : streets.neighborhood(car.mesh.position.x, car.mesh.position.z);
  track('shift_start', {
    slot: game.slot.id,
    place: shiftPlace,
    daily: daily ? 1 : 0,
  });
  moneyFeed.ledger.clear();
  shortcuts = 0;
  if (daily) {
    moneyFeed.ledger.add({ key: 'rate', amount: 0, tone: 'note', reason: `Today's shift · ${dateLabel(daily.date)}`, detail: 'same riders for everyone · standard bounty rate' });
  } else if (game.bountyRate < 1) {
    moneyFeed.ledger.add({ key: 'rate', amount: 0, tone: 'note', reason: `Bounty rate ${Math.round(game.bountyRate * 100)}%`, detail: "SeaTaxi's autonomy memos trimmed it" });
  }
  if (!daily && (kit.patience > 1 || kit.fullOverride)) {
    const perks = [kit.patience > 1 ? 'priority dispatch' : '', kit.fullOverride ? 'Override pre-charged' : ''].filter(Boolean);
    moneyFeed.ledger.add({ key: 'perks', amount: 0, tone: 'note', reason: 'Career perks', detail: `${perks.join(' · ')} · free shifts only` });
  }
  setTimeOfDay(game.slot.night, game.slot.sunset === undefined ? null : game.slot.sunset - game.slot.start);
  ticker.restart(daily ? `Today's shift: ${daily.theme.line}` : game.slot.headline);
  if (daily) ticker.queue.push(game.slot.headline);
  const swept = encampments.sweep(SWEEPS_PER_SHIFT);
  sitters.setSlot(sitterSlot(game.slot.id));
  const sweptTents = 6 + Math.floor(shiftRandom() * 12);
  const notice = SWEEP_NOTICES[Math.floor(shiftRandom() * SWEEP_NOTICES.length)];
  if (swept.length) ticker.queue.push(notice.replace('{site}', swept[0]).replace('{n}', String(sweptTents)));
  streetLife.setMix({ ...game.slot.crowd, night: game.slot.night });
  traffic.setMix({ ...game.slot.traffic, night: game.slot.night });
  const shiftWeather = daily ? daily.weather : SHIFT_WEATHER[game.slot.id] ?? FREE_DRIVE_WEATHER;
  weather.set({ rain: shiftWeather.rain, overcast: shiftWeather.overcast });
  if (shiftWeather.rain === 0 && shiftWeather.overcast < MOUNTAIN_OUT_BELOW) ticker.queue.push(MOUNTAIN_OUT);
};
/** Hand the car to the autopilot for one lap of the block from where it stands (off shift only). */
function startLap() {
  if (game.phase === 'pickup' || game.phase === 'dropoff' || challenges.racing) return;
  const q = car.mesh.quaternion;
  const forward = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
  const { node, points } = blockLap(router, router.nearest(car.mesh.position.x, car.mesh.position.z), forward.x, forward.z);
  if (points.length < 2) return;
  const [x, z] = points[0];
  placeCar(x, router.node(node)![1], z, Math.atan2(points[1][0] - x, points[1][1] - z));
  stunts.reset();
  jumpShow.clear();
  lap = new Autopilot(points, LAP_SPEED, traffic);
  lapTime = 0;
  ticker.restart('Autopilot engaged. Hands in your lap, please. This is what you trained.');
  moneyFeed.ledger.add({ key: 'autopilot', amount: 0, tone: 'note', reason: 'Autopilot · one lap of the block', detail: 'your replacement, driving · hands off' });
}
/** The lap is over: it made it round, or it gave up (stuck in traffic, LAP_TIMEOUT). */
function endLap(arrived: boolean) {
  lap = null;
  ticker.restart(arrived
    ? 'Lap complete. Autopilot disengaged. The car is yours again; the footage is SeaTaxi\'s.'
    : 'Autopilot disengaged: it has been waiting behind the same delivery van for some time. It will need more of your data.');
  moneyFeed.ledger.add({ key: 'autopilot', amount: 0, tone: 'note', reason: 'Autopilot disengaged', detail: arrived ? 'lap complete · the car is yours again' : 'lap abandoned · the car is yours again' });
}
const playToday = () => startShift(todayShift());
/**
 * A pick on its way in: the taxi waits at its start, paused under the picker, until the stream
 * hold lets go (the start's tiles and colliders are in); then the picker goes and the drive starts.
 */
let arriving: { choice: Choice; at: number } | null = null;
function arrive(choice: Choice) {
  challenges.cancel();
  lap = null;
  const { x, y, z, yaw } = choice.start;
  car.placeAt(x, y, z, yaw);
  arriving = { choice, at: performance.now() };
}
const nextPick = () => void picker.next().then(arrive);
/** The far field and the deferred region stream once the first start is on screen. */
let farField = false;
// One more shift: a daily retries the same day (same seed), a free shift deals a new one.
results.onRestart = () => startShift(dailyRun);
results.onDaily = playToday;
results.onWatch = startLap;
// The statement tallies like an arcade score: a blip per earning, a thud per cost, a slam at the end.
results.onTick = (kind) => {
  if (kind === 'income') audio.bounty(2);
  else if (kind === 'cost') audio.impact(0.35, 'land');
  else if (kind === 'total') audio.chime('dropoff');
  else if (kind === 'promotion') audio.bounty(5);
  else audio.impact(0.9, 'land');
};
startButton.addEventListener('click', () => startShift());
muteButton.addEventListener('click', () => {
  audio.start();
  userMuted = !userMuted;
  muteButton.title = userMuted ? 'Sound off' : 'Sound on';
  muteButton.setAttribute('aria-pressed', String(userMuted));
});
addEventListener('pointerdown', () => audio.start());
/**
 * Key hints (the help line, the keycaps on the Map, Menu and limiter, Tab on the riders, Enter on
 * Go online) go once their key has been used, remembered on this device: a driver learns them once,
 * then sees the road.
 */
const KEYS_USED = 'seataxi.keysUsed';
const keysUsed = new Set<string>((() => { try { return JSON.parse(localStorage.getItem(KEYS_USED) ?? '[]') as string[]; } catch { return []; } })());
const help = document.getElementById('help')!;
function hideUsedHints() {
  for (const el of document.querySelectorAll<HTMLElement>('[data-hint]')) {
    el.hidden = el.dataset.hint!.split(' ').some((code) => keysUsed.has(code));
  }
  help.hidden = !help.querySelector('span:not([hidden])');
}
hideUsedHints();
addEventListener('keydown', (e) => {
  if (keysUsed.has(e.code) || !document.querySelector(`[data-hint~="${e.code}"]`)) return;
  keysUsed.add(e.code);
  try { localStorage.setItem(KEYS_USED, JSON.stringify([...keysUsed])); } catch { /* private mode: hints again next time */ }
  hideUsedHints();
});
addEventListener('keydown', (e) => {
  audio.start();
  if (e.code === 'Enter' && !e.repeat && !(e.target instanceof HTMLButtonElement) && !menu.open &&
      !minimap.expanded && !challenges.racing && (game.phase === 'idle' || game.phase === 'ended')) startShift();
  if (e.code === 'Tab' && game.phase === 'pickup' && !menu.open) { e.preventDefault(); if (!e.repeat) { game.cycleFocus(); flashRiderKey(); } }
  if (e.code === 'KeyH' && !e.repeat && !menu.open && unlocked(driverFile.points, 'horn')) audio.ownHorn();
});
const placePins = map.meta.places.map((p) => {
  const [x, , z] = router.node(p.node)!;
  return { name: p.name, x, z };
});
let mapRoute: readonly number[] | null = null;
/** Router version the minimap's route points were resolved on. */
let mapVersion = -1;
/** The route that route optimization is watching (the ride's, by identity), or null with nobody aboard. */
let shortcutRoute: typeof game.route | null = null;
const routePoints: number[] = [];
/** A route's resident nodes as flat x, z pairs (a node whose district left is skipped until the re-plan). */
function routeXZ(route: readonly number[], out: number[]) {
  out.length = 0;
  for (const id of route) {
    const p = router.node(id);
    if (p) out.push(p[0], p[2]);
  }
}
let hudTimer = 0;
/** Seconds between HUD text refreshes. */
const HUD_STEP = 0.1;
/** Seconds a rider's speech bubble stays up. */
const BUBBLE_SECONDS = 4.5;
/** Seconds a printed receipt hangs out of the meter before it's torn off. */
const RECEIPT_SECONDS = 6;
/** A windshield notification stays this long, plus reading time for its length. */
const TOAST_SECONDS = 3;
const TOAST_CHARS_PER_SECOND = 16;
const TOAST_MAX_SECONDS = 9;
/** The windshield shows a red alert at most this often (s); the money feed lists every one. */
const ALERT_GAP = 30;
/** Once the taxi is past TOAST_MOVING (m/s), a notice that has been up TOAST_GLANCE seconds goes. */
const TOAST_GLANCE = 2.5;
const TOAST_MOVING = 6;
let toastUp = 0;

/** Restart a one-shot CSS animation by toggling its class. */
function restart(el: Element, cls = 'fresh') {
  el.classList.remove(cls);
  void (el as HTMLElement).offsetWidth;
  el.classList.add(cls);
}

const toplight = document.getElementById('toplight')!;
const statusText = document.getElementById('status-text')!;
const phone = document.getElementById('phone')!;
const appNav = document.getElementById('app-nav')!;
// A portrait phone folds the driver app to its one line (index.html): a tap opens the riders
// waiting, and picking one folds it again.
appNav.addEventListener('click', () => phone.classList.toggle('open'));
const fareTitle = document.getElementById('fare-title')!;
const objective = document.getElementById('fare-objective')!;
const licence = document.getElementById('licence')!;
const licenceStrikes = document.getElementById('licence-strikes')!;
const licenceNext = document.getElementById('licence-next')!;
const retrainingEl = document.getElementById('retraining')!;
const retrainingText = document.getElementById('retraining-text')!;
let shownStrikes = -1;
const appRating = document.getElementById('app-rating')!;
const toast = document.getElementById('toast')!;
const toastText = document.getElementById('toast-text')!;
const clockOut = document.getElementById('clock-out') as HTMLButtonElement;
const menuClockOut = document.getElementById('menu-clock-out') as HTMLButtonElement;
const endShiftEarly = () => { menu.close(); game.clockOut(); };
clockOut.addEventListener('click', endShiftEarly);
menuClockOut.addEventListener('click', endShiftEarly);
/** The menu's way across town: the picker again, between shifts. */
const menuMove = document.getElementById('menu-move') as HTMLButtonElement;
menuMove.addEventListener('click', () => {
  menu.close();
  picker.show();
  nextPick();
});
const wallet = new Wallet();
const riderCard = document.getElementById('rider-card')!;
const riderPortrait = document.getElementById('rider-portrait') as HTMLCanvasElement;
const riderName = document.getElementById('rider-name')!;
const riderRole = document.getElementById('rider-role')!;
const bubble = document.getElementById('bubble')!;
const bubbleWho = document.getElementById('bubble-who')!;
const bubbleText = document.getElementById('bubble-text')!;
const receiptEl = document.getElementById('receipt')!;
const dataCount = document.getElementById('data-count')!;
const dataValue = document.getElementById('data-value')!;
const dataBest = document.getElementById('data-best')!;
let shownRiderSeed = -1;
let shownStatus = '';
let shownNotice = 0;
let toastLeft = 0;
let alertShownAt = -Infinity;
let shownSpeech = 0;
let bubbleLeft = 0;
let shownRide = 0;
let receiptLeft = 0;
/** Seconds the rider card stays up after a pickup. */
const RIDER_CARD_SECONDS = 4;
let riderCardLeft = 0;

/** Phone, top-light, speech bubble, meter readouts and the receipt printer. */
function updateFareHud(dt: number) {
  hudTimer -= dt;
  if (hudTimer > 0) return;
  hudTimer = HUD_STEP;
  const active = game.phase === 'pickup' || game.phase === 'dropoff';
  const occupied = game.phase === 'dropoff';
  car.setStatus(occupied ? 'occupied' : active ? 'enRoute' : 'available');

  // Roof top-light: flickers when the state word changes, not every clock minute.
  const status = game.phase === 'ended' ? 'OFF DUTY' : occupied ? `HIRED · ${game.clock}` : active ? `EN ROUTE · ${game.clock}` : 'AVAILABLE';
  if (status !== shownStatus) {
    if (status.split(' · ')[0] !== shownStatus.split(' · ')[0]) restart(toplight);
    shownStatus = status;
    statusText.textContent = status.toUpperCase();
  }
  toplight.classList.toggle('off', game.phase === 'ended');

  // The driver app: where to go, who's waiting, who's aboard.
  fareTitle.textContent = occupied ? `Drop off ${game.rider}` : active ? (game.target ? `Pick up ${game.rider}` : 'Finding riders…') : game.phase === 'ended' ? 'Shift complete' : 'Offline';
  appNav.style.setProperty('--nav', occupied ? 'var(--arcade)' : game.focused ? TIER_COLORS[game.focused.tier] : '#8a8a90');
  const stopHint = game.inZone ? (game.stopProgress > 0 ? 'Stopping…' : 'In the ring: slow down.') : occupied ? 'Stop in the gold ring.' : 'Stop in any ring.';
  const riderTime = occupied ? ` · ${Math.ceil(game.rideLeft)} s left` : '';
  objective.textContent = game.target
    ? `${game.target.name} · ${(router.distance(game.route) / 1000).toFixed(1)} km${riderTime}. ${stopHint}`
    : game.phase === 'ended' ? 'Dispatch has logged off.' : active ? 'No riders here yet. Keep driving.' : 'Free drive. Go online to take rides.';
  menuMove.disabled = active || challenges.racing;
  menuMove.querySelector('small')!.textContent = active ? 'clock out first' : '';
  // Licence strikes this shift, and the retraining module's countdown while dispatch is paused.
  const strikes = active ? game.strikeFines.length : 0;
  licence.hidden = strikes === 0;
  if (strikes !== shownStrikes) {
    shownStrikes = strikes;
    const fines = DRIVER_COSTS.STRIKE_FINES;
    // A warning strike (no fine) is amber; fined ones red.
    licenceStrikes.innerHTML = Array.from({ length: Math.max(DRIVER_COSTS.RETRAINING_STRIKE, strikes) }, (_, i) =>
      `<i class="${i < strikes ? 'on' : ''}${fines[Math.min(i, fines.length - 1)] ? '' : ' warn'}"></i>`).join('');
    const next = `next $${fines[Math.min(strikes, fines.length - 1)]}`;
    licenceNext.textContent = strikes && !game.strikeFines[strikes - 1] ? `warned · ${next}` : next;
    if (strikes) restart(licence);
  }
  retrainingEl.hidden = !(active && game.retraining > 0);
  if (!retrainingEl.hidden) {
    retrainingText.textContent = `0:${String(Math.ceil(game.retraining)).padStart(2, '0')}`;
    retrainingEl.style.setProperty('--left', `${(game.retraining / DRIVER_COSTS.RETRAINING_SECONDS) * 100}%`);
  }
  startButton.hidden = active || challenges.racing;
  const label = game.phase === 'ended' ? 'Go online again' : 'Go online';
  if (startButton.dataset.label !== label) {
    startButton.dataset.label = label;
    startButton.innerHTML = `${label} <kbd data-hint="Enter"${keysUsed.has('Enter') ? ' hidden' : ''}>Enter</kbd>`;
  }
  const rating = game.rating;
  appRating.textContent = rating ? `★ ${rating.toFixed(2)}` : '';
  clockOut.hidden = menuClockOut.hidden = !active;
  // SeaTaxi's notices land on the windshield, big, long enough to read; alerts in red. Every alert
  // (crash, incident, reset, tow) also lands in the money feed, so the windshield shows one at most
  // every ALERT_GAP seconds: a rough first minute is not a wall of red.
  if (game.noticeSeq !== shownNotice) {
    shownNotice = game.noticeSeq;
    const alert = game.messageTone === 'alert';
    const now = performance.now() / 1000;
    if (!alert || now - alertShownAt >= ALERT_GAP) {
      if (alert) alertShownAt = now;
      toastText.textContent = game.message;
      toast.classList.toggle('alert', alert);
      toast.hidden = false;
      restart(toast);
      toastLeft = Math.min(TOAST_MAX_SECONDS, TOAST_SECONDS + game.message.length / TOAST_CHARS_PER_SECOND);
      toastUp = 0;
      if (active) restart(phone, 'buzz');
    }
  } else if (toastLeft > 0) {
    toastLeft -= HUD_STEP;
    toastUp += HUD_STEP;
    // A notice is a glance: with the taxi moving it goes after TOAST_GLANCE, the road comes first.
    if (toastLeft <= 0 || (toastUp >= TOAST_GLANCE && car.speed > TOAST_MOVING)) {
      toastLeft = 0;
      toast.hidden = true;
    }
  }
  tickerBox.classList.toggle('driving', car.speed > TOAST_MOVING);
  // Who got in: a name and a few words, for a few seconds after the pickup.
  if (occupied && game.riderSeed !== shownRiderSeed && game.riderKind) {
    shownRiderSeed = game.riderSeed;
    drawPortrait(riderPortrait, game.riderSeed, game.riderKind.look);
    riderName.textContent = game.rider;
    riderRole.textContent = game.riderKind.who;
    riderCard.hidden = false;
    restart(riderCard);
    riderCardLeft = RIDER_CARD_SECONDS;
  } else if (!occupied || (riderCardLeft > 0 && (riderCardLeft -= HUD_STEP) <= 0)) riderCard.hidden = true;

  // Rider speech: a comic bubble that punches in, then goes after a few seconds.
  if (game.speech.seq !== shownSpeech) {
    shownSpeech = game.speech.seq;
    bubbleWho.textContent = game.speech.who;
    bubbleText.textContent = game.speech.text;
    bubble.hidden = false;
    restart(bubble);
    bubbleLeft = BUBBLE_SECONDS;
  } else if (bubbleLeft > 0 && (bubbleLeft -= HUD_STEP) <= 0) bubble.hidden = true;

  // The meter prints a receipt at every drop-off and tears it off a few seconds later.
  if (game.rideSeq !== shownRide) {
    shownRide = game.rideSeq;
    if (game.lastRide) {
      receiptEl.innerHTML = receiptHtml(game.lastRide);
      receiptEl.classList.remove('torn');
      restart(receiptEl, 'printing');
      receiptLeft = RECEIPT_SECONDS;
    }
  } else if (receiptLeft > 0 && (receiptLeft -= HUD_STEP) <= 0) {
    receiptEl.classList.remove('printing');
    restart(receiptEl, 'torn');
  }

  dataCount.textContent = String(game.clips);
  dataValue.textContent = game.trainingData.toFixed(2);
  dataBest.textContent = game.bestStreak > 1 ? `BEST ×${game.bestStreak}` : '';
  const challengeNav = challenges.minimapNav;
  if (challengeNav) {
    if (mapRoute !== challengeNav.route || mapVersion !== router.version) {
      mapRoute = challengeNav.route;
      mapVersion = router.version;
      routeXZ(challengeNav.route, routePoints);
    }
    minimap.setNavigation(routePoints, placePins, challengeNav.target);
  } else {
    if (mapRoute !== game.route || mapVersion !== router.version) {
      mapRoute = game.route;
      mapVersion = router.version;
      routeXZ(game.route, routePoints);
      // Keep the districts this fare runs through (and its destination's) loaded: the route stops
      // jumping across them as they arrive, and none of its nodes can vanish under the navigation.
      const held = new Set<number>();
      for (const id of game.route) held.add(router.districtOf(id));
      if (game.target) held.add(router.districtOf(game.target.node));
      world.districts.pin('fare', held);
    }
    const pin = game.target ? placePins[map.meta.places.indexOf(game.target)] : null;
    minimap.setNavigation(routePoints, placePins, pin);
  }
  updateOffers();
}

const leader = (label: string, value: string, cls = '') => `<div class="ln ${cls}"><span>${label}</span><i></i><span>${value}</span></div>`;
function receiptHtml(r: RideReceipt) {
  return `<div class="hd">SeaTaxi ★ Ride ${String(r.n).padStart(3, '0')}</div><div>${r.rider} → ${r.place}</div>` +
    leader('Fare', r.fare.toFixed(2)) + leader('Tips', r.tips.toFixed(2)) + (r.deluxe ? leader('incl. 1 Deluxe', r.deluxe.toFixed(2)) : '') +
    leader('Rider paid', r.paid.toFixed(2)) + leader('SeaTaxi kept', r.kept.toFixed(2)) + leader('You', r.yours.toFixed(2), 'you') +
    `<div class="ft">${r.grade.toUpperCase()} · ${'★'.repeat(r.stars)}${'☆'.repeat(5 - r.stars)} · +${r.timeBonus}s<br>Thank you for your data</div>`;
}

/** Riders waiting: a row each (ride-length colour, portrait, who, how far, fare). */
const offersEl = document.getElementById('offers')!;
/** 'NEXT RIDER [Tab]' (or 'tap a rider' on touch) above the list while there is a choice to make. */
const offersHint = document.getElementById('offers-hint')!;
function flashRiderKey() {
  if (game.offers.length > 1) restart(offersHint.querySelector('kbd')!, 'flash');
}
let offersKey = '';
const offerDots: { x: number; z: number; color: string }[] = [];
const seenOffers = new Set<number>();
function updateOffers() {
  const key = game.offers.map((o) => o.id).join(',');
  if (key !== offersKey) {
    offersKey = key;
    offersEl.replaceChildren(...game.offers.map((o) => {
      const li = document.createElement('li');
      // Tap a rider to lead the route to them (Tab does the same, one rider at a time).
      li.addEventListener('click', () => {
        for (let n = game.offers.length; n > 0 && game.focused !== o; n--) game.cycleFocus();
        phone.classList.remove('open');
      });
      li.style.setProperty('--tier', TIER_COLORS[o.tier]);
      if (!seenOffers.has(o.id)) { seenOffers.add(o.id); li.classList.add('fresh'); }
      const face = document.createElement('canvas');
      face.width = face.height = 96;
      drawPortrait(face, o.seed, o.rider.look);
      const text = document.createElement('div');
      text.innerHTML = `<div><b>${o.name}</b> <span>${o.rider.who}</span></div><div><span></span></div>`;
      const fare = document.createElement('em');
      fare.textContent = `$${o.fare.toFixed(0)}`;
      li.append(face, text, fare);
      return li;
    }));
    offerDots.length = 0;
    for (const o of game.offers) {
      const [x, , z] = router.node(o.place.node)!;
      offerDots.push({ x, z, color: TIER_COLORS[o.tier] });
    }
    minimap.setOffers(offerDots);
  }
  offersEl.hidden = game.phase !== 'pickup' || !game.offers.length;
  offersHint.hidden = offersEl.hidden || game.offers.length < 2;
  const c = car.mesh.position;
  game.offers.forEach((o, i) => {
    const li = offersEl.children[i] as HTMLElement | undefined;
    const p = router.node(o.place.node);
    if (!li || !p) return;
    li.classList.toggle('focus', o === game.focused);
    li.querySelector('div > div:last-child > span')!.textContent = `${Math.round(Math.hypot(p[0] - c.x, p[2] - c.z) / 10) * 10} m away`;
  });
}

/** Dispatch radio: the shift's headline, then announcements every few seconds. */
const TICKER_SECONDS = 11;
/** Headsign marquee speed (CSS px per second) for announcements longer than the sign. */
const TICKER_SCROLL_SPEED = 55;
const tickerText = document.getElementById('ticker-text')!;
const tickerBox = document.getElementById('ticker')!;
const ticker = {
  timer: 0,
  queue: [] as string[],
  restart(first: string) {
    this.queue = [first];
    this.timer = 0;
  },
  next(): string {
    if (this.queue.length) return this.queue.shift()!;
    const pool = [...DISPATCH];
    if (game.phase === 'pickup' || game.phase === 'dropoff') pool.push(...game.slot.ticker, ...game.slot.ticker);
    if (unlocked(driverFile.points, 'radio')) pool.push(...PARTNER_RADIO);
    const rating = game.rating;
    if (rating && rating < RETRAIN_RATING) pool.push(`Your rating is ${rating.toFixed(2)}. Below ${RETRAIN_RATING} you will be "retrained." Retraining is a webinar.`);
    const autonomy = loadAutonomy();
    pool.push(autonomy >= 100 ? FULL_AUTONOMY_RADIO : `SeaTaxi autonomy: ${autonomy.toFixed(2)}%. Every clip you sell brings it closer to 100%. Keep up the great work.`);
    return pool[Math.floor(shiftRandom() * pool.length)];
  },
  update(dt: number) {
    this.timer -= dt;
    if (this.timer > 0) return;
    this.timer = TICKER_SECONDS;
    tickerText.textContent = this.next();
    const box = tickerText.parentElement!;
    box.classList.remove('marquee');
    restart(box);
    // Too long for the sign: scroll it through once, and hold it up long enough to read.
    const over = tickerText.scrollWidth - box.clientWidth;
    if (over > 0) {
      const seconds = over / TICKER_SCROLL_SPEED;
      box.style.setProperty('--shift', `${-over - 12}px`);
      box.style.setProperty('--dur', `${seconds.toFixed(1)}s`);
      restart(box, 'marquee');
      this.timer = Math.max(TICKER_SECONDS, seconds + 3.5);
    }
  },
};

/** 0 = day, 1 = night: lights, sky, haze, water reflections, lit windows and street lamps. */
const DAY_LIGHT = { sky: new THREE.Color('#d4e3ef'), ground: new THREE.Color('#6e6a5c'), hemi: 1.3, sun: new THREE.Color('#ffe7c4'), sunI: 2.3, horizon: HORIZON.clone() };
const NIGHT_LIGHT = { sky: new THREE.Color('#4c5a88'), ground: new THREE.Color('#22222c'), hemi: 0.6, sun: new THREE.Color('#93a6dc'), sunI: 0.55, horizon: new THREE.Color('#1d2440') };
/** Golden hour: a warm, strong, low key light; a cooler, weaker sky fill, so shadows go blue; a peach haze. */
const GOLDEN_LIGHT = { sky: new THREE.Color('#9fb1d8'), ground: new THREE.Color('#6a5850'), hemi: 1.0, sun: new THREE.Color('#ffaa5e'), sunI: 2.8, horizon: new THREE.Color('#ead0b8') };
/**
 * Overcast tints, [day, night]: a flat silver lid by day; at night the cloud deck glows with the
 * city's light (warm sodium grey), which is brighter than a clear night sky.
 */
const OVERCAST = {
  sky: [new THREE.Color('#b8c1c7'), new THREE.Color('#7a6e66')],
  ground: [new THREE.Color('#5e5d55'), new THREE.Color('#3a3530')],
  sun: [new THREE.Color('#dbe1e6'), new THREE.Color('#4a4642')],
  horizon: [new THREE.Color('#a7afb5'), new THREE.Color('#4d4642')],
};
/** Under full overcast: diffuse sky light up, direct sun mostly gone, haze closer. */
const OVERCAST_HEMI_GAIN = 0.3;
const OVERCAST_SUN_LOSS = 0.82;
/**
 * Haze. Long enough that Lake Washington's far shore (Medina ~3.5 km, Bellevue ~6.5 km) is
 * legible: the old 4.8 km far plane swallowed it. The far field adds its own slower exponential
 * haze on top of this, pinned to it at half its reach, so the horizon ring survives to 30 km.
 */
const FOG = { near: 600, far: 16000, overcastNear: 300, overcastFar: 8000, rainNear: 120, rainFar: 1800 };
let nightLevel = 0;
const tint = new THREE.Color();
const overcastTint = (pair: THREE.Color[]) => tint.lerpColors(pair[0], pair[1], nightLevel);
const light: Daylight = { night: 0, golden: 0, afterglow: 0, sun: SUN_DIR, disc: new THREE.Vector3(), shadow: 1 };
/** Clock minutes to sunset the light was last set for (NaN: a fixed-light slot). */
let litToSunset = NaN;

/**
 * `n`: 0 = day, 1 = night. `toSunset`: on a sunset shift, clock minutes until the sun sets; the sun's
 * height then sets the light (`daylight` in sky.ts) and `n` is not used.
 */
function setTimeOfDay(n: number, toSunset: number | null = null) {
  daylight(n, toSunset, light);
  litToSunset = toSunset ?? NaN;
  nightLevel = light.night;
  alignShadowAxes();
  sky.setDaylight(light);
  world.setNight(nightLevel);
  headlights.intensity = nightLevel * HEADLIGHT_INTENSITY;
  monorailTrains.setNight(nightLevel);
  ferries.setNight(nightLevel);
  traffic.setNight(nightLevel);
  applyLight();
}

/** A sunset shift's light follows its clock (a game minute a second), re-set every few game seconds. */
function followSunset() {
  const { sunset, start } = game.slot;
  if (sunset === undefined) return;
  const toSunset = sunset - start - game.elapsed;
  if (!(Math.abs(toSunset - litToSunset) < 0.1)) setTimeOfDay(nightLevel, toSunset);
}

/** Lights, haze and the shared horizon color from the time of day plus the current overcast. */
function applyLight() {
  const n = nightLevel;
  const g = light.golden;
  const o = weather.overcast;
  // What glass and water throw back of the low sun goes behind a thickening deck.
  GOLDEN.value = g * (1 - THREE.MathUtils.smoothstep(o, 0.3, 0.8));
  hemi.color.lerpColors(DAY_LIGHT.sky, GOLDEN_LIGHT.sky, g).lerp(NIGHT_LIGHT.sky, n).lerp(overcastTint(OVERCAST.sky), o);
  hemi.groundColor.lerpColors(DAY_LIGHT.ground, GOLDEN_LIGHT.ground, g).lerp(NIGHT_LIGHT.ground, n).lerp(overcastTint(OVERCAST.ground), o);
  hemi.intensity = THREE.MathUtils.lerp(THREE.MathUtils.lerp(DAY_LIGHT.hemi, GOLDEN_LIGHT.hemi, g), NIGHT_LIGHT.hemi, n) * (1 + OVERCAST_HEMI_GAIN * o);
  sun.color.lerpColors(DAY_LIGHT.sun, GOLDEN_LIGHT.sun, g).lerp(NIGHT_LIGHT.sun, n).lerp(overcastTint(OVERCAST.sun), o);
  // A set sun leaves only the sky's light until the moon takes over.
  sun.intensity = THREE.MathUtils.lerp(THREE.MathUtils.lerp(DAY_LIGHT.sunI, GOLDEN_LIGHT.sunI, g), NIGHT_LIGHT.sunI, n) * (1 - OVERCAST_SUN_LOSS * o) * (0.35 + 0.65 * light.shadow);
  // Background, fog and the water's sky reflection all share this color.
  HORIZON.lerpColors(DAY_LIGHT.horizon, GOLDEN_LIGHT.horizon, light.afterglow).lerp(NIGHT_LIGHT.horizon, n).lerp(overcastTint(OVERCAST.horizon), o);
  const fog = scene.fog as THREE.Fog;
  // THREE.Fog copies its color, so it doesn't share HORIZON: keep it in step (the distant city
  // used to fade into daytime haze on night shifts).
  fog.color.copy(HORIZON);
  // Rain adds mist: the far city goes soft first (drizzle ~4.5 km, a downpour under 2 km).
  const mist = Math.sqrt(weather.rain);
  fog.near = THREE.MathUtils.lerp(THREE.MathUtils.lerp(FOG.near, FOG.overcastNear, o), FOG.rainNear, mist);
  fog.far = THREE.MathUtils.lerp(THREE.MathUtils.lerp(FOG.far, FOG.overcastFar, o), FOG.rainFar, mist);
  // A full lid casts no hard shadows: they fade out, then the shadow pass stops rendering.
  sun.shadow.intensity = (1 - THREE.MathUtils.smoothstep(o, 0.55, 0.95)) * light.shadow;
  sun.shadow.autoUpdate = sun.shadow.intensity > 0.01 || !sun.shadow.map;
}

/** The meter rolls every frame; gains fly in from their line in the money feed, or from the receipt for fares. */
let seenRide = 0;
function updateWallet(dt: number) {
  const fromReceipt = game.rideSeq !== seenRide;
  seenRide = game.rideSeq;
  const occupied = game.phase === 'dropoff';
  wallet.update(dt, {
    active: game.phase === 'pickup' || game.phase === 'dropoff',
    timeLeft: game.timeLeft,
    earnings: game.earnings,
    kept: game.kept,
    fare: occupied ? game.meter : null,
    progress: occupied ? game.rideLeft / game.rideAllowance : 0,
  }, fromReceipt ? receiptEl : moneyFeed.latestGain);
}

/** Streak chip: the clip building now (bounty so far × the streak it would log at) and the streak. */
const stuntEl = document.getElementById('stunt')!;
const stuntLabel = document.getElementById('stunt-label')!;
const stuntValue = document.getElementById('stunt-value')!;
const stuntStreak = document.getElementById('stunt-streak')!;
const streakBar = document.querySelector<HTMLElement>('#streak-bar > i')!;
function updateStuntHud() {
  const active = stunts.active;
  const streakAlive = stunts.multiplier > 1 && stunts.streakAlive;
  stuntEl.classList.toggle('on', !!active || streakAlive);
  if (!active && !streakAlive) return;
  const label = active ? stunts.label(active.kind) : 'Streak';
  if (label !== stuntLabel.textContent) { stuntLabel.textContent = label; restart(stuntLabel); }
  stuntValue.textContent = active ? `$${(active.value * stunts.multiplier * game.bountyRate).toFixed(2)}` : '';
  stuntStreak.textContent = `×${stunts.multiplier}`;
  // The window only counts down between clips: while one is building, the bar holds full.
  const left = stunts.building ? 1 : streakAlive ? Math.max(0, 1 - stunts.sinceLast / STREAK_WINDOW) : active ? 1 : 0;
  streakBar.style.width = `${left * 100}%`;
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
  streetSub.textContent = streets.neighborhood(p.x, p.z);
  const next = shown ? streets.nextCross(p.x, p.z, heading.x, heading.z, shown) : null;
  streetNext.textContent = next ? `Next: ${next}` : '';
}

function resize() {
  const width = Math.max(1, innerWidth), height = Math.max(1, innerHeight);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(Math.min(devicePixelRatio, maxPixelRatio) * resolution.scale);
  renderer.setSize(width, height);
  post.setSize(width, height);
  applyUiScale(width, height);
}
addEventListener('resize', resize);
// Moving between displays can change density without changing CSS viewport dimensions.
let density = devicePixelRatio;

/** Dev-only free camera for captures: the game keeps simulating underneath. */
let freeCam: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
function setFreeCam(pos: [number, number, number] | null, target: [number, number, number] = [0, 0, 0]) {
  freeCam = pos ? { pos: new THREE.Vector3(...pos), target: new THREE.Vector3(...target) } : null;
}

const profiler = new Profiler(renderer);
const resolution = new AdaptiveResolution(profiler, resize);
// Telemetry: a perf sample every 10 s while the game is on screen (src/telemetry.ts).
const gl = renderer.getContext();
const rendererInfo = gl.getExtension('WEBGL_debug_renderer_info');
const gpuName = String(gl.getParameter(rendererInfo ? rendererInfo.UNMASKED_RENDERER_WEBGL : gl.RENDERER)).slice(0, 80);
setInterval(() => {
  if (!started || document.hidden) return;
  const s = profiler.stats;
  track('perf', { fps: s.fps, cpu: s.cpu, gpu: s.gpu ?? -1, calls: s.calls, scale: resolution.scale, quality: menu.settings.quality, renderer: gpuName });
}, 10_000);
/** Where the taxi is, for the dashboard's hotspot table. */
const whereTaxi = () => {
  const p = car.mesh.position;
  return { x: p.x, z: p.z, mph: car.speed * MS_TO_MPH, hood: streets.neighborhood(p.x, p.z) };
};
let last = performance.now();
let accumulator = 0;
/** The first frame has been drawn (behind the picker, which stays up until a start is picked and in). */
let started = false;
let effectTime = 0;

/**
 * The graphics presets: a render tier (pixels, passes, shadows, far detail, streaming: see RenderTier
 * in perf.ts) and a fixed resolution scale (null: the governor decides). Auto picks the tier from the
 * device, so a phone gets Phone and a desktop gets the original look; High, Balanced and Low are the
 * desktop tier at fixed scales; Phone can be picked anywhere.
 */
const PRESETS: Record<Quality, { tier: RenderTier; scale: number | null }> = {
  auto: { tier: COARSE_POINTER ? PHONE_TIER : DESKTOP_TIER, scale: null },
  high: { tier: DESKTOP_TIER, scale: 1 },
  balanced: { tier: DESKTOP_TIER, scale: 0.8 },
  low: { tier: DESKTOP_TIER, scale: 0.6 },
  phone: { tier: PHONE_TIER, scale: null },
};
let tier = DESKTOP_TIER;
/**
 * A screen narrower than a landscape one keeps its lens's width (camera.ts screenFov) and draws the
 * city smaller: the detail ranges shrink with it, so a portrait phone draws what reads at its size.
 */
let lensK = lensScale(innerWidth, innerHeight);
if (lensK < 1) world.setBudget(scaleTier(tier, lensK));
addEventListener('resize', () => {
  const k = lensScale(innerWidth, innerHeight);
  if (k === lensK) return;
  lensK = k;
  world.setBudget(scaleTier(tier, k));
});
/** Switch the render tier: the canvas size, MSAA, shadow map and box, post passes, far-field reach and tile streaming. */
function applyTier(next: RenderTier) {
  tier = next;
  maxPixelRatio = next.maxPixelRatio;
  resize();
  post.setLook(next.aoTaps, next.msaa, next.bloomRounds);
  // The shadow map is rebuilt at its new size on the next render.
  sun.shadow.map?.dispose();
  sun.shadow.map = null;
  sun.shadow.mapSize.set(next.shadowMap, next.shadowMap);
  Object.assign(sun.shadow.camera, { left: -next.shadowHalf, right: next.shadowHalf, top: next.shadowHalf, bottom: -next.shadowHalf });
  sun.shadow.camera.updateProjectionMatrix();
  shadowTexel = (2 * next.shadowHalf) / next.shadowMap;
  for (const part of car.shadowParts) part.mesh.castShadow = part.size >= next.shadowMinPart;
  world.setBudget(scaleTier(next, lensK));
  weather.setDropBudget(next === PHONE_TIER ? 0.5 : 1);
  resolution.setTuning(next.governor);
}
/** A timed run clears the buses and most of the queueing traffic; free drive gets the weekday back. */
const FREE_TRAFFIC_MIX = { sedan: 40, delivery: 10, wayfare: 6, subaru: 8, shuttle: 3, bus: 3, gig: 8 };
const CHALLENGE_TRAFFIC_MIX = { sedan: 22, delivery: 5, wayfare: 3, subaru: 4, shuttle: 0, bus: 0, gig: 4 };
const challenges = new Challenges(scene, router, map.meta.places, game, car, {
  closeMenu: () => menu.close(),
  chime: (kind) => audio.chime(kind),
  pop: (text, at, color) => juice.pop(text, at, color),
  chargeOverride: () => { override.charge = 1; },
  readyAt: (x, z) => world.readyAt(x, z),
  // A timed run routes across the whole map: on a joined map it waits for the squares' cliques too.
  holdCourse: async (nodes, points) => {
    await world.complete;
    const held = new Set<number>();
    for (const id of nodes) held.add(router.districtOf(id));
    for (const p of points) held.add(world.districts.indexAt(p.x, p.z));
    held.delete(-1);
    world.districts.pin('challenge', held);
    return world.districts.whenLoaded(held);
  },
  setTraffic: (racing) => traffic.setMix({ ...(racing ? CHALLENGE_TRAFFIC_MIX : FREE_TRAFFIC_MIX), night: nightLevel }),
});
const menu = new Menu(() => minimap.expanded || challenges.modal || photo.active || picker.open || reel.open);
menu.onPanel = (panel) => {
  if (panel === 'challenges') challenges.refreshMenu();
  if (panel === 'daily') void showDailyPanel();
  if (panel === 'career') showCareerPanel();
};
menu.onDailyPlay = () => { menu.close(); playToday(); };
const showCareerPanel = () => {
  const busy = game.phase === 'pickup' || game.phase === 'dropoff';
  menu.renderCareer(driverFile, loadAutonomy(), tierAt(driverFile.points) === CAREER_TIERS.length - 1 && !busy && !challenges.racing);
};
menu.onLivery = (id) => {
  if (!liveryUnlocked(driverFile.points, id)) return;
  driverFile = { ...driverFile, livery: id };
  saveDriverFile(driverFile);
  applyLivery();
  showCareerPanel();
};
menu.onLap = () => { menu.close(); startLap(); };
showCareerPanel();
/** The menu's daily panel: today's card, then the top 20 (or 'offline'). */
async function showDailyPanel() {
  const day = todayShift();
  const busy = game.phase === 'pickup' || game.phase === 'dropoff';
  menu.renderDaily({
    date: dateLabel(day.date), start: day.start.name, slot: dailyLabel(day), weather: day.weather.label, theme: day.theme.line,
    blocked: busy ? 'Clock out of this shift first.' : null,
  });
  menu.renderBoard({ state: 'loading' });
  try {
    const entries = await fetchBoard(day.board, 20);
    menu.renderBoard({ state: 'ready', me: loadHandle(), entries: entries.map((e) => ({ rank: e.rank, handle: e.handle, score: e.score / 100 })) });
  } catch (e) {
    menu.renderBoard({ state: 'offline', message: e instanceof BoardError ? e.message : 'Leaderboard offline.' });
  }
}
const applySettings = (s: Settings) => {
  const preset = PRESETS[s.quality];
  if (preset.tier !== tier) applyTier(preset.tier);
  resolution.setFixed(preset.scale);
  audio.setVolume(s.volume);
  challenges.setGhost(s.ghost);
};
menu.onChange = applySettings;
applySettings(menu.settings);

/** Debug fly mode (F): in development, or with ?debug in the URL. */
const FLY_ENABLED = import.meta.env.DEV || new URLSearchParams(location.search).has('debug');
const fly = FLY_ENABLED
  ? new FlyCam(camera, renderer.domElement, () => menu.open || minimap.expanded || challenges.modal || photo.active || reel.open, {
    where: (x, z, dx, dz) => {
      const street = streets.streetAt(x, z, dx, dz);
      const hood = streets.neighborhood(x, z);
      return street ? `${hood} · ${street}` : hood;
    },
    groundAt: (x, z) => Math.max(world.terrain.heightAt(x, z), WATER_LEVEL),
  })
  : null;
/** The heading along the street through node `id` closest to `yaw`: every hop touching it, either way (a one-way street's way in counts too). */
function roadHeading(id: number, yaw: number): number {
  const n = router.node(id)!;
  let heading = yaw;
  let best = -Infinity;
  for (const other of router.linked(id)) {
    const q = router.node(other)!;
    const dx = q[0] - n[0];
    const dz = q[2] - n[2];
    const along = (dx * Math.sin(yaw) + dz * Math.cos(yaw)) / (Math.hypot(dx, dz) || 1);
    if (along > best) { best = along; heading = Math.atan2(dx, dz); }
  }
  return heading;
}
if (fly) {
  // T: put the taxi on the nearest drivable street under the camera, pointed along that street
  // (whichever way is closer to where you look). The stream hold keeps it parked until that
  // street's tiles and colliders are resident.
  fly.onDrop = (x, z, yaw) => {
    const id = router.nearest(x, z);
    const n = router.node(id)!;
    placeCar(n[0], n[1], n[2], roadHeading(id, yaw));
  };
}
const lensRay = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
/** Photo mode's and the reel's lens: free distance from `from` along `dir` before a wall (the taxi itself excepted). */
const lensReach = (from: THREE.Vector3, dir: THREE.Vector3, max: number) => {
  Object.assign(lensRay.origin, from);
  Object.assign(lensRay.dir, dir);
  return physics.castRay(lensRay, max, true, undefined, SOLID_GROUPS, undefined, car.body)?.timeOfImpact ?? max;
};
const groundOrWater = (x: number, z: number) => Math.max(world.terrain.heightAt(x, z), WATER_LEVEL);
const sceneryBetween: SceneryBetween = (a, b, fn) => world.stream.scenery.forEachBetween(a, b, fn);
const hideScenery: SceneryHide = (group, x, z) => world.stream.scenery.hide(group, x, z);
/** Photo mode (P, or the pause menu): the shift holds still while the camera is yours. */
const photo = new PhotoMode({
  camera, renderer, scene, subject: car.mesh,
  groundAt: groundOrWater,
  reach: lensReach,
  between: sceneryBetween,
  hideScenery,
  getNight: () => nightLevel,
  setNight: setTimeOfDay,
  draw: (out) => post.render(scene, camera, out),
  depth: () => post.depth,
  postSize: (width, height) => {
    // post.setSize takes CSS pixels; the quarter pixel keeps its floor from landing one short.
    const ratio = renderer.getPixelRatio();
    post.setSize((width + 0.25) / ratio, (height + 0.25) / ratio);
  },
  blocked: () => !started || minimap.expanded || challenges.modal || results.open || (fly?.active ?? false),
  leaveMenu: () => { const open = menu.open; if (open) menu.close(); return open; },
  backToMenu: () => menu.toggle(),
});
document.getElementById('menu-photo')!.addEventListener('click', () => photo.enter());
const reel = new Reel({
  camera, renderer, scene, taxi: car.mesh,
  roll: (distance) => car.roll(distance),
  reach: lensReach,
  groundAt: groundOrWater,
  ready: (x, z) => world.readyAt(x, z),
  between: sceneryBetween,
  hideScenery,
  cover: (on) => { results.covered = on; },
});
results.onRecut = (title) => reel.play(tape, title);

// Water has no collider: the sensor here notices a taxi in the bay or a lake (the map build's
// water marks in each stream tile, src/waterline.ts), lets it wallow a moment with a splash, and
// tows it to the nearest street on dry ground, on the shift's damage bill.
/** Seconds the taxi wallows before the tow truck's hook. */
const DUNK_SECONDS = 1.2;
/** While it wallows: the fastest it sinks (m/s) and the share of its speed each physics step keeps. */
const DUNK_SINK = 0.6;
const DUNK_DRAG = 0.9;
/** A tow sets the taxi down on a street node on the ground (within this of the terrain, m), not on a deck over the water. */
const TOW_GROUND = 1.5;
/** Nodes this fast (m/s typical) are freeways and ramps: the truck leaves you on a street. */
const TOW_SPEED_MAX = 15;
let dunk: { water: 'bay' | 'lake'; time: number } | null = null;
/** Each physics step: is the taxi in the water now? Then splash. */
function senseWater() {
  const p = car.body.translation();
  const surface = world.terrain.waterAt(p.x, p.z);
  if (!swamped(surface, world.terrain.heightAt(p.x, p.z), p.y)) return;
  const water = surface === WATER_LEVEL ? 'bay' : 'lake';
  dunk = { water, time: 0 };
  track('tow', { ...whereTaxi(), water });
  juice.pop('SPLASH!', car.mesh.position, '#5ec8ff');
  juice.kick(0.6);
  audio.impact(0.7, 'land');
  input.rumble(0.8, 300);
}
/** While it wallows: drag, a slow sink, then the tow. */
function wallow(dt: number) {
  const d = dunk!;
  const v = car.body.linvel();
  car.body.setLinvel({ x: v.x * DUNK_DRAG, y: Math.max(v.y * DUNK_DRAG, -DUNK_SINK), z: v.z * DUNK_DRAG }, true);
  const w = car.body.angvel();
  car.body.setAngvel({ x: w.x * DUNK_DRAG, y: w.y * DUNK_DRAG, z: w.z * DUNK_DRAG }, true);
  d.time += dt;
  if (d.time < DUNK_SECONDS) return;
  dunk = null;
  const p = car.body.translation();
  const id = towNode(p.x, p.z);
  const [nx, ny, nz] = router.node(id)!;
  const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(car.mesh.quaternion);
  car.placeAt(nx, ny, nz, roadHeading(id, Math.atan2(fwd.x, fwd.z)));
  car.mesh.position.set(nx, ny + 1.2, nz);
  stunts.noteReset();
  const fee = game.tow(d.water);
  const what = d.water === 'bay' ? 'out of the bay' : 'out of the lake';
  if (fee) moneyFeed.ledger.add({ key: 'tow', amount: -fee, reason: 'Tow · water ingress', detail: `${what} · billed at shift end` });
  else moneyFeed.ledger.add({ key: 'tow', amount: 0, tone: 'note', reason: 'Tow · water ingress', detail: `${what} · off shift: no charge` });
  audio.chime('disengage');
}
/**
 * The nearest resident street node on dry ground that isn't a freeway or ramp; the nearest node of
 * any kind if none. The taxi's own district is always loaded, so the nearest such node is resident.
 */
function towNode(x: number, z: number): number {
  let best = -1, distance = Infinity;
  router.forEachResident((i, nx, ny, nz, speed) => {
    const d = (nx - x) ** 2 + (nz - z) ** 2;
    if (d >= distance || speed > TOW_SPEED_MAX) return;
    const g = world.terrain.heightAt(nx, nz);
    if (Math.abs(ny - g) > TOW_GROUND || world.terrain.waterAt(nx, nz) > g) return;
    best = i; distance = d;
  });
  return best >= 0 ? best : router.nearest(x, z);
}
if (FLY_ENABLED) {
  /** Career test hooks (?debug): move the file's contribution, and script a shift to the statement. */
  const setPoints = (points: number) => {
    saveDriverFile({ ...loadDriverFile(), points });
    driverFile = loadDriverFile();
    applyLivery();
    showCareerPanel();
  };
  Object.assign(window, {
    __career: {
      file: () => loadDriverFile(),
      setPoints,
      /** One short of the next tier: the next shift with any take-home promotes. */
      nearPromotion: () => {
        const next = CAREER_TIERS[tierAt(driverFile.points) + 1];
        if (next) setPoints(next.at - 1);
      },
      /** A free shift that ends at once with these totals, as if they had been driven: the statement. */
      scriptShift: (totals = { fares: 38, tips: 9, trainingData: 24, rides: 3, minutes: 150 }) => {
        if (game.phase !== 'pickup' && game.phase !== 'dropoff') startShift();
        game.fares += totals.fares;
        game.tips += totals.tips;
        game.trainingData += totals.trainingData;
        game.completed += totals.rides;
        game.elapsed += totals.minutes;
        game.clockOut();
      },
      lap: startLap,
    },
  });
}
// Every shader program the drive needs compiles behind the loading screen (the deferred region and
// far field through stand-ins), so no frame of the first drive stalls on a link.
await post.warm(scene, camera, world.standIns());
// The game is ready to show the first pick (or wait for one).
nextPick();
renderer.setAnimationLoop((now) => {
  profiler.beginFrame();
  const frameDt = Math.min((now - last) / 1000, STEP * MAX_STEPS_PER_FRAME);
  last = now;
  if (density !== devicePixelRatio) { density = devicePixelRatio; resize(); }
  resolution.update(frameDt);
  const paused = document.hidden || menu.open || challenges.modal || photo.active || picker.open || reel.active;
  const dt = paused ? 0 : frameDt;
  // Flying parks the taxi, stops the shift and challenge clocks and silences the car; the city
  // (traffic, people, trains, ferries) keeps moving.
  const flying = fly?.active ?? false;
  const silent = userMuted || paused || flying;
  if (audio.muted !== silent) audio.setMuted(silent);
  profiler.section('juice');
  jumpShow.update(dt, car, stunts.jumps, !paused && !flying && !freeCam && !challenges.racing);
  juice.update(dt, car.speed, car.telemetry.boosting);
  // Slow-mo slows the simulation and everything living in it (the shift clock, traffic, people);
  // the camera, HUD and sound stay on real time.
  const simDt = dt * juice.timeScale;
  profiler.section('physics');
  accumulator += simDt;
  // A teleport (challenge retry, reset, dispatch, dev move) holds the taxi until the destination
  // tiles and their colliders are resident. Priority loading starts on this call.
  const streamHold = world.streamHold(car.mesh.position.x, car.mesh.position.z);
  if (arriving && !streamHold) {
    // In: set it down again on the street that has now loaded under it, and drive.
    const { choice, at } = arriving;
    arriving = null;
    const { x, y, z, yaw } = choice.start;
    car.placeAt(x, y, z, yaw);
    picker.close();
    performance.mark('seataxi-shown');
    track('start', { start: choice.start.id, mode: choice.mode, wait: Math.round(performance.now() - at) });
    // Rides from the picker start on Saturday afternoon: daylight, like the tile that was picked.
    if (choice.mode === 'rides') startShift(null, SLOTS.find((s) => s.id === 'sat'));
    if (!farField) {
      farField = true;
      void world.loadFarField();
    }
  }
  while (accumulator >= STEP) {
    const drive = input.read();
    // The lap: the autopilot drives, whatever the controls say.
    if (lap) Object.assign(drive, lap.read(car));
    // Challenge countdown: hold the taxi at the ring. It leaves on GO, not before.
    if (challenges.hold || streamHold || flying) {
      drive.throttle = 0; drive.brake = 0; drive.steer = 0;
      drive.handbrake = true; drive.boost = false;
      car.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
      car.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    }
    // In the water the controls do nothing: the tow truck is on its way.
    if (dunk) {
      drive.throttle = 0; drive.brake = 0; drive.steer = 0;
      drive.handbrake = false; drive.boost = false; drive.reset = false;
    }
    drive.boost = override.gate(drive.boost && game.phase !== 'ended', STEP);
    if (drive.reset) {
      // Reset costs shift time and voids any shortcut under way.
      // At a standstill a reset means the taxi was stuck; at speed it's a bail-out.
      track(car.speed * MS_TO_MPH < 2 ? 'stuck' : 'reset', whereTaxi());
      const time = game.timeLeft;
      game.resetPenalty();
      const lost = time - game.timeLeft;
      if (lost > 0) moneyFeed.ledger.add({ key: 'reset', amount: -lost, unit: 's', reason: 'Reset' });
      stunts.noteReset();
    }
    car.step(STEP, drive);
    stepPhysics();
    const at = car.body.translation();
    stunts.jumps.step(STEP, car.telemetry, at.x, at.y, at.z, heading.x, heading.z);
    if (dunk) wallow(STEP);
    else if (!flying && !streamHold) senseWater();
    accumulator -= STEP;
  }
  if (lap) {
    lapTime += dt;
    if (lap.arrived && car.speed < 0.5) endLap(true);
    else if (lapTime > LAP_TIMEOUT) endLap(false);
  }
  car.sync(accumulator / STEP);
  profiler.section('game');
  const t = car.telemetry;
  tape.push(simDt, car.mesh.position, car.mesh.quaternion, t.grounded === 0);
  const jolts = car.takeJolts();
  const p = car.mesh.position;
  game.update(flying ? 0 : simDt, p.x, p.y, p.z, t);
  sound.speed = t.speed; sound.slipSpeed = t.slipSpeed; sound.torque = t.torque;
  sound.drifting = t.drifting; sound.grounded = t.grounded > 0;
  sound.rain = weather.rain; sound.wet = weather.wet;
  sound.boosting = t.boosting; sound.throttle = t.throttle;
  Object.assign(sound, { airborne: t.grounded === 0, wheelSpin: t.wheelSpin, scrape: t.scrape, airLift: jumpShow.lift, timeScale: juice.timeScale });
  boostFX.update(dt, t.boosting, t.speed);
  car.setBoost(t.boosting);
  if (t.boosting && !wasBoosting) juice.kick(0.25); // ignition shove
  wasBoosting = t.boosting;
  // Rolling backwards lights the R cue (on the touch stick and the speed readout); the Boost button fills with the meter.
  reversing = reversing ? t.forwardSpeed < REVERSE_OFF : t.forwardSpeed < REVERSE_ON;
  input.setCues({ reversing, charge: override.charge, boosting: t.boosting });
  audio.update(dt, sound);
  // Every hit carries its strength (0..1) and kind: a curb tap ≈0.1, a wall at speed 1.
  if (!paused && jolts.hit > 0.06) {
    audio.impact(jolts.hit, jolts.kind ?? 'wall');
    input.rumble(Math.min(1, jolts.hit * 1.25), 180);
    juice.kick(jolts.kind === 'land' ? Math.min(0.8, jolts.hit * 1.25) : jolts.hit);
  }
  effectTime += simDt;
  profiler.section('challenges');
  if (!photo.active && !reel.active) challenges.update(flying ? 0 : dt, camera.position, effectTime);
  profiler.section('camera');
  if (freeCam) {
    camera.position.copy(freeCam.pos);
    camera.lookAt(freeCam.target);
  } else if (fly && flying) {
    fly.update(frameDt);
  } else if (reel.active) {
    // The taxi on its tape and the reel's cameras; the city around it moves at the reel's pace.
    reel.update(frameDt);
    effectTime += reel.lifeDt;
  } else if (photo.active) {
    photo.update(frameDt);
  } else {
    chase.update(dt, car, juice.fovKick);
    juice.apply(camera); // last camera change before render
  }

  // Keep the shadow frustum centered on what the camera is looking at.
  const focus = freeCam ? freeCam.target : fly && flying ? fly.focus : photo.active ? photo.focus : car.mesh.position;
  shadowFocus.copy(focus);
  snapToTexel(LIGHT_RIGHT);
  snapToTexel(LIGHT_UP);
  sun.target.position.copy(shadowFocus);
  sun.position.copy(shadowFocus).addScaledVector(SUN_DIR, SUN_DISTANCE);
  profiler.section('world');
  // Photo mode holds the clouds and the water still too.
  const worldTime = photo.time(now / 1000);
  sky.update(camera, worldTime);
  world.water.update(worldTime, camera.position.x, camera.position.z);
  const lifeDt = reel.active ? reel.lifeDt : simDt;
  monorailTrains.update(lifeDt);
  ferries.update(lifeDt);
  world.updateProps(camera);
  world.districts.update(camera.position.x, camera.position.z);

  profiler.section('hud');
  speedEl.data = String(Math.round(car.speed * MS_TO_MPH));
  heading.set(0, 0, 1).applyQuaternion(car.mesh.quaternion).setY(0).normalize();
  updateStreetHud(frameDt);
  profiler.section('streetLife');
  if (lifeDt > 0) {
    const v = car.body.linvel();
    carVelocity.set(v.x, v.y, v.z);
    streetLife.update(lifeDt, carState, effectTime, camera);
    sitters.update(lifeDt, car.mesh.position.x, car.mesh.position.y, car.mesh.position.z, car.speed);
    profiler.section('traffic');
    traffic.update(lifeDt, carState, effectTime);
    if (traffic.takeHonks() > 0) audio.honk();
  }
  profiler.section('weather');
  weather.update(reel.active ? reel.lifeDt : dt, camera, carVelocity);
  followSunset();
  applyLight();
  profiler.section('stunts');
  // Route optimization watches the route only with a rider aboard.
  const rideRoute = game.phase === 'dropoff' ? game.route : null;
  if (rideRoute !== shortcutRoute) {
    shortcutRoute = rideRoute;
    stunts.setRoute(rideRoute && rideRoute.flatMap((id) => router.node(id) ?? []));
  }
  if (dt > 0 && !freeCam && !flying) {
    const around = surroundings.sense(car);
    // Someone sitting on the sidewalk doesn't move, so reaching them is a would-have-hit on the
    // sidewalk (allocates only on a frame with a hit).
    around.people = sitters.hits.length
      ? streetLife.encounters.concat(sitters.hits.map((h): PersonEvent => ({ ...h, event: 'hit', where: 'sidewalk' })))
      : streetLife.encounters;
    for (const m of traffic.nearMisses) around.grazes.push({ id: m.id + TRAFFIC_ID_OFFSET, label: m.label });
    stunts.update(simDt, t, jolts, around);
  }
  // People living outside: the car sees them, the training set is told not to.
  if (dt > 0 && !freeCam && !flying && car.speed > 4) {
    const camp = encampments.near(car.mesh.position.x, car.mesh.position.z);
    if (camp >= 0 && effectTime - (oodShownAt.get(camp) ?? -Infinity) > OOD_REPEAT) {
      oodShownAt.set(camp, effectTime);
      const [what, why] = CAMP_PASSED.split(' · ');
      moneyFeed.ledger.add({ key: 'camp', amount: 0, tone: 'note', reason: what, detail: why });
    }
  }
  profiler.section('hud');
  updateStuntHud();
  moneyFeed.update(dt);
  updateWallet(frameDt);
  override.updateHud();
  profiler.section('effects');
  if (dt > 0) effects.update(simDt, car.telemetry, effectTime);
  profiler.section('hud');
  updateFareHud(frameDt);
  ticker.update(frameDt);
  profiler.section('navigation');
  if (!photo.active && !reel.active) navigation.update(car.mesh.position, camera.position, game, router, effectTime, dt);
  profiler.section('render');
  profiler.gpuBegin();
  if (photo.active) photo.render();
  else post.render(scene, camera);
  // The reel composites the finished frame into its own canvas (what it shows and records).
  reel.afterRender();
  profiler.gpuEnd();
  // The maps draw into the finished frame, over the game and under the HUD.
  profiler.section('minimap');
  if (!flying && !photo.active && !reel.active) minimap.render(car.mesh.position.x, car.mesh.position.z, heading.x, heading.z, car.speed);
  profiler.endFrame();
  if (!started) {
    started = true;
    const mb = performance.getEntriesByType('resource').reduce((sum, e) => sum + ((e as PerformanceResourceTiming).transferSize || 0), 0) / 1e6;
    track('load', { ms: performance.now(), mb });
  }
});

/** Benchmarks (scripts/bench) restart the loop's clock so a drive starts from the same step phase every run. */
const restartClock = (t: number) => { last = t; accumulator = 0; effectTime = 0; };
if (import.meta.env.DEV) Object.assign(window, { __game: { car, physics, scene, camera, renderer, post, sun, game, router, minimap, audio, stunts, override, streets, surroundings, world, map, gradient, streetLife, traffic, weather, encampments, sitters, profiler, resolution, challenges, fly, photo, tape, reel, input, setFreeCam, setTimeOfDay, applyTier, restartClock, DESKTOP_TIER, PHONE_TIER } });
