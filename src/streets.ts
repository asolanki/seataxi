import type { Districts } from './districts';
import { cellKey, LOOKUP_CELL, type DistrictTables } from './tables';

/**
 * Street-name lookup over the loaded districts' roads: which street the car is on, the next
 * cross street ahead, and the neighborhood. Every district ships its segments by 24 m cell, each
 * padded by half its roadway plus 4 m (src/tables.ts), so a query reads the one cell under it in
 * the district holding the point: a handful of segments, and nothing to index when districts load.
 */

export interface Neighborhood {
  name: string;
  x: number;
  z: number;
  maxR?: number;
}

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
/** |cos| between heading and street below which the car is crossing or turning, not driving along it. */
const LANE_ALIGN = 0.7;
/** A neighborhood seed reaches this far unless its own maxR is tighter; beyond it the next seed wins. */
const HOOD_RANGE = 1800;
/** Two-way streets this narrow have no center line (and no lanes to be on the wrong side of). */
const CENTERLINE_MIN_WIDTH = 6.5;
/** Meters left of the center line before it counts as the oncoming lane. */
const ONCOMING_OFFSET = 0.6;

/** Display label for a road with no name tag. */
function fallbackName(highway: string): string {
  if (highway.startsWith('motorway')) return 'I-5';
  if (highway === 'service') return 'Alley';
  return 'Unnamed street';
}

export class StreetLookup {
  /** The last road we named: at an intersection the cross street must not steal the HUD. */
  private current = -1;

  constructor(
    private readonly districts: Districts,
    private readonly hoods: Neighborhood[],
  ) {}

  /** The OSM highway class of a loaded road ('' once it has left). */
  kind(road: number): string {
    return this.districts.roadRef[road] < 0 ? '' : this.districts.kind(road);
  }

  /**
   * The road under (x, z), as a road id (-1 off-road). Inside an intersection several roads
   * overlap, so prefer the one running the way we're heading (dx, dz).
   */
  roadAt(x: number, z: number, dx: number, dz: number, slack = 3): number {
    const t = this.districts.at(x, z);
    if (!t) return -1;
    const seg = this.segmentAt(t, x, z, dx, dz, slack);
    return seg < 0 ? -1 : t.roadId[t.point[seg]];
  }

  /**
   * Where the car is relative to traffic (US rules: keep right). Off the road surface: offRoad.
   * Heading against a one-way: wrongWay. Left of a two-way street's center line: oncoming.
   * Crossing or turning (heading more than ~45° off the street) counts as ok.
   */
  laneAt(x: number, z: number, dx: number, dz: number): 'ok' | 'oncoming' | 'wrongWay' | 'offRoad' {
    const t = this.districts.at(x, z);
    const seg = t ? this.segmentAt(t, x, z, dx, dz, 0) : -1;
    if (!t || seg < 0) return 'offRoad';
    const road = t.point[seg];
    const o = seg * 2;
    const [x1, z1, x2, z2] = [t.pts[o], t.pts[o + 1], t.pts[o + 2], t.pts[o + 3]];
    const vx = x2 - x1, vz = z2 - z1;
    const len = Math.hypot(vx, vz) || 1;
    const along = (vx * dx + vz * dz) / len;
    if (Math.abs(along) < LANE_ALIGN) return 'ok';
    if (t.oneway[road]) return along < 0 ? 'wrongWay' : 'ok';
    if (t.width[road] < CENTERLINE_MIN_WIDTH) return 'ok';
    const s = Math.max(0, Math.min(1, ((x - x1) * vx + (z - z1) * vz) / (len * len)));
    // Right of travel in map space (+x east, +z south) is (-dz, dx); taken along the street.
    const side = ((x - (x1 + vx * s)) * -vz + (z - (z1 + vz * s)) * vx) / len * Math.sign(along);
    return side < -ONCOMING_OFFSET ? 'oncoming' : 'ok';
  }

  /** The segment of `t` (by its first point) under (x, z) best matching the heading, or -1. */
  private segmentAt(t: DistrictTables, x: number, z: number, dx: number, dz: number, slack: number): number {
    const grid = t.lookup;
    const c = grid.find(cellKey(Math.floor(x / LOOKUP_CELL), Math.floor(z / LOOKUP_CELL)));
    if (c < 0) return -1;
    const { pts, point, width, rank, roadId } = t;
    let best = -1;
    let bestScore = Infinity;
    for (let k = grid.start[c]; k < grid.start[c + 1]; k++) {
      const id = grid.items[k];
      const o = id * 2;
      const [x1, z1, x2, z2] = [pts[o], pts[o + 1], pts[o + 2], pts[o + 3]];
      const road = point[id];
      const vx = x2 - x1;
      const vz = z2 - z1;
      const len = Math.hypot(vx, vz) || 1;
      const s = Math.max(0, Math.min(1, ((x - x1) * vx + (z - z1) * vz) / (len * len)));
      const beyond = Math.hypot(x - (x1 + vx * s), z - (z1 + vz * s)) - width[road] / 2;
      if (beyond > slack) continue;
      const misaligned = 1 - Math.abs((vx * dx + vz * dz) / len);
      const score = Math.max(beyond, 0) + misaligned * 8 - rank[road] * 0.2;
      // A tie goes to the lower road id, then the earlier segment: the order a whole-map index kept.
      const earlier = score === bestScore && (road !== point[best] ? roadId[road] < roadId[point[best]] : id < best);
      if (score < bestScore || earlier) {
        bestScore = score;
        best = id;
      }
    }
    return best;
  }

  /** Is (x,z) still inside this road's asphalt? Used to keep a name through an intersection. */
  private onRoad(road: number, x: number, z: number): boolean {
    const t = this.districts.at(x, z);
    if (!t || this.districts.roadRef[road] < 0) return false;
    const grid = t.lookup;
    const c = grid.find(cellKey(Math.floor(x / LOOKUP_CELL), Math.floor(z / LOOKUP_CELL)));
    if (c < 0) return false;
    const { pts, point, width, roadId } = t;
    for (let k = grid.start[c]; k < grid.start[c + 1]; k++) {
      const id = grid.items[k];
      if (roadId[point[id]] !== road) continue;
      const o = id * 2;
      const [x1, z1, x2, z2] = [pts[o], pts[o + 1], pts[o + 2], pts[o + 3]];
      const vx = x2 - x1;
      const vz = z2 - z1;
      const len2 = vx * vx + vz * vz || 1;
      const s = Math.max(0, Math.min(1, ((x - x1) * vx + (z - z1) * vz) / len2));
      if (Math.hypot(x - (x1 + vx * s), z - (z1 + vz * s)) <= width[point[id]] / 2 + 0.4) return true;
    }
    return false;
  }

  /** Display name of a loaded road: its name tag, or the fallback for its class ('' once it has left). */
  label(road: number): string {
    if (this.districts.roadRef[road] < 0) return '';
    const name = this.districts.name(road);
    return name !== '' ? name : fallbackName(this.districts.kind(road));
  }

  /**
   * Name of the street we're on, or null when off-road (parking lot, plaza, sidewalk).
   * At an intersection the car is inside both roadways; the road we were already on wins until
   * its asphalt is actually behind us. That is what stops 15th & E Highland reading "E Highland
   * Dr" while the car is still on 15th (the heading-only picker had no memory).
   */
  streetAt(x: number, z: number, dx: number, dz: number): string | null {
    const road = this.roadAt(x, z, dx, dz);
    if (road < 0) {
      this.current = -1;
      return null;
    }
    if (road !== this.current && this.current >= 0 && this.onRoad(this.current, x, z)) return this.label(this.current);
    this.current = road;
    return this.label(road);
  }

  /** First differently-named street crossing our path within `range` meters ahead. */
  nextCross(x: number, z: number, dx: number, dz: number, current: string | null, range = 160): string | null {
    // Start close to the bonnet: the old 8 m first sample went blind just as the car entered
    // the crossing street's asphalt, so the HUD dropped "Next" at exactly the junction.
    for (let s = 3; s <= range; s += 3) {
      const px = x + dx * s;
      const pz = z + dz * s;
      // Look for a road running across our heading here.
      const road = this.roadAt(px, pz, -dz, dx, 0.5);
      if (road < 0) continue;
      const name = this.label(road);
      if (name !== current && this.districts.name(road) !== '') return name;
    }
    return null;
  }

  neighborhood(x: number, z: number): string {
    let best: Neighborhood | null = null;
    let bestD = Infinity;
    for (const h of this.hoods) {
      const d = Math.hypot(h.x - x, h.z - z);
      // A core seed must not claim the freeways: each reaches HOOD_RANGE unless it is capped,
      // and the region's own seeds (Lake Washington, Mercer Island…) take over out there.
      if (d > (h.maxR ?? HOOD_RANGE)) continue;
      if (d < bestD) {
        bestD = d;
        best = h;
      }
    }
    return best?.name ?? '';
  }
}

/** Compass point for a heading vector in map space (+x east, +z south). */
export function compass(dx: number, dz: number): string {
  const bearing = (Math.atan2(dx, -dz) * 180) / Math.PI;
  return COMPASS[Math.round(((bearing + 360) % 360) / 45) % 8];
}
