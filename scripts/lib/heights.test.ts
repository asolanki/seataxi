// Unit tests for the road-height solver: node --import tsx --test scripts/lib/heights.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { solveHeights, type Profile } from './heights.ts';

/** A straight profile of n stations `step` m apart. */
function line(n: number, step: number, target: (s: number) => number, extra: Partial<Profile> = {}): Profile {
  const s = Float64Array.from({ length: n }, (_, i) => i * step);
  return { s, target: s.map(target), weight: new Float64Array(n).fill(1), stiff: 0, ...extra };
}

const bendOf = (s: Float64Array, h: Float64Array, i: number) => {
  const d1 = s[i] - s[i - 1];
  const d2 = s[i + 1] - s[i];
  return (2 * ((h[i + 1] - h[i]) / d2 - (h[i] - h[i - 1]) / d1)) / (d1 + d2);
};

test('a ground road with nothing else on it follows smooth ground', () => {
  const ground = (s: number) => 40 + 0.05 * s + 2 * Math.sin(s / 60);
  const { heights, converged } = solveHeights({ profiles: [line(101, 3, ground, { stiff: 50 })], joins: [], relations: [] });
  assert.ok(converged);
  for (let i = 5; i < 96; i++) assert.ok(Math.abs(heights[0][i] - ground(i * 3)) < 0.05, `station ${i}: ${heights[0][i]} vs ${ground(i * 3)}`);
});

test('bumps shorter than the smoothing length are smoothed away', () => {
  // A 0.5 m kerb-like bump 6 m long on flat ground.
  const ground = (s: number) => (s >= 150 && s < 156 ? 50.5 : 50);
  const { heights } = solveHeights({ profiles: [line(101, 3, ground, { stiff: 8000 })], joins: [], relations: [] });
  const peak = Math.max(...heights[0]);
  assert.ok(peak < 50.15, `peak ${peak}`);
});

test('joined stations share one height', () => {
  const a = line(21, 3, () => 10);
  const b = line(21, 3, () => 14);
  const { heights } = solveHeights({ profiles: [a, b], joins: [[{ p: 0, i: 20 }, { p: 1, i: 0 }]], relations: [] });
  assert.equal(heights[0][20], heights[1][0]);
  assert.ok(Math.abs(heights[0][20] - 12) < 0.2);
});

test('the grade limit holds where the ground is steeper', () => {
  // A 3 m cliff in the ground; the road may climb at most 10%.
  const ground = (s: number) => (s < 60 ? 0 : 3);
  const { heights, primal } = solveHeights({ profiles: [line(41, 3, ground, { grade: 0.1, stiff: 10 })], joins: [], relations: [] });
  assert.ok(primal < 5e-3, `primal ${primal}`);
  for (let i = 1; i < 41; i++) assert.ok(Math.abs(heights[0][i] - heights[0][i - 1]) / 3 <= 0.1 + 5e-3);
});

test('a deck clears a road beneath with a bounded bend', () => {
  // A deck 120 m long, both ends on the ground at 50 m, must stand 6.2 m over a road at 48 m in its middle.
  const n = 41;
  const deck = line(n, 3, () => 50, { weight: new Float64Array(n), stiff: 1 });
  deck.weight[0] = deck.weight[n - 1] = 1e4;
  deck.bend = 1 / 400;
  const under = line(11, 3, () => 48);
  under.weight.fill(1e4);
  const { heights, primal } = solveHeights({
    profiles: [deck, under],
    joins: [],
    relations: [{ terms: [{ ref: { p: 0, i: 20 }, c: 1 }, { ref: { p: 1, i: 5 }, c: -1 }], lo: 6.2, hi: Infinity }],
  });
  assert.ok(primal < 5e-3, `primal ${primal}`);
  assert.ok(heights[0][20] - heights[1][5] >= 6.2 - 5e-3);
  for (let i = 1; i < n - 1; i++) assert.ok(Math.abs(bendOf(deck.s, heights[0], i)) <= 1 / 400 + 1e-4);
});

test('where the street above cannot bend enough, the covered road below gives way', () => {
  // A street on the ground at 50 m crosses over a covered freeway (the ground over it is wrong, so
  // it is weakly held) that the bare earth puts at 47 m. With 6.2 m of clearance and a gentle bend
  // limit on the street, the freeway sinks instead of the street humping.
  const street = line(41, 3, () => 50, { stiff: 1, bend: 1 / 1000 });
  street.weight.fill(10);
  const freeway = line(41, 3, () => 47, { stiff: 1, bend: 1 / 1000 });
  freeway.weight.fill(0.01);
  freeway.weight[0] = freeway.weight[40] = 100;
  const { heights, primal } = solveHeights({
    profiles: [street, freeway],
    joins: [],
    relations: [{ terms: [{ ref: { p: 0, i: 20 }, c: 1 }, { ref: { p: 1, i: 20, t: 0.5 }, c: -1 }], lo: 6.2, hi: Infinity }],
  });
  assert.ok(primal < 5e-3, `primal ${primal}`);
  const below = (heights[1][20] + heights[1][21]) / 2;
  assert.ok(heights[0][20] - below >= 6.2 - 5e-3);
  assert.ok(Math.abs(heights[0][20] - 50) < 0.6, `street at ${heights[0][20]}`);
  assert.ok(below < 44.5, `freeway at ${below}`);
});

test('a soft relation pulls two overlapping roads together', () => {
  const a = line(11, 3, () => 10);
  const b = line(11, 3, () => 11);
  const relations = Array.from({ length: 11 }, (_, i) => ({ terms: [{ ref: { p: 0, i }, c: 1 }, { ref: { p: 1, i }, c: -1 }], lo: 0, hi: 0, weight: 100 }));
  const { heights } = solveHeights({ profiles: [a, b], joins: [], relations });
  for (let i = 0; i < 11; i++) assert.ok(Math.abs(heights[0][i] - heights[1][i]) < 0.05);
});

test('the sparse factorisation solves a grid of coupled stations', async () => {
  const { Cholesky, dissect } = await import('./heights-sparse.ts');
  // A 30 x 30 grid Laplacian plus a diagonal: SPD, with fill under any order.
  const side = 30;
  const n = side * side;
  const cols: number[][] = Array.from({ length: n }, () => []);
  const vals: number[][] = Array.from({ length: n }, () => []);
  const adjacency: number[][] = Array.from({ length: n }, () => []);
  for (let r = 0; r < side; r++) {
    for (let c = 0; c < side; c++) {
      const i = r * side + c;
      cols[i].push(i);
      vals[i].push(4.5);
      for (const j of [c > 0 ? i - 1 : -1, r > 0 ? i - side : -1]) {
        if (j < 0) continue;
        cols[i].push(j);
        vals[i].push(-1);
        adjacency[i].push(j);
        adjacency[j].push(i);
      }
    }
  }
  const colPtr = new Int32Array(n + 1);
  for (let j = 0; j < n; j++) colPtr[j + 1] = colPtr[j] + cols[j].length;
  const pattern = { n, colPtr, row: Int32Array.from(cols.flat()), val: Float64Array.from(vals.flat()) };
  const x = Float64Array.from({ length: n }, (_, i) => i % side);
  const z = Float64Array.from({ length: n }, (_, i) => Math.floor(i / side));
  const chol = new Cholesky(pattern, dissect(x, z, adjacency.map((a) => Int32Array.from(a))));
  assert.equal(chol.factor(pattern.val), 0);
  const truth = Float64Array.from({ length: n }, (_, i) => Math.sin(i));
  // b = K·truth
  const b = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    for (let p = colPtr[j]; p < colPtr[j + 1]; p++) {
      const i = pattern.row[p];
      b[i] += pattern.val[p] * truth[j];
      if (i !== j) b[j] += pattern.val[p] * truth[i];
    }
  }
  const out = new Float64Array(n);
  chol.solve(b, out);
  for (let i = 0; i < n; i++) assert.ok(Math.abs(out[i] - truth[i]) < 1e-9);
});
