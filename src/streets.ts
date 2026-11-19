/**
 * Street-name lookup over the exported street network: which street the car is on, the next
 * cross street ahead, and the neighborhood. A uniform grid keeps each query to a handful of
 * segments.
 */

export interface StreetNetwork {
  names: string[];
  roads: { n: number; k: number; w: number; b: number; o: number; h: string; p: number[] }[];
}

export interface Neighborhood {
  name: string;
  x: number;
  z: number;
  maxR?: number;
}

const CELL = 24;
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
  private readonly grid = new Map<number, number[]>();
  /** Per segment: x1, z1, x2, z2. */
  private readonly segs: number[] = [];
  private readonly segRoad: number[] = [];

  constructor(
    private readonly net: StreetNetwork,
    private readonly hoods: Neighborhood[],
  ) {
    net.roads.forEach((road, r) => {
      const pad = road.w / 2 + 4;
      for (let i = 2; i < road.p.length; i += 2) {
        const [x1, z1, x2, z2] = [road.p[i - 2], road.p[i - 1], road.p[i], road.p[i + 1]];
        const id = this.segRoad.push(r) - 1;
        this.segs.push(x1, z1, x2, z2);
        const c0 = Math.floor((Math.min(x1, x2) - pad) / CELL);
        const c1 = Math.floor((Math.max(x1, x2) + pad) / CELL);
        const r0 = Math.floor((Math.min(z1, z2) - pad) / CELL);
        const r1 = Math.floor((Math.max(z1, z2) + pad) / CELL);
        for (let cz = r0; cz <= r1; cz++) {
          for (let cx = c0; cx <= c1; cx++) {
            const key = this.key(cx, cz);
            const list = this.grid.get(key);
            if (list) list.push(id);
            else this.grid.set(key, [id]);
          }
        }
      }
    });
  }

  private key(cx: number, cz: number) {
    return (cx + 4096) * 8192 + (cz + 4096);
  }

  /**
   * The road under (x, z). Inside an intersection several roads overlap, so prefer the one
   * running the way we're heading (dx, dz).
   */
  roadAt(x: number, z: number, dx: number, dz: number, slack = 3): number {
    const seg = this.segmentAt(x, z, dx, dz, slack);
    return seg < 0 ? -1 : this.segRoad[seg];
  }

  /**
   * Where the car is relative to traffic (US rules: keep right). Off the road surface: offRoad.
   * Heading against a one-way: wrongWay. Left of a two-way street's center line: oncoming.
   * Crossing or turning (heading more than ~45° off the street) counts as ok.
   */
  laneAt(x: number, z: number, dx: number, dz: number): 'ok' | 'oncoming' | 'wrongWay' | 'offRoad' {
    const seg = this.segmentAt(x, z, dx, dz, 0);
    if (seg < 0) return 'offRoad';
    const road = this.net.roads[this.segRoad[seg]];
    const o = seg * 4;
    const [x1, z1, x2, z2] = [this.segs[o], this.segs[o + 1], this.segs[o + 2], this.segs[o + 3]];
    const vx = x2 - x1, vz = z2 - z1;
    const len = Math.hypot(vx, vz) || 1;
    const along = (vx * dx + vz * dz) / len;
    if (Math.abs(along) < LANE_ALIGN) return 'ok';
    if (road.o) return along < 0 ? 'wrongWay' : 'ok';
    if (road.w < CENTERLINE_MIN_WIDTH) return 'ok';
    const t = Math.max(0, Math.min(1, ((x - x1) * vx + (z - z1) * vz) / (len * len)));
    // Right of travel in map space (+x east, +z south) is (-dz, dx); taken along the street.
    const side = ((x - (x1 + vx * t)) * -vz + (z - (z1 + vz * t)) * vx) / len * Math.sign(along);
    return side < -ONCOMING_OFFSET ? 'oncoming' : 'ok';
  }

  private segmentAt(x: number, z: number, dx: number, dz: number, slack: number): number {
    let best = -1;
    let bestScore = Infinity;
    for (const id of this.grid.get(this.key(Math.floor(x / CELL), Math.floor(z / CELL))) ?? []) {
      const road = this.net.roads[this.segRoad[id]];
      const o = id * 4;
      const [x1, z1, x2, z2] = [this.segs[o], this.segs[o + 1], this.segs[o + 2], this.segs[o + 3]];
      const vx = x2 - x1;
      const vz = z2 - z1;
      const len = Math.hypot(vx, vz) || 1;
      const t = Math.max(0, Math.min(1, ((x - x1) * vx + (z - z1) * vz) / (len * len)));
      const beyond = Math.hypot(x - (x1 + vx * t), z - (z1 + vz * t)) - road.w / 2;
      if (beyond > slack) continue;
      const misaligned = 1 - Math.abs((vx * dx + vz * dz) / len);
      const score = Math.max(beyond, 0) + misaligned * 8 - road.k * 0.2;
      if (score < bestScore) {
        bestScore = score;
        best = id;
      }
    }
    return best;
  }

  label(road: number): string {
    const r = this.net.roads[road];
    return r.n >= 0 ? this.net.names[r.n] : fallbackName(r.h);
  }

  /** Name of the street we're on, or null when off-road (parking lot, plaza, sidewalk). */
  streetAt(x: number, z: number, dx: number, dz: number): string | null {
    const road = this.roadAt(x, z, dx, dz);
    return road < 0 ? null : this.label(road);
  }

  /** First differently-named street crossing our path within `range` meters ahead. */
  nextCross(x: number, z: number, dx: number, dz: number, current: string | null, range = 160): string | null {
    for (let s = 8; s <= range; s += 4) {
      const px = x + dx * s;
      const pz = z + dz * s;
      // Look for a road running across our heading here.
      const road = this.roadAt(px, pz, -dz, dx, 0.5);
      if (road < 0) continue;
      const name = this.label(road);
      if (name !== current && this.net.roads[road].n >= 0) return name;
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
