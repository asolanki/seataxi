/**
 * The in-page half of the drive regression suite (scripts/drive/drive.ts loads it into a dev build at
 * document start). It plans a route on the loaded map and drives it with a scripted follower.
 *
 * - Fixed time step: every animation frame advances the game by exactly `steps` physics steps of
 *   1/60 s whatever the frame costs, so a drive is the same simulation on a loaded machine or under
 *   CPU throttle. More than one step per frame is what the game does by itself on a slow device (up
 *   to 5); it renders fewer frames per game second, so a drive takes less wall time.
 * - Planning (`plan`): a route is a list of waypoints [x, y | null, z]; it resolves against the
 *   route graph of whatever map is loaded, so a rebuilt map is driven along its own road surface.
 *   Each leg is the quickest directed path from the nodes near one waypoint (within 45 m, and 4 m of
 *   its height when given, to pick a deck) to those near the next. On a streamed (district) map the
 *   districts the route runs through are loaded first, so no leg jumps across one.
 * - Driving (`place`, `go`, `status`): the taxi starts at rest on the route's first point, facing
 *   along it, and is held to the slowest of the route's speeds over the next few seconds of road
 *   (the road's typical speed, the route's cap, and a lateral-grip limit on curves), steered with
 *   the keyboard toward a point 15 m + 0.3 s ahead on the route. It records crashes (the stunt
 *   tracker's), airtime over 0.15 s, sudden speed drops, the largest vertical jolt, the lowest speed,
 *   and how far it strayed from the line; it ends at the route's end, on a 4 s stall, 25 m off the
 *   line, or at a time limit.
 * - A shift (`shiftAt`, `shiftGo`, `shiftStatus`): a naive driver starts a shift at a map place and
 *   drives the fare's own route the way a newcomer would: to the nearest rider, stop in the ring,
 *   then follow the route to the drop-off, on the same follower at NAIVE_PACE times the street's
 *   typical speed, among the free drive's traffic and people; stuck, it backs up, and after three goes
 *   resets. It records when each pickup and drop-off happened, and the money and strikes.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { STARTS } from '../../src/starts';

/** A waypoint: plan position, and the road height to match (null: any deck). */
export type Waypoint = [number, number | null, number];

export interface RouteSpec {
  /** Two or more waypoints, in driving order. */
  wps: Waypoint[];
  /** Top speed (m/s); default 27 (60 mph). */
  cap?: number;
  /** Drive this many metres right of the planned line (negative: left). */
  offset?: number;
  /**
   * Legs (by the index of the waypoint they end at) driven in a straight line between the nodes
   * nearest their two waypoints: a road the route graph does not link (Pike Street over I-5).
   */
  straight?: number[];
}

/** A planned route: [x, z, target speed m/s] per point, and the road height at the first. */
export interface Planned { pts: [number, number, number][]; y0: number; length: number }

export interface DriveResult {
  done: boolean;
  /** 'end', or why the drive stopped early. */
  why: string;
  /** Game seconds driven, metres along the route reached, route length. */
  t: number;
  s: number;
  total: number;
  /** [s, impact, x, z] per crash. */
  crashes: number[][];
  /** [s, x, z, seconds] per spell off the ground longer than 0.15 s. */
  airs: number[][];
  /** [s, 'from->to mph', t]: speed fell below 60% of the last second's peak. */
  drops: (number | string)[][];
  /** Metres off the line at worst. */
  maxCross: number;
  /** Largest change of vertical speed (m/s per s) between frames: a step or a dip in the road. */
  maxVz: number;
  /** Lowest speed (mph) once under way. */
  minMph: number;
  /** Game seconds the taxi's tile was not fully in (the stream fell behind; the game may hold it). */
  unready: number;
  /** Every 0.25 s: [t, s, x, y, z, mph, grounded wheels, metres off the line]. */
  trace: number[][];
}

interface StreamStats { pending: number; inflight: number; gate: unknown }

/** What the suite reads from `window.__game` (main.ts, dev builds only); both map formats. */
interface Game {
  car: {
    body: RAPIER.RigidBody;
    mesh: { quaternion: { x: number; y: number; z: number; w: number } };
    telemetry: { grounded: number };
  };
  physics: RAPIER.World;
  router: FlatRouter | DistrictRouter;
  world: { streamStats(): StreamStats; readyAt(x: number, z: number): boolean; districts?: Districts; complete?: Promise<void> };
  stunts: { onCrash?: (impact: number, ...rest: never[]) => void };
  traffic: { setMix(mix: object): void };
  streetLife: { setMix(mix: object): void };
  setFreeCam(pos: null): void;
  /** The fare game (src/fares.ts), as much of it as the shift driver reads. */
  game: { start(x: number, z: number, options: { heading: [number, number] }): void; route: readonly number[]; phase: string; inZone: boolean; completed: number; earnings: number; elapsed: number; incidents: number; crashes: number; strikeFines: readonly number[] };
  map: { meta: { places: { name: string; node: number; yaw: number }[] } };
}

/** main's router: the whole graph, resident (src/tables.ts RouteGraph). */
interface FlatRouter {
  graph: { count: number; pos: Float64Array; first: Uint32Array; next: Uint32Array; speed: Float64Array };
}

/** A streamed map's router (src/routing.ts with districts): transit nodes plus loaded districts. */
interface DistrictRouter {
  transit: number;
  backbone: { district: Uint16Array; districts: { first: number; count: number }[] };
  node(id: number): readonly [number, number, number] | undefined;
  version: number;
  districtOf(id: number): number;
  isLoaded(district: number): boolean;
  neighbours(id: number): number[];
  // Private in the class: the planner reads the speeds and prices the hops route() does.
  speedOf(id: number): number;
  hop(a: number, b: number): number;
  jump(a: number, b: number): [number, number] | null;
}

interface Districts {
  indexAt(x: number, z: number): number;
  pin(owner: string, districts: Iterable<number>): void;
  whenLoaded(districts: Iterable<number>): Promise<void>;
}

const STEP = 1 / 60;
const MIN_SPEED = 3;
/** Waypoint search radius (m) in plan, and height tolerance (m) when the waypoint gives one. */
const NEAR = 45;
const NEAR_Y = 4;
const CANDIDATES = 12;
/** A waypoint's nearest node costs nothing; one d metres away costs d / WAYPOINT_SPEED seconds. */
const WAYPOINT_SPEED = 5;
/** Lateral grip the curve speed limit assumes (m/s²), over a ±10 m window. */
const A_LAT = 6;
const LOOKAHEAD = 15;
const END_SLACK = 6;
const STALL_SECONDS = 4;
const OFF_ROUTE = 25;
/** The naive shift driver holds this much over a street's typical speed, up to NAIVE_TOP (m/s). */
const NAIVE_PACE = 1.4;
const NAIVE_TOP = 18;
const NO_TRAFFIC = { sedan: 0, delivery: 0, wayfare: 0, subaru: 0, shuttle: 0, bus: 0, gig: 0, night: 0 };
const NO_STREET_LIFE = { pedestrians: 0, scooters: 0, cyclists: 0, robots: 0, night: 0 };

let g: Game | null = null;
/** Physics steps since install: the clock every animation frame sees. */
let tick = 0;
/** Game seconds per animation frame. */
let frameDt = STEP;

/** Run once at document start, before main.ts has built the game; `steps` per frame, 1 to 5. */
export function install(steps = 1) {
  frameDt = steps * STEP;
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => raf(() => cb(((tick += steps) * 1000) / 60));
  // Free drive from the first start, past the picker (src/picker.ts reads ?start=); no sound.
  history.replaceState(null, '', `${location.pathname}?start=${STARTS[0].id}`);
  localStorage.setItem('seataxi.settings', JSON.stringify({ quality: 'auto', volume: 0 }));
  Object.defineProperty(window, '__game', {
    configurable: true,
    set(value: Game) {
      Object.defineProperty(window, '__game', { value, writable: true, configurable: true });
      g = value;
    },
  });
  Object.assign(window, { __drive: { plan, place, settled, go, status, result: () => result, shiftAt, shiftGo, shiftStatus: () => shiftResult } });
}

// ---------------------------------------------------------------------------------------------
// Planning

/** One graph interface over both router kinds. */
interface GraphView {
  each(visit: (id: number) => void): void;
  pos(id: number): readonly [number, number, number] | undefined;
  /** Typical speed at a node (m/s). */
  speed(id: number): number;
  /** Hops out of `id` with their cost in seconds; `jump` marks a hop across an unloaded district. */
  out(id: number, visit: (to: number, seconds: number, jump: number) => void): void;
  /** No hop is faster than this (m/s): keeps the A* estimate admissible. */
  fastest: number;
}

function flatView(r: FlatRouter): GraphView {
  const { count, pos, first, next, speed } = r.graph;
  let fastest = 10;
  for (let i = 0; i < count; i++) fastest = Math.max(fastest, speed[i]);
  return {
    each(visit) { for (let i = 0; i < count; i++) visit(i); },
    pos: (id) => [pos[id * 3], pos[id * 3 + 1], pos[id * 3 + 2]],
    speed: (id) => speed[id],
    out(id, visit) {
      for (let e = first[id]; e < first[id + 1]; e++) {
        const to = next[e];
        const l = Math.hypot(pos[id * 3] - pos[to * 3], pos[id * 3 + 1] - pos[to * 3 + 1], pos[id * 3 + 2] - pos[to * 3 + 2]);
        visit(to, l / Math.max(MIN_SPEED, (speed[id] + speed[to]) / 2), -1);
      }
    },
    fastest,
  };
}

function districtView(r: DistrictRouter): GraphView {
  return {
    each(visit) {
      for (let i = 0; i < r.transit; i++) visit(i);
      r.backbone.districts.forEach((d, k) => {
        if (r.isLoaded(k)) for (let i = d.first; i < d.first + d.count; i++) visit(i);
      });
    },
    pos: (id) => r.node(id),
    speed: (id) => r.speedOf(id),
    out(id, visit) {
      const from = id < r.transit ? r.backbone.district[id] : -1;
      for (const to of r.neighbours(id)) {
        // Between two transit nodes of one district that is not loaded: its shortcut clique.
        const jump = from >= 0 && to < r.transit && r.backbone.district[to] === from && !r.isLoaded(from) ? from : -1;
        visit(to, jump >= 0 ? r.jump(id, to)![0] : r.hop(id, to), jump);
      }
    },
    fastest: 40,
  };
}

/** Resident nodes near a waypoint, nearest first: [metres from it, id]. */
function near(view: GraphView, [x, y, z]: Waypoint) {
  const list: [number, number][] = [];
  view.each((id) => {
    const p = view.pos(id)!;
    const d = Math.hypot(p[0] - x, p[2] - z);
    if (d < NEAR && (y === null || Math.abs(p[1] - y) < NEAR_Y)) list.push([d, id]);
  });
  return list.sort((a, b) => a[0] - b[0]).slice(0, CANDIDATES);
}

/**
 * The quickest path from one of `starts` to one of `goals` (A*, binary heap), each end costed its
 * distance from the waypoint at WAYPOINT_SPEED, so the path runs from and to the nodes nearest the
 * waypoints unless the carriageway there leads the wrong way. Null if there is none.
 */
function search(view: GraphView, starts: [number, number][], goals: [number, number][], toward: Waypoint) {
  const finish = new Map(goals.map(([d, id]) => [id, d / WAYPOINT_SPEED]));
  const cost = new Map<number, number>();
  const parent = new Map<number, number>();
  const jumps = new Map<number, number>();
  const done = new Set<number>();
  const heap: number[] = []; // (score, id) pairs
  const estimate = (id: number) => {
    const p = view.pos(id)!;
    return Math.max(0, Math.hypot(p[0] - toward[0], p[2] - toward[2]) - NEAR) / view.fastest;
  };
  const push = (score: number, id: number) => {
    let i = heap.length / 2;
    heap.push(score, id);
    while (i > 0) {
      const up = (i - 1) >> 1;
      if (heap[up * 2] <= score) break;
      heap[i * 2] = heap[up * 2]; heap[i * 2 + 1] = heap[up * 2 + 1]; i = up;
    }
    heap[i * 2] = score; heap[i * 2 + 1] = id;
  };
  const pop = () => {
    const id = heap[1];
    const score = heap[heap.length - 2], last = heap[heap.length - 1];
    heap.length -= 2;
    const size = heap.length / 2;
    if (size) {
      let i = 0;
      while (i * 2 + 1 < size) {
        let c = i * 2 + 1;
        if (c + 1 < size && heap[c * 2 + 2] < heap[c * 2]) c++;
        if (heap[c * 2] >= score) break;
        heap[i * 2] = heap[c * 2]; heap[i * 2 + 1] = heap[c * 2 + 1]; i = c;
      }
      heap[i * 2] = score; heap[i * 2 + 1] = last;
    }
    return id;
  };
  for (const [d, s] of starts) { cost.set(s, d / WAYPOINT_SPEED); push(cost.get(s)! + estimate(s), s); }
  // A goal reached is queued again as -1 - id with its end cost added; popping that ends the search.
  let reached = -1;
  while (heap.length) {
    const at = pop();
    if (at < 0) { reached = -1 - at; break; }
    if (done.has(at)) continue;
    done.add(at);
    const c0 = cost.get(at)!;
    const end = finish.get(at);
    if (end !== undefined) push(c0 + end, -1 - at);
    view.out(at, (to, seconds, jump) => {
      const c = c0 + seconds;
      if (c >= (cost.get(to) ?? Infinity)) return;
      cost.set(to, c);
      parent.set(to, at);
      if (jump >= 0) jumps.set(to, jump); else jumps.delete(to);
      push(c + estimate(to), to);
    });
  }
  if (reached < 0) return null;
  const path = [reached];
  const crossed = new Set<number>();
  for (let i = reached; parent.has(i); i = parent.get(i)!) {
    path.push(parent.get(i)!);
    if (jumps.has(i)) crossed.add(jumps.get(i)!);
  }
  return { path: path.reverse(), crossed };
}

/** Route ids through every waypoint, and the unloaded districts it jumps across. */
function legs(view: GraphView, { wps, straight = [] }: RouteSpec) {
  let path: number[] = [];
  const crossed = new Set<number>();
  let starts = near(view, wps[0]);
  if (!starts.length) return { err: 'no road near waypoint 0' };
  for (let w = 1; w < wps.length; w++) {
    const goals = near(view, wps[w]);
    if (!goals.length) return { err: `no road near waypoint ${w}` };
    const r = straight.includes(w) ? { path: [starts[0][1], goals[0][1]], crossed: [] } : search(view, starts, goals, wps[w]);
    if (!r) return { err: `no route to waypoint ${w}` };
    for (const d of r.crossed) crossed.add(d);
    path = path.concat(path.length ? r.path.slice(1) : r.path);
    starts = [[0, r.path[r.path.length - 1]]];
  }
  return { path, crossed };
}

async function plan(spec: RouteSpec): Promise<Planned | { err: string }> {
  const game = g!;
  // A joined map's squares' cliques (areas.bin) arrive after the first frame; routes need them.
  await game.world.complete;
  const router = game.router;
  let ids: number[];
  let view: GraphView;
  if ('graph' in router) {
    view = flatView(router);
    const r = legs(view, spec);
    if ('err' in r) return { err: r.err! };
    ids = r.path;
  } else {
    // Load the districts the waypoints sit in, then every district the route jumps across, until
    // the route runs on loaded streets only.
    const districts = game.world.districts!;
    view = districtView(router);
    const want = new Set(spec.wps.map(([x, , z]) => districts.indexAt(x, z)).filter((d) => d >= 0));
    for (;;) {
      districts.pin('drive', want);
      await districts.whenLoaded(want);
      const r = legs(view, spec);
      if ('err' in r) { districts.pin('drive', []); return { err: r.err! }; }
      const more = [...r.crossed].filter((d) => !want.has(d));
      if (!r.crossed.size || !more.length) {
        districts.pin('drive', []);
        if (r.crossed.size) return { err: `route jumps across district ${[...r.crossed].join(', ')}` };
        ids = r.path;
        break;
      }
      for (const d of more) want.add(d);
    }
  }
  const cap = spec.cap ?? 27;
  // [x, z, speed, y]: the road's typical speed at each node, under the route's cap.
  let pts: number[][] = [];
  for (const id of ids) {
    const p = view.pos(id)!;
    const last = pts[pts.length - 1];
    if (!last || Math.hypot(last[0] - p[0], last[1] - p[2]) > 0.3) pts.push([p[0], p[2], Math.min(cap, view.speed(id)), p[1]]);
  }
  if (spec.offset) pts = shift(pts, spec.offset);
  pts = curveCap(pts);
  let length = 0;
  for (let i = 1; i < pts.length; i++) length += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return { pts: pts.map((q) => [round(q[0], 2), round(q[1], 2), round(q[2], 2)]), y0: pts[0][3], length: Math.round(length) };
}

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;

/** The line resampled at 2 m and moved `right` metres to the right of travel (+x east, +z south). */
function shift(pts: number[][], right: number) {
  const even: number[][] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const n = Math.max(1, Math.floor(Math.hypot(b[0] - a[0], b[1] - a[1]) / 2));
    for (let k = 1; k <= n; k++) even.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n, k * 2 > n ? b[2] : a[2], a[3] + ((b[3] - a[3]) * k) / n]);
  }
  return even.map((p, i) => {
    const a = even[Math.max(0, i - 1)], b = even[Math.min(even.length - 1, i + 1)];
    const dx = b[0] - a[0], dz = b[1] - a[1], l = Math.hypot(dx, dz) || 1;
    return [p[0] - (dz / l) * right, p[1] + (dx / l) * right, p[2], p[3]];
  });
}

/** Cap each point's speed at what A_LAT allows on the curve through it (heading change over ±10 m). */
function curveCap(pts: number[][]) {
  const n = pts.length, cum = [0];
  for (let i = 1; i < n; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  return pts.map((p, i) => {
    let j0 = i, j1 = i;
    while (j0 > 0 && cum[i] - cum[j0] < 10) j0--;
    while (j1 < n - 1 && cum[j1] - cum[i] < 10) j1++;
    const q = p.slice();
    if (j0 === i || j1 === i) return q;
    const a = Math.atan2(pts[i][1] - pts[j0][1], pts[i][0] - pts[j0][0]), b = Math.atan2(pts[j1][1] - pts[i][1], pts[j1][0] - pts[i][0]);
    let d = Math.abs(b - a);
    if (d > Math.PI) d = 2 * Math.PI - d;
    if (d < 1e-3) return q;
    q[2] = Math.min(q[2], Math.max(5, Math.sqrt((A_LAT * (cum[j1] - cum[j0])) / (2 * d))));
    return q;
  });
}

// ---------------------------------------------------------------------------------------------
// Driving

let route: Planned | null = null;
let result: DriveResult | null = null;

/** Lay the taxi on the surface at the route's start, facing along it, at rest. */
function pose() {
  const game = g!, body = game.car.body, r = route!;
  const [x0, z0] = r.pts[0];
  const ahead = r.pts.find((p) => Math.hypot(p[0] - x0, p[1] - z0) > 8) ?? r.pts[r.pts.length - 1];
  const yaw = Math.atan2(ahead[0] - x0, ahead[1] - z0);
  // Probed from 3 m above the route's own road height, so a deck overhead is skipped.
  const hit = game.physics.castRay(new RAPIER.Ray({ x: x0, y: r.y0 + 3, z: z0 }, { x: 0, y: -1, z: 0 }), 8, true, undefined, undefined, undefined, body);
  const y = hit ? r.y0 + 3 - hit.timeOfImpact : r.y0;
  body.setTranslation({ x: x0, y: y + 1.2, z: z0 }, true);
  body.setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) }, true);
  body.setLinvel({ x: 0, y: 0, z: 0 }, true);
  body.setAngvel({ x: 0, y: 0, z: 0 }, true);
}

/** Park the taxi at a planned route's start, so its tiles stream in; no traffic, no street life. */
function place(planned: Planned) {
  const game = g!;
  if (result && !result.done) result.done = true;
  route = planned;
  result = null;
  game.setFreeCam(null);
  game.traffic.setMix(NO_TRAFFIC);
  game.streetLife.setMix(NO_STREET_LIFE);
  pose();
}

/** The start's tiles and colliders are in. */
function settled() {
  const s = g!.world.streamStats();
  return s.pending === 0 && s.inflight === 0 && !s.gate;
}

function status() {
  if (!result) return null;
  const { trace, ...rest } = result;
  return rest;
}

/** Drive the placed route; poll status() until done, then result() has the trace too. */
function go(maxSeconds?: number) {
  const game = g!, car = game.car, body = car.body, r = route!;
  game.traffic.setMix(NO_TRAFFIC);
  game.streetLife.setMix(NO_STREET_LIFE);
  pose();
  const pts = r.pts, n = pts.length;
  const cum = [0];
  for (let i = 1; i < n; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const total = cum[n - 1];
  const maxT = maxSeconds ?? total / 5 + 60;
  const pointAt = (s: number) => {
    let i = 1;
    while (i < n - 1 && cum[i] < s) i++;
    const t = Math.max(0, Math.min(1, (s - cum[i - 1]) / (cum[i] - cum[i - 1] || 1)));
    return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t];
  };
  // Nearest route position, searched forward from the last one (loops and stacked decks).
  let seg = 1;
  const project = (x: number, z: number): [number, number] => {
    let best = Infinity, bs = 0, bi = seg;
    for (let i = Math.max(1, seg - 3); i < Math.min(n, seg + 40); i++) {
      const [ax, az] = pts[i - 1], [bx, bz] = pts[i];
      const vx = bx - ax, vz = bz - az, l2 = vx * vx + vz * vz || 1;
      const t = Math.max(0, Math.min(1, ((x - ax) * vx + (z - az) * vz) / l2));
      const d = Math.hypot(x - (ax + vx * t), z - (az + vz * t));
      if (d < best) { best = d; bs = cum[i - 1] + Math.sqrt(l2) * t; bi = i; }
    }
    seg = bi;
    return [bs, best];
  };
  const held = new Set<string>();
  const hold = (code: string, on: boolean) => {
    if (on === held.has(code)) return;
    if (on) held.add(code); else held.delete(code);
    window.dispatchEvent(new KeyboardEvent(on ? 'keydown' : 'keyup', { code }));
  };
  const at = () => { const p = body.translation(); return [Math.round(p.x), Math.round(p.z)]; };
  const f: DriveResult = result = { done: false, why: '', t: 0, s: 0, total: Math.round(total), crashes: [], airs: [], drops: [], maxCross: 0, maxVz: 0, minMph: Infinity, unready: 0, trace: [] };
  // Seconds since the taxi first moved (a start can be held while the last colliders land).
  let run = -1;
  const stunts = game.stunts, prevCrash = stunts.onCrash;
  stunts.onCrash = (impact, ...rest) => {
    if (run > 2) f.crashes.push([Math.round(f.s), round(impact, 1), ...at()]);
    prevCrash?.(impact, ...rest);
  };
  let airT = 0, airStart: number[] = [], stillT = 0, prevVy = 0, logT = 0;
  const speeds: [number, number][] = []; // [t, speed] over the last second
  const finish = (why: string) => {
    f.done = true;
    f.why = why;
    for (const c of [...held]) hold(c, false);
    stunts.onCrash = prevCrash;
    if (!Number.isFinite(f.minMph)) f.minMph = 0;
    f.maxCross = round(f.maxCross, 1);
    f.maxVz = Math.round(f.maxVz);
    f.t = round(f.t, 1);
    f.unready = round(f.unready, 1);
    f.s = Math.round(f.s);
  };
  const frame = () => {
    if (f.done) return;
    if (result !== f) return finish('replaced');
    f.t += frameDt;
    const p = body.translation(), v = body.linvel(), speed = Math.hypot(v.x, v.z);
    const [s, cross] = project(p.x, p.z);
    f.s = s;
    f.maxCross = Math.max(f.maxCross, cross);
    if (!game.world.readyAt(p.x, p.z)) f.unready += frameDt;
    if (run < 0 && speed > 1) run = 0;
    else if (run >= 0) run += frameDt;
    if (run > 3) f.minMph = Math.min(f.minMph, Math.round(speed * 2.237));
    if (run > 2) f.maxVz = Math.max(f.maxVz, Math.abs(v.y - prevVy) / frameDt);
    prevVy = v.y;
    const grounded = car.telemetry.grounded;
    if (grounded === 0) {
      if (airT === 0) airStart = [Math.round(s), ...at()];
      airT += frameDt;
    } else {
      if (airT > 0.15 && run > 2) f.airs.push([...airStart, round(airT, 2)]);
      airT = 0;
    }
    speeds.push([f.t, speed]);
    while (speeds.length && f.t - speeds[0][0] > 1) speeds.shift();
    let peak = 0;
    for (const q of speeds) peak = Math.max(peak, q[1]);
    const lastDrop = f.drops[f.drops.length - 1];
    if (run > 3 && peak > 10 && speed < peak * 0.6 && (!lastDrop || f.t - (lastDrop[2] as number) > 2)) {
      f.drops.push([Math.round(s), `${Math.round(peak * 2.237)}->${Math.round(speed * 2.237)}mph`, round(f.t, 1)]);
    }
    logT += frameDt;
    if (logT >= 0.25) {
      logT = 0;
      f.trace.push([round(f.t, 2), Math.round(s), round(p.x, 1), round(p.y, 2), round(p.z, 1), Math.round(speed * 2.237), grounded, round(cross, 1)]);
    }
    stillT = speed < 1 && run > 3 ? stillT + frameDt : 0;
    if (s > total - END_SLACK) return finish('end');
    if (stillT > STALL_SECONDS) return finish(`stalled at ${Math.round(s)} m (${at().join(', ')})`);
    if (cross > OFF_ROUTE) return finish(`left the route at ${Math.round(s)} m (${at().join(', ')})`);
    if (f.t > maxT) return finish('timeout');
    if (run < 0 && f.t > 30) return finish('never moved');
    // Target speed: the slowest point over the next few seconds of road.
    let want = Infinity;
    for (let i = Math.max(0, seg - 1); i < n && cum[i] < s + speed * 3 + 15; i++) want = Math.min(want, pts[i][2]);
    if (!Number.isFinite(want)) want = pts[n - 1][2];
    hold('KeyW', speed < want);
    hold('KeyS', speed > want + 3);
    // Steer toward the lookahead point. Right of travel is (-fz, fx) in map space (+x east, +z south).
    const q = car.mesh.quaternion, fx = 2 * (q.x * q.z + q.w * q.y), fz = 1 - 2 * (q.x * q.x + q.y * q.y);
    const [tx, tz] = pointAt(s + LOOKAHEAD + speed * 0.3);
    const dx = tx - p.x, dz = tz - p.z;
    const err = Math.atan2(dx * -fz + dz * fx, dx * fx + dz * fz); // + = target to the right
    hold('KeyD', err > 0.025);
    hold('KeyA', err < -0.025);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  return Math.round(total);
}

// ---------------------------------------------------------------------------------------------
// A shift

/**
 * What a naive shift did, on the shift's own clock: seconds of each pickup and drop-off, riders who
 * ran out of time, resets, incident reports and crashes, and every second [t, x, z, aboard, m/s, m left, incidents, $, strikes].
 */
export interface ShiftResult {
  done: boolean; t: number; pickups: number[]; drops: number[]; late: number; resets: number; incidents: number; crashes: number;
  earnings: number; why: string; trace: number[][];
}

let shiftResult: ShiftResult | null = null;
let shiftStart: { x: number; z: number; yaw: number } | null = null;

/**
 * Park the taxi at `spec` (traffic and street life as the free drive has them): a map place's street node facing along
 * its street, or `name@x,y,z,yaw` (a start of src/starts.ts: y the street's height, yaw atan2(dx, dz)).
 */
function shiftAt(spec: string): string | null {
  const game = g!;
  let at: [number, number, number, number];
  if (spec.includes('@')) {
    const v = spec.split('@')[1].split(',').map(Number);
    if (v.length !== 4 || !v.every(Number.isFinite)) return `bad start ${spec}`;
    at = [v[0], v[1], v[2], v[3]];
  } else {
    const place = game.map.meta.places.find((p) => p.name === spec);
    const p = place && (game.router as DistrictRouter).node(place.node);
    if (!place || !p) return `no place ${spec}`;
    at = [p[0], p[1], p[2], place.yaw];
  }
  game.setFreeCam(null);
  const body = game.car.body, [x, y, z, yaw] = at;
  body.setTranslation({ x, y: y + 1.2, z }, true);
  body.setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) }, true);
  body.setLinvel({ x: 0, y: 0, z: 0 }, true);
  body.setAngvel({ x: 0, y: 0, z: 0 }, true);
  shiftStart = { x, z, yaw };
  return null;
}

/** Start a shift where shiftAt parked the taxi and drive it naively for `seconds` (or until it ends). */
function shiftGo(seconds: number) {
  const game = g!, car = game.car, body = car.body, fares = game.game, router = game.router as DistrictRouter;
  fares.start(shiftStart!.x, shiftStart!.z, { heading: [Math.sin(shiftStart!.yaw), Math.cos(shiftStart!.yaw)] });
  const f: ShiftResult = shiftResult = { done: false, t: 0, pickups: [], drops: [], late: 0, resets: 0, incidents: 0, crashes: 0, earnings: 0, why: '', trace: [] };
  const held = new Set<string>();
  const hold = (code: string, on: boolean) => {
    if (on === held.has(code)) return;
    if (on) held.add(code); else held.delete(code);
    window.dispatchEvent(new KeyboardEvent(on ? 'keydown' : 'keyup', { code }));
  };
  let route: readonly number[] | null = null, version = -1;
  let pts: number[][] = [], cum: number[] = [], seg = 1;
  let phase = fares.phase, still = 0, reset = 0, backing = 0, tries = 0, logged = 0;
  const finish = (why: string) => {
    f.done = true;
    f.why = why;
    Object.assign(f, { earnings: fares.earnings, incidents: fares.incidents, crashes: fares.crashes });
    for (const c of [...held]) hold(c, false);
  };
  const frame = () => {
    if (f.done) return;
    // The shift's clock, not frames: the page's patched requestAnimationFrame advances the game a
    // step per callback, and this driver's is one of two each frame.
    const dt = fares.elapsed - f.t;
    f.t = fares.elapsed;
    if (fares.phase !== phase) {
      if (fares.phase === 'dropoff') f.pickups.push(round(f.t, 1));
      else if (phase === 'dropoff' && fares.phase === 'pickup') {
        if (fares.completed > f.drops.length) f.drops.push(round(f.t, 1)); else f.late++;
      }
      phase = fares.phase;
    }
    if (fares.phase === 'ended') return finish('shift over');
    if (f.t > seconds) return finish('time');
    if (fares.route !== route || router.version !== version) {
      route = fares.route; version = router.version;
      pts = [];
      for (const id of route) {
        const p = router.node(id);
        if (p) pts.push([p[0], p[2], Math.min(NAIVE_TOP, router.speedOf(id) * NAIVE_PACE), p[1]]);
      }
      pts = curveCap(pts);
      cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      seg = 1;
    }
    const p = body.translation(), v = body.linvel(), speed = Math.hypot(v.x, v.z);
    const n = pts.length;
    if (n < 2) {
      for (const c of [...held]) hold(c, false);
      requestAnimationFrame(frame);
      return;
    }
    let best = Infinity, s = 0;
    for (let i = Math.max(1, seg - 3); i < Math.min(n, seg + 40); i++) {
      const [ax, az] = pts[i - 1], [bx, bz] = pts[i];
      const vx = bx - ax, vz = bz - az, l2 = vx * vx + vz * vz || 1;
      const t = Math.max(0, Math.min(1, ((p.x - ax) * vx + (p.z - az) * vz) / l2));
      const d = Math.hypot(p.x - (ax + vx * t), p.z - (az + vz * t));
      if (d < best) { best = d; s = cum[i - 1] + Math.sqrt(l2) * t; seg = i; }
    }
    const left = cum[n - 1] - s;
    // The slowest point over the next few seconds of road, and slow enough to stop at the ring.
    let want = Math.sqrt(2 * 3 * Math.max(0, left - 4)) + 2;
    for (let i = Math.max(0, seg - 1); i < n && cum[i] < s + speed * 3 + 15; i++) want = Math.min(want, pts[i][2]);
    if (fares.inZone) want = 2;
    const q = car.mesh.quaternion, fx = 2 * (q.x * q.z + q.w * q.y), fz = 1 - 2 * (q.x * q.x + q.y * q.y);
    const ahead = s + LOOKAHEAD + speed * 0.3;
    let i = seg;
    while (i < n - 1 && cum[i] < ahead) i++;
    const k = Math.max(0, Math.min(1, (ahead - cum[i - 1]) / (cum[i] - cum[i - 1] || 1)));
    const tx = pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * k, tz = pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * k;
    const dx = tx - p.x, dz = tz - p.z;
    const err = Math.atan2(dx * -fz + dz * fx, dx * fx + dz * fz);
    // Stuck (a wall, a kerb, a turn too tight): back up with the wheel the other way, as a
    // newcomer would; still stuck after three goes, reset.
    if (backing > 0) backing -= dt;
    hold('KeyW', backing <= 0 && speed < want);
    hold('KeyS', backing > 0 || speed > want + 2);
    hold('KeyD', backing > 0 ? err < 0 : err > 0.025);
    hold('KeyA', backing > 0 ? err > 0 : err < -0.025);
    still = speed < 1 && !fares.inZone && backing <= 0 ? still + dt : 0;
    if (speed > 5) tries = 0;
    if (reset > 0) { reset -= dt; if (reset <= 0) hold('KeyR', false); }
    else if (still > 1.5 && tries < 3) { backing = 1.5; still = 0; tries++; }
    else if (still > 1.5) { hold('KeyR', true); reset = 0.1; still = 0; tries = 0; f.resets++; }
    if (f.t - logged >= 1) {
      logged = f.t;
      f.trace.push([round(f.t, 1), Math.round(p.x), Math.round(p.z), fares.phase === 'dropoff' ? 1 : 0, round(speed, 1), Math.round(left), fares.incidents, round(fares.earnings, 2), fares.strikeFines.length]);
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
