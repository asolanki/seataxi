import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { Breakaway, type BreakSpec } from './breakaway';
import { HALF, SOLID_GROUPS, type Car, type PropStrike } from './car';
import type { SignData } from './signs';
import type { StreetLookup } from './streets';
import type { StuntContext } from './stunts';
import { cellKey, POS_SCALE, PROP_CELL, TREE_SIZE_SCALE, type Props, type Streets } from './tables';

/** Walls are felt out to this far beside the body (m). */
const WALL_REACH = 1.6;
/** Side rays at these offsets along the car (m from center). */
const RAY_STATIONS = [-1.5, 0, 1.5];
/**
 * Street furniture this close beside the body (m) is a near miss. Closer than the prop's own
 * radius is a hit (it breaks, or for a tree it is solid), never a near miss.
 */
const GRAZE_GAP = 0.9;
const GRAZE_FLOOR = 0.05;
/** Prop kinds: the four post lists and the trees in the order the build numbers them, then signs. */
const LABELS = ['lamp post', 'traffic signal', 'hydrant', 'trash can', 'street tree', 'street sign'];
const TREE = 4;
const SIGN = 5;

/** What the taxi's footprint does to each kind of breakable furniture (index = kind). */
const BREAKABLE: (BreakSpec | null)[] = [
  // lamp post: a tall pole, a real knock
  { radius: 0.14, cost: 0.08, height: 8.6, thick: 0.12, color: '#7d8580', mass: 140, reach: 2.6, top: 9.2 },
  // traffic signal: heaviest of the lot
  { radius: 0.11, cost: 0.1, height: 5.2, thick: 0.1, color: '#3f4a43', mass: 180, reach: 4.4, top: 5.8 },
  // hydrant
  { radius: 0.19, cost: 0.05, height: 0.75, thick: 0.18, color: '#e0b632', mass: 90, reach: 0.45, top: 1 },
  // trash can
  { radius: 0.32, cost: 0.03, height: 1, thick: 0.32, color: '#2f4a3a', mass: 40, reach: 0.5, top: 1.2 },
  // street tree: solid (a trunk collider), never breaks
  null,
  // street sign post
  { radius: 0.06, cost: 0.03, height: 2.9, thick: 0.05, color: '#9aa0a6', mass: 15, reach: 0.2, top: 3 },
];

/** Round trunk colliders kept on the nearest trees around the taxi. */
const TRUNKS = 10;
const TRUNK_HALF_HEIGHT = 1.6;
const TRUNK_SEARCH = 2; // cells each way
/** Re-place the trunks after the taxi moves this far (m). */
const TRUNK_REFRESH = 3;
const MIN_BREAK_SPEED = 2; // m/s

/**
 * What's around the taxi, for training-data detection: where it is, which lane it's in (and
 * whether that's an alley), how close the nearest wall runs beside it (physics rays), and which
 * street furniture it just slipped past. It also makes the furniture physical: tree trunks are
 * solid round colliders near the taxi, and lamps, signals, signs, hydrants and bins break away.
 *
 * Prop ids are the build's (lamps, signals, hydrants, bins, trees), then the street signs.
 */
export class Surroundings {
  /** Lamps, signals, hydrants and bins: x, y, z, yaw per post. */
  private readonly posts: Float32Array[];
  /** First prop id of each kind (LABELS order), and one past the last sign. */
  private readonly firstId: number[];
  /** Street-sign indices by PROP_CELL cell (signs are not in the build's prop grid). */
  private readonly signCells = new Map<number, number[]>();
  /** The `kind` index of service roads (alleys, parking aisles), or -1. */
  private readonly service: number;
  private readonly ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
  private readonly fwd = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly ctx: StuntContext = { lane: 'ok', wallGap: Infinity, grazes: [], people: [], x: 0, y: 0, z: 0, alley: false };
  private readonly breakaway: Breakaway;
  private readonly trunks: RAPIER.Collider[] = [];
  private readonly trunkId = new Int32Array(TRUNKS).fill(-1);
  private readonly nearId = new Int32Array(TRUNKS);
  private readonly nearD = new Float64Array(TRUNKS);
  private trunkX = Infinity;
  private trunkZ = Infinity;
  private readonly strike: PropStrike = { cost: 0, side: 0 };
  /** The prop decode() last read. */
  private kind = 0;
  private index = 0;
  private px = 0;
  private py = 0;
  private pz = 0;
  private radius = 0;

  constructor(
    private readonly props: Props,
    private readonly net: Streets,
    private readonly physics: RAPIER.World,
    private readonly streets: StreetLookup,
    private readonly signs: SignData[],
    scene: THREE.Scene,
  ) {
    this.posts = [props.lamps, props.signals, props.hydrants, props.bins];
    this.service = net.kinds.indexOf('service');
    this.firstId = [0];
    for (const list of this.posts) this.firstId.push(this.firstId[this.firstId.length - 1] + list.length / 4);
    this.firstId.push(this.firstId[TREE] + props.trees.count);
    this.firstId.push(this.firstId[SIGN] + signs.length);
    signs.forEach((s, i) => {
      const key = cellKey(Math.floor(s.x / PROP_CELL), Math.floor(s.z / PROP_CELL));
      const cell = this.signCells.get(key);
      if (cell) cell.push(i);
      else this.signCells.set(key, [i]);
    });

    this.breakaway = new Breakaway(scene, physics, signs);
    for (let i = 0; i < TRUNKS; i++) {
      const body = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -1000, 0));
      this.trunks.push(physics.createCollider(RAPIER.ColliderDesc.cylinder(TRUNK_HALF_HEIGHT, 0.2).setFriction(0.3), body));
    }
  }

  /** Read prop `id` into kind, index, position and footprint radius (a shrub has none). */
  private decode(id: number) {
    let kind = 0;
    while (id >= this.firstId[kind + 1]) kind++;
    const i = id - this.firstId[kind];
    this.kind = kind;
    this.index = i;
    if (kind < TREE) {
      const posts = this.posts[kind];
      this.px = posts[i * 4];
      this.py = posts[i * 4 + 1];
      this.pz = posts[i * 4 + 2];
      this.radius = BREAKABLE[kind]!.radius;
    } else if (kind === TREE) {
      const trees = this.props.trees;
      this.px = trees.x[i] / POS_SCALE;
      this.py = trees.y[i] / POS_SCALE;
      this.pz = trees.z[i] / POS_SCALE;
      // Firs stand on a 0.9-scaled trunk, broadleaf trees on a size-scaled one, shrubs on none.
      const t = trees.t[i];
      this.radius = t === 2 ? 0 : 0.24 * (t === 1 ? 0.9 : trees.s[i] / TREE_SIZE_SCALE);
    } else {
      const s = this.signs[i];
      this.px = s.x;
      this.py = s.y;
      this.pz = s.z;
      this.radius = BREAKABLE[SIGN]!.radius;
    }
  }

  /** Prop ids in PROP_CELL cell (cx, cz), build grid then signs, into `out` (cleared first). */
  private cellIds(cx: number, cz: number, out: number[]) {
    out.length = 0;
    const key = cellKey(cx, cz);
    const grid = this.props.grid;
    const c = grid.find(key);
    if (c >= 0) for (let k = grid.start[c]; k < grid.start[c + 1]; k++) out.push(grid.items[k]);
    const signs = this.signCells.get(key);
    if (signs) for (const s of signs) out.push(this.firstId[SIGN] + s);
  }
  private readonly ids: number[] = [];

  /**
   * Every physics step (Car.hooks.props): keep trunk colliders on the nearest trees, advance the
   * knocked furniture, and break whatever furniture the taxi's footprint at (x, z) heading
   * (fx, fz) moving (vx, vz) now overlaps. Returns the speed it costs, or null.
   */
  step(dt: number, x: number, z: number, fx: number, fz: number, vx: number, vz: number): PropStrike | null {
    if (Math.hypot(x - this.trunkX, z - this.trunkZ) > TRUNK_REFRESH) this.placeTrunks(x, z);
    this.breakaway.update(dt, x, z);
    if (Math.hypot(vx, vz) < MIN_BREAK_SPEED) return null;
    const fl = Math.hypot(fx, fz) || 1;
    fx /= fl;
    fz /= fl;
    const rx = -fz;
    const rz = fx;
    const strike = this.strike;
    strike.cost = 0;
    strike.side = 0;
    const cx = Math.floor(x / PROP_CELL), cz = Math.floor(z / PROP_CELL);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        this.cellIds(cx + dx, cz + dz, this.ids);
        for (const id of this.ids) {
          if (id >= this.firstId[TREE] && id < this.firstId[SIGN]) continue; // trunks are colliders
          this.decode(id);
          const spec = BREAKABLE[this.kind]!;
          const ox = this.px - x, oz = this.pz - z;
          const lat = ox * rx + oz * rz;
          if (Math.abs(ox * fx + oz * fz) > HALF.z + spec.radius || Math.abs(lat) > HALF.x + spec.radius) continue;
          if (this.breakaway.isDown(id)) continue;
          this.breakaway.knock(id, spec, this.px, this.py, this.pz, vx, vz, this.kind === SIGN ? this.index : -1);
          strike.cost = Math.min(0.15, strike.cost + spec.cost);
          strike.side = lat >= 0 ? 1 : -1;
        }
      }
    }
    return strike.cost > 0 ? strike : null;
  }

  /** Move the trunk colliders onto the TRUNKS nearest trees (only the ones that change). */
  private placeTrunks(x: number, z: number) {
    this.trunkX = x;
    this.trunkZ = z;
    let count = 0;
    const trees = this.props.trees;
    const first = this.firstId[TREE];
    const cx = Math.floor(x / PROP_CELL), cz = Math.floor(z / PROP_CELL);
    for (let dz = -TRUNK_SEARCH; dz <= TRUNK_SEARCH; dz++) {
      for (let dx = -TRUNK_SEARCH; dx <= TRUNK_SEARCH; dx++) {
        const grid = this.props.grid;
        const c = grid.find(cellKey(cx + dx, cz + dz));
        if (c < 0) continue;
        for (let k = grid.start[c]; k < grid.start[c + 1]; k++) {
          const i = grid.items[k] - first;
          if (i < 0 || i >= trees.count || trees.t[i] === 2) continue;
          const d = (trees.x[i] / POS_SCALE - x) ** 2 + (trees.z[i] / POS_SCALE - z) ** 2;
          let at: number;
          if (count < TRUNKS) at = count++;
          else if (d < this.nearD[TRUNKS - 1]) at = TRUNKS - 1;
          else continue;
          this.nearD[at] = d;
          this.nearId[at] = first + i;
          while (at > 0 && this.nearD[at - 1] > this.nearD[at]) {
            const td = this.nearD[at - 1]; this.nearD[at - 1] = this.nearD[at]; this.nearD[at] = td;
            const ti = this.nearId[at - 1]; this.nearId[at - 1] = this.nearId[at]; this.nearId[at] = ti;
            at--;
          }
        }
      }
    }
    for (let s = 0; s < TRUNKS; s++) {
      const want = s < count ? this.nearId[s] : -1;
      if (this.trunkId[s] === want) continue;
      this.trunkId[s] = want;
      const collider = this.trunks[s];
      const body = collider.parent()!;
      if (want < 0) {
        body.setTranslation({ x: 0, y: -1000, z: 0 }, false);
        continue;
      }
      this.decode(want);
      collider.setRadius(this.radius);
      body.setTranslation({ x: this.px, y: this.py + TRUNK_HALF_HEIGHT - 0.2, z: this.pz }, false);
    }
  }

  sense(car: Car): StuntContext {
    const p = car.mesh.position;
    const fwd = this.fwd.set(0, 0, 1).applyQuaternion(car.mesh.quaternion).setY(0).normalize();
    const right = this.right.set(-fwd.z, 0, fwd.x);
    const ctx = this.ctx;
    ctx.lane = this.streets.laneAt(p.x, p.z, fwd.x, fwd.z);
    ctx.x = p.x; ctx.y = p.y; ctx.z = p.z;
    // Service roads (alleys, parking aisles) are mapped streets the router never plans through.
    const road = ctx.lane === 'offRoad' ? -1 : this.streets.roadAt(p.x, p.z, fwd.x, fwd.z, 0);
    ctx.alley = road >= 0 && this.net.kind[road] === this.service;

    // Walls: horizontal rays out of each side at three stations; terrain doesn't count.
    let gap = Infinity;
    const body = car.body.translation();
    for (const along of RAY_STATIONS) {
      for (const side of [1, -1]) {
        Object.assign(this.ray.origin, { x: body.x + fwd.x * along, y: body.y, z: body.z + fwd.z * along });
        Object.assign(this.ray.dir, { x: right.x * side, y: 0, z: right.z * side });
        const hit = this.physics.castRay(this.ray, HALF.x + WALL_REACH, true, undefined, SOLID_GROUPS, undefined, car.body,
          (c) => c.shapeType() !== RAPIER.ShapeType.HeightField);
        if (hit) gap = Math.min(gap, hit.timeOfImpact - HALF.x);
      }
    }
    ctx.wallGap = gap;

    // Street furniture: a pass within GRAZE_GAP of the body that did not touch it.
    ctx.grazes.length = 0;
    const cx = Math.floor(p.x / PROP_CELL), cz = Math.floor(p.z / PROP_CELL);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        this.cellIds(cx + dx, cz + dz, this.ids);
        for (const id of this.ids) {
          this.decode(id);
          const ox = this.px - p.x, oz = this.pz - p.z;
          if (Math.abs(ox * fwd.x + oz * fwd.z) > HALF.z + 0.3) continue;
          const lateral = Math.abs(ox * right.x + oz * right.z) - HALF.x;
          if (lateral <= Math.max(GRAZE_FLOOR, this.radius + GRAZE_FLOOR) || lateral >= GRAZE_GAP) continue;
          // A knocked prop is not a near miss; a sign post never paid one.
          if (this.kind === SIGN || this.breakaway.isDown(id)) continue;
          ctx.grazes.push({ id, label: LABELS[this.kind] });
        }
      }
    }
    return ctx;
  }
}
