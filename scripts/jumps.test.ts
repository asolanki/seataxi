// Jump grading and pricing (src/jumps.ts): `pnpm test`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CarTelemetry } from '../src/car.ts';
import { JumpTracker, jumpValue, type Jump } from '../src/jumps.ts';

const STEP = 1 / 60;
const tel = (): CarTelemetry => ({
  speed: 25, forwardSpeed: 25, throttle: 0, braking: false, boosting: false, drifting: false, slipSpeed: 0, slipAngle: 0, grounded: 4, rear: [], torque: 0,
  airTime: 0, wheelSpin: 0, scrape: 0, landings: 0, landSpeed: 0, landAt: { x: 0, y: 0, z: 0 }, landIn: 0,
});

/** Drive `ground` s, fly a parabola of `hang` s, then touch down: `wheels` per landing step until all four are down. */
function jump(tracker: JumpTracker, t: CarTelemetry, hang: number, opts: { ground?: number; wheels?: number[]; slip?: number } = {}) {
  let x = 0;
  const z = 0;
  for (let s = 0; s < (opts.ground ?? 0.5); s += STEP) { t.grounded = 4; t.airTime = 0; tracker.step(STEP, t, (x += 25 * STEP), 0, z, 1, 0); }
  const vy = (12 * hang) / 2;
  t.airTime = 0;
  for (let a = STEP; a <= hang + 1e-9; a += STEP) {
    t.grounded = 0;
    t.airTime = a;
    t.landIn = hang - a;
    tracker.step(STEP, t, (x += 25 * STEP), vy * a - 6 * a * a, z, 1, 0);
  }
  t.slipAngle = opts.slip ?? 0;
  for (const w of [...(opts.wheels ?? [4]), ...Array(30).fill(4)]) {
    t.grounded = w;
    t.airTime = 0;
    tracker.step(STEP, t, (x += 25 * STEP), 0, z, 1, 0);
  }
  t.slipAngle = 0;
}

const priced = () => new JumpTracker((j) => jumpValue(j, 1));
const taken = (tracker: JumpTracker) => {
  const out: Jump[] = [];
  for (let j = tracker.take(); j; j = tracker.take()) out.push(j);
  return out;
};

test('a level landing pointing down the road is clean and pays double a crooked one', () => {
  const clean = priced();
  jump(clean, tel(), 1.2);
  const crooked = priced();
  jump(crooked, tel(), 1.2, { wheels: [2, 2, 2, 2, 2, 2, 2, 2, 3, 3] });
  const [a] = taken(clean);
  const [b] = taken(crooked);
  assert.equal(a.clean, true);
  assert.equal(b.clean, false);
  assert.ok(Math.abs(a.value - 2 * b.value) < 1e-9);
  const sideways = priced();
  jump(sideways, tel(), 1.2, { slip: 0.6 });
  assert.equal(taken(sideways)[0].clean, false);
});

test('a jump grows faster than its hang time, and a hop is not a jump', () => {
  const tracker = priced();
  const t = tel();
  jump(tracker, t, 0.2);
  assert.deepEqual(taken(tracker), []);
  jump(tracker, t, 1, { ground: 5 });
  jump(tracker, t, 2, { ground: 5 });
  const [one, two] = taken(tracker);
  assert.ok(two.value > 2.5 * one.value);
  assert.ok(Math.abs(two.hang - 2) < 0.02);
});

test('jumps back to back chain; a crash on landing voids the jump and the chain', () => {
  const tracker = priced();
  const t = tel();
  jump(tracker, t, 1);
  jump(tracker, t, 1, { ground: 0.5 });
  assert.deepEqual(taken(tracker).map((j) => j.chain), [1, 2]);
  jump(tracker, t, 1, { ground: 4 });
  assert.equal(taken(tracker)[0].chain, 1);
  jump(tracker, t, 1, { ground: 0.5 });
  tracker.crash();
  assert.deepEqual(taken(tracker), []);
  jump(tracker, t, 1, { ground: 0.5 });
  assert.equal(taken(tracker)[0].chain, 1);
});

test('every graded jump is a moment for the reel', () => {
  const tracker = priced();
  const seen: string[] = [];
  tracker.onMoment = (m) => seen.push(m.kind);
  jump(tracker, tel(), 1.5);
  taken(tracker);
  assert.equal(tracker.moments.length, 1);
  assert.equal(tracker.moments[0].duration > 1.4, true);
  assert.deepEqual(seen, ['jump']);
});
