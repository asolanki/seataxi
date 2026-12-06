/**
 * The in-page half of the frame benchmark (scripts/bench/bench.ts loads it into a dev build at
 * document start). It makes a drive repeatable and measures it:
 *
 * - Fixed time step: once a drive starts, every animation frame advances the game by exactly 1/60 s
 *   whatever the frame cost, so the simulation is the same at 1x and 4x CPU; only the cost differs.
 * - Real time (`start(seconds, seed, true)`): frames see the real clock, so a slow frame makes the
 *   loop catch up with extra physics steps, as in play. It records each frame's interval and its
 *   physics steps; the drive is not repeatable then and its fingerprint means nothing.
 * - Seeded randomness: Math.random is a seeded stream for the drive (fares, traffic, street life).
 * - Traffic, street life and sitters stay frozen (empty) until the drive starts, so they spawn from
 *   the same state each run instead of from whatever the settle left behind.
 * - A scripted driver: a path follower feeds the taxi's controls (input.read) every physics step.
 *
 * Per frame it records the main-loop CPU and the profiler's sections, draw calls and triangles, and
 * per render pass (shadow map, main scene, post passes, minimap) the draw calls, triangles and GPU
 * time (timer queries, when the context has them). At the end it returns those with a fingerprint
 * (taxi pose, a hash of every agent spawn, the fare state) that must not change for a
 * behaviour-neutral optimisation.
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import type * as THREE from 'three';
import type { Car } from '../../src/car';
import { markDailyPlayed, seattleDate } from '../../src/daily';
import type { FareGame } from '../../src/fares';
import type { DriveInput, Input } from '../../src/input';
import type { MapRuntime } from '../../src/map';
import type { AdaptiveResolution, Profiler } from '../../src/perf';
import type { Place, Router } from '../../src/routing';
import type { Sitters } from '../../src/sitters';
import type { StreetLife } from '../../src/streetlife';
import type { Traffic } from '../../src/traffic';
import { FREE_DRIVE_WEATHER, type Weather } from '../../src/weather';

/** What the benchmark reads from `window.__game` (main.ts, dev builds only). */
interface Game {
  car: Car;
  physics: RAPIER.World;
  renderer: THREE.WebGLRenderer;
  game: FareGame;
  router: Router;
  world: MapRuntime;
  map: { meta: { places: Place[] } };
  streetLife: StreetLife;
  traffic: Traffic;
  sitters: Sitters;
  weather: Weather;
  profiler: Profiler;
  resolution: AdaptiveResolution;
  input: Input;
  setTimeOfDay(n: number): void;
  restartClock(t: number): void;
}

/** A scripted drive: the street route between two places, entered `skip` metres in. */
export interface Spot {
  from: string;
  to: string;
  /** Metres along the route where the taxi starts, or 'freeway' for the first freeway node. */
  skip: number | 'freeway';
  /** Cruising speed (m/s); corners slow it further. */
  vmax: number;
}

export const SPOTS: Record<string, Spot> = {
  // Pike and Pine from 1st Ave to 9th: Westlake, the shopping core, the densest crowds.
  downtown: { from: 'The Showbox', to: 'Paramount Theatre', skip: 0, vmax: 13 },
  // I-5 north from the Mercer exit area: freeway traffic at speed.
  freeway: { from: 'Pioneer Square Station', to: 'Gas Works Park', skip: 'freeway', vmax: 27 },
  // Broadway to Volunteer Park: residential streets, tiles streaming in ahead.
  capitol: { from: 'Capitol Hill Station', to: 'Volunteer Park', skip: 0, vmax: 14 },
};

const STEP = 1 / 60;
/** Free-drive crowd and traffic (main.ts: the boot crowd and FREE_TRAFFIC_MIX), at noon. */
const CROWD = { pedestrians: 130, scooters: 14, cyclists: 12, robots: 6, night: 0 };
const TRAFFIC = { sedan: 40, delivery: 10, wayfare: 6, subaru: 8, shuttle: 3, bus: 3, gig: 8, night: 0 };

/** mulberry32: small, fast, and the same everywhere. */
function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a over a string, folded into a running 32-bit hash. */
function fnv(h: number, s: string) {
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/**
 * Follows a polyline with pure pursuit; slows for the corners and the traffic ahead; backs out when
 * wedged. Cheap by design: it runs inside the measured physics section every step.
 */
class Driver {
  private readonly xs: Float64Array;
  private readonly zs: Float64Array;
  private readonly cum: Float64Array;
  readonly length: number;
  s = 0;
  private seg = 0;
  /** Where the last arc-length lookup landed: lookups stay near the taxi, so they start there. */
  private hint = 0;
  private stuck = 0;
  private reversing = 0;
  /** Seconds spent held up by traffic; a car that never moves is passed after a while. */
  private waiting = 0;
  private passing = 0;
  recoveries = 0;

  constructor(points: [number, number][], private readonly vmax: number, private readonly traffic: AgentPools<Agent>) {
    const n = points.length;
    this.xs = new Float64Array(n);
    this.zs = new Float64Array(n);
    this.cum = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      this.xs[i] = points[i][0];
      this.zs[i] = points[i][1];
      if (i) this.cum[i] = this.cum[i - 1] + Math.hypot(this.xs[i] - this.xs[i - 1], this.zs[i] - this.zs[i - 1]);
    }
    this.length = this.cum[n - 1];
  }

  /** Segment index holding arc length `s`. */
  private segAt(s: number) {
    let i = this.hint;
    while (i > 0 && this.cum[i] > s) i--;
    while (i < this.cum.length - 2 && this.cum[i + 1] < s) i++;
    this.hint = i;
    return i;
  }

  at(s: number): [number, number] {
    s = Math.max(0, Math.min(this.length, s));
    const i = this.segAt(s);
    const l = this.cum[i + 1] - this.cum[i] || 1;
    const f = (s - this.cum[i]) / l;
    return [this.xs[i] + (this.xs[i + 1] - this.xs[i]) * f, this.zs[i] + (this.zs[i + 1] - this.zs[i]) * f];
  }

  private tangent(s: number) {
    const [x0, z0] = this.at(s - 2);
    const [x1, z1] = this.at(s + 2);
    return Math.atan2(x1 - x0, z1 - z0);
  }

  /** Move progress to the nearest point on the next few segments (never backwards). */
  private project(x: number, z: number) {
    let best = Infinity;
    const last = Math.min(this.cum.length - 2, this.seg + 12);
    for (let i = this.seg; i <= last; i++) {
      const ax = this.xs[i], az = this.zs[i];
      const dx = this.xs[i + 1] - ax, dz = this.zs[i + 1] - az;
      const l2 = dx * dx + dz * dz || 1;
      const f = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2));
      const d = (ax + dx * f - x) ** 2 + (az + dz * f - z) ** 2;
      if (d < best) {
        best = d;
        this.seg = i;
        this.s = Math.max(this.s, this.cum[i] + f * Math.sqrt(l2));
      }
    }
  }

  read(car: Car): DriveInput {
    const p = car.body.translation();
    const q = car.body.rotation();
    const v = car.body.linvel();
    const fx = 2 * (q.x * q.z + q.w * q.y);
    const fz = 1 - 2 * (q.x * q.x + q.y * q.y);
    const speed = v.x * fx + v.z * fz;
    this.project(p.x, p.z);
    const input: DriveInput = { throttle: 0, brake: 0, steer: 0, handbrake: false, boost: false, reset: false };
    const [tx, tz] = this.at(this.s + 6 + Math.abs(speed) * 0.6);
    const dx = tx - p.x, dz = tz - p.z;
    // Positive: the target is to the left of the nose (yaw turns +x towards +z's left).
    const left = Math.atan2(fz * dx - fx * dz, fx * dx + fz * dz);
    if (this.reversing > 0) {
      this.reversing -= STEP;
      input.brake = 1;
      input.steer = Math.max(-1, Math.min(1, left * 2));
      return input;
    }
    input.steer = Math.max(-1, Math.min(1, -left * 2));
    if (this.s >= this.length - 4) {
      input.brake = speed > 0.5 ? 1 : 0;
      input.handbrake = speed <= 0.5;
      return input;
    }
    // The fastest speed from which every corner ahead can still be made at ~3 m/s² of braking.
    let target = this.vmax;
    const reach = (speed * speed) / 6 + 20;
    for (let d = 0; d <= reach; d += 5) {
      let turn = Math.abs(this.tangent(this.s + d + 10) - this.tangent(this.s + d));
      if (turn > Math.PI) turn = 2 * Math.PI - turn;
      const corner = turn > 1e-3 ? Math.sqrt(35 / turn) : Infinity;
      target = Math.min(target, Math.sqrt(corner * corner + 6 * d));
    }
    target = Math.max(4, target);
    // Traffic in the lane ahead: stop a car length behind it (≈3 m/s² from here).
    if (this.passing > 0) this.passing -= STEP;
    else {
      const { pools, live } = this.traffic;
      for (let a = 0; a < pools.length; a++) {
        for (let i = 0; i < live[a]; i++) {
          const o = pools[a][i];
          const ox = o.x! - p.x, oz = o.z! - p.z;
          const along = ox * fx + oz * fz;
          if (along < 2 || along > 45 || Math.abs(ox * fz - oz * fx) > 2.2) continue;
          target = Math.min(target, Math.sqrt(6 * Math.max(0, along - 7)));
        }
      }
      this.waiting = target < 1 ? this.waiting + STEP : 0;
      if (this.waiting > 10) {
        this.waiting = 0;
        this.passing = 3;
      }
    }
    if (speed < target) input.throttle = Math.min(1, (target - speed) * 0.5);
    else if (speed > target + 1) input.brake = Math.min(1, (speed - target) * 0.3);
    // Wedged (a wall, a bus): back out for a second and a half.
    this.stuck = input.throttle > 0.3 && Math.abs(speed) < 0.5 ? this.stuck + STEP : 0;
    if (this.stuck > 2) {
      this.stuck = 0;
      this.reversing = 1.5;
      this.recoveries++;
    }
    return input;
  }
}

interface AgentPools<T> { pools: T[][]; live: ArrayLike<number>; hasCar: boolean }
interface Agent { id: number; road: number; s: number; x?: number; z?: number }

/** The render passes of a frame, in order: each is timed and counted on its own. */
export const PASSES = ['shadow', 'main', 'post', 'minimap'] as const;
export type PassName = (typeof PASSES)[number];
/** Per frame: draw calls, triangles and GPU ms (when its timer query came back) of one pass. */
export interface PassLog { calls: number[]; triangles: number[]; gpu: number[] }

interface FrameLog {
  cpu: number[];
  sections: Record<string, number[]>;
  calls: number[];
  triangles: number[];
  /** GPU ms per frame, all passes, for frames whose every pass query came back. */
  gpu: number[];
  passes: Record<PassName, PassLog>;
  /** Real time only: ms from the previous frame's start, and the physics steps the frame ran. */
  interval: number[];
  steps: number[];
  /** Once a second: taxi x, z, live traffic, live street life, seeded draws so far. */
  trace: number[][];
}

let g: Game | null = null;
let rng: (() => number) | null = null;
/** Frames since the drive started, or null before it (real timestamps). */
let tick: number | null = null;
/** Real-time drive: the loop's clock restarts on the next frame's own timestamp; it ends at `deadline`. */
let realtime = false;
let restartPending = false;
let deadline = 0;
let steps = 0;
let prevFrameStart = 0;
let frozen = true;
/** >0 while a simulation call runs: Math.random draws from the seeded stream then. */
let seededDepth = 0;
let draws = 0;
let log: FrameLog | null = null;
let frames = 0;
let target = 0;
let driver: Driver | null = null;
let spawnHash = 0x811c9dc5;
let spawns = 0;
const seen = [new Set<number>(), new Set<number>()];
const longTasks: [number, number][] = [];

/** Run once at document start, before main.ts has built the game. */
export function install() {
  const native = Math.random;
  // Seeded only inside the simulation's own calls (see `hook`): three.js draws Math.random for every
  // object's uuid, and the tile stream builds objects on a wall-clock budget, so a global stream
  // would be consumed differently at 1x and 4x.
  Math.random = () => (rng && seededDepth ? (draws++, rng()) : native());
  // Animation frames see a clock that advances exactly one step per frame once a drive starts,
  // from zero (the loop's clock restarts there too), so every run sees the same timestamps.
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => raf((t) => {
    if (restartPending) {
      restartPending = false;
      g!.restartClock(t);
    }
    cb(tick === null ? t : (++tick * 1000) / 60);
  });
  new PerformanceObserver((list) => {
    if (log) for (const e of list.getEntries()) longTasks.push([e.startTime, e.duration]);
  }).observe({ type: 'longtask' });
  // A free shift, not today's daily (which would move the taxi to its own start).
  markDailyPlayed(seattleDate());
  localStorage.setItem('seataxi.settings', JSON.stringify({ quality: 'auto', volume: 0 }));
  Object.defineProperty(window, '__game', {
    configurable: true,
    set(value: Game) {
      Object.defineProperty(window, '__game', { value, writable: true, configurable: true });
      hook(value);
    },
  });
  Object.assign(window, { __bench: { place, settled, start, status, result } });
}

function hook(game: Game) {
  g = game;
  const seededCall = (target: object, name: string, gated: boolean) => {
    const t = target as Record<string, (...a: unknown[]) => unknown>;
    const fn = t[name].bind(target);
    t[name] = (...a: unknown[]) => {
      if (gated && frozen) return undefined;
      seededDepth++;
      try { return fn(...a); } finally { seededDepth--; }
    };
  };
  for (const system of [game.traffic, game.streetLife, game.sitters]) seededCall(system, 'update', true);
  seededCall(game.game, 'update', false);
  seededCall(game.car, 'step', false);
  const carStep = game.car.step.bind(game.car);
  game.car.step = (...a: Parameters<Car['step']>) => {
    steps++;
    return carStep(...a);
  };
  const p = game.profiler;
  const begin = p.beginFrame.bind(p);
  const section = p.section.bind(p);
  const end = p.endFrame.bind(p);
  let frameStart = 0;
  let open = '';
  let openAt = 0;
  const cur: Record<string, number> = {};
  let lastStats: unknown = null;
  const meter = passMeter(game);
  const gpuBegin = p.gpuBegin.bind(p);
  const gpuEnd = p.gpuEnd.bind(p);
  // During a drive the bench times the passes itself (timer queries cannot nest): gpuBegin opens
  // the shadow pass, gpuEnd the minimap's, endFrame closes it. The governor is fixed then anyway.
  p.gpuBegin = () => (log ? meter.begin() : gpuBegin());
  p.gpuEnd = () => (meter.metering ? meter.open(3) : gpuEnd());
  p.beginFrame = () => {
    const now = performance.now();
    if (log && realtime && frames > 0) log.interval.push(now - prevFrameStart);
    prevFrameStart = frameStart = now;
    steps = 0;
    meter.poll();
    begin();
  };
  p.section = (name: string) => {
    const now = performance.now();
    if (open) cur[open] = (cur[open] ?? 0) + now - openAt;
    open = name;
    openAt = now;
    section(name);
  };
  p.endFrame = () => {
    const info = game.renderer.info.render;
    const calls = info.calls, triangles = info.triangles;
    const metered = meter.metering;
    if (metered) meter.open(-1);
    end();
    const cpu = performance.now() - frameStart;
    if (log) {
      log.cpu.push(cpu);
      log.calls.push(calls);
      log.triangles.push(triangles);
      if (realtime) log.steps.push(steps);
      for (const k in cur) (log.sections[k] ??= []).push(cur[k]);
      if (metered) {
        for (let k = 0; k < PASSES.length; k++) {
          log.passes[PASSES[k]].calls.push(meter.counts[k][0]);
          log.passes[PASSES[k]].triangles.push(meter.counts[k][1]);
        }
      } else if (p.stats !== lastStats && p.stats.gpu !== null) log.gpu.push(p.stats.gpu);
      fingerprintFrame(game);
      if (frames % 60 === 0) {
        const c = game.car.body.translation();
        const live = (s: object) => Array.from((s as unknown as AgentPools<Agent>).live).reduce((a, b) => a + b, 0);
        log.trace.push([frames, Math.round(c.x * 1e3) / 1e3, Math.round(c.z * 1e3) / 1e3, live(game.traffic), live(game.streetLife), draws]);
      }
      frames++;
      if (realtime ? performance.now() >= deadline : frames >= target) {
        // Still inside the frame's task: the canvas holds what this frame drew.
        if (shoot) shot = game.renderer.domElement.toDataURL('image/png');
        stop();
      }
    }
    lastStats = p.stats;
    for (const k in cur) cur[k] = 0;
    open = '';
  };
}

/**
 * Splits a frame's render work into PASSES and counts each one's draw calls and triangles
 * (renderer.info, which the profiler resets once a frame) and, with timer queries, its GPU time.
 * The main scene's renderer.render starts with the shadow map: its end opens the main pass, and the
 * end of that first render opens the post passes. Query results come back frames later (`poll`).
 */
function passMeter(game: Game) {
  const renderer = game.renderer;
  const info = renderer.info.render;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2') as { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number } | null;
  const free: WebGLQuery[] = [];
  const pending: { query: WebGLQuery; frame: number; pass: number }[] = [];
  /** Frame → GPU ms summed over the passes back so far, and how many. */
  const totals = new Map<number, [number, number]>();
  let query: WebGLQuery | null = null;
  let from0 = 0, from1 = 0;
  const m = {
    /** The open pass (index into PASSES), or -1. */
    pass: -1,
    metering: false,
    /** This frame's [calls, triangles] per pass. */
    counts: PASSES.map(() => [0, 0]),
    begin() {
      m.metering = true;
      for (const c of m.counts) c[0] = c[1] = 0;
      m.open(0);
    },
    open(next: number) {
      if (m.pass >= 0) {
        m.counts[m.pass][0] += info.calls - from0;
        m.counts[m.pass][1] += info.triangles - from1;
        if (query) {
          gl.endQuery(timer!.TIME_ELAPSED_EXT);
          pending.push({ query, frame: frames, pass: m.pass });
          query = null;
        }
      }
      m.pass = next;
      if (next < 0) {
        m.metering = false;
        return;
      }
      from0 = info.calls;
      from1 = info.triangles;
      if (timer) {
        query = free.pop() ?? gl.createQuery()!;
        gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
      }
    },
    poll() {
      if (!timer || !pending.length) return;
      const disjoint = gl.getParameter(timer.GPU_DISJOINT_EXT);
      while (pending.length && gl.getQueryParameter(pending[0].query, gl.QUERY_RESULT_AVAILABLE)) {
        const { query: q, frame, pass } = pending.shift()!;
        const ms = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6;
        free.push(q);
        if (disjoint || !log) continue;
        log.passes[PASSES[pass]].gpu.push(ms);
        const t = totals.get(frame) ?? [0, 0];
        t[0] += ms;
        if (++t[1] < PASSES.length) totals.set(frame, t);
        else {
          totals.delete(frame);
          log.gpu.push(t[0]);
        }
      }
    },
  };
  const shadowRender = renderer.shadowMap.render.bind(renderer.shadowMap);
  renderer.shadowMap.render = (...a: Parameters<typeof shadowRender>) => {
    shadowRender(...a);
    if (m.pass === 0) m.open(1);
  };
  const render = renderer.render.bind(renderer);
  renderer.render = (scene, camera) => {
    render(scene, camera);
    if (m.pass === 1) m.open(2);
  };
  return m;
}

/** Record every agent the first frame it is alive: who, where, when. */
function fingerprintFrame(game: Game) {
  const systems = [game.traffic, game.streetLife] as unknown as AgentPools<Agent>[];
  for (let k = 0; k < systems.length; k++) {
    const { pools, live } = systems[k];
    for (let a = 0; a < pools.length; a++) {
      for (let i = 0; i < live[a]; i++) {
        const v = pools[a][i];
        if (seen[k].has(v.id)) continue;
        seen[k].add(v.id);
        spawns++;
        spawnHash = fnv(spawnHash, `${k} ${frames} ${a} ${v.id} ${v.road} ${v.s} ${v.x ?? ''} ${v.z ?? ''};`);
      }
    }
  }
}

let spotName = '';
let path: [number, number][] = [];
/** The districts the spot's route runs through, held loaded; until they are, its route jumps across them. */
let routeDistricts: number[] = [];
let refined = false;

/** The spot's route from `first` on, entered `skip` metres in (or at its first freeway node); its first node. */
function routeFor(name: string): number {
  const game = g!;
  const router = game.router;
  const spot = SPOTS[name];
  const node = (place: string) => game.map.meta.places.find((p) => p.name === place)!.node;
  const ids = router.route(node(spot.from), node(spot.to));
  const at = (id: number) => router.node(id)!;
  let first = 0;
  if (spot.skip === 'freeway') first = Math.max(0, ids.findIndex((id) => router.speedOf(id) > 22));
  else {
    let s = 0;
    while (first < ids.length - 2 && s < spot.skip) {
      s += Math.hypot(at(ids[first + 1])[0] - at(ids[first])[0], at(ids[first + 1])[2] - at(ids[first])[2]);
      first++;
    }
  }
  path = ids.slice(first).map((id) => [at(id)[0], at(id)[2]]);
  routeDistricts = [...new Set(ids.map((id) => router.districtOf(id)))];
  return ids[first];
}

/** Put the taxi at the spot's start, on the route, facing along it; the stream hold gates the tiles. */
function place(name: string) {
  spotName = name;
  refined = false;
  pose(routeFor(name));
  // A district's own streets replace the route's jump across it once it is in: hold them all.
  g!.world.districts.pin('bench', routeDistricts);
  return { nodes: path.length };
}

let startNode = -1;
function pose(id: number) {
  const game = g!;
  const y = game.router.node(id)![1];
  startNode = id;
  const [x, z] = path[0], [x1, z1] = path[1];
  const yaw = Math.atan2(x1 - x, z1 - z);
  game.car.body.setTranslation({ x, y: y + 1.2, z }, true);
  game.car.body.setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) }, true);
  game.car.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
  game.car.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
  game.car.mesh.position.set(x, y + 1.2, z);
  (game.car as unknown as { snapPose: boolean }).snapPose = true;
}

/**
 * Every district on the route is in (and the route re-planned on its streets, the taxi moved if
 * its start changed), every tile around the start is in, the region and far field are built, the
 * car is free.
 */
function settled() {
  const game = g!;
  if (!refined) {
    if (!routeDistricts.every((d) => game.router.isLoaded(d))) return false;
    const before = startNode;
    const first = routeFor(spotName);
    if (routeDistricts.some((d) => !game.router.isLoaded(d))) return false;
    refined = true;
    if (first !== before) { pose(first); return false; }
  }
  const s = game.world.streamStats();
  return performance.getEntriesByName('seataxi-deferred-done').length > 0 && s.pending === 0 && s.inflight === 0 && !s.gate;
}

/**
 * Start the drive: `seconds` of game time from the spot, seeded; in real time, `seconds` of wall
 * time. `withShot` keeps the canvas of the drive's last frame (fixed step: the same frame every run).
 */
function start(seconds: number, seed = 20261204, real = false, withShot = false) {
  const game = g!;
  rng = seeded(seed);
  pose(startNode);
  game.resolution.setFixed(1);
  // A free shift: fares dispatched from the seeded stream, then the same noon and crowd everywhere.
  seededDepth++;
  (document.getElementById('start-shift') as HTMLButtonElement).click();
  seededDepth--;
  game.setTimeOfDay(0);
  game.weather.set(FREE_DRIVE_WEATHER);
  game.streetLife.setMix(CROWD);
  game.traffic.setMix(TRAFFIC);
  driver = new Driver(path, SPOTS[spotName].vmax, game.traffic as unknown as AgentPools<Agent>);
  game.input.read = () => driver!.read(game.car);
  frozen = false;
  frames = 0;
  target = Math.round(seconds / STEP);
  spawnHash = 0x811c9dc5;
  spawns = 0;
  seen[0].clear();
  seen[1].clear();
  longTasks.length = 0;
  const passes = Object.fromEntries(PASSES.map((k) => [k, { calls: [], triangles: [], gpu: [] }])) as unknown as Record<PassName, PassLog>;
  log = { cpu: [], sections: {}, calls: [], triangles: [], gpu: [], passes, interval: [], steps: [], trace: [] };
  draws = 0;
  realtime = real;
  shoot = withShot;
  shot = null;
  if (real) {
    tick = null;
    restartPending = true;
    deadline = performance.now() + seconds * 1000;
  } else {
    tick = 0;
    game.restartClock(0);
  }
  return { slot: game.game.slot.id };
}

let finished: BenchResult | null = null;
let shoot = false;
let shot: string | null = null;

function stop() {
  finished = summary();
  log = null;
  tick = null;
  frozen = true;
}

function status() {
  return { frames, target, done: finished !== null, progress: driver ? Math.round(driver.s) : 0 };
}

/** Everything one drive measured, per frame where it varies by frame. */
export interface BenchResult {
  spot: string;
  /** Main-loop CPU (ms) per frame, and each profiler section's share of it. */
  frames: number[];
  sections: Record<string, number[]>;
  /** Real time only: ms between frame starts, and physics steps per frame. */
  interval: number[];
  steps: number[];
  calls: number[];
  triangles: number[];
  /** GPU ms per frame, all passes, when timer queries exist. */
  gpu: number[];
  /** Per pass and frame: draw calls, triangles, GPU ms. */
  passes: Record<PassName, PassLog>;
  trace: number[][];
  /** [start, duration] of each long task during the drive. */
  longTasks: [number, number][];
  /** The last frame's canvas as a PNG data URL, when the drive was started with a shot. */
  shot: string | null;
  fingerprint: {
    pose: number[];
    poseHash: string;
    spawns: number;
    spawnHash: string;
    progress: number;
    routeLength: number;
    recoveries: number;
    fares: string;
  };
}

function summary(): BenchResult {
  const game = g!;
  const l = log!;
  const p = game.car.body.translation(), q = game.car.body.rotation(), v = game.car.body.linvel();
  const r = (x: number) => Math.round(x * 1000) / 1000;
  const fares = game.game;
  const offers = fares.offers.map((o) => o.place.name).join('|');
  const pose = [p.x, p.y, p.z, q.x, q.y, q.z, q.w, v.x, v.y, v.z];
  return {
    spot: spotName,
    frames: l.cpu,
    sections: l.sections,
    calls: l.calls,
    triangles: l.triangles,
    interval: l.interval,
    steps: l.steps,
    gpu: l.gpu,
    passes: l.passes,
    trace: l.trace,
    longTasks: longTasks.slice(),
    shot,
    fingerprint: {
      pose: pose.map(r),
      poseHash: fnv(0x811c9dc5, pose.join(',')).toString(16),
      spawns,
      spawnHash: spawnHash.toString(16),
      progress: Math.round(driver!.s),
      routeLength: Math.round(driver!.length),
      recoveries: driver!.recoveries,
      fares: `${fares.slot.id} ${fares.phase} $${fares.earnings.toFixed(2)} ${offers}`,
    },
  };
}

function result() {
  return finished;
}
