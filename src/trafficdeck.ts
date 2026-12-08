/**
 * The heights Traffic drives a road at where its surface is not the terrain grid: a freeway deck,
 * or a city street OSM marks as a bridge. Pure, so traffic:check (scripts/check/traffic.ts) runs
 * the same rules over the shipped map that src/traffic.ts runs over the loaded colliders.
 */

/** Deck probes start this high and reach this far down (m). */
export const DECK_SKY_Y = 400;
export const DECK_SKY_DIST = 800;
/** A stacked deck reads as one step; anything taller per vertex is another road or a lid. */
const DECK_STEP = 2.5;
/** A city bridge whose deck never stands this far above the ground is a street: keep it grounded. */
const DECK_LIFT = 2;
/** A climb or fall between two vertices taller than DECK_STEP is probed this often (m) along the segment. */
const DECK_SPAN = 8;

/**
 * A road's deck profile from one probe per vertex down from the sky (`sky`, every entry finite;
 * `pts` the road's x and z per point). A probe from above is exact except where something is
 * stacked over the road (another deck, a lid, a building), so the profile is walked from both ends
 * and the pass without a cliff that still matches the most probes wins. A change of more than
 * DECK_STEP between two vertices is a cliff unless probes every DECK_SPAN between them climb or
 * fall to it in steps no taller (`probe`, NaN on a miss): shipped points are tens of metres apart on
 * a straight span, and Pine St climbs 7 m over its 78 m deck across I-5. `startJoin`/`endJoin`: the
 * height of the road an end joins, when known (NaN otherwise).
 */
export function deckProfile(
  sky: Float32Array, pts: ArrayLike<number>, probe: (x: number, z: number) => number, startJoin: number, endJoin: number,
): Float32Array {
  const n = sky.length;
  const between = new Map<number, Float32Array>();
  /** The deck runs from `from` at vertex a to `to` at the next vertex b without a step over DECK_STEP. */
  const steady = (a: number, b: number, from: number, to: number) => {
    if (Math.abs(to - from) <= DECK_STEP) return true;
    const lo = Math.min(a, b);
    let hs = between.get(lo);
    if (!hs) {
      const ax = pts[lo * 2], az = pts[lo * 2 + 1], bx = pts[lo * 2 + 2], bz = pts[lo * 2 + 3];
      const m = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / DECK_SPAN));
      hs = new Float32Array(m - 1);
      for (let k = 1; k < m; k++) hs[k - 1] = probe(ax + ((bx - ax) * k) / m, az + ((bz - az) * k) / m);
      between.set(lo, hs);
    }
    let prev = from;
    for (let k = 0; k < hs.length; k++) {
      const h = hs[a < b ? k : hs.length - 1 - k];
      if (!(Math.abs(h - prev) <= DECK_STEP)) return false;
      prev = h;
    }
    return Math.abs(to - prev) <= DECK_STEP;
  };
  const forward = new Float32Array(n);
  const backward = new Float32Array(n);
  forward[0] = Number.isFinite(startJoin) ? startJoin : sky[0];
  for (let i = 1; i < n; i++) forward[i] = sky[i] > forward[i - 1] + DECK_STEP && !steady(i - 1, i, forward[i - 1], sky[i]) ? forward[i - 1] : sky[i];
  backward[n - 1] = Number.isFinite(endJoin) ? endJoin : sky[n - 1];
  for (let i = n - 2; i >= 0; i--) backward[i] = sky[i] > backward[i + 1] + DECK_STEP && !steady(i + 1, i, backward[i + 1], sky[i]) ? backward[i + 1] : sky[i];
  let fBad = false;
  let bBad = false;
  let fMatch = 0;
  let bMatch = 0;
  for (let i = 0; i < n; i++) {
    if (Math.abs(sky[i] - forward[i]) <= DECK_STEP) fMatch++;
    if (Math.abs(sky[i] - backward[i]) <= DECK_STEP) bMatch++;
    if (i > 0) {
      fBad ||= Math.abs(forward[i] - forward[i - 1]) > DECK_STEP * 2 && !steady(i - 1, i, forward[i - 1], forward[i]);
      bBad ||= Math.abs(backward[i] - backward[i - 1]) > DECK_STEP * 2 && !steady(i - 1, i, backward[i - 1], backward[i]);
    }
  }
  const pick = fBad !== bBad ? (fBad ? backward : forward) : bMatch > fMatch ? backward : forward;
  if (Number.isFinite(startJoin)) pick[0] = startJoin;
  else if (n > 1 && !steady(1, 0, pick[1], pick[0])) pick[0] = pick[1];
  if (Number.isFinite(endJoin)) pick[n - 1] = endJoin;
  else if (n > 1 && !steady(n - 2, n - 1, pick[n - 2], pick[n - 1])) pick[n - 1] = pick[n - 2];
  return pick;
}

/**
 * Whether a city bridge's profile `ys` (over points `pts`, x and z per point) stands on a deck:
 * somewhere, at a point or between two, at least DECK_LIFT over the ground under it. A probe taken
 * before the deck under it streamed in reads the ground, and the road stays on the terrain grid.
 * A short span's lift can show only at an end: Terry Ave's last 15 m into Pike St is a deck
 * whose Pike end stands 7 m over the I-5 cut while its middle is barely off the hillside.
 */
export function onDeck(ys: Float32Array, pts: ArrayLike<number>, ground: (x: number, z: number) => number): boolean {
  let lift = -Infinity;
  for (let i = 0; i < ys.length; i++) {
    lift = Math.max(lift, ys[i] - ground(pts[i * 2], pts[i * 2 + 1]));
    if (i + 1 < ys.length) {
      lift = Math.max(lift, (ys[i] + ys[i + 1]) * 0.5 - ground((pts[i * 2] + pts[i * 2 + 2]) * 0.5, (pts[i * 2 + 1] + pts[i * 2 + 3]) * 0.5));
    }
  }
  return lift >= DECK_LIFT;
}

/** A deck profile by distance along the road: `u` (m from its first point, ascending) and the height there. */
export interface DeckLine {
  u: Float32Array;
  y: Float32Array;
}

/**
 * A city bridge's profile `ys` with its long segments probed every DECK_SPAN between their points:
 * a straight span ships as two points, and Pike St's deck over I-5 crests 2 m above the line
 * between its ends. A probe further than DECK_STEP off that line (something over the deck, a gap
 * in it) keeps the line.
 */
export function refineDeck(ys: Float32Array, pts: ArrayLike<number>, probe: (x: number, z: number) => number): DeckLine {
  const u: number[] = [0];
  const y: number[] = [ys[0]];
  let s = 0;
  for (let i = 1; i < ys.length; i++) {
    const ax = pts[i * 2 - 2], az = pts[i * 2 - 1], bx = pts[i * 2], bz = pts[i * 2 + 1];
    const len = Math.hypot(bx - ax, bz - az);
    const m = Math.max(1, Math.ceil(len / DECK_SPAN));
    for (let k = 1; k < m; k++) {
      const f = k / m;
      const line = ys[i - 1] + (ys[i] - ys[i - 1]) * f;
      const h = probe(ax + (bx - ax) * f, az + (bz - az) * f);
      u.push(s + len * f);
      y.push(Math.abs(h - line) <= DECK_STEP ? h : line);
    }
    s += len;
    u.push(s);
    y.push(ys[i]);
  }
  return { u: Float32Array.from(u), y: Float32Array.from(y) };
}

/** The deck line's height `u` m along the road, held at its ends. */
export function deckAt(line: DeckLine, u: number): number {
  const { u: us, y } = line;
  if (u <= us[0]) return y[0];
  const last = us.length - 1;
  if (u >= us[last]) return y[last];
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (us[mid] <= u) lo = mid;
    else hi = mid;
  }
  return y[lo] + ((y[hi] - y[lo]) * (u - us[lo])) / (us[hi] - us[lo] || 1);
}
