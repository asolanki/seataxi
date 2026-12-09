/**
 * The heights Traffic drives a road at where its surface is not the terrain grid: a freeway deck
 * probed off the colliders, or a city road's height profile as the build shipped it. Pure, so
 * traffic:check (scripts/check/traffic.ts) runs the same rules over the shipped map that
 * src/traffic.ts runs over the loaded colliders.
 */

/** Deck probes start this high and reach this far down (m). */
export const DECK_SKY_Y = 400;
export const DECK_SKY_DIST = 800;
/** A stacked deck reads as one step; anything taller per vertex is another road or a lid. */
const DECK_STEP = 2.5;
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
 * A city car rides the terrain grid where its road's shipped profile (src/tables.ts roadProfile)
 * is within PROFILE_HOLD m of it, so its lanes keep the street's own fall across; PROFILE_TAKE m
 * apart or more it rides the profile (a deck, a bore, a stretch lifted over a lower road beside
 * it, whose grid cells are the ground or that road); between, a blend, so a car leaving a deck's
 * end onto the street does not jump. A car on the wrong one is off the road by at most HOLD.
 */
const PROFILE_HOLD = 0.4;
const PROFILE_TAKE = 0.8;

/** How much of a car's height comes from its road's profile (0 the terrain grid, 1 the profile), the two `off` m apart. */
export function profileShare(off: number): number {
  return Math.min(1, Math.max(0, (Math.abs(off) - PROFILE_HOLD) / (PROFILE_TAKE - PROFILE_HOLD)));
}

/** A profile's height `u` m along its road, held at its ends: `profile` is (m along, ascending, height) pairs. */
export function profileAt(profile: ArrayLike<number>, u: number): number {
  const last = profile.length / 2 - 1;
  if (u <= profile[0]) return profile[1];
  if (u >= profile[last * 2]) return profile[last * 2 + 1];
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (profile[mid * 2] <= u) lo = mid;
    else hi = mid;
  }
  const u0 = profile[lo * 2], u1 = profile[hi * 2];
  return profile[lo * 2 + 1] + ((profile[hi * 2 + 1] - profile[lo * 2 + 1]) * (u - u0)) / (u1 - u0 || 1);
}
