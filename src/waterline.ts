/**
 * The water sensor's rule. Water has no collider (the bay and the lakes are drawn planes over a
 * dropped bed), so the map build marks where a water surface stands over the ground
 * (scripts/lib/watertable.ts, shipped in each stream tile; StreamWorld.waterAt reads it) and this
 * decides when a taxi there is in it. world:check's water section applies the same rule.
 */

/** Water this deep over the ground swamps the taxi (m). */
export const SWAMP_DEPTH = 0.5;
/** The taxi counts as in the water once its body's centre is this close over the surface (m): on the bed it sits ~0.55 m up. */
export const WADE_HEIGHT = 0.25;

/** A taxi whose body's centre is at height `y`, over ground `ground` under a water surface `surface` (-Infinity: dry), is in the water. */
export function swamped(surface: number, ground: number, y: number): boolean {
  return surface - ground >= SWAMP_DEPTH && y < surface + WADE_HEIGHT;
}
