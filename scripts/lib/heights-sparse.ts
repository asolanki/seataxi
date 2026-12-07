/**
 * Sparse symmetric positive definite factorisation for the road-height solver (heights.ts):
 * K = L·Lᵀ in a fill-reducing order, factorised again with new values on the same pattern.
 *
 * The order is a geometric nested dissection: the unknowns are road stations with a position, so
 * the network is split at the median of its longer side, the stations with a link across the cut
 * go last, and each half is split again. The factorisation is the up-looking Cholesky of CSparse
 * (T. Davis, Direct Methods for Sparse Linear Systems, SIAM 2006, ch. 4).
 */

/** A symmetric matrix's upper triangle in compressed columns (rows ≤ column in each). */
export interface Upper {
  n: number;
  colPtr: Int32Array;
  row: Int32Array;
  val: Float64Array;
}

/** Leaves of the dissection at most this many unknowns are ordered as they come. */
const LEAF = 64;

/**
 * A fill-reducing order of the n unknowns at (x, z) linked by `adjacency` (both directions).
 * Returns perm: perm[k] is the unknown eliminated k-th.
 */
export function dissect(x: Float64Array, z: Float64Array, adjacency: Int32Array[]): Int32Array {
  const n = x.length;
  const side = new Int8Array(n); // 0: elsewhere, 1: left half, 2: right half, while a set is split
  const stack: Int32Array[] = [Int32Array.from({ length: n }, (_, i) => i)];
  // Each popped set is split into (left, right, separator); the separator is placed after both
  // halves, so sets are processed depth first and the output is filled from the back.
  const out = new Int32Array(n);
  let tail = n;
  while (stack.length) {
    const nodes = stack.pop()!;
    if (nodes.length <= LEAF) {
      for (let k = nodes.length - 1; k >= 0; k--) out[--tail] = nodes[k];
      continue;
    }
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const i of nodes) {
      x0 = Math.min(x0, x[i]); x1 = Math.max(x1, x[i]);
      z0 = Math.min(z0, z[i]); z1 = Math.max(z1, z[i]);
    }
    const coord = x1 - x0 >= z1 - z0 ? x : z;
    const sorted = Array.from(nodes).sort((a, b) => coord[a] - coord[b] || a - b);
    const half = sorted.length >> 1;
    for (let k = 0; k < sorted.length; k++) side[sorted[k]] = k < half ? 1 : 2;
    const left: number[] = [];
    const right: number[] = [];
    const sep: number[] = [];
    for (const i of sorted) {
      if (side[i] === 2) {
        right.push(i);
        continue;
      }
      let cut = false;
      for (const j of adjacency[i]) if (side[j] === 2) { cut = true; break; }
      if (cut) sep.push(i);
      else left.push(i);
    }
    for (const i of nodes) side[i] = 0;
    // Filled from the back: separator last, then the right half, then the left.
    for (let k = sep.length - 1; k >= 0; k--) out[--tail] = sep[k];
    if (left.length === 0 || right.length === 0) {
      // Degenerate split (all at one coordinate): order as they come.
      for (let k = right.length - 1; k >= 0; k--) out[--tail] = right[k];
      for (let k = left.length - 1; k >= 0; k--) out[--tail] = left[k];
      continue;
    }
    stack.push(Int32Array.from(left));
    stack.push(Int32Array.from(right));
  }
  // The stack pops right before left, filling from the back: the left half ends up first.
  return out;
}

/** A Cholesky factor's pattern for one matrix pattern and order; `factor` fills its values. */
export class Cholesky {
  readonly n: number;
  private readonly perm: Int32Array;
  private readonly inv: Int32Array;
  /** The permuted upper triangle: columns of C = K(perm, perm), and where each K entry goes. */
  private readonly cPtr: Int32Array;
  private readonly cRow: Int32Array;
  private readonly cVal: Float64Array;
  private readonly cFrom: Int32Array;
  private readonly parent: Int32Array;
  readonly lPtr: Int32Array;
  private readonly lRow: Int32Array;
  private readonly lVal: Float64Array;
  private readonly work: Float64Array;
  private readonly stamp: Int32Array;
  private readonly reach: Int32Array;
  private readonly fill: Int32Array;

  constructor(pattern: Upper, perm: Int32Array) {
    const n = (this.n = pattern.n);
    this.perm = perm;
    this.inv = new Int32Array(n);
    for (let k = 0; k < n; k++) this.inv[perm[k]] = k;
    // Permute the pattern: entry (i, j), i ≤ j, goes to (min, max) of (inv i, inv j).
    const count = new Int32Array(n + 1);
    for (let j = 0; j < n; j++) {
      for (let p = pattern.colPtr[j]; p < pattern.colPtr[j + 1]; p++) {
        const a = this.inv[pattern.row[p]];
        const b = this.inv[j];
        count[Math.max(a, b) + 1]++;
      }
    }
    for (let j = 0; j < n; j++) count[j + 1] += count[j];
    this.cPtr = count.slice();
    const at = count.slice(0, n);
    const nnz = pattern.colPtr[n];
    this.cRow = new Int32Array(nnz);
    this.cVal = new Float64Array(nnz);
    this.cFrom = new Int32Array(nnz);
    for (let j = 0; j < n; j++) {
      for (let p = pattern.colPtr[j]; p < pattern.colPtr[j + 1]; p++) {
        const a = this.inv[pattern.row[p]];
        const b = this.inv[j];
        const q = at[Math.max(a, b)]++;
        this.cRow[q] = Math.min(a, b);
        this.cFrom[q] = p;
      }
    }
    // Elimination tree (Davis 4.1) with path compression through `ancestor`.
    this.parent = new Int32Array(n).fill(-1);
    const ancestor = new Int32Array(n).fill(-1);
    for (let k = 0; k < n; k++) {
      for (let p = this.cPtr[k]; p < this.cPtr[k + 1]; p++) {
        let i = this.cRow[p];
        while (i !== -1 && i < k) {
          const next = ancestor[i];
          ancestor[i] = k;
          if (next === -1) this.parent[i] = k;
          i = next;
        }
      }
    }
    this.stamp = new Int32Array(n).fill(-1);
    this.reach = new Int32Array(n);
    // Column counts of L, by walking every row's pattern once.
    const colCount = new Int32Array(n).fill(1);
    for (let k = 0; k < n; k++) {
      const top = this.ereach(k);
      for (let t = top; t < n; t++) colCount[this.reach[t]]++;
    }
    this.lPtr = new Int32Array(n + 1);
    for (let j = 0; j < n; j++) this.lPtr[j + 1] = this.lPtr[j] + colCount[j];
    this.lRow = new Int32Array(this.lPtr[n]);
    this.lVal = new Float64Array(this.lPtr[n]);
    this.work = new Float64Array(n);
    this.fill = new Int32Array(n);
  }

  /** Nonzeros of L. */
  get size(): number {
    return this.lPtr[this.n];
  }

  /** The pattern of row k of L (Davis's cs_ereach), in this.reach[top..n). */
  private ereach(k: number): number {
    const n = this.n;
    let top = n;
    this.stamp[k] = k;
    for (let p = this.cPtr[k]; p < this.cPtr[k + 1]; p++) {
      let i = this.cRow[p];
      if (i > k) continue;
      const base = top;
      while (this.stamp[i] !== k) {
        this.reach[--top] = i; // provisional, reversed below
        this.stamp[i] = k;
        i = this.parent[i];
      }
      // The path was pushed leaf-first going down; reverse it so ancestors come later.
      for (let a = top, b = base - 1; a < b; a++, b--) {
        const t = this.reach[a];
        this.reach[a] = this.reach[b];
        this.reach[b] = t;
      }
    }
    return top;
  }

  /**
   * Factorise K with `values` on the pattern given at construction (same order as pattern.val).
   * A pivot that is not positive is replaced by `floor` (the matrix is then factorised as if that
   * diagonal were larger); returns how many were.
   */
  factor(values: Float64Array, floor = 1e-12): number {
    const n = this.n;
    for (let q = 0; q < this.cVal.length; q++) this.cVal[q] = values[this.cFrom[q]];
    const x = this.work;
    const c = this.fill;
    for (let j = 0; j < n; j++) c[j] = this.lPtr[j];
    this.stamp.fill(-1);
    let fixed = 0;
    for (let k = 0; k < n; k++) {
      const top = this.ereach(k);
      x[k] = 0;
      for (let p = this.cPtr[k]; p < this.cPtr[k + 1]; p++) {
        const i = this.cRow[p];
        if (i <= k) x[i] += this.cVal[p];
      }
      let d = x[k];
      x[k] = 0;
      // Rows of L(k, :) in topological order: every column i < k that row k reaches.
      for (let t = top; t < n; t++) {
        const i = this.reach[t];
        const lki = x[i] / this.lVal[this.lPtr[i]];
        x[i] = 0;
        for (let p = this.lPtr[i] + 1; p < c[i]; p++) x[this.lRow[p]] -= this.lVal[p] * lki;
        d -= lki * lki;
        const p = c[i]++;
        this.lRow[p] = k;
        this.lVal[p] = lki;
      }
      if (!(d > floor)) {
        d = Math.max(floor, Math.abs(d));
        fixed++;
      }
      const p = c[k]++;
      this.lRow[p] = k;
      this.lVal[p] = Math.sqrt(d);
    }
    return fixed;
  }

  /** Solve K·out = b with the last factorisation. */
  solve(b: Float64Array, out: Float64Array) {
    const n = this.n;
    const y = this.work;
    for (let k = 0; k < n; k++) y[k] = b[this.perm[k]];
    // L y = b (columns, diagonal first).
    for (let j = 0; j < n; j++) {
      y[j] /= this.lVal[this.lPtr[j]];
      const v = y[j];
      for (let p = this.lPtr[j] + 1; p < this.lPtr[j + 1]; p++) y[this.lRow[p]] -= this.lVal[p] * v;
    }
    // Lᵀ x = y.
    for (let j = n - 1; j >= 0; j--) {
      let v = y[j];
      for (let p = this.lPtr[j] + 1; p < this.lPtr[j + 1]; p++) v -= this.lVal[p] * y[this.lRow[p]];
      y[j] = v / this.lVal[this.lPtr[j]];
    }
    for (let k = 0; k < n; k++) out[this.perm[k]] = y[k];
  }
}
