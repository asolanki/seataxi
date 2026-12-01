import type { Districts, Road } from './districts';

/**
 * Street-name lookup over the loaded districts' roads: which street the car is on, the next
 * cross street ahead, and the neighborhood. A uniform grid keeps each query to a handful of
 * segments; a road is indexed when its district attaches and dropped when the last district
 * carrying it detaches. Also home to the rebuild helper the other street consumers share.
 */

/** The whole-map street list map.json used to carry (map.ts, minimap.ts); the runtime reads districts' Road. */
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

/** An empty cell, so a lookup in a cell with no streets allocates nothing. */
const NONE: readonly number[] = [];

/**
 * The loaded roads in ascending id, the order the whole-map build walked them: a network built
 * over everything matches it (junction merging and tie-breaks depend on that order).
 */
export function loadedRoads(districts: Districts): Road[] {
  const ids = new Float64Array(districts.roads.size);
  let k = 0;
  for (const id of districts.roads.keys()) ids[k++] = id;
  ids.sort();
  const roads = new Array<Road>(ids.length);
  for (let i = 0; i < ids.length; i++) roads[i] = districts.roads.get(ids[i])!;
  return roads;
}

/** A rebuild turn reads the clock once per this many `late()` calls (one call per road or node). */
const LATE_CHECK = 4;
/**
 * Time (ms) per frame the street consumers' deferred work may take together (see streetBudget);
 * a district's listeners (~0.5-1.5 ms for all consumers) run on top of it in the frame it attaches.
 */
const FRAME_BUDGET_MS = 2;
/** A turn shorter than this is not worth starting (ms). */
const MIN_TURN_MS = 0.25;
/** StreetLookup indexes arriving roads (and clears out leaving ones) at most this long a frame (ms). */
const INDEX_TURN_MS = 1;

/**
 * The street consumers' shared per-frame allowance for the work districts coming and going leave
 * them (graph rebuilds, indexing, camp layouts): however many react, together they spend at most
 * FRAME_BUDGET_MS a frame on it. Every consumer takes one turn per frame, busy or not, so a
 * consumer taking a second turn means a new frame has begun.
 */
class FrameBudget {
  private spent = 0;
  private readonly turns = new Set<object>();

  /** Start `who`'s turn: the time it may spend now, at most `want` ms (0 = wait for the next frame). */
  take(who: object, want: number): number {
    if (this.turns.has(who)) {
      this.turns.clear();
      this.spent = 0;
    }
    this.turns.add(who);
    const left = Math.min(want, FRAME_BUDGET_MS - this.spent);
    return left < MIN_TURN_MS ? 0 : left;
  }

  /** Book the time a turn took. */
  spend(ms: number) {
    this.spent += ms;
  }
}

export const streetBudget = new FrameBudget();

/**
 * A road-indexed network (traffic's junction graph, street life's walking graph) that follows the
 * loaded districts. When roads come or go it is rebuilt over a snapshot of the loaded roads, one
 * turn of the shared street budget per frame (`step`), and handed over whole once done: the
 * network in use is never half-built, and it holds its own references to the roads it carries,
 * so nothing it indexes can vanish under it. Roads that leave meanwhile are reported at once
 * (`gone`) so the consumer stops entering them; `install` is told which of the new network's
 * roads have left since its snapshot.
 */
export class NetworkRebuild<N> {
  private job: Generator<void, N, void> | null = null;
  private dirty = false;
  /** Roads that left after the running build took its snapshot. */
  private readonly left = new Set<number>();
  private deadline = Infinity;
  private calls = 0;
  /** For the build: true once this turn's time is spent (the clock is read every LATE_CHECK calls). */
  readonly late = (): boolean => {
    if (++this.calls < LATE_CHECK) return false;
    this.calls = 0;
    return performance.now() > this.deadline;
  };

  constructor(
    private readonly districts: Districts,
    private readonly turnMs: number,
    private readonly build: (roads: Road[], late: () => boolean) => Generator<void, N, void>,
    private readonly install: (net: N, left: ReadonlySet<number>) => void,
    gone: (removed: Road[]) => void,
  ) {
    districts.onRoads((added, removed) => {
      this.dirty = true;
      if (this.job) {
        for (const road of added) this.left.delete(road.id);
        for (const road of removed) this.left.add(road.id);
      }
      gone(removed);
    });
  }

  /** Build over everything loaded and install it in one go (construction, before the first frame). */
  buildNow() {
    this.start();
    this.run(Infinity);
  }

  /** Per frame: a turn of the running rebuild, or the start of one if the roads have changed. */
  step() {
    const ms = streetBudget.take(this, this.turnMs);
    if (!ms || (!this.job && !this.dirty)) return;
    const t0 = performance.now();
    if (!this.job) this.start();
    this.run(t0 + ms);
    streetBudget.spend(performance.now() - t0);
  }

  private start() {
    this.dirty = false;
    this.left.clear();
    this.job = this.build(loadedRoads(this.districts), this.late);
  }

  private run(deadline: number) {
    this.deadline = deadline;
    this.calls = 0;
    const result = this.job!.next();
    if (!result.done) return;
    this.job = null;
    this.install(result.value, this.left);
    this.left.clear();
  }
}

/** A loaded road in the lookup and the segment slots it holds. */
interface Indexed {
  road: Road;
  slots: number[];
}

export class StreetLookup {
  private readonly grid = new Map<number, number[]>();
  /** Per segment slot: x1, z1, x2, z2. A road that leaves frees its slots for the next to arrive. */
  private readonly segs: number[] = [];
  /** Per segment slot: the road's id (-1 = left or free), the segment's index along it, the road's width and rank. */
  private readonly segRoad: number[] = [];
  private readonly segIndex: number[] = [];
  private readonly segWidth: number[] = [];
  private readonly segRank: number[] = [];
  private readonly freeSlots: number[] = [];
  /** The indexed roads by id. */
  private readonly indexed = new Map<number, Indexed>();
  /** Roads that arrived and wait for update() to index them. */
  private readonly pending = new Map<number, Road>();
  /** Slots of roads that left: out of every query already, still to be dropped from their grid cells. */
  private readonly stale: number[] = [];
  /** The last road we named: at an intersection the cross street must not steal the HUD. */
  private current = -1;

  constructor(
    districts: Districts,
    private readonly hoods: Neighborhood[],
  ) {
    for (const road of districts.roads.values()) this.add(road);
    districts.onRoads((added, removed) => {
      for (const road of removed) this.remove(road.id);
      for (const road of added) if (!this.indexed.has(road.id)) this.pending.set(road.id, road);
    });
  }

  /**
   * Per frame: index the roads that arrived and clear out the slots of those that left, in a turn
   * of the shared street budget (a downtown district is ~20k grid entries, several ms in one go).
   * New roads are a district away from the taxi, so a few frames' wait is never seen.
   */
  update() {
    const ms = streetBudget.take(this, INDEX_TURN_MS);
    if (!ms || (!this.pending.size && !this.stale.length)) return;
    const t0 = performance.now();
    const end = t0 + ms;
    // Slots are reused only once out of every cell, so clear first.
    while (this.stale.length && performance.now() < end) {
      const slot = this.stale.pop()!;
      this.cover(slot, false);
      this.freeSlots.push(slot);
    }
    for (const [id, road] of this.pending) {
      if (performance.now() >= end) break;
      this.pending.delete(id);
      this.add(road);
    }
    streetBudget.spend(performance.now() - t0);
  }

  /** The loaded road with this id (as roadAt returns), or undefined once it has left. */
  road(id: number): Road | undefined {
    return this.indexed.get(id)?.road;
  }

  private add(road: Road) {
    const slots: number[] = [];
    const p = road.p;
    for (let i = 2; i < p.length; i += 2) {
      const slot = this.freeSlots.pop() ?? this.segRoad.length;
      const o = slot * 4;
      this.segs[o] = p[i - 2];
      this.segs[o + 1] = p[i - 1];
      this.segs[o + 2] = p[i];
      this.segs[o + 3] = p[i + 1];
      this.segRoad[slot] = road.id;
      this.segIndex[slot] = i / 2 - 1;
      this.segWidth[slot] = road.w;
      this.segRank[slot] = road.k;
      this.cover(slot, true);
      slots.push(slot);
    }
    this.indexed.set(road.id, { road, slots });
  }

  /** Out of every query at once; out of the grid cells (and free for reuse) over the next updates. */
  private remove(id: number) {
    if (this.pending.delete(id)) return;
    const entry = this.indexed.get(id);
    if (!entry) return;
    for (const slot of entry.slots) {
      this.segRoad[slot] = -1;
      this.stale.push(slot);
    }
    this.indexed.delete(id);
    if (this.current === id) this.current = -1;
  }

  /** Enter the slot in (or drop it from) every grid cell its padded bounds touch. */
  private cover(slot: number, add: boolean) {
    const o = slot * 4;
    const x1 = this.segs[o];
    const z1 = this.segs[o + 1];
    const x2 = this.segs[o + 2];
    const z2 = this.segs[o + 3];
    const pad = this.segWidth[slot] / 2 + 4;
    const c0 = Math.floor((Math.min(x1, x2) - pad) / CELL);
    const c1 = Math.floor((Math.max(x1, x2) + pad) / CELL);
    const r0 = Math.floor((Math.min(z1, z2) - pad) / CELL);
    const r1 = Math.floor((Math.max(z1, z2) + pad) / CELL);
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const key = this.key(cx, cz);
        const list = this.grid.get(key);
        if (add) {
          if (list) list.push(slot);
          else this.grid.set(key, [slot]);
        } else if (list) {
          const at = list.indexOf(slot);
          if (at >= 0) {
            list[at] = list[list.length - 1];
            list.pop();
          }
          if (!list.length) this.grid.delete(key);
        }
      }
    }
  }

  private key(cx: number, cz: number) {
    return (cx + 4096) * 8192 + (cz + 4096);
  }

  /**
   * The road under (x, z), as a road id (-1 off-road; see road()). Inside an intersection several
   * roads overlap, so prefer the one running the way we're heading (dx, dz).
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
    const road = this.indexed.get(this.segRoad[seg])!.road;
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
    for (const id of this.grid.get(this.key(Math.floor(x / CELL), Math.floor(z / CELL))) ?? NONE) {
      if (this.segRoad[id] < 0) continue; // its road has left; the slot leaves the cell in update()
      const o = id * 4;
      const [x1, z1, x2, z2] = [this.segs[o], this.segs[o + 1], this.segs[o + 2], this.segs[o + 3]];
      const vx = x2 - x1;
      const vz = z2 - z1;
      const len = Math.hypot(vx, vz) || 1;
      const t = Math.max(0, Math.min(1, ((x - x1) * vx + (z - z1) * vz) / (len * len)));
      const beyond = Math.hypot(x - (x1 + vx * t), z - (z1 + vz * t)) - this.segWidth[id] / 2;
      if (beyond > slack) continue;
      const misaligned = 1 - Math.abs((vx * dx + vz * dz) / len);
      const score = Math.max(beyond, 0) + misaligned * 8 - this.segRank[id] * 0.2;
      // A tie goes to the lower road id, then the earlier segment: the order a whole-map index kept.
      const earlier = score === bestScore && (this.segRoad[id] !== this.segRoad[best]
        ? this.segRoad[id] < this.segRoad[best]
        : this.segIndex[id] < this.segIndex[best]);
      if (score < bestScore || earlier) {
        bestScore = score;
        best = id;
      }
    }
    return best;
  }

  /** Is (x,z) still inside this road's asphalt? Used to keep a name through an intersection. */
  private onRoad(road: number, x: number, z: number): boolean {
    const entry = this.indexed.get(road);
    if (!entry) return false;
    const width = entry.road.w;
    for (const id of this.grid.get(this.key(Math.floor(x / CELL), Math.floor(z / CELL))) ?? NONE) {
      if (this.segRoad[id] !== road) continue;
      const o = id * 4;
      const [x1, z1, x2, z2] = [this.segs[o], this.segs[o + 1], this.segs[o + 2], this.segs[o + 3]];
      const vx = x2 - x1;
      const vz = z2 - z1;
      const len2 = vx * vx + vz * vz || 1;
      const t = Math.max(0, Math.min(1, ((x - x1) * vx + (z - z1) * vz) / len2));
      if (Math.hypot(x - (x1 + vx * t), z - (z1 + vz * t)) <= width / 2 + 0.4) return true;
    }
    return false;
  }

  /** Display name of a loaded road: its name tag, or the fallback for its class ('' once it has left). */
  label(road: number): string {
    const r = this.indexed.get(road)?.road;
    if (!r) return '';
    return r.name !== '' ? r.name : fallbackName(r.h);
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
      if (name !== current && this.indexed.get(road)!.road.name !== '') return name;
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
