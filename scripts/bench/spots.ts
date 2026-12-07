// The benchmark's three drives (scripts/bench/page.ts), shared with the budget check
// (scripts/check/budgets.ts), which counts what the world draws where each one starts.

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

/** The route's nodes: where each stands and its typical speed (src/routing.ts Router). */
export interface SpotGraph {
  node(id: number): readonly number[] | undefined;
  speedOf(id: number): number;
}

/** Index into the route (`ids`, route nodes) where the spot's drive starts. */
export function spotStart(graph: SpotGraph, ids: readonly number[], spot: Spot): number {
  if (spot.skip === 'freeway') return Math.max(0, ids.findIndex((id) => graph.speedOf(id) > 22));
  const at = (id: number) => graph.node(id)!;
  let first = 0;
  let s = 0;
  while (first < ids.length - 2 && s < spot.skip) {
    s += Math.hypot(at(ids[first + 1])[0] - at(ids[first])[0], at(ids[first + 1])[2] - at(ids[first])[2]);
    first++;
  }
  return first;
}
