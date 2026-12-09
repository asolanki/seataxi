import * as THREE from 'three';
import type { Car } from './car';
import type { FareGame } from './fares';
import type { MapPlace } from './minimap';
import type { NodePos, Place, Router } from './routing';
import { dropGhost, GhostCar, GhostRecorder, loadGhost, saveGhost, type GhostRun } from './ghost';
import { track } from './telemetry';

/**
 * Seattle challenges: five short timed runs over the city's real streets, in the same taxi.
 * Free drive only, so a shift never has to share the clock. A challenge is staged from the pause
 * menu, then started by stopping in its gold ring; gates along the route must be passed in order.
 * Medals are arcade times, personal bests live in localStorage, and the results card is written in
 * SeaTaxi's voice: dry, specific, and not remotely sorry.
 */

const STORAGE_KEY = 'seataxi.challenges';
const STORAGE_VERSION = 1;
/** The gold ring at the start: drive inside it and stop. */
const START_RADIUS = 14;
const START_SPEED = 6; // m/s
const START_DWELL = 0.35; // s under START_SPEED inside the ring before the countdown
const COUNTDOWN_SECONDS = 3;
const GO_SECONDS = 0.9;
/** The HUD refreshes its numbers at this step, not every frame. */
const HUD_STEP = 0.08;
/** The route to a staged start is recomputed this often as the taxi drives to it. */
const STAGE_NAV_STEP = 0.8;
/** Gates are road-wide: the city ones are forgiving, the freeway ones more so. */
const CITY_GATE_RADIUS = 18;
const WIDE_GATE_RADIUS = 30;
const FINISH_EXTRA_RADIUS = 6;
/** Vertical tolerance keeps an overpass gate from firing while the taxi is on the street below. */
const GATE_HEIGHT = 12;
const WRONG_WAY_SPEED = 5; // m/s
const WRONG_WAY_SECONDS = 1.3;
/** A gate split stays on the plate this long. */
const SPLIT_SECONDS = 4;

// Painted chevrons: the same moving light run as the fare route, in challenge paint.
const CHEVRON_FIRST = 6; // m ahead of the taxi's nearest point
const CHEVRON_SPACING = 4.6;
const CHEVRON_COUNT = 12;
const CHEVRON_LIFT = 0.05;
const CHEVRON_HALF = 1.6;
const CHEVRON_APEX = 1.5;
const CHEVRON_BAND = 0.7;
const MARCH_RATE = 1.6;
const MARCH_SPREAD = 8.5;

const START_GOLD = '#ffe400';
const GATE_TEAL = '#1fb5a8';
const FINISH_GOLD = '#f2b33d';
const PASSED_GREEN = '#6dff4a';
const MEDAL_COLORS: Record<Medal, string> = { gold: '#ffe400', silver: '#d7dce2', bronze: '#d08a4a' };

type Medal = 'gold' | 'silver' | 'bronze';
type Phase = 'idle' | 'staged' | 'countdown' | 'run' | 'result';
type Stop = { place: string } | { x: number; z: number };

interface ChallengeDef {
  id: string;
  name: string;
  /** Where the gold ring stands: an existing place, or a raw point snapped to the road graph. */
  start: Stop;
  startLabel: string;
  /** Real places the route is made to pass through, and the gates waiting there. */
  via: { stop: Stop; label: string }[];
  finish: Stop;
  finishLabel: string;
  /** Gates on a route with no via places, at a fraction of its length. */
  fractionGates?: { at: number; label: string }[];
  blurb: string;
  /** Any incident report voids the run (Pike Place Gauntlet). */
  clean?: boolean;
  /** Seconds after GO at which the Bainbridge boat leaves (Ferry Rush). */
  ferryAt?: number;
  /** Freeway runs get forgiving gate radii. */
  wide?: boolean;
  medals: { gold: number; silver: number; bronze: number };
  /** One dry, challenge-specific line on the results card. */
  line: (seconds: number, incidents: number) => string;
}

interface GateSpec {
  node: number;
  /** Metres along the route. */
  s: number;
  label: string;
  kind: 'start' | 'gate' | 'finish';
}

interface GateVisual {
  group: THREE.Group;
  ring: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  ringMat: THREE.MeshBasicMaterial;
  beamMat: THREE.MeshBasicMaterial;
  sign: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  signY: number;
  tint: string;
  passed: boolean;
}

interface Built {
  route: number[];
  routeS: number[];
  gates: GateSpec[];
  startNode: number;
  finishNode: number;
}

interface StoredBests {
  version: number;
  best: Record<string, number>;
}

/** What the menu panel and results card need from main without importing half the game. */
export interface ChallengeHooks {
  closeMenu: () => void;
  chime: (kind: 'tick' | 'pickup' | 'dropoff' | 'warning') => void;
  pop: (text: string, at: THREE.Vector3, color?: string) => void;
  chargeOverride: () => void;
  /** False while the destination's streamed tiles (and colliders) are still loading. */
  readyAt?: (x: number, z: number) => boolean;
  /** True for a timed run: the city sheds its buses and most of its queueing traffic. */
  setTraffic?: (racing: boolean) => void;
  /**
   * Load and keep the districts under these route nodes and points (the course and its stops), so
   * the course is planned on real streets; resolves when they are in. Empty lists release them.
   */
  holdCourse?: (nodes: readonly number[], points: readonly { x: number; z: number }[]) => Promise<void>;
}

const RAW_I90_TUNNEL: Stop = { x: 2341, z: 2531 };
/** Pike Place at Pike St: the market's street corner, not the arcade the satnav thinks is a road. */
const PIKE_PLACE_CORNER: Stop = { x: -646, z: 337 };

/**
 * The five runs. Times are the arcade ladder: gold is quick, silver is a good line, bronze is a
 * clean finish. They were set by driving each run; see the report for the laps that set them.
 */
const CHALLENGES: ChallengeDef[] = [
  {
    id: 'ferry',
    name: 'Ferry Rush',
    start: PIKE_PLACE_CORNER,
    startLabel: 'Pike Place Market',
    via: [{ stop: { place: 'Seattle Aquarium' }, label: 'Seattle Aquarium' }],
    finish: { place: 'Colman Dock' },
    finishLabel: 'Colman Dock',
    blurb: 'Pike Place to Colman Dock before the 7:05 to Bainbridge. The boat leaves on time.',
    ferryAt: 105,
    medals: { gold: 95, silver: 110, bronze: 130 },
    line: (seconds) => seconds <= 105
      ? 'You made the 7:05. The deck crew saw the whole thing and said nothing.'
      : 'The 7:05 left without you. The 7:50 is boarding, and it has already heard.',
  },
  {
    id: 'gauntlet',
    name: 'Pike Place Gauntlet',
    start: { place: 'Westlake Park' },
    startLabel: 'Westlake Park',
    via: [{ stop: PIKE_PLACE_CORNER, label: 'Pike Place Market' }],
    finish: { place: 'Seattle Aquarium' },
    finishLabel: 'Seattle Aquarium',
    blurb: 'Westlake to the waterfront through the market. One incident report and SeaTaxi keeps the footage.',
    clean: true,
    medals: { gold: 95, silver: 115, bronze: 140 },
    line: (_seconds, incidents) => incidents
      ? 'The market has filed a report. SeaTaxi has already sold the footage.'
      : "Zero incident reports. SeaTaxi's safety team has opened a file on this anomaly.",
  },
  {
    id: 'climb',
    name: 'Capitol Hill Climb',
    start: PIKE_PLACE_CORNER,
    startLabel: 'Pike Place Market',
    via: [
      // The place node is up a dead-end spur, which made the route U-turn and the chevrons point
      // backwards on the way out. Gate it on the through street beside the campus instead.
      { stop: { x: 967, z: -369 }, label: 'Seattle Central College' },
      { stop: { place: 'Cal Anderson Park' }, label: 'Cal Anderson Park' },
    ],
    finish: { place: 'Volunteer Park Water Tower' },
    finishLabel: 'Volunteer Park Water Tower',
    blurb: "The waterfront up to Volunteer Park's water tower. The hill has been notified.",
    // Driven 2:50.1 with one crash; the same line without it is ~2:30.
    medals: { gold: 150, silver: 171, bronze: 205 },
    line: () => "The water tower is closed. It has been closed since 1962. You still made good time.",
  },
  {
    id: 'floating',
    name: 'Floating Bridge Sprint',
    start: RAW_I90_TUNNEL,
    startLabel: 'Mount Baker tunnel',
    via: [],
    finish: { place: 'Mercer Island' },
    finishLabel: 'Mercer Island',
    fractionGates: [
      { at: 0.3, label: 'The floating bridge' },
      { at: 0.7, label: 'Mercer Island' },
    ],
    blurb: 'Mount Baker tunnel to Mercer Island. The lake is not a shortcut; it is a liability.',
    wide: true,
    // Clean reference run: 1:59.3, zero incidents, zero crashes, Override all the way.
    medals: { gold: 106, silver: 120, bronze: 143 },
    line: () => 'The bridge floated. The lake did not. SeaTaxi considers this a win.',
  },
  {
    id: 'shipCanal',
    name: 'Ship Canal Run',
    // The Convention Center Arch feeds the old lid link onto I-5; that motorway_link is 4.3 m of
    // retaining wall the taxi cannot fit through. Start on Olive Way beside the hall instead.
    start: { x: -3, z: -152 },
    startLabel: 'Convention Center',
    via: [],
    finish: { place: 'U District' },
    finishLabel: 'U District',
    fractionGates: [
      { at: 0.27, label: 'Eastlake' },
      { at: 0.72, label: 'Ship Canal Bridge' },
    ],
    blurb: 'Convention Center to the U District over the Ship Canal. I-5 north, no sightseeing.',
    wide: true,
    // Best completed run 5:13.8 with seven crashes; the same line stopped crashing is ~4:20.
    medals: { gold: 235, silver: 260, bronze: 310 },
    line: () => 'I-5 was moving. Nobody in this city will believe you.',
  },
];

const REVIEW_LINES: Record<Medal | 'none' | 'void', string> = {
  gold: 'SeaTaxi has reviewed your run. The autopilot would have been slower. This will not be mentioned in the earnings call.',
  silver: "SeaTaxi has reviewed your run. It was fine. SeaTaxi does not put 'fine' in the earnings call.",
  bronze: "SeaTaxi has reviewed your run. It has been filed under 'human variability' and priced accordingly.",
  none: 'SeaTaxi has reviewed your run. The autopilot would have been faster, and it would like that noted.',
  void: 'SeaTaxi has reviewed your run. The incident report was reviewed first.',
};

const clockText = (seconds: number) => {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, '0')}`;
};
const shortClock = (seconds: number) => {
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
/** A signed tenth of a second: -1.2, +0.8, 0.0 (ASCII minus: the segment font has no U+2212). */
const splitText = (delta: number) => {
  const d = Math.round(delta * 10);
  return `${d < 0 ? '-' : d > 0 ? '+' : ''}${(Math.abs(d) / 10).toFixed(1)}`;
};
/** Green ahead, red behind, plain when even to the tenth shown. */
const splitTone = (delta: number) => {
  const d = Math.round(delta * 10);
  return d < 0 ? 'good' : d > 0 ? 'bad' : '';
};

function loadBests(): Record<string, number> {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<StoredBests>;
    if (raw.version !== STORAGE_VERSION || !raw.best || typeof raw.best !== 'object') return {};
    const out: Record<string, number> = {};
    for (const [id, time] of Object.entries(raw.best)) {
      if (typeof time === 'number' && Number.isFinite(time) && time > 0) out[id] = time;
    }
    return out;
  } catch {
    return {};
  }
}

function saveBests(best: Record<string, number>) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: STORAGE_VERSION, best } satisfies StoredBests));
  } catch {
    // A private window has nowhere to put the record. The run still counted.
  }
}

function medalFor(seconds: number, def: ChallengeDef): Medal | null {
  if (seconds <= def.medals.gold) return 'gold';
  if (seconds <= def.medals.silver) return 'silver';
  if (seconds <= def.medals.bronze) return 'bronze';
  return null;
}

/** A painted chevron pointing along local +Z, same cut as the fare route's. */
function chevronGeometry(): THREE.BufferGeometry {
  const s = new THREE.Shape();
  s.moveTo(-CHEVRON_HALF, 0);
  s.lineTo(0, CHEVRON_APEX);
  s.lineTo(CHEVRON_HALF, 0);
  s.lineTo(CHEVRON_HALF, -CHEVRON_BAND);
  s.lineTo(0, CHEVRON_APEX - CHEVRON_BAND);
  s.lineTo(-CHEVRON_HALF, -CHEVRON_BAND);
  s.closePath();
  return new THREE.ExtrudeGeometry(s, { depth: 0.02, bevelEnabled: false }).rotateX(Math.PI / 2);
}

/** Arcade sign board: SeaTaxi yellow ink on a black plate, readable from the road. */
function signTexture(top: string, main: string, accent: string): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 640;
  c.height = 320;
  const g = c.getContext('2d')!;
  g.fillStyle = '#0b0b0df2';
  g.fillRect(10, 10, 620, 300);
  g.strokeStyle = accent;
  g.lineWidth = 14;
  g.strokeRect(17, 17, 606, 286);
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillStyle = '#f5f3ea';
  g.font = '800 42px Overpass, sans-serif';
  g.fillText(top, 320, 88);
  let size = 94;
  g.font = `italic 900 ${size}px Rubik, sans-serif`;
  while (g.measureText(main).width > 550 && size > 38) {
    size -= 4;
    g.font = `italic 900 ${size}px Rubik, sans-serif`;
  }
  g.fillStyle = accent;
  g.fillText(main, 320, 216);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/**
 * Owns the challenge board, the in-world start rings and gates, the painted route, the timer HUD
 * and the results card. Main only wires it: pause, minimap, input freeze and the final Enter.
 */
export class Challenges {
  phase: Phase = 'idle';
  active: ChallengeDef | null = null;
  /** Incident reports filed during the current run (the Gauntlet cares). */
  incidents = 0;
  crashes = 0;
  private readonly bests = loadBests();
  private readonly byName = new Map<string, Place>();
  /** Positions of the course's nodes, copied when it is built (its districts are held while it runs). */
  private readonly held = new Map<number, NodePos>();
  /** Bumps per stage() call, so a slow load for an abandoned pick never stages it. */
  private staging = 0;
  private route: number[] = [];
  private routeS: number[] = [];
  private gates: GateSpec[] = [];
  private nextGate = 1;
  private passedGates = 0;
  private markers: GateVisual[] = [];
  private elapsed = 0;
  private countdown = 0;
  private goLeft = 0;
  private lastCount = 0;
  private startDwell = 0;
  private stageTimer = 0;
  private hudTimer = 0;
  private shownClock = '';
  private shownGate = '';
  private shownNote = '';
  private wrongFor = 0;
  private wrong = false;
  private waitingTiles = false;
  /** The stored best run for the staged challenge, and the one being raced this attempt. */
  private ghostRun: GhostRun | null = null;
  private raced: GhostRun | null = null;
  private readonly ghost: GhostCar;
  private readonly recorder = new GhostRecorder();
  /** Elapsed seconds at each gate passed this run. */
  private splits: number[] = [];
  private splitLeft = 0;
  /** Bytes the last saved ghost takes in localStorage (0: none saved, or no room). */
  ghostBytes = 0;
  private progress = 0;
  private projSeg = 1;
  private projT = 0;
  private projOk = false;
  private projDist = Infinity;
  private stagedRoute: readonly number[] = [];
  private startPin: MapPlace = { name: '', x: 0, z: 0 };
  private finishPin: MapPlace = { name: '', x: 0, z: 0 };
  private readonly hud: HTMLElement;
  private readonly hudName: HTMLElement;
  private readonly hudGoal: HTMLElement;
  private readonly hudClock: HTMLElement;
  private readonly hudGate: HTMLElement;
  private readonly hudNote: HTMLElement;
  private readonly hudSplit: HTMLElement;
  private readonly countBox: HTMLElement;
  private readonly countText: HTMLElement;
  private readonly overlay: HTMLElement;
  private readonly card: HTMLElement;
  private readonly title: HTMLElement;
  private readonly blurb: HTMLElement;
  private readonly timeEl: HTMLElement;
  private readonly bestEl: HTMLElement;
  private readonly ladderEl: HTMLElement;
  private readonly metaEl: HTMLElement;
  private readonly medalEl: HTMLElement;
  private readonly lineEl: HTMLElement;
  private readonly reviewEl: HTMLElement;
  private readonly retryBtn: HTMLButtonElement;
  private readonly doneBtn: HTMLButtonElement;
  private readonly listEl: HTMLElement;
  private readonly panelNote: HTMLElement;
  private readonly cancelBtn: HTMLButtonElement;

  private readonly chevrons: THREE.InstancedMesh;
  private readonly chevronPaint: THREE.ShaderMaterial;
  private readonly chevronTint = new THREE.Color(START_GOLD);
  private readonly place = new THREE.Matrix4();
  private readonly startRingGeo = new THREE.TorusGeometry(12, 0.3, 8, 64);
  private readonly gateRingGeo = new THREE.TorusGeometry(8, 0.26, 8, 48);
  private readonly finishRingGeo = new THREE.TorusGeometry(10, 0.3, 8, 56);
  private readonly fillGeo = new THREE.CircleGeometry(1, 48);
  private readonly beamGeo = new THREE.CylinderGeometry(0.7, 0.7, 1, 12, 1, true);
  private readonly signGeo = new THREE.PlaneGeometry(8, 4);
  private readonly up = new THREE.Vector3(0, 1, 0);

  constructor(
    private readonly scene: THREE.Scene,
    private readonly router: Router,
    places: Place[],
    private readonly game: FareGame,
    private readonly car: Car,
    private readonly hooks: ChallengeHooks,
  ) {
    for (const p of places) this.byName.set(p.name, p);

    this.hud = document.getElementById('challenge-hud')!;
    this.hudName = document.getElementById('challenge-name')!;
    this.hudGoal = document.getElementById('challenge-goal')!;
    this.hudClock = document.getElementById('challenge-clock')!;
    this.hudGate = document.getElementById('challenge-gate')!;
    this.hudNote = document.getElementById('challenge-note')!;
    this.hudSplit = document.getElementById('challenge-split')!;
    this.countBox = document.getElementById('challenge-count')!;
    this.countText = document.getElementById('challenge-count-text')!;
    this.overlay = document.getElementById('challenge-overlay')!;
    this.card = document.getElementById('challenge-card')!;
    this.title = document.getElementById('ch-title')!;
    this.blurb = document.getElementById('ch-blurb')!;
    this.timeEl = document.getElementById('ch-time')!;
    this.bestEl = document.getElementById('ch-best')!;
    this.ladderEl = document.getElementById('ch-ladder')!;
    this.metaEl = document.getElementById('ch-meta')!;
    this.medalEl = document.getElementById('ch-medal')!;
    this.lineEl = document.getElementById('ch-line')!;
    this.reviewEl = document.getElementById('ch-review')!;
    this.retryBtn = document.getElementById('ch-retry') as HTMLButtonElement;
    this.doneBtn = document.getElementById('ch-done') as HTMLButtonElement;
    this.listEl = document.getElementById('challenge-list')!;
    this.panelNote = document.getElementById('challenge-panel-note')!;
    this.cancelBtn = document.getElementById('challenge-cancel') as HTMLButtonElement;
    this.ghost = new GhostCar(scene, car.mesh);

    this.retryBtn.addEventListener('click', () => this.retry());
    this.doneBtn.addEventListener('click', () => this.done());
    this.cancelBtn.addEventListener('click', () => {
      this.cancel();
      this.hooks.closeMenu();
    });
    addEventListener('keydown', (e) => {
      if (this.phase !== 'result' || e.code !== 'Escape' || e.repeat) return;
      e.preventDefault();
      e.stopPropagation();
      this.done();
    });

    // The chevron run: one draw call, a crest of light moving along the painted route.
    this.chevronPaint = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uColor: { value: this.chevronTint } },
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
      side: THREE.DoubleSide,
      vertexShader: /* glsl */ `
        attribute float aFade;
        uniform float uTime;
        varying float vGlow;
        varying float vAlpha;
        void main() {
          gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
          float wave = 0.5 + 0.5 * sin(uTime * ${MARCH_RATE.toFixed(2)} - aFade * ${MARCH_SPREAD.toFixed(2)});
          vGlow = 0.55 + 0.85 * wave * wave;
          vAlpha = 1.0 - smoothstep(0.55, 1.0, aFade);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        varying float vGlow;
        varying float vAlpha;
        void main() {
          gl_FragColor = vec4(uColor * vGlow, vAlpha * 0.95);
          #include <colorspace_fragment>
        }`,
    });
    const fade = new Float32Array(CHEVRON_COUNT);
    for (let i = 0; i < CHEVRON_COUNT; i++) fade[i] = i / (CHEVRON_COUNT - 1);
    const geo = chevronGeometry();
    geo.setAttribute('aFade', new THREE.InstancedBufferAttribute(fade, 1));
    this.chevrons = new THREE.InstancedMesh(geo, this.chevronPaint, CHEVRON_COUNT);
    this.chevrons.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.chevrons.frustumCulled = false;
    this.chevrons.count = 0;
    this.chevrons.visible = false;
    this.chevrons.userData.guide = true;
    scene.add(this.chevrons);

    this.renderMenu();
  }

  get modal() { return this.phase === 'result'; }
  get racing() { return this.phase === 'countdown' || this.phase === 'run' || this.phase === 'result'; }
  /** Main freezes the taxi for the countdown: a launch, not a rolling start. */
  get hold() { return this.phase === 'countdown'; }

  /** Route and pin for the minimap. Staged runs lead to the ring; live runs lead to the finish. */
  get minimapNav(): { route: readonly number[]; target: MapPlace } | null {
    if (!this.active) return null;
    if (this.phase === 'staged') {
      return this.stagedRoute.length ? { route: this.stagedRoute, target: this.startPin } : null;
    }
    if (this.phase === 'countdown' || this.phase === 'run') {
      return this.route.length ? { route: this.route, target: this.finishPin } : null;
    }
    return null;
  }

  /** Challenges are an off-the-clock activity: free drive after a shift or before one. */
  private canRace() {
    return this.game.phase === 'idle' || this.game.phase === 'ended';
  }

  /**
   * Stage a run: load the districts under its stops and along its route (a route across an
   * unloaded district jumps it; once that district is in, the route is planned again on its
   * streets), then build the course. False if the run cannot be built here.
   */
  async stage(id: string): Promise<boolean> {
    const def = CHALLENGES.find((c) => c.id === id);
    if (!def || !this.canRace() || this.racing) return false;
    const ticket = ++this.staging;
    const stops = [def.start, ...def.via.map((v) => v.stop), def.finish];
    const points = stops.flatMap((s) => ('place' in s ? [] : [s]));
    let built: Built | null = null;
    if (this.hooks.holdCourse) {
      const places = stops.flatMap((s) => ('place' in s && this.byName.has(s.place) ? [this.byName.get(s.place)!.node] : []));
      await this.hooks.holdCourse(places, points);
      for (let pass = 0; pass < 3; pass++) {
        built = this.build(def);
        if (!built) break;
        const before = this.router.version;
        await this.hooks.holdCourse(built.route, points);
        if (this.router.version === before) break;
      }
    } else {
      built = this.build(def);
    }
    if (ticket !== this.staging || !this.canRace() || this.racing) return false;
    if (!built) return false;
    this.cancel();
    void this.hooks.holdCourse?.(built.route, points);
    this.active = def;
    this.route = built.route;
    this.routeS = built.routeS;
    this.gates = built.gates;
    this.ghostRun = loadGhost(def.id, this.gatePositions());
    this.ghost.load(this.ghostRun);
    this.stagedRoute = [];
    this.nextGate = 1;
    this.passedGates = 0;
    this.elapsed = 0;
    this.incidents = 0;
    this.crashes = 0;
    this.progress = 0;
    this.wrong = false;
    this.wrongFor = 0;
    this.held.clear();
    for (const node of built.route) this.held.set(node, this.router.node(node)!);
    const start = this.at(built.startNode);
    const finish = this.at(built.finishNode);
    this.startPin = { name: def.startLabel, x: start[0], z: start[2] };
    this.finishPin = { name: def.finishLabel, x: finish[0], z: finish[2] };
    this.buildMarkers(def, built);
    this.phase = 'staged';
    this.hud.hidden = false;
    this.hud.classList.add('to-start');
    this.hudName.textContent = def.name;
    this.hudGoal.textContent = `GOLD ${clockText(def.medals.gold)}`;
    this.stageTimer = 0;
    this.refreshStageRoute();
    this.renderMenu();
    this.hooks.closeMenu();
    return true;
  }

  /** Leave a staged or running challenge. A run in progress is not recorded. */
  cancel() {
    this.hooks.setTraffic?.(false);
    this.staging++;
    void this.hooks.holdCourse?.([], []);
    this.overlay.hidden = true;
    this.card.classList.remove('fresh');
    this.clearMarkers();
    this.chevrons.visible = false;
    this.chevrons.count = 0;
    this.countBox.hidden = true;
    this.hud.hidden = true;
    this.hud.classList.remove('to-start', 'wrong');
    this.phase = 'idle';
    this.active = null;
    this.route = [];
    this.routeS = [];
    this.gates = [];
    this.ghostRun = null;
    this.raced = null;
    this.ghost.load(null);
    this.hudSplit.hidden = true;
    this.stagedRoute = [];
    this.nextGate = 1;
    this.passedGates = 0;
    this.elapsed = 0;
    this.wrong = false;
    this.wrongFor = 0;
    this.renderMenu();
  }

  noteIncident() {
    if (this.phase === 'run') this.incidents++;
  }

  noteCrash() {
    if (this.phase === 'run') this.crashes++;
  }

  /** The menu's ghost setting. */
  setGhost(on: boolean) {
    this.ghost.setEnabled(on);
  }

  /** Gate positions (x, z pairs, start first): a stored ghost is only raced on the route it was driven. */
  private gatePositions(): number[] {
    return this.gates.flatMap((g) => { const p = this.at(g.node); return [p[0], p[2]]; });
  }

  /** Rebuild the menu rows and note. Called when the pause menu's challenge panel opens. */
  refreshMenu() {
    this.renderMenu();
  }

  update(dt: number, camera: THREE.Vector3, time: number) {
    if (!this.active) return;
    if (this.game.phase !== 'idle' && this.game.phase !== 'ended') {
      // A shift started elsewhere (the phone, a restart): the city wins, quietly.
      this.cancel();
      return;
    }
    this.animateMarkers(camera, time);
    if (this.phase === 'staged') {
      this.updateStaged(dt);
      this.updateHud(dt);
      return;
    }
    if (this.phase === 'countdown') {
      // A retry teleports to the start; the grid streams the destination under it. Do not burn
      // the countdown on a car that is still being held over unloaded ground.
      const pending = this.car.mesh.position;
      this.ghost.update(0, pending, camera);
      this.waitingTiles = !!this.hooks.readyAt && !this.hooks.readyAt(pending.x, pending.z);
      if (this.waitingTiles) { this.updateHud(dt); return; }
      this.countdown -= dt;
      const n = Math.ceil(this.countdown);
      if (n > 0 && n !== this.lastCount) {
        this.lastCount = n;
        this.showCount(String(n));
        this.hooks.chime('tick');
      }
      if (this.countdown <= 0) this.beginRun();
      this.updateHud(dt);
      return;
    }
    if (this.phase === 'run') {
      this.elapsed += dt;
      this.recorder.push(this.elapsed, this.car.mesh.position, this.car.mesh.quaternion);
      this.project();
      this.checkGates();
      if (this.phase === 'run') {
        this.trackWrongWay(dt);
        this.ghost.update(this.elapsed, this.car.mesh.position, camera);
      }
      if (this.splitLeft > 0 && (this.splitLeft -= dt) <= 0) this.hudSplit.hidden = true;
      if (this.goLeft > 0 && (this.goLeft -= dt) <= 0) this.countBox.hidden = true;
      this.updateChevrons(time);
      this.updateHud(dt);
    }
  }

  private build(def: ChallengeDef): Built | null {
    const startNode = this.nodeOf(def.start);
    const finishNode = this.nodeOf(def.finish);
    if (startNode < 0 || finishNode < 0) return null;
    const route: number[] = [];
    const vias: { node: number; label: string }[] = [];
    let from = startNode;
    for (const via of def.via) {
      const node = this.nodeOf(via.stop);
      if (node < 0) return null;
      const leg = this.router.route(from, node);
      if (!leg.length) return null;
      route.push(...(route.length ? leg.slice(1) : leg));
      vias.push({ node, label: via.label });
      from = node;
    }
    const last = this.router.route(from, finishNode);
    if (!last.length) return null;
    route.push(...(route.length ? last.slice(1) : last));
    if (route.length < 2) return null;

    const routeS: number[] = [0];
    for (let i = 1; i < route.length; i++) {
      const a = this.router.node(route[i - 1])!;
      const b = this.router.node(route[i])!;
      routeS.push(routeS[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]));
    }
    const total = routeS[routeS.length - 1];
    const gates: GateSpec[] = [{ node: startNode, s: 0, label: def.startLabel, kind: 'start' }];
    let cursor = 0;
    for (const via of vias) {
      let at = -1;
      for (let i = cursor; i < route.length; i++) {
        if (route[i] === via.node) { at = i; break; }
      }
      if (at < 0) continue;
      cursor = at + 1;
      gates.push({ node: via.node, s: routeS[at], label: via.label, kind: 'gate' });
    }
    for (const fg of def.fractionGates ?? []) {
      const want = total * fg.at;
      let at = 1;
      while (at < route.length - 1 && routeS[at] < want) at++;
      gates.push({ node: route[at], s: routeS[at], label: fg.label, kind: 'gate' });
    }
    gates.push({ node: finishNode, s: total, label: def.finishLabel, kind: 'finish' });
    gates.sort((a, b) => a.s - b.s);
    return { route, routeS, gates, startNode, finishNode };
  }

  /** A course node's position (held since the course was built, so a district leaving cannot lose it). */
  private at(node: number): NodePos {
    return this.held.get(node) ?? this.router.node(node)!;
  }

  private nodeOf(stop: Stop) {
    if ('place' in stop) {
      const place = this.byName.get(stop.place);
      return place ? place.node : -1;
    }
    return this.router.nearest(stop.x, stop.z);
  }

  private refreshStageRoute() {
    if (!this.active || !this.route.length) return;
    const start = this.route[0];
    const p = this.car.mesh.position;
    const from = this.router.nearest(p.x, p.z);
    const leg = this.router.route(from, start);
    this.stagedRoute = leg.length ? leg : [start];
  }

  private updateStaged(dt: number) {
    this.stageTimer -= dt;
    if (this.stageTimer <= 0) {
      this.stageTimer = STAGE_NAV_STEP;
      this.refreshStageRoute();
    }
    const p = this.at(this.route[0]);
    const car = this.car.mesh.position;
    const d = Math.hypot(car.x - p[0], car.z - p[2]);
    const speed = this.car.speed;
    const inside = d <= START_RADIUS && Math.abs(car.y - p[1]) < GATE_HEIGHT;
    this.startDwell = inside && speed < START_SPEED ? this.startDwell + dt : 0;
    if (this.startDwell >= START_DWELL) this.beginCountdown();
  }

  private beginCountdown() {
    if (!this.active) return;
    this.phase = 'countdown';
    this.countdown = COUNTDOWN_SECONDS;
    this.lastCount = COUNTDOWN_SECONDS;
    this.elapsed = 0;
    this.goLeft = 0;
    this.nextGate = 1;
    this.passedGates = 0;
    this.progress = 0;
    this.wrongFor = 0;
    this.wrong = false;
    this.startDwell = 0;
    this.splits = [];
    this.splitLeft = 0;
    this.hudSplit.hidden = true;
    // A retry races the best run from the top, including one set on the attempt just finished.
    this.raced = this.ghostRun;
    this.ghost.load(this.raced);
    this.ghost.begin();
    for (const m of this.markers) this.resetMarker(m);
    // The board above the ring is for finding it, not for covering the launch view.
    const start = this.markers[0];
    if (start) start.passed = true;
    this.hud.classList.remove('to-start');
    this.showCount(String(COUNTDOWN_SECONDS));
    this.hooks.chargeOverride();
    this.hooks.setTraffic?.(true);
    this.hooks.chime('tick');
    this.updateHud(0);
  }

  private beginRun() {
    this.phase = 'run';
    this.elapsed = 0;
    this.goLeft = GO_SECONDS;
    this.recorder.start(this.car.mesh.position, this.car.mesh.quaternion);
    this.showCount('GO!', true);
    this.hooks.chime('pickup');
    const start = this.markers[0];
    if (start) {
      start.passed = true;
      start.sign.visible = false;
    }
    this.updateHud(0);
  }

  private trackWrongWay(dt: number) {
    if (!this.projOk || this.projSeg < 1) { this.wrongFor = 0; return; }
    const a = this.at(this.route[this.projSeg - 1]);
    const b = this.at(this.route[this.projSeg]);
    const v = this.car.body.linvel();
    const dot = v.x * (b[0] - a[0]) + v.z * (b[2] - a[2]);
    const speed = Math.hypot(v.x, v.z);
    this.wrongFor = speed > WRONG_WAY_SPEED && dot < 0 ? this.wrongFor + dt : 0;
    this.wrong = this.wrongFor > WRONG_WAY_SECONDS;
  }

  private project() {
    const p = this.car.mesh.position;
    let best = Infinity;
    let seg = 1;
    let t = 0;
    for (let i = 1; i < this.route.length; i++) {
      const a = this.at(this.route[i - 1]);
      const b = this.at(this.route[i]);
      const ex = b[0] - a[0], ez = b[2] - a[2];
      const len2 = ex * ex + ez * ez || 1;
      const k = THREE.MathUtils.clamp(((p.x - a[0]) * ex + (p.z - a[2]) * ez) / len2, 0, 1);
      const dx = a[0] + ex * k - p.x, dz = a[2] + ez * k - p.z;
      const d = dx * dx + dz * dz;
      if (d >= best) continue;
      best = d;
      seg = i;
      t = k;
    }
    this.projSeg = seg;
    this.projT = t;
    this.projOk = Number.isFinite(best);
    this.projDist = Math.sqrt(best);
    const a = this.at(this.route[seg - 1]);
    const b = this.at(this.route[seg]);
    this.progress = this.routeS[seg - 1] + Math.hypot(b[0] - a[0], b[2] - a[2]) * t;
  }

  private checkGates() {
    const def = this.active;
    if (!def) return;
    const gate = this.gates[this.nextGate];
    if (!gate) return;
    const p = this.at(gate.node);
    const car = this.car.mesh.position;
    const radius = (def.wide ? WIDE_GATE_RADIUS : CITY_GATE_RADIUS) +
      (gate.kind === 'finish' ? FINISH_EXTRA_RADIUS : 0);
    if (Math.abs(car.y - p[1]) > GATE_HEIGHT) return;
    if (Math.hypot(car.x - p[0], car.z - p[2]) > radius) return;
    if (this.progress < gate.s - 35) return;
    const visual = this.markers[this.nextGate];
    if (visual) visual.passed = true;
    this.passedGates++;
    this.splits.push(this.elapsed);
    this.hooks.chime('tick');
    if (gate.kind === 'finish') {
      this.finishRun();
      return;
    }
    this.hooks.pop(`GATE ${this.nextGate}`, new THREE.Vector3(p[0], p[1] + 4, p[2]), GATE_TEAL);
    const ref = this.raced?.splits[this.splits.length - 1];
    if (ref !== undefined) this.showSplit(this.elapsed - ref);
    this.nextGate++;
  }

  private finishRun() {
    const def = this.active;
    if (!def) return;
    this.hooks.setTraffic?.(false);
    this.ghost.stop();
    this.hudSplit.hidden = true;
    this.phase = 'result';
    this.chevrons.visible = false;
    this.chevrons.count = 0;
    this.countBox.hidden = true;
    this.hud.hidden = true;
    const seconds = Math.round(this.elapsed * 10) / 10;
    const valid = !(def.clean && this.incidents > 0);
    const medal = valid ? medalFor(seconds, def) : null;
    track('challenge', { id: def.id, seconds, medal: valid ? medal ?? 'none' : 'void' });
    const old = this.bests[def.id];
    const pb = valid && (old === undefined || seconds < old - 0.05);
    if (pb) {
      this.bests[def.id] = seconds;
      saveBests(this.bests);
      const rec = this.recorder.finish(this.elapsed, this.splits, this.gatePositions(), this.car.mesh.position, this.car.mesh.quaternion);
      // Out of room, the ghost is not kept on the device; this session still races it. A best
      // too long to record leaves no ghost rather than the slower one it replaced.
      if (!rec) dropGhost(def.id);
      this.ghostBytes = rec ? saveGhost(def.id, rec.run, rec.quantized) : 0;
      this.ghostRun = rec?.run ?? null;
    }
    this.title.textContent = def.name;
    this.blurb.textContent = def.blurb;
    this.timeEl.textContent = clockText(seconds);
    this.medalEl.textContent = valid ? (medal ? medal.toUpperCase() : 'NO MEDAL') : 'DISQUALIFIED';
    this.card.dataset.medal = valid ? medal ?? 'none' : 'void';
    this.bestEl.classList.toggle('behind', valid && !pb && old !== undefined);
    if (!valid) this.bestEl.textContent = 'NO RECORD · INCIDENT REPORT';
    else if (pb) this.bestEl.textContent = old !== undefined ? `PERSONAL BEST · -${(old - seconds).toFixed(1)}s` : 'PERSONAL BEST';
    else if (old !== undefined) this.bestEl.textContent = `BEST ${clockText(old)} · +${(seconds - old).toFixed(1)}s`;
    else this.bestEl.textContent = 'FIRST RUN';
    this.ladderEl.replaceChildren(...(['gold', 'silver', 'bronze'] as Medal[]).map((name) => {
      const row = document.createElement('div');
      row.className = `ch-ladder-row${medal === name ? ' won' : ''}`;
      row.style.setProperty('--medal', MEDAL_COLORS[name]);
      row.innerHTML = `<b>${name}</b><span>${clockText(def.medals[name])}</span>`;
      return row;
    }));
    const meta: [string, string, string][] = [
      ['GATES', `${this.passedGates}/${this.gates.length - 1}`, ''],
      ['INCIDENT REPORTS', String(this.incidents), this.incidents ? 'bad' : 'good'],
      ['CRASHES', String(this.crashes), this.crashes ? 'bad' : ''],
    ];
    if (def.ferryAt !== undefined) {
      meta.push(['THE 7:05', seconds <= def.ferryAt ? 'MADE IT' : 'MISSED', seconds <= def.ferryAt ? 'good' : 'bad']);
    }
    // The finish delta is on the time line above; these are the gates on the way.
    const raced = this.raced;
    const gateSplits = raced ? this.splits.slice(0, -1).map((t, i) => t - raced.splits[i]) : [];
    if (gateSplits.length) {
      meta.push(['GATE SPLITS VS BEST', gateSplits.map(splitText).join('  '), splitTone(gateSplits[gateSplits.length - 1])]);
    }
    this.metaEl.replaceChildren(...meta.map(([name, value, tone]) => {
      const row = document.createElement('div');
      row.className = 'ch-meta-row';
      row.innerHTML = `<span>${name}</span><b class="${tone}">${value}</b>`;
      return row;
    }));
    this.lineEl.textContent = def.line(seconds, this.incidents);
    this.reviewEl.textContent = REVIEW_LINES[valid ? medal ?? 'none' : 'void'];
    this.overlay.hidden = false;
    this.card.classList.remove('fresh');
    void this.card.offsetWidth;
    this.card.classList.add('fresh');
    this.retryBtn.focus();
    this.hooks.chime('dropoff');
    const tint = medal ? MEDAL_COLORS[medal] : '#ff5a4a';
    this.hooks.pop(medal ? medal.toUpperCase() : valid ? 'NO MEDAL' : 'DISQUALIFIED', this.car.mesh.position, tint);
    this.renderMenu();
  }

  private retry() {
    if (!this.active || !this.route.length) return;
    this.overlay.hidden = true;
    this.card.classList.remove('fresh');
    const p = this.at(this.route[0]);
    let q = this.route.length > 1 ? this.at(this.route[1]) : p;
    // A route that begins with a duplicate node still has to point somewhere; find the first leg.
    for (let i = 2; i < this.route.length && q[0] === p[0] && q[2] === p[2]; i++) q = this.at(this.route[i]);
    const yaw = Math.atan2(q[0] - p[0], q[2] - p[2]);
    const quat = new THREE.Quaternion().setFromAxisAngle(this.up, yaw);
    this.car.body.setTranslation({ x: p[0], y: p[1] + 1.2, z: p[2] }, true);
    this.car.body.setRotation(quat, true);
    this.car.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.car.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.beginCountdown();
  }

  private done() {
    this.overlay.hidden = true;
    this.card.classList.remove('fresh');
    this.cancel();
  }

  private buildMarkers(def: ChallengeDef, built: Built) {
    this.clearMarkers();
    built.gates.forEach((gate, i) => {
      const name = gate.kind === 'start' ? def.name : gate.kind === 'finish' ? def.finishLabel : gate.label;
      const top = gate.kind === 'start' ? 'SEATAXI CHALLENGE' : gate.kind === 'finish' ? 'FINISH' : `GATE ${i}`;
      const tint = gate.kind === 'start' ? START_GOLD : gate.kind === 'finish' ? FINISH_GOLD : GATE_TEAL;
      this.markers.push(this.createMarker(gate, top, name, tint));
    });
  }

  private createMarker(gate: GateSpec, top: string, main: string, tint: string): GateVisual {
    const p = this.at(gate.node);
    const group = new THREE.Group();
    group.position.set(p[0], p[1], p[2]);
    const start = gate.kind === 'start';
    const finish = gate.kind === 'finish';
    const radius = start ? 12 : finish ? 10 : 8;
    const ringMat = new THREE.MeshBasicMaterial({ color: tint, transparent: true, opacity: 0.8, depthWrite: false });
    const ring = new THREE.Mesh(start ? this.startRingGeo : finish ? this.finishRingGeo : this.gateRingGeo, ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.15;
    group.add(ring);
    if (start || finish) {
      const fill = new THREE.Mesh(this.fillGeo, new THREE.MeshBasicMaterial({
        color: tint, transparent: true, opacity: 0.16, depthWrite: false, side: THREE.DoubleSide,
      }));
      fill.rotation.x = -Math.PI / 2;
      fill.position.y = 0.12;
      fill.scale.setScalar(radius);
      group.add(fill);
    }
    const height = start ? 220 : finish ? 150 : 70;
    const beamMat = new THREE.MeshBasicMaterial({
      color: tint, transparent: true, opacity: start ? 0.12 : 0.17, depthWrite: false,
      blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    });
    const beam = new THREE.Mesh(this.beamGeo, beamMat);
    beam.position.y = height / 2;
    beam.scale.set(start ? 1.3 : 1, height, start ? 1.3 : 1);
    group.add(beam);
    const signMat = new THREE.MeshBasicMaterial({
      map: signTexture(top, main.toUpperCase(), tint), transparent: true, depthWrite: false,
      side: THREE.DoubleSide, fog: false,
    });
    const sign = new THREE.Mesh(this.signGeo, signMat);
    const signY = start ? 8 : finish ? 7.5 : 6;
    sign.position.y = signY;
    sign.scale.setScalar(gate.kind === 'gate' ? 0.72 : 1);
    group.add(sign);
    group.userData.guide = true;
    this.scene.add(group);
    return { group, ring, ringMat, beamMat, sign, signY, tint, passed: false };
  }

  private resetMarker(m: GateVisual) {
    m.passed = false;
    m.ringMat.color.set(m.tint);
    m.ringMat.opacity = 0.8;
    m.ring.scale.setScalar(1);
    m.beamMat.opacity = m.tint === START_GOLD ? 0.12 : 0.17;
    m.sign.visible = true;
  }

  private clearMarkers() {
    for (const m of this.markers) {
      this.scene.remove(m.group);
      m.group.traverse((o) => {
        if (!(o instanceof THREE.Mesh)) return;
        const material = o.material as THREE.MeshBasicMaterial;
        material.map?.dispose();
        material.dispose();
      });
    }
    this.markers = [];
  }

  private animateMarkers(camera: THREE.Vector3, time: number) {
    const current = this.phase === 'staged' ? 0 : this.nextGate;
    this.markers.forEach((m, i) => {
      if (m.passed) {
        m.ringMat.color.set(PASSED_GREEN);
        m.ringMat.opacity = 0.2;
        m.ring.scale.setScalar(1);
        m.beamMat.opacity = 0.02;
        m.sign.visible = false;
        return;
      }
      const here = i === current;
      m.ringMat.opacity = here ? 0.62 + Math.sin(time * 3) * 0.2 : 0.33;
      m.ring.scale.setScalar(here ? 1 + Math.sin(time * 3) * 0.025 : 1);
      m.sign.visible = true;
      m.sign.rotation.y = Math.atan2(camera.x - m.group.position.x, camera.z - m.group.position.z);
      m.sign.position.y = m.signY + Math.sin(time * 1.7 + i) * 0.12;
    });
  }

  private updateChevrons(time: number) {
    if (this.phase !== 'run' || !this.projOk || this.projDist > 70 || this.route.length < 2) {
      this.chevrons.visible = false;
      this.chevrons.count = 0;
      return;
    }
    this.chevronPaint.uniforms.uTime.value = time;
    const a = this.at(this.route[this.projSeg - 1]);
    const b = this.at(this.route[this.projSeg]);
    let cx = a[0] + (b[0] - a[0]) * this.projT;
    let cy = a[1] + (b[1] - a[1]) * this.projT;
    let cz = a[2] + (b[2] - a[2]) * this.projT;
    let seg = this.projSeg;
    let travelled = 0;
    let count = 0;
    const m = this.place;
    for (let k = 0; k < CHEVRON_COUNT; k++) {
      const want = CHEVRON_FIRST + k * CHEVRON_SPACING;
      let placed = false;
      while (seg < this.route.length) {
        const q = this.at(this.route[seg]);
        const ex = q[0] - cx, ey = q[1] - cy, ez = q[2] - cz;
        const len = Math.hypot(ex, ez);
        if (len < 1e-3) { seg++; continue; }
        const need = want - travelled;
        if (need <= len) {
          const f = need / len;
          m.makeRotationY(Math.atan2(ex, ez));
          m.setPosition(cx + ex * f, cy + ey * f + CHEVRON_LIFT, cz + ez * f);
          this.chevrons.setMatrixAt(count++, m);
          placed = true;
          break;
        }
        travelled += len;
        cx = q[0]; cy = q[1]; cz = q[2];
        seg++;
      }
      if (!placed) break;
    }
    this.chevrons.count = count;
    this.chevrons.visible = count > 0;
    if (count > 0) this.chevrons.instanceMatrix.needsUpdate = true;
  }

  private updateHud(dt: number) {
    const def = this.active;
    if (!def || this.phase === 'idle' || this.phase === 'result') return;
    this.hudTimer -= dt;
    if (this.hudTimer > 0) return;
    this.hudTimer = HUD_STEP;
    this.hud.hidden = false;
    let clock = '';
    let gate = '';
    let note = '';
    if (this.phase === 'staged') {
      const p = this.at(this.route[0]);
      const car = this.car.mesh.position;
      const d = Math.hypot(car.x - p[0], car.z - p[2]);
      clock = d >= 1000 ? `${(d / 1000).toFixed(1)} km` : `${Math.round(d)} m`;
      gate = d < START_RADIUS + 3 ? (this.car.speed < START_SPEED ? 'STOP IN THE RING' : 'SLOW DOWN TO START') : 'TO THE START';
      note = def.startLabel;
      this.hud.classList.add('to-start');
    } else {
      clock = clockText(this.phase === 'run' ? this.elapsed : 0);
      const next = this.gates[this.nextGate];
      gate = next
        ? next.kind === 'finish'
          ? `FINISH · ${next.label}`
          : `GATE ${this.nextGate}/${this.gates.length - 1} · ${next.label}`
        : 'FINISH';
      this.hud.classList.remove('to-start');
      if (def.ferryAt !== undefined && this.phase === 'run') {
        const left = def.ferryAt - this.elapsed;
        note = left > 0 ? `7:05 BAINBRIDGE · ${shortClock(left)}` : 'THE 7:05 HAS LEFT';
      }
    }
    if (this.waitingTiles && this.phase === 'countdown') note = 'WAITING FOR TILES';
    if (this.wrong && this.phase === 'run') note = 'WRONG WAY';
    this.hud.classList.toggle('wrong', this.wrong && this.phase === 'run');
    if (clock !== this.shownClock) { this.shownClock = clock; this.hudClock.textContent = clock; }
    if (gate !== this.shownGate) { this.shownGate = gate; this.hudGate.textContent = gate; }
    if (note !== this.shownNote) { this.shownNote = note; this.hudNote.textContent = note; }
  }

  private showCount(text: string, go = false) {
    this.countBox.hidden = false;
    this.countBox.classList.toggle('go', go);
    this.countText.textContent = text;
    this.countBox.classList.remove('fresh');
    void this.countBox.offsetWidth;
    this.countBox.classList.add('fresh');
  }

  /** Your time at a gate against the best run's: green ahead, red behind. */
  private showSplit(delta: number) {
    this.hudSplit.textContent = splitText(delta);
    this.hudSplit.dataset.tone = splitTone(delta);
    this.hudSplit.hidden = false;
    this.splitLeft = SPLIT_SECONDS;
    this.hudSplit.classList.remove('fresh');
    void this.hudSplit.offsetWidth;
    this.hudSplit.classList.add('fresh');
  }

  private renderMenu() {
    const can = this.canRace();
    if (!can) {
      this.panelNote.textContent = "You're on the clock. Clock out first; the 7:05 does not wait for a shift.";
    } else if (this.racing) {
      this.panelNote.textContent = 'A run is ticking. The menu stops the clock, not the lake.';
    } else {
      this.panelNote.textContent = 'Pick a run, then stop in its gold ring. The clock starts when you do.';
    }
    this.listEl.replaceChildren(...CHALLENGES.map((def) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'challenge-row';
      row.dataset.staged = String(this.active?.id === def.id);
      const best = this.bests[def.id];
      const medal = best !== undefined ? medalFor(best, def) : null;
      row.innerHTML =
        `<span class="cr-name">${def.name}<small>${def.blurb}</small>` +
        `<small class="cr-route">${def.startLabel} → ${def.finishLabel}</small></span>` +
        `<span class="cr-best"><b>${best !== undefined ? clockText(best) : 'NO TIME'}</b>` +
        `<small>${medal ? `${medal.toUpperCase()} · ` : ''}GOLD ${clockText(def.medals.gold)}</small></span>`;
      row.addEventListener('click', () => {
        if (this.racing) {
          this.panelNote.textContent = 'A run is ticking. Resume it, or abandon it below.';
          return;
        }
        if (!this.canRace()) {
          this.panelNote.textContent = "You're on the clock. Clock out first; the city isn't going anywhere.";
          this.hooks.chime('warning');
          return;
        }
        this.stage(def.id);
      });
      return row;
    }));
    this.cancelBtn.hidden = this.phase === 'idle';
    this.cancelBtn.textContent = this.racing ? 'Abandon this run' : 'Leave this challenge';
  }
}
