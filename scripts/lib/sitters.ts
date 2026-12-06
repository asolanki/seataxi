/**
 * People sitting or lying on the sidewalk at a few real-feeling spots on the pilot blocks: against
 * a shop wall or in a doorway, on a sleeping bag or a blanket, with a backpack. Placed here, at
 * map build, against the frontage of a named business (storefronts.ts) so they sit on the
 * sidewalk side of a real wall; the runtime (src/sitters.ts) decides per spot and time slot
 * whether anyone is there. Never in the roadway or a crosswalk: a spot whose footprint reaches
 * the roadway is dropped.
 */
import { sampleGrid } from './mapdata.ts';
import type { StreetProbe } from './city.ts';
import type { Frontage } from './storefronts.ts';

interface SpotPlan {
  /** The storefronts.json key of the business whose wall they sit against. */
  near: string;
  /** Metres along the wall from that business's door (+ = right, seen from the street). */
  along: number;
  pose: 'sit' | 'lie';
  /** Under them: 0 nothing, 1 sleeping bag, 2 blanket. */
  under: 0 | 1 | 2;
  /** Share of time slots someone is there. */
  chance: number;
}

const SPOTS: SpotPlan[] = [
  // Broadway Market: along the market's Broadway wall either side of the QFC doors.
  { near: 'n1726081341', along: -7, pose: 'sit', under: 2, chance: 0.6 },
  { near: 'n1726081341', along: 9, pose: 'lie', under: 1, chance: 0.45 },
  // E Pine 700 block: by the corner store, and down the block past the bakery.
  { near: 'w206625015', along: 5, pose: 'sit', under: 0, chance: 0.55 },
  { near: 'n11577973532', along: -3, pose: 'lie', under: 1, chance: 0.4 },
  // E Pike: the street door to the upstairs offices at 911.
  { near: 'n2159323298', along: 0, pose: 'sit', under: 2, chance: 0.5 },
];

/** Floats per spot in map.json `sitters`: x, y, z, yaw, pose (0 sit, 1 lie), under, chance, seed. */
export const SITTER_STRIDE = 8;

export function placeSitters(frontages: Frontage[], terrain: Float32Array, streets: StreetProbe): { spots: number[]; dropped: string[] } {
  const spots: number[] = [];
  const dropped: string[] = [];
  SPOTS.forEach((s, i) => {
    const f = frontages.find((g) => g.business.key === s.near);
    if (!f) { dropped.push(`${s.near}: no frontage`); return; }
    const { run } = f;
    const t = Math.max(0.6, Math.min(run.length - 0.6, f.door + s.along));
    const nx = -run.dz;
    const nz = run.dx;
    // Sitting: back to the wall, facing the street. Lying: along the wall, a body's width out.
    const out = s.pose === 'sit' ? 0.32 : 0.55;
    const x = run.ax + run.dx * t + nx * out;
    const z = run.az + run.dz * t + nz * out;
    // The whole footprint stays on the sidewalk: legs or bag reach about 1.2 m from the wall.
    if (streets.clearance(run.ax + run.dx * t + nx * 1.5, run.az + run.dz * t + nz * 1.5, -1) < 0.6) { dropped.push(`${s.near}: sidewalk too narrow`); return; }
    const y = sampleGrid(terrain, x, z);
    const yaw = s.pose === 'sit' ? Math.atan2(nx, nz) : Math.atan2(run.dx, run.dz);
    spots.push(+x.toFixed(2), +y.toFixed(2), +z.toFixed(2), +yaw.toFixed(3), s.pose === 'sit' ? 0 : 1, s.under, s.chance, 7919 * (i + 1));
  });
  return { spots, dropped };
}
