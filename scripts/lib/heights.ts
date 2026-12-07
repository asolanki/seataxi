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
 * It is a convex quadratic program, solved by ADMM in the form OSQP uses (Stellato et al. 2020,
 * https://arxiv.org/abs/1711.08013) with the linear system solved matrix-free by preconditioned
 * conjugate gradients, so a city of a few hundred thousand stations needs no factorisation.
 * Nothing here knows about maps: scripts/lib/heights-roads.ts builds the problem from the roads.
 */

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
}

/** A station of a profile, or a point `t` of the way from station i to i+1. */
export interface Ref {
  p: number;
  i: number;
  t?: number;
}

/** Σ c·h(ref) within [lo, hi]; with `weight` it is soft instead: weight·(Σ c·h − lo)², and needs lo === hi. */
export interface Relation {
  terms: { ref: Ref; c: number }[];
  lo: number;
  hi: number;
  weight?: number;
}

export interface Problem {
  profiles: Profile[];
  /** Pairs of stations that are one point and share one height. */
  joins: [Ref, Ref][];
  relations: Relation[];
}

export interface Solution {
  heights: Float64Array[];
  iterations: number;
  /** Largest hard-constraint violation left (m, on unit-norm rows). */
  primal: number;
  converged: boolean;
}

export interface SolveOptions {
  maxIterations?: number;
  /** Stop once every hard constraint is within this (m, on unit-norm rows)… */
  tolerance?: number;
  /** …and the heights moved less than this (m) over the last check interval. */
  settle?: number;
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

/** out += scale · mᵀ y */
function mulTAdd(m: Csr, y: Float64Array, out: Float64Array, scale = 1) {
  for (let r = 0; r < m.rows; r++) {
    const v = scale * y[r];
    if (v === 0) continue;
    for (let k = m.ptr[r]; k < m.ptr[r + 1]; k++) out[m.col[k]] += m.val[k] * v;
  }
}

const normInf = (a: Float64Array) => {
  let m = 0;
  for (const v of a) m = Math.max(m, Math.abs(v));
  return m;
};

/** Bend coefficients at station i (1 ≤ i ≤ n−2): h''(s_i) ≈ a·h[i−1] + b·h[i] + c·h[i+1]. */
function bendAt(s: Float64Array, i: number): [number, number, number] {
  const d1 = Math.max(1e-3, s[i] - s[i - 1]);
  const d2 = Math.max(1e-3, s[i + 1] - s[i]);
  const a = 2 / (d1 * (d1 + d2));
  const c = 2 / (d2 * (d1 + d2));
  return [a, -a - c, c];
}

export function solveHeights(problem: Problem, options: SolveOptions = {}): Solution {
  const { profiles, joins, relations } = problem;
  const maxIterations = options.maxIterations ?? 4000;
  const tolerance = options.tolerance ?? 2e-3;
  const settle = options.settle ?? 1e-3;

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
        const coef = bendAt(p.s, i);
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

  // Constraints l ≤ Ax ≤ u, each row scaled to unit norm.
  const A = new Triplets();
  const lo: number[] = [];
  const hi: number[] = [];
  const row = (terms: [number, number][], l: number, u: number) => {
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
  };
  profiles.forEach((p, k) => {
    const m = p.s.length;
    for (let i = 0; i < m; i++) {
      const l = p.lower?.[i] ?? -Infinity;
      const u = p.upper?.[i] ?? Infinity;
      if (l > -Infinity || u < Infinity) row([[v(k, i), 1]], l, u);
    }
    if (p.grade !== undefined) {
      for (let i = 1; i < m; i++) {
        const d = Math.max(1e-3, p.s[i] - p.s[i - 1]);
        row([[v(k, i), 1 / d], [v(k, i - 1), -1 / d]], -p.grade, p.grade);
      }
    }
    if (p.bend !== undefined) {
      for (let i = 1; i < m - 1; i++) {
        const limit = typeof p.bend === 'number' ? p.bend : p.bend[i];
        if (!Number.isFinite(limit)) continue;
        const [a, b, c] = bendAt(p.s, i);
        row([[v(k, i - 1), a], [v(k, i), b], [v(k, i + 1), c]], -limit, limit);
      }
    }
  });
  for (const rel of relations) {
    if (rel.weight !== undefined) continue;
    row(rel.terms.flatMap((t) => expand(t.ref, t.c)), rel.lo, rel.hi);
  }
  const rows = lo.length;
  const Am = A.csr(rows);
  const l = Float64Array.from(lo);
  const u = Float64Array.from(hi);

  // Start from the targets; a free unknown (no weight anywhere) from the mean of its stations' targets.
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = start[i] / startWeight[i];
  const z = new Float64Array(rows);
  mulAdd(Am, x, z);
  for (let r = 0; r < rows; r++) z[r] = Math.min(u[r], Math.max(l[r], z[r]));
  const y = new Float64Array(rows);

  const sigma = 1e-6;
  const alpha = 1.6;
  // ρ relative to the objective's scale, ×1000 on equality rows (OSQP).
  let pScale = 0;
  for (let r = 0; r < n; r++) for (let k = Pm.ptr[r]; k < Pm.ptr[r + 1]; k++) if (Pm.col[k] === r) pScale = Math.max(pScale, Pm.val[k]);
  let rho = 0.1 * Math.max(1e-6, pScale);
  const eq = new Uint8Array(rows);
  for (let r = 0; r < rows; r++) if (u[r] - l[r] < 1e-9) eq[r] = 1;
  const rhoRow = new Float64Array(rows);
  const setRho = () => {
    for (let r = 0; r < rows; r++) rhoRow[r] = eq[r] ? rho * 1e3 : rho;
  };
  setRho();

  // K = P + σI + Aᵀ diag(ρ) A, applied matrix-free; Jacobi preconditioner.
  const pDiag = new Float64Array(n);
  for (let r = 0; r < n; r++) for (let k = Pm.ptr[r]; k < Pm.ptr[r + 1]; k++) if (Pm.col[k] === r) pDiag[r] += Pm.val[k];
  const diag = new Float64Array(n);
  const buildDiag = () => {
    diag.set(pDiag);
    for (let r = 0; r < rows; r++) for (let k = Am.ptr[r]; k < Am.ptr[r + 1]; k++) diag[Am.col[k]] += rhoRow[r] * Am.val[k] * Am.val[k];
    for (let i = 0; i < n; i++) diag[i] += sigma;
  };
  buildDiag();
  const ax = new Float64Array(rows);
  const applyK = (vec: Float64Array, out: Float64Array) => {
    out.fill(0);
    mulAdd(Pm, vec, out);
    for (let i = 0; i < n; i++) out[i] += sigma * vec[i];
    ax.fill(0);
    mulAdd(Am, vec, ax);
    for (let r = 0; r < rows; r++) ax[r] *= rhoRow[r];
    mulTAdd(Am, ax, out);
  };
  const rhs = new Float64Array(n);
  const xt = x.slice();
  const res = new Float64Array(n);
  const pre = new Float64Array(n);
  const dir = new Float64Array(n);
  const kd = new Float64Array(n);
  const cg = () => {
    applyK(xt, res);
    for (let i = 0; i < n; i++) res[i] = rhs[i] - res[i];
    let rhsNorm = 0;
    for (let i = 0; i < n; i++) rhsNorm += rhs[i] * rhs[i];
    // Warm-started from the last iterate, a relative residual of 1e-6 is plenty for ADMM's next step.
    const stop = 1e-12 * Math.max(1e-30, rhsNorm);
    for (let i = 0; i < n; i++) dir[i] = pre[i] = res[i] / diag[i];
    let rz = 0;
    for (let i = 0; i < n; i++) rz += res[i] * pre[i];
    for (let it = 0; it < 100; it++) {
      let rr = 0;
      for (let i = 0; i < n; i++) rr += res[i] * res[i];
      if (rr <= stop) break;
      applyK(dir, kd);
      let dkd = 0;
      for (let i = 0; i < n; i++) dkd += dir[i] * kd[i];
      if (dkd <= 0) break;
      const step = rz / dkd;
      for (let i = 0; i < n; i++) {
        xt[i] += step * dir[i];
        res[i] -= step * kd[i];
      }
      for (let i = 0; i < n; i++) pre[i] = res[i] / diag[i];
      let rzNext = 0;
      for (let i = 0; i < n; i++) rzNext += res[i] * pre[i];
      const beta = rzNext / rz;
      rz = rzNext;
      for (let i = 0; i < n; i++) dir[i] = pre[i] + beta * dir[i];
    }
  };

  const zt = new Float64Array(rows);
  const tmp = new Float64Array(rows);
  const last = x.slice();
  let primal = Infinity;
  let iterations = 0;
  let converged = false;
  const CHECK = 25;
  options.log?.(`heights: ${n} unknowns, ${Pm.ptr[n]} objective terms, ${rows} constraint rows (${Am.ptr[rows]} terms)`);
  for (; iterations < maxIterations; iterations++) {
    // rhs = σx − q + Aᵀ(ρz − y)
    for (let r = 0; r < rows; r++) tmp[r] = rhoRow[r] * z[r] - y[r];
    for (let i = 0; i < n; i++) rhs[i] = sigma * x[i] - q[i];
    mulTAdd(Am, tmp, rhs);
    cg();
    zt.fill(0);
    mulAdd(Am, xt, zt);
    for (let i = 0; i < n; i++) x[i] = alpha * xt[i] + (1 - alpha) * x[i];
    for (let r = 0; r < rows; r++) {
      const relaxed = alpha * zt[r] + (1 - alpha) * z[r];
      const zn = Math.min(u[r], Math.max(l[r], relaxed + y[r] / rhoRow[r]));
      y[r] += rhoRow[r] * (relaxed - zn);
      z[r] = zn;
    }
    if ((iterations + 1) % CHECK !== 0) continue;
    // Residuals: primal ‖Ax − z‖, dual ‖Px + q + Aᵀy‖ (both ∞-norms), and how far x moved.
    tmp.fill(0);
    mulAdd(Am, x, tmp);
    let p = 0;
    let axn = 0;
    for (let r = 0; r < rows; r++) {
      p = Math.max(p, Math.abs(tmp[r] - z[r]));
      axn = Math.max(axn, Math.abs(tmp[r]));
    }
    primal = p;
    let moved = 0;
    for (let i = 0; i < n; i++) moved = Math.max(moved, Math.abs(x[i] - last[i]));
    last.set(x);
    if (p <= tolerance && moved <= settle) {
      converged = true;
      iterations++;
      break;
    }
    const dualVec = new Float64Array(n);
    mulAdd(Pm, x, dualVec);
    const px = normInf(dualVec);
    const aty = new Float64Array(n);
    mulTAdd(Am, y, aty);
    for (let i = 0; i < n; i++) dualVec[i] += q[i] + aty[i];
    const d = normInf(dualVec);
    const pn = p / Math.max(axn, normInf(z), 1e-9);
    const dn = d / Math.max(px, normInf(aty), normInf(q), 1e-9);
    const ratio = Math.sqrt(pn / Math.max(dn, 1e-12));
    if (ratio > 5 || ratio < 0.2) {
      rho = Math.min(1e6, Math.max(1e-6, rho * ratio));
      setRho();
      buildDiag();
    }
    options.log?.(`heights: iteration ${iterations + 1}, primal ${p.toExponential(2)}, dual ${d.toExponential(2)}, moved ${moved.toExponential(2)}, rho ${rho.toExponential(2)}`);
  }
  // Report the hard constraints as solved, not as ADMM's auxiliary z.
  tmp.fill(0);
  mulAdd(Am, x, tmp);
  primal = 0;
  for (let r = 0; r < rows; r++) primal = Math.max(primal, l[r] - tmp[r], tmp[r] - u[r]);

  const heights = profiles.map((p, k) => Float64Array.from(p.s, (_, i) => x[v(k, i)]));
  return { heights, iterations, primal, converged };
}
