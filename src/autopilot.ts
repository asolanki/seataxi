/**
 * The autopilot: drives the taxi along a street polyline on its own. The frame benchmark
 * (scripts/bench) drives its repeatable routes with it, and the career's last promotion hands it
 * the car for one lap of the block while you watch (blockLap).
 */
import type { Car } from './car';
import type { DriveInput } from './input';
import type { Router } from './routing';

/** The physics step the controls are read at (main.ts). */
const STEP = 1 / 60;

/** Where the traffic is: calls `visit` with each live car's plan position (Traffic.cars). */
export interface TrafficView { cars(visit: (x: number, z: number) => void): void }

/**
 * Follows a polyline with pure pursuit; slows for the corners and the traffic ahead; backs out when
 * wedged. Cheap by design: it runs inside the measured physics section every step.
 */
export class Autopilot {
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
  /** Scratch for the traffic scan (no closure allocated per step). */
  private target = 0;
  private px = 0;
  private pz = 0;
  private fx = 0;
  private fz = 0;
  private readonly ahead = (x: number, z: number) => {
    const ox = x - this.px, oz = z - this.pz;
    const along = ox * this.fx + oz * this.fz;
    if (along < 2 || along > 45 || Math.abs(ox * this.fz - oz * this.fx) > 2.2) return;
    this.target = Math.min(this.target, Math.sqrt(6 * Math.max(0, along - 7)));
  };

  constructor(points: [number, number][], private readonly vmax: number, private readonly traffic: TrafficView) {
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

  /** At the end of the line (braking to a stop there). */
  get arrived(): boolean {
    return this.s >= this.length - 4;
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
    if (this.arrived) {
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
      this.target = target;
      this.px = p.x; this.pz = p.z; this.fx = fx; this.fz = fz;
      this.traffic.cars(this.ahead);
      target = this.target;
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

/** The lap's search goes no further than this much street from the start. */
const LAP_REACH = 1500;
/** Nodes tried as the lap's start, nearest first, when the given one closes no lap (a dead end, a park drive). */
const LAP_STARTS = 300;

/**
 * Once around the block from street node `start`, or from the nearest node to it from which a lap
 * closes (`node`: where the lap starts and ends). See lapFrom.
 */
export function blockLap(router: Router, start: number, fx: number, fz: number): { node: number; points: [number, number][]; closed: boolean } {
  const seen = new Set([start]);
  const queue = [start];
  let node = start;
  let lap = lapFrom(router, start, fx, fz);
  for (let i = 0; !lap.closed && i < queue.length && i < LAP_STARTS; i++) {
    for (const n of streets(router, queue[i])) {
      if (seen.has(n)) continue;
      seen.add(n);
      queue.push(n);
    }
    if (i) lap = lapFrom(router, node = queue[i], fx, fz);
  }
  return { node: lap.closed ? node : start, ...(lap.closed ? lap : lapFrom(router, start, fx, fz)) };
}

/** The hops out of `a` onto loaded streets: never a jump across a district that is not in. */
function streets(router: Router, a: number): number[] {
  return router.neighbours(a).filter((b) => router.isLoaded(router.districtOf(b)));
}

/**
 * Once around the block from street node `start`, setting off along the hop closest to heading
 * (fx, fz): the quickest way back to `start` (hops costed like the router's, length over the
 * mean of their ends' speeds, so it keeps to proper streets) that doesn't turn straight back.
 * One-way streets are respected: the graph's hops are directed. Returns plan points from start
 * to start, or just the first hop when no lap closes within LAP_REACH.
 */
function lapFrom(router: Router, start: number, fx: number, fz: number): { points: [number, number][]; closed: boolean; length: number } {
  const at = (n: number) => router.node(n)!;
  const hop = (a: number, b: number) => Math.hypot(at(b)[0] - at(a)[0], at(b)[2] - at(a)[2]);
  const s = at(start);
  let cur = -1;
  let best = -Infinity;
  for (const n of streets(router, start)) {
    const along = ((at(n)[0] - s[0]) * fx + (at(n)[2] - s[2]) * fz) / (hop(start, n) || 1);
    if (along > best) { best = along; cur = n; }
  }
  const startPoint: [number, number] = [s[0], s[2]];
  if (cur < 0) return { points: [startPoint], closed: false, length: 0 };
  // Dijkstra from the first hop back to the start, without the hop straight back. The search is
  // small (a few blocks), so the open set is a plain array scanned for its minimum.
  const time = new Map<number, number>([[cur, 0]]);
  const dist = new Map<number, number>([[cur, hop(start, cur)]]);
  const from = new Map<number, number>();
  const done = new Set<number>();
  const open = [cur];
  while (open.length && !done.has(start)) {
    let k = 0;
    for (let i = 1; i < open.length; i++) if (time.get(open[i])! < time.get(open[k])!) k = i;
    const a = open[k];
    open[k] = open[open.length - 1];
    open.pop();
    if (done.has(a)) continue;
    done.add(a);
    for (const b of streets(router, a)) {
      if ((a === cur && b === start) || done.has(b)) continue;
      const d = dist.get(a)! + hop(a, b);
      if (d > LAP_REACH) continue;
      const t = time.get(a)! + hop(a, b) / Math.max(1, (router.speedOf(a) + router.speedOf(b)) / 2);
      if (t < (time.get(b) ?? Infinity)) { time.set(b, t); dist.set(b, d); from.set(b, a); open.push(b); }
    }
  }
  const c = at(cur);
  if (!done.has(start)) return { points: [startPoint, [c[0], c[2]]], closed: false, length: hop(start, cur) };
  const nodes = [start];
  for (let n = start; n !== cur;) nodes.push(n = from.get(n)!);
  nodes.push(start);
  nodes.reverse();
  return { points: nodes.map((n): [number, number] => [at(n)[0], at(n)[2]]), closed: true, length: dist.get(start)! };
}
