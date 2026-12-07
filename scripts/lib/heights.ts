/**
 * Road heights: one solve over the whole road network.
 *
 * Every road is a profile: its height at each station along the centreline. The heights minimise
 *
 *     sum over profiles of  ∫ weight·(h − target)² ds  +  ∫ stiff·h''² ds   (+ soft relations)
 *
 * subject to hard limits: per-station bounds, the profile's grade |h'| and bend |h''| (a car at
 * design speed v feels v²·h'' of vertical acceleration), and linear relations between stations of
 * any profiles (a deck end lying on a street's side, the clearance where one road passes over
 * another). Stations of different profiles that are one point (a junction, a joint between two
 * OSM ways) are one unknown: they cannot step.
 *
 * It is a convex quadratic program. Every limit may give way at a price per metre (an exact
 * penalty: when the limits can all hold, they do), so a network whose limits conflict still has an
 * answer and says where. It is solved by a primal-dual interior-point method (Mehrotra's
 * predictor-corrector; Nocedal & Wright, Numerical Optimization, ch. 16.6) whose Newton systems
 * are factorised by a sparse Cholesky in nested-dissection order (heights-sparse.ts).
 * Nothing here knows about maps: scripts/lib/heights-roads.ts builds the problem from the roads.
 */
import { Cholesky, dissect } from './heights-sparse.ts';

export interface Profile {
  /** Arc length (m) at each station, ascending. */
  s: Float64Array;
  /** Preferred height at each station (the bare earth, for a ground road). */
  target: Float64Array;
  /** Pull toward `target` per metre of road (1/m³ in height units; 0: free). */
  weight: Float64Array;
  /** Bending stiffness: the cost of ∫ h''² ds. With weight w, wavelengths below about 2π·(stiff/w)^¼ m are smoothed away. */
  stiff: number;
  /** Hard bounds per station (absent or ±Infinity: none). */
  lower?: Float64Array;
  upper?: Float64Array;
  /** Hard limit on |h'| (m per m), per profile; absent: none. */
  grade?: number;
  /** Hard limit on |h''| (1/m), per station or per profile; absent: none. */
  bend?: number | Float64Array;
  /** Each station's x, z (interleaved), so the solve can order the network by place; absent: by arc length. */
  at?: Float64Array;
}

/** A station of a profile, or a point `t` of the way from station i to i+1. */
export interface Ref {
  p: number;
  i: number;
  t?: number;
}

/**
 * Σ c·h(ref) within [lo, hi]; with `weight` it is soft instead: weight·(Σ c·h − lo)², and needs
 * lo === hi. `penalty` overrides SolveOptions.penalty.relation for this one.
 */
export interface Relation {
  terms: { ref: Ref; c: number }[];
  lo: number;
  hi: number;
  weight?: number;
  penalty?: number;
}

export interface Problem {
  profiles: Profile[];
  /** Pairs of stations that are one point and share one height. */
  joins: [Ref, Ref][];
  relations: Relation[];
}

export interface Violation {
  kind: 'bound' | 'grade' | 'bend' | 'relation';
  /** The profile and station (bound, grade, bend) or the relation's index. */
  p: number;
  i: number;
  /** How far outside its limits (m, on the unit-norm row). */
  by: number;
}

export interface Solution {
  heights: Float64Array[];
  iterations: number;
  /** Largest constraint violation left (m, on unit-norm rows). */
  primal: number;
  converged: boolean;
  /** The worst violations left, worst first: limits that could not all hold at once. */
  violations: Violation[];
}

export interface SolveOptions {
  maxIterations?: number;
  /** A limit left further outside its bounds than this (m, on unit-norm rows) is reported. */
  tolerance?: number;
  /**
   * What a metre of violation costs, per kind of limit, relative to the objective's largest
   * curvature term: limits that cannot all hold give way in this order (cheapest first) rather
   * than leaving the solve without an answer.
   */
  penalty?: { bound: number; grade: number; bend: number; relation: number };
  log?: (line: string) => void;
}

/** Compressed sparse rows. */
interface Csr {
  rows: number;
  ptr: Int32Array;
  col: Int32Array;
  val: Float64Array;
}

/** A sparse matrix built from (row, col, value) triplets; duplicates add. */
class Triplets {
  r: number[] = [];
  c: number[] = [];
  v: number[] = [];
  add(r: number, c: number, v: number) {
    if (v === 0) return;
    this.r.push(r);
    this.c.push(c);
    this.v.push(v);
  }
  csr(rows: number): Csr {
    const count = new Int32Array(rows + 1);
    for (const r of this.r) count[r + 1]++;
    for (let i = 0; i < rows; i++) count[i + 1] += count[i];
    const at = count.slice(0, rows);
    const col = new Int32Array(this.r.length);
    const val = new Float64Array(this.r.length);
    for (let k = 0; k < this.r.length; k++) {
      const j = at[this.r[k]]++;
      col[j] = this.c[k];
      val[j] = this.v[k];
    }
    // Sort each row by column and merge duplicates.
    const ptr = new Int32Array(rows + 1);
    let w = 0;
    for (let r = 0; r < rows; r++) {
      const a = count[r];
      const b = count[r + 1];
      const order = Array.from({ length: b - a }, (_, k) => a + k).sort((p, q) => col[p] - col[q]);
      const cs = order.map((k) => col[k]);
      const vs = order.map((k) => val[k]);
      ptr[r] = w;
      for (let k = 0; k < cs.length; k++) {
        if (k > 0 && cs[k] === cs[k - 1]) val[w - 1] += vs[k];
        else {
          col[w] = cs[k];
          val[w] = vs[k];
          w++;
        }
      }
    }
    ptr[rows] = w;
    return { rows, ptr, col: col.slice(0, w), val: val.slice(0, w) };
  }
}

function mulAdd(m: Csr, x: Float64Array, out: Float64Array, scale = 1) {
  for (let r = 0; r < m.rows; r++) {
    let sum = 0;
    for (let k = m.ptr[r]; k < m.ptr[r + 1]; k++) sum += m.val[k] * x[m.col[k]];
    out[r] += scale * sum;
  }
}

const normInf = (a: Float64Array) => {
  let m = 0;
  for (const v of a) m = Math.max(m, Math.abs(v));
  return m;
};

/**
 * Bend coefficients at station i (1 ≤ i ≤ n−2): h''(s_i) ≈ a·h[i−1] + b·h[i] + c·h[i+1], with
 * station spacings taken as at least `spacing` (m).
 */
function bendAt(s: Float64Array, i: number, spacing = 1e-3): [number, number, number] {
  const d1 = Math.max(spacing, s[i] - s[i - 1]);
  const d2 = Math.max(spacing, s[i + 1] - s[i]);
  const a = 2 / (d1 * (d1 + d2));
  const c = 2 / (d2 * (d1 + d2));
  return [a, -a - c, c];
}

/**
 * The bending cost reads stations closer than this (m) as this far apart. OSM puts nodes a few
 * centimetres apart; their curvature terms (∝ spacing⁻³) would otherwise be the objective's
 * largest by orders of magnitude, and with the objective scaled to its largest term, a profile
 * held only weakly to its target (a covered freeway) would sit wherever the barrier left it.
 */
const BEND_SPACING = 2;

export function solveHeights(problem: Problem, options: SolveOptions = {}): Solution {
  const { profiles, joins, relations } = problem;
  const maxIterations = options.maxIterations ?? 100;
  const tolerance = options.tolerance ?? 2e-3;
  const penalty = options.penalty ?? { bound: 1e3, grade: 1e2, bend: 1e2, relation: 1e3 };

  // Unknowns: one per station, joined stations merged.
  const base = new Int32Array(profiles.length + 1);
  profiles.forEach((p, k) => (base[k + 1] = base[k] + p.s.length));
  const stations = base[profiles.length];
  const parent = new Int32Array(stations).map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  for (const [a, b] of joins) {
    const ra = find(base[a.p] + a.i);
    const rb = find(base[b.p] + b.i);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  }
  const unknown = new Int32Array(stations);
  let n = 0;
  const firstOf = new Int32Array(stations).fill(-1);
  for (let i = 0; i < stations; i++) {
    const r = find(i);
    if (firstOf[r] < 0) firstOf[r] = n++;
    unknown[i] = firstOf[r];
  }
  const v = (p: number, i: number) => unknown[base[p] + i];
  /** The unknowns and coefficients of a reference. */
  const expand = (ref: Ref, c: number): [number, number][] => {
    const t = ref.t ?? 0;
    if (t <= 0) return [[v(ref.p, ref.i), c]];
    if (t >= 1) return [[v(ref.p, ref.i + 1), c]];
    return [[v(ref.p, ref.i), c * (1 - t)], [v(ref.p, ref.i + 1), c * t]];
  };

  // Objective ½xᵀPx + qᵀx.
  const P = new Triplets();
  const q = new Float64Array(n);
  const start = new Float64Array(n);
  const startWeight = new Float64Array(n);
  profiles.forEach((p, k) => {
    const m = p.s.length;
    for (let i = 0; i < m; i++) {
      const ds = (p.s[Math.min(m - 1, i + 1)] - p.s[Math.max(0, i - 1)]) / 2 || 1;
      const w = p.weight[i] * ds;
      const x = v(k, i);
      if (w > 0) {
        P.add(x, x, 2 * w);
        q[x] -= 2 * w * p.target[i];
      }
      start[x] += p.target[i] * (w + 1e-9);
      startWeight[x] += w + 1e-9;
    }
    if (p.stiff > 0) {
      for (let i = 1; i < m - 1; i++) {
        const coef = bendAt(p.s, i, BEND_SPACING);
        const ds = (p.s[i + 1] - p.s[i - 1]) / 2;
        const ids = [v(k, i - 1), v(k, i), v(k, i + 1)];
        for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) P.add(ids[a], ids[b], 2 * p.stiff * ds * coef[a] * coef[b]);
      }
    }
  });
  for (const rel of relations) {
    if (rel.weight === undefined) continue;
    const terms = rel.terms.flatMap((t) => expand(t.ref, t.c));
    for (const [a, ca] of terms) {
      for (const [b, cb] of terms) P.add(a, b, 2 * rel.weight * ca * cb);
      q[a] -= 2 * rel.weight * rel.lo * ca;
    }
  }
  const Pm = P.csr(n);
  // Scale the objective so its largest curvature term is 1: ρ and the penalties are then relative to it.
  let pScale = 0;
  for (let r = 0; r < n; r++) for (let k = Pm.ptr[r]; k < Pm.ptr[r + 1]; k++) if (Pm.col[k] === r) pScale = Math.max(pScale, Pm.val[k]);
  pScale = Math.max(1e-12, pScale);
  for (let k = 0; k < Pm.val.length; k++) Pm.val[k] /= pScale;
  for (let i = 0; i < n; i++) q[i] /= pScale;

  // Constraints l ≤ Ax ≤ u, each row scaled to unit norm.
  const A = new Triplets();
  const lo: number[] = [];
  const hi: number[] = [];
  const cost: number[] = [];
  const info: Violation[] = [];
  const row = (terms: [number, number][], l: number, u: number, price: number, at: Omit<Violation, 'by'>) => {
    const merged = new Map<number, number>();
    for (const [x, c] of terms) merged.set(x, (merged.get(x) ?? 0) + c);
    let norm = 0;
    for (const c of merged.values()) norm += c * c;
    norm = Math.sqrt(norm);
    if (norm < 1e-12) return;
    const r = lo.length;
    for (const [x, c] of merged) A.add(r, x, c / norm);
    lo.push(l / norm);
    hi.push(u / norm);
    cost.push(price);
    info.push({ ...at, by: 0 });
  };
  profiles.forEach((p, k) => {
    const m = p.s.length;
    for (let i = 0; i < m; i++) {
      const l = p.lower?.[i] ?? -Infinity;
      const u = p.upper?.[i] ?? Infinity;
      if (l > -Infinity || u < Infinity) row([[v(k, i), 1]], l, u, penalty.bound, { kind: 'bound', p: k, i });
    }
    if (p.grade !== undefined) {
      for (let i = 1; i < m; i++) {
        const d = Math.max(1e-3, p.s[i] - p.s[i - 1]);
        row([[v(k, i), 1 / d], [v(k, i - 1), -1 / d]], -p.grade, p.grade, penalty.grade, { kind: 'grade', p: k, i });
      }
    }
    if (p.bend !== undefined) {
      for (let i = 1; i < m - 1; i++) {
        const limit = typeof p.bend === 'number' ? p.bend : p.bend[i];
        if (!Number.isFinite(limit)) continue;
        const [a, b, c] = bendAt(p.s, i);
        row([[v(k, i - 1), a], [v(k, i), b], [v(k, i + 1), c]], -limit, limit, penalty.bend, { kind: 'bend', p: k, i });
      }
    }
  });
  relations.forEach((rel, index) => {
    if (rel.weight === undefined) row(rel.terms.flatMap((t) => expand(t.ref, t.c)), rel.lo, rel.hi, rel.penalty ?? penalty.relation, { kind: 'relation', p: index, i: 0 });
  });
  const rows = lo.length;
  const Am = A.csr(rows);
  const l = Float64Array.from(lo);
  const u = Float64Array.from(hi);

  // One-sided rows g·x ≥ h: a row's lower limit as is, its upper limit negated. Each may give way
  // by e ≥ 0 at its cost per metre (an exact penalty: e is 0 whenever the limits can all hold).
  const gRow: number[] = [];
  const gSign: number[] = [];
  const gH: number[] = [];
  const gCost: number[] = [];
  for (let r = 0; r < rows; r++) {
    if (l[r] > -Infinity) {
      gRow.push(r); gSign.push(1); gH.push(l[r]); gCost.push(cost[r]);
    }
    if (u[r] < Infinity) {
      gRow.push(r); gSign.push(-1); gH.push(-u[r]); gCost.push(cost[r]);
    }
  }
  const m = gRow.length;
  const h = Float64Array.from(gH);
  const M = Float64Array.from(gCost);
  /** out = G·vec */
  const mulG = (vec: Float64Array, out: Float64Array) => {
    for (let j = 0; j < m; j++) {
      const r = gRow[j];
      let sum = 0;
      for (let k = Am.ptr[r]; k < Am.ptr[r + 1]; k++) sum += Am.val[k] * vec[Am.col[k]];
      out[j] = gSign[j] * sum;
    }
  };
  /** out += Gᵀ·vec */
  const mulGT = (vec: Float64Array, out: Float64Array) => {
    for (let j = 0; j < m; j++) {
      const r = gRow[j];
      const s = gSign[j] * vec[j];
      if (s === 0) continue;
      for (let k = Am.ptr[r]; k < Am.ptr[r + 1]; k++) out[Am.col[k]] += Am.val[k] * s;
    }
  };

  // The Newton system's matrix K = P + Gᵀ·diag(1/D)·G + δI: its pattern (upper triangle by
  // columns) once, and where each value comes from.
  const DELTA = 1e-9;
  const entries = new Map<number, number>();
  const slot = (i: number, j: number) => {
    const a = Math.min(i, j);
    const b = Math.max(i, j);
    const key = b * n + a;
    let s = entries.get(key);
    if (s === undefined) entries.set(key, (s = entries.size));
    return s;
  };
  for (let i = 0; i < n; i++) slot(i, i);
  const pSlot = new Int32Array(Pm.val.length).fill(-1);
  for (let r = 0; r < n; r++) for (let k = Pm.ptr[r]; k < Pm.ptr[r + 1]; k++) if (Pm.col[k] >= r) pSlot[k] = slot(r, Pm.col[k]);
  /** Per A row, the slots of its term pairs (a ≤ b in term order) and their coefficient products. */
  const pairPtr = new Int32Array(rows + 1);
  for (let r = 0; r < rows; r++) {
    const t = Am.ptr[r + 1] - Am.ptr[r];
    pairPtr[r + 1] = pairPtr[r] + (t * (t + 1)) / 2;
  }
  const pairSlot = new Int32Array(pairPtr[rows]);
  const pairCoef = new Float64Array(pairPtr[rows]);
  for (let r = 0; r < rows; r++) {
    let q = pairPtr[r];
    for (let a = Am.ptr[r]; a < Am.ptr[r + 1]; a++) {
      for (let b = a; b < Am.ptr[r + 1]; b++) {
        pairSlot[q] = slot(Am.col[a], Am.col[b]);
        pairCoef[q] = Am.val[a] * Am.val[b];
        q++;
      }
    }
  }
  const nnz = entries.size;
  const colCount = new Int32Array(n + 1);
  for (const key of entries.keys()) colCount[Math.floor(key / n) + 1]++;
  for (let j = 0; j < n; j++) colCount[j + 1] += colCount[j];
  const colAt = colCount.slice(0, n);
  const kRow = new Int32Array(nnz);
  const slotPos = new Int32Array(nnz);
  for (const [key, s] of entries) {
    const col = Math.floor(key / n);
    const p = colAt[col]++;
    kRow[p] = key - col * n;
    slotPos[s] = p;
  }
  entries.clear();
  const adjacency: number[][] = Array.from({ length: n }, () => []);
  for (let j = 0; j < n; j++) {
    for (let p = colCount[j]; p < colCount[j + 1]; p++) {
      const i = kRow[p];
      if (i === j) continue;
      adjacency[i].push(j);
      adjacency[j].push(i);
    }
  }
  // Positions for the ordering: the profile's own, else its arc length on a row of its own.
  const px = new Float64Array(n);
  const pz = new Float64Array(n);
  profiles.forEach((p, k) => {
    for (let i = 0; i < p.s.length; i++) {
      px[v(k, i)] = p.at ? p.at[2 * i] : p.s[i];
      pz[v(k, i)] = p.at ? p.at[2 * i + 1] : k * 1e5;
    }
  });
  const chol = new Cholesky({ n, colPtr: colCount, row: kRow, val: new Float64Array(nnz) }, dissect(px, pz, adjacency.map((a) => Int32Array.from(a))));
  const kVal = new Float64Array(nnz);
  const assemble = (dinv: Float64Array) => {
    kVal.fill(0);
    for (let i = 0; i < n; i++) kVal[slotPos[i]] += DELTA;
    for (let k = 0; k < Pm.val.length; k++) if (pSlot[k] >= 0) kVal[slotPos[pSlot[k]]] += Pm.val[k];
    for (let j = 0; j < m; j++) {
      const r = gRow[j];
      const d = dinv[j];
      for (let q = pairPtr[r]; q < pairPtr[r + 1]; q++) kVal[slotPos[pairSlot[q]]] += d * pairCoef[q];
    }
    return chol.factor(kVal);
  };
  options.log?.(`heights: ${n} unknowns, ${m} limits, K ${nnz} terms, L ${chol.size} terms`);

  // Mehrotra predictor-corrector over x, the slacks w = Gx − h + e ≥ 0, the give e ≥ 0, and their duals λ, ν.
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = start[i] / startWeight[i];
  const gx = new Float64Array(m);
  mulG(x, gx);
  const e = new Float64Array(m);
  const w = new Float64Array(m);
  const lam = new Float64Array(m);
  const nu = new Float64Array(m);
  for (let j = 0; j < m; j++) {
    const g = gx[j] - h[j];
    e[j] = Math.max(1, 1 - g);
    w[j] = g + e[j];
    lam[j] = Math.min(1, M[j] / 2);
    nu[j] = Math.max(1e-3, M[j] - lam[j]);
  }
  const rd = new Float64Array(n);
  const rp = new Float64Array(m);
  const re = new Float64Array(m);
  const dinv = new Float64Array(m);
  const rhsL = new Float64Array(m);
  const scaled = new Float64Array(m);
  const rhsX = new Float64Array(n);
  const dx = new Float64Array(n);
  const dl = new Float64Array(m);
  const dw = new Float64Array(m);
  const de = new Float64Array(m);
  const dn = new Float64Array(m);
  const gdx = new Float64Array(m);
  const affW = new Float64Array(m);
  const affL = new Float64Array(m);
  const affE = new Float64Array(m);
  const affN = new Float64Array(m);
  const tolerance2 = tolerance * 1e-3;
  /** Solve the Newton system for complementarity targets rw = wλ − …, rn = eν − … */
  const newton = (rw: (j: number) => number, rn: (j: number) => number) => {
    for (let j = 0; j < m; j++) rhsL[j] = -rp[j] + (e[j] / nu[j]) * re[j] + rn(j) / nu[j] - rw(j) / lam[j];
    for (let i = 0; i < n; i++) rhsX[i] = -rd[i];
    for (let j = 0; j < m; j++) scaled[j] = dinv[j] * rhsL[j];
    mulGT(scaled, rhsX);
    chol.solve(rhsX, dx);
    mulG(dx, gdx);
    for (let j = 0; j < m; j++) {
      dl[j] = dinv[j] * (rhsL[j] - gdx[j]);
      de[j] = (e[j] * (dl[j] - re[j]) - rn(j)) / nu[j];
      dn[j] = re[j] - dl[j];
      dw[j] = (-rw(j) - w[j] * dl[j]) / lam[j];
    }
  };
  /** Longest step (≤ 1) keeping every slack and dual positive, times `keep`. */
  const stepLength = (keep: number) => {
    let a = 1;
    for (let j = 0; j < m; j++) {
      if (dw[j] < 0) a = Math.min(a, -w[j] / dw[j]);
      if (de[j] < 0) a = Math.min(a, -e[j] / de[j]);
      if (dl[j] < 0) a = Math.min(a, -lam[j] / dl[j]);
      if (dn[j] < 0) a = Math.min(a, -nu[j] / dn[j]);
    }
    return Math.min(1, keep * a);
  };
  let iterations = 0;
  let converged = false;
  let primal = Infinity;
  /** The smallest gap so far and when it was reached: a solve that stops gaining has its answer. */
  let best = Infinity;
  let bestAt = 0;
  for (; iterations < maxIterations; iterations++) {
    // Residuals.
    rd.fill(0);
    mulAdd(Pm, x, rd);
    for (let i = 0; i < n; i++) rd[i] += q[i];
    const neg = new Float64Array(m);
    for (let j = 0; j < m; j++) neg[j] = -lam[j];
    mulGT(neg, rd);
    mulG(x, gx);
    let mu = 0;
    primal = 0;
    for (let j = 0; j < m; j++) {
      rp[j] = gx[j] - h[j] + e[j] - w[j];
      re[j] = M[j] - lam[j] - nu[j];
      mu += w[j] * lam[j] + e[j] * nu[j];
      primal = Math.max(primal, Math.abs(rp[j]));
    }
    mu /= Math.max(1, 2 * m);
    const dual = normInf(rd);
    options.log?.(`heights: iteration ${iterations}, primal ${primal.toExponential(2)}, dual ${dual.toExponential(2)}, gap ${mu.toExponential(2)}`);
    if (primal < tolerance2 && mu < tolerance2 * 1e-2 && dual < tolerance) {
      converged = true;
      break;
    }
    if (mu < 0.9 * best) {
      best = mu;
      bestAt = iterations;
    } else if (iterations - bestAt >= 5) {
      converged = primal < tolerance2 && dual < 10 * tolerance;
      break;
    }
    for (let j = 0; j < m; j++) dinv[j] = 1 / (e[j] / nu[j] + w[j] / lam[j]);
    assemble(dinv);
    // Predictor (affine scaling).
    newton((j) => w[j] * lam[j], (j) => e[j] * nu[j]);
    const aAff = stepLength(1);
    let muAff = 0;
    for (let j = 0; j < m; j++) {
      affW[j] = dw[j]; affL[j] = dl[j]; affE[j] = de[j]; affN[j] = dn[j];
      muAff += (w[j] + aAff * dw[j]) * (lam[j] + aAff * dl[j]) + (e[j] + aAff * de[j]) * (nu[j] + aAff * dn[j]);
    }
    muAff /= Math.max(1, 2 * m);
    const sigma = Math.min(1, (muAff / Math.max(mu, 1e-300)) ** 3);
    // Corrector, centred.
    newton((j) => w[j] * lam[j] + affW[j] * affL[j] - sigma * mu, (j) => e[j] * nu[j] + affE[j] * affN[j] - sigma * mu);
    const a = stepLength(0.99);
    for (let i = 0; i < n; i++) x[i] += a * dx[i];
    for (let j = 0; j < m; j++) {
      w[j] += a * dw[j];
      e[j] += a * de[j];
      lam[j] += a * dl[j];
      nu[j] += a * dn[j];
    }
  }

  // Report the limits as solved: how far outside [l, u] each row is.
  const ax = new Float64Array(rows);
  mulAdd(Am, x, ax);
  primal = 0;
  const violations: Violation[] = [];
  for (let r = 0; r < rows; r++) {
    const by = Math.max(l[r] - ax[r], ax[r] - u[r]);
    primal = Math.max(primal, by);
    if (by > tolerance) violations.push({ ...info[r], by });
  }
  violations.sort((a, b) => b.by - a.by);
  const heights = profiles.map((p, k) => Float64Array.from(p.s, (_, i) => x[v(k, i)]));
  return { heights, iterations, primal, converged, violations: violations.slice(0, 50) };
}
