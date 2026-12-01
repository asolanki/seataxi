import { cellKey, LOOKUP_CELL, type CellGrid, type Streets } from './tables';

/**
 * Street-name lookup over the exported street network: which street the car is on, the next
 * cross street ahead, and the neighborhood. The build's 24 m segment grid keeps each query to a
 * handful of segments; a segment is named by its first point in `streets.pts`.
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
    private readonly net: Streets,
    private readonly grid: CellGrid,
    private readonly hoods: Neighborhood[],
  ) {}

  /** The grid cell under (x, z), or -1 when no segment is near. */
  private cellAt(x: number, z: number) {
    return this.grid.find(cellKey(Math.floor(x / LOOKUP_CELL), Math.floor(z / LOOKUP_CELL)));
  }

  /**
   * The road under (x, z). Inside an intersection several roads overlap, so prefer the one
   * running the way we're heading (dx, dz).
   */
  roadAt(x: number, z: number, dx: number, dz: number, slack = 3): number {
    const seg = this.segmentAt(x, z, dx, dz, slack);
    return seg < 0 ? -1 : this.net.point[seg];
  }

  /**
   * Where the car is relative to traffic (US rules: keep right). Off the road surface: offRoad.
   * Heading against a one-way: wrongWay. Left of a two-way street's center line: oncoming.
   * Crossing or turning (heading more than ~45° off the street) counts as ok.
   */
  laneAt(x: number, z: number, dx: number, dz: number): 'ok' | 'oncoming' | 'wrongWay' | 'offRoad' {
    const seg = this.segmentAt(x, z, dx, dz, 0);
    if (seg < 0) return 'offRoad';
    const road = this.net.point[seg];
    const pts = this.net.pts;
    const o = seg * 2;
    const [x1, z1, x2, z2] = [pts[o], pts[o + 1], pts[o + 2], pts[o + 3]];
    const vx = x2 - x1, vz = z2 - z1;
    const len = Math.hypot(vx, vz) || 1;
    const along = (vx * dx + vz * dz) / len;
    if (Math.abs(along) < LANE_ALIGN) return 'ok';
    if (this.net.oneway[road]) return along < 0 ? 'wrongWay' : 'ok';
    if (this.net.width[road] < CENTERLINE_MIN_WIDTH) return 'ok';
    const t = Math.max(0, Math.min(1, ((x - x1) * vx + (z - z1) * vz) / (len * len)));
    // Right of travel in map space (+x east, +z south) is (-dz, dx); taken along the street.
    const side = ((x - (x1 + vx * t)) * -vz + (z - (z1 + vz * t)) * vx) / len * Math.sign(along);
    return side < -ONCOMING_OFFSET ? 'oncoming' : 'ok';
  }

  private segmentAt(x: number, z: number, dx: number, dz: number, slack: number): number {
    let best = -1;
    let bestScore = Infinity;
    const c = this.cellAt(x, z);
    if (c < 0) return best;
    const { pts, point, width, rank } = this.net;
    const { start, items } = this.grid;
    for (let k = start[c]; k < start[c + 1]; k++) {
      const id = items[k];
      const road = point[id];
      const o = id * 2;
      const [x1, z1, x2, z2] = [pts[o], pts[o + 1], pts[o + 2], pts[o + 3]];
      const vx = x2 - x1;
      const vz = z2 - z1;
      const len = Math.hypot(vx, vz) || 1;
      const t = Math.max(0, Math.min(1, ((x - x1) * vx + (z - z1) * vz) / (len * len)));
      const beyond = Math.hypot(x - (x1 + vx * t), z - (z1 + vz * t)) - width[road] / 2;
      if (beyond > slack) continue;
      const misaligned = 1 - Math.abs((vx * dx + vz * dz) / len);
      const score = Math.max(beyond, 0) + misaligned * 8 - rank[road] * 0.2;
      if (score < bestScore) {
        bestScore = score;
        best = id;
      }
    }
    return best;
  }

  /** Is (x,z) still inside this road's asphalt? Used to keep a name through an intersection. */
  private onRoad(road: number, x: number, z: number): boolean {
    const c = this.cellAt(x, z);
    if (c < 0) return false;
    const { pts, point } = this.net;
    const { start, items } = this.grid;
    const width = this.net.width[road];
    for (let k = start[c]; k < start[c + 1]; k++) {
      const id = items[k];
      if (point[id] !== road) continue;
      const o = id * 2;
      const [x1, z1, x2, z2] = [pts[o], pts[o + 1], pts[o + 2], pts[o + 3]];
      const vx = x2 - x1;
      const vz = z2 - z1;
      const len2 = vx * vx + vz * vz || 1;
      const t = Math.max(0, Math.min(1, ((x - x1) * vx + (z - z1) * vz) / len2));
      if (Math.hypot(x - (x1 + vx * t), z - (z1 + vz * t)) <= width / 2 + 0.4) return true;
    }
    return false;
  }

  label(road: number): string {
    const name = this.net.name[road];
    return name >= 0 ? this.net.names[name] : fallbackName(this.net.kinds[this.net.kind[road]]);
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
      if (name !== current && this.net.name[road] >= 0) return name;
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
