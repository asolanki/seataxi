// world:check water: drivable roads (not bridges or tunnels) under the bay's or a lake's surface,
// and water the taxi can drive into from a road with nothing to catch it. Nothing in the game stops
// a car at a shore but a collider (a seawall, a pier's rail, a barrier, a building), and water has
// none; the page's water sensor (src/waterline.ts, on the map build's water marks in each tile)
// splashes a taxi that reaches water and tows it out. So a shore reached across open ground is a
// finding only where the sensor would not notice the taxi on the bed: water drawn where the tiles
// mark none. Uses the game's static colliders (scripts/check/loadmap.ts collisionWorld) for what
// stands between a road and the water.
import RAPIER from '@dimforge/rapier3d-compat';
import { SWAMP_DEPTH, swamped } from '../../src/waterline.ts';
import { collisionWorld, waterMarks } from './loadmap.ts';
import { mergeNear, pointInRing, SEA_LEVEL, severityOf, type Finding, type World } from './worldgeo.ts';

export const WATER_KINDS = ['road-underwater', 'water-open'] as const;

/** A road surface this far under the water drawn over it (m): minor, major, severe. */
const UNDER_LIMITS = [0.1, 0.5, 1.5];
/** Water this deep over the ground swamps the taxi (m): what counts as reaching water. */
const SWAMP = SWAMP_DEPTH;
/** The taxi's body centre over the bed it rolls on (m). */
const RIDE = 0.55;
/** How far from a roadway's edge the shore is looked for (m), and the step (m). */
const SHORE_REACH = 30;
const STEP = 1;
/** A horizontal probe this high over the ground (m) stands for the taxi's bumper. */
const BUMPER = 0.6;
/** Open water this close to the roadway's edge (m) is severe, this close major; the rest of SHORE_REACH minor. */
const OPEN_SEVERE = 5;
const OPEN_MAJOR = 15;
const ROAD_STEP = 6;
const MERGE = 40;

/** A water body: its surface height and where it is drawn. */
export interface WaterBody {
  name: string;
  level: number;
  /** Inside the body at (x, z), for a ground height g there (the bay is wherever the ground is under sea level). */
  covers(x: number, z: number, g: number): boolean;
}

export function waterBodies(world: World): WaterBody[] {
  const lakes = (world.map.meta.lakes as [number, number][][]) ?? [];
  const level = world.map.meta.lakeLevel as number;
  const bodies: WaterBody[] = [{ name: 'Elliott Bay', level: SEA_LEVEL, covers: (_x, _z, g) => g < SEA_LEVEL }];
  for (const ring of lakes) {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const [x, z] of ring) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
    bodies.push({ name: 'lake', level, covers: (x, z, g) => g < level && x >= x0 && x <= x1 && z >= z0 && z <= z1 && pointInRing(x, z, ring) });
  }
  return bodies;
}

export async function checkWater(world: World, bodies = waterBodies(world)): Promise<Finding[]> {
  const { terrain } = world;
  const found: Finding[] = [];
  const size = world.map.meta.tiles.size;
  const tiles = world.tiles();
  const inTiles = (x: number, z: number) => tiles.some((t) => x >= t.x && x < t.x + size && z >= t.z && z < t.z + size);
  /** The water surface over (x, z) above the ground there, or -Infinity. */
  const surface = (x: number, z: number, g: number) => {
    let s = -Infinity;
    for (const b of bodies) if (b.level > s && b.covers(x, z, g)) s = b.level;
    return s;
  };
  const marks = waterMarks(world.map);
  // A coarse mask of where water is deep enough to swamp the taxi, drawn or marked for the sensor,
  // to skip roads far from any.
  const C = 8;
  const { cols, rows, cell, x0, z0 } = terrain;
  const mc = Math.ceil((cols * cell) / C), mr = Math.ceil((rows * cell) / C);
  const wetMask = new Uint8Array(mc * mr);
  for (let r = 0; r < rows; r += C / cell) {
    for (let c = 0; c < cols; c += C / cell) {
      const x = x0 + c * cell, z = z0 + r * cell, g = terrain.h[r * cols + c];
      if (!Number.isNaN(g) && (surface(x, z, g) - g >= SWAMP || marks(x, z) - g >= SWAMP)) wetMask[Math.floor(r / (C / cell)) * mc + Math.floor(c / (C / cell))] = 1;
    }
  }
  const nearWater = (x: number, z: number) => {
    const c0 = Math.floor((x - x0) / C), r0 = Math.floor((z - z0) / C), k = Math.ceil((SHORE_REACH + 12) / C);
    for (let r = Math.max(0, r0 - k); r <= Math.min(mr - 1, r0 + k); r++) for (let c = Math.max(0, c0 - k); c <= Math.min(mc - 1, c0 + k); c++) if (wetMask[r * mc + c]) return true;
    return false;
  };

  const { world: physics } = await collisionWorld(world.map);
  let caught = 0;
  const ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
  for (const line of world.roads.lines) {
    if (line.bridge || !line.hint) continue;
    const p = line.pts, h = line.hint;
    for (let i = 0; i < p.length / 2 - 1; i++) {
      const ax = p[i * 2], az = p[i * 2 + 1], bx = p[i * 2 + 2], bz = p[i * 2 + 3];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 0.01) continue;
      const steps = Math.max(1, Math.round(len / ROAD_STEP));
      for (let k = 0; k < steps; k++) {
        const f = (k + 0.5) / steps;
        const x = ax + (bx - ax) * f, z = az + (bz - az) * f, y = h[i] * (1 - f) + h[i + 1] * f;
        if (!inTiles(x, z) || Number.isNaN(y) || !nearWater(x, z)) continue;
        const g = terrain.at(x, z);
        // ---- under water: the road on the ground (not in a tunnel or on a deck) with water drawn over it
        const s = surface(x, z, g);
        const depth = s - y;
        if (Math.abs(y - g) < 1.5 && severityOf(depth, UNDER_LIMITS)) {
          found.push({ section: 'water', kind: 'road-underwater', severity: severityOf(depth, UNDER_LIMITS)!, name: line.name || line.kind, x, y, z, value: depth, unit: 'm', detail: `road surface ${depth.toFixed(2)} m under the water over it` });
        } else if (Math.abs(y - g) < 1.5 && swamped(marks(x, z), g, y + RIDE)) {
          // …or under the water the tiles mark for the sensor, drawn or not: it tows a taxi off the
          // road (a lattice square with no lake in its grid once marked Harbor Island's streets).
          const sensed = marks(x, z) - y;
          found.push({ section: 'water', kind: 'road-underwater', severity: 'severe', name: line.name || line.kind, x, y, z, value: sensed, unit: 'm', detail: `the water sensor marks ${sensed.toFixed(2)} m of water over the road surface: a taxi here is towed off it` });
        }
        // ---- open water: march out from each roadway edge until a collider stops the taxi or the water swamps it
        const nx = -(bz - az) / len, nz = (bx - ax) / len;
        for (const side of [1, -1]) {
          let px = x + nx * side * line.half, pz = z + nz * side * line.half;
          let pg = terrain.at(px, pz);
          for (let d = STEP; d <= SHORE_REACH && !Number.isNaN(pg); d += STEP) {
            const qx = px + nx * side * STEP, qz = pz + nz * side * STEP;
            const qg = terrain.at(qx, qz);
            if (Number.isNaN(qg)) break;
            // The bumper's path from the last step to this one, over the ground (a rise steeper than ~30° stops it too).
            ray.origin = { x: px, y: Math.max(pg, surface(px, pz, pg) - SWAMP) + BUMPER, z: pz };
            ray.dir = { x: nx * side, y: 0, z: nz * side };
            if (physics.castRay(ray, STEP, true)) break;
            if (surface(qx, qz, qg) - qg >= SWAMP) {
              // The page's sensor splashes and tows a taxi here: a reachable shore, not a defect.
              if (swamped(marks(qx, qz), qg, qg + RIDE)) { caught++; break; }
              const sev = d <= OPEN_SEVERE ? 'severe' : d <= OPEN_MAJOR ? 'major' : 'minor';
              found.push({ section: 'water', kind: 'water-open', severity: sev, name: `${line.name || line.kind} @${Math.round(qx)},${Math.round(qz)}`, x: qx, y: surface(qx, qz, qg), z: qz, value: d, unit: 'm', detail: `water ${(surface(qx, qz, qg) - qg).toFixed(1)} m deep ${d} m from the roadway's edge, nothing in between and no water sensor there` });
              break;
            }
            px = qx; pz = qz; pg = qg;
          }
        }
      }
    }
  }
  physics.free();
  console.log(`water: ${caught} roadside probes reach water the sensor catches (splash and tow), none stopped by a collider first`);
  // Nearest first: the closest shore of a stretch is the one that matters.
  const byKind = (k: string) => found.filter((f) => f.kind === k);
  const open = byKind('water-open').map((f) => ({ ...f, value: SHORE_REACH - f.value }));
  return [...mergeNear(byKind('road-underwater'), MERGE), ...mergeNear(open, MERGE).map((f) => ({ ...f, value: SHORE_REACH - f.value }))];
}
