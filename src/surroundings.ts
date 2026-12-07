import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { Breakaway, type BreakSpec } from './breakaway';
import { HALF, SOLID_GROUPS, type Car, type PropStrike } from './car';
import type { Scenery } from './scenery';
import { Group } from './scenerykit';
import type { StreetSigns } from './signs';
import type { TileProps, TilePropsSource } from './streamtiles';
import type { StreetLookup } from './streets';
import type { StuntContext } from './stunts';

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
const PROP_CELL = 8;
/** Prop kinds: the four post lists and the trees in the order the tiles carry them, then signs. */
const LABELS = ['lamp post', 'traffic signal', 'hydrant', 'trash can', 'street tree', 'street sign'];
const POSTS = ['lamps', 'signals', 'hydrants', 'bins'] as const;
const TREE = 4;
const SIGN = 5;
/** The scenery group drawing each post kind (index = kind), where a knocked one is hidden. */
const POST_GROUPS = [Group.Lamp, Group.Signal, Group.Hydrant, Group.Bin];

/** What the taxi's footprint does to each kind of breakable furniture (index = kind). */
const BREAKABLE: (BreakSpec | null)[] = [
  // lamp post: a tall pole, a real knock
  { radius: 0.14, cost: 0.08, height: 8.6, thick: 0.12, color: '#7d8580', mass: 140 },
  // traffic signal: heaviest of the lot
  { radius: 0.11, cost: 0.1, height: 5.2, thick: 0.1, color: '#3f4a43', mass: 180 },
  // hydrant
  { radius: 0.19, cost: 0.05, height: 0.75, thick: 0.18, color: '#e0b632', mass: 90 },
  // trash can
  { radius: 0.32, cost: 0.03, height: 1, thick: 0.32, color: '#2f4a3a', mass: 40 },
  // street tree: solid (a trunk collider), never breaks
  null,
  // street sign post
  { radius: 0.06, cost: 0.03, height: 2.9, thick: 0.05, color: '#9aa0a6', mass: 15 },
];

/** Round trunk colliders kept on the nearest trees around the taxi. */
const TRUNKS = 10;
const TRUNK_HALF_HEIGHT = 1.6;
const TRUNK_SEARCH = 2; // cells each way
/** Re-place the trunks after the taxi moves this far (m). */
const TRUNK_REFRESH = 3;
const MIN_BREAK_SPEED = 2; // m/s

/**
 * Prop ids are stable across a tile leaving and coming back: its corner (in 100 m units), the
 * kind and the prop's index in the tile. They start at 2^48, clear of traffic's ids.
 */
const ID_BASE = 2 ** 48;
const KIND_SPAN = 2 ** 20;
const TILE_SPAN = KIND_SPAN * 8;
/** A cell entry: x, y, z, kind, id, footprint radius (a shrub has none), index in its tile. */
const STRIDE = 7;

/**
 * What's around the taxi, for training-data detection: where it is, which lane it's in (and
 * whether that's an alley), how close the nearest wall runs beside it (physics rays), and which
 * street furniture it just slipped past. It also makes the furniture physical: tree trunks are
 * solid round colliders near the taxi, and lamps, signals, signs, hydrants and bins break away.
 * The furniture comes and goes with the stream tiles.
 */
export class Surroundings {
  private readonly props = new Map<number, number[]>(); // PROP_CELL cell -> STRIDE numbers per prop
  /** The cells each resident tile wrote into, and its id range, for when it leaves. */
  private readonly tiles = new Map<string, { cells: number[]; lo: number; hi: number }>();
  /** Tile id by its id range's start, for a knocked sign's tile. */
  private readonly tileOf = new Map<number, string>();
  private readonly ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
  private readonly fwd = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly ctx: StuntContext = { lane: 'ok', wallGap: Infinity, grazes: [], people: [], x: 0, y: 0, z: 0, alley: false };
  private readonly breakaway: Breakaway;
  private readonly trunks: RAPIER.Collider[] = [];
  private readonly trunkId = new Float64Array(TRUNKS).fill(-1);
  private readonly nearD = new Float64Array(TRUNKS);
  /** The nearest trees: their cell entry (cell array and offset) while placing the trunks. */
  private readonly nearCell: number[][] = new Array(TRUNKS);
  private readonly nearAt = new Int32Array(TRUNKS);
  private trunkX = Infinity;
  private trunkZ = Infinity;
  private readonly strike: PropStrike = { cost: 0, side: 0 };
  /** The resident tiles' street signs: a knocked sign post hides its own post and blades. */
  private readonly signs: StreetSigns;
  /** The resident tiles' scenery: a knocked lamp, signal, hydrant or bin hides its instance. */
  private readonly scenery: Scenery;

  constructor(
    private readonly physics: RAPIER.World,
    private readonly streets: StreetLookup,
    source: TilePropsSource & { readonly signs: StreetSigns; readonly scenery: Scenery },
    scene: THREE.Scene,
  ) {
    for (const tile of source.residentProps()) this.addTile(tile);
    source.onProps((added, removed) => {
      for (const id of removed) this.removeTile(id);
      for (const tile of added) this.addTile(tile);
    });
    this.signs = source.signs;
    this.scenery = source.scenery;
    this.breakaway = new Breakaway(scene, physics);
    for (let i = 0; i < TRUNKS; i++) {
      const body = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -1000, 0));
      this.trunks.push(physics.createCollider(RAPIER.ColliderDesc.cylinder(TRUNK_HALF_HEIGHT, 0.2).setFriction(0.3), body));
    }
  }

  private key(cx: number, cz: number) {
    return (cx + 4096) * 8192 + (cz + 4096);
  }

  private addTile(tile: TileProps) {
    this.removeTile(tile.id);
    const lo = ID_BASE + ((Math.round(tile.x / 100) + 4096) * 8192 + (Math.round(tile.z / 100) + 4096)) * TILE_SPAN;
    const cells = new Set<number>();
    const put = (x: number, y: number, z: number, kind: number, i: number, radius: number) => {
      const key = this.key(Math.floor(x / PROP_CELL), Math.floor(z / PROP_CELL));
      const cell = this.props.get(key);
      const entry = [x, y, z, kind, lo + kind * KIND_SPAN + i, radius, i];
      if (cell) cell.push(...entry);
      else this.props.set(key, entry);
      cells.add(key);
    };
    POSTS.forEach((name, kind) => {
      const list = tile[name];
      if (list) for (let i = 0; i < list.count; i++) put(list.x[i], list.y[i], list.z[i], kind, i, BREAKABLE[kind]!.radius);
    });
    const trees = tile.trees;
    // Firs stand on a 0.9-scaled trunk, broadleaf trees on a size-scaled one, shrubs on none.
    if (trees) for (let i = 0; i < trees.count; i++) put(trees.x[i], trees.y[i], trees.z[i], TREE, i, trees.t[i] === 2 ? 0 : 0.24 * (trees.t[i] === 1 ? 0.9 : trees.s[i]));
    tile.signs?.forEach((s, i) => put(s.x, s.y, s.z, SIGN, i, BREAKABLE[SIGN]!.radius));
    this.tiles.set(tile.id, { cells: [...cells], lo, hi: lo + TILE_SPAN });
    this.tileOf.set(lo, tile.id);
  }

  /** Drop a released tile's furniture (a cell on its border may also hold its neighbour's). */
  private removeTile(id: string) {
    const tile = this.tiles.get(id);
    if (!tile) return;
    this.tiles.delete(id);
    this.tileOf.delete(tile.lo);
    for (const key of tile.cells) {
      const cell = this.props.get(key);
      if (!cell) continue;
      let w = 0;
      for (let r = 0; r < cell.length; r += STRIDE) {
        const pid = cell[r + 4];
        if (pid >= tile.lo && pid < tile.hi) continue;
        for (let k = 0; k < STRIDE; k++) cell[w + k] = cell[r + k];
        w += STRIDE;
      }
      if (w) cell.length = w;
      else this.props.delete(key);
    }
  }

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
        const cell = this.props.get(this.key(cx + dx, cz + dz));
        if (!cell) continue;
        for (let i = 0; i < cell.length; i += STRIDE) {
          const kind = cell[i + 3];
          if (kind === TREE) continue; // trunks are colliders
          const spec = BREAKABLE[kind]!;
          const px = cell[i], py = cell[i + 1], pz = cell[i + 2], id = cell[i + 4];
          const ox = px - x, oz = pz - z;
          const lat = ox * rx + oz * rz;
          if (Math.abs(ox * fx + oz * fz) > HALF.z + spec.radius || Math.abs(lat) > HALF.x + spec.radius) continue;
          if (this.breakaway.isDown(id)) continue;
          const index = cell[i + 6];
          let unhide: (() => void) | null;
          if (kind !== SIGN) unhide = this.scenery.hide(POST_GROUPS[kind], px, pz);
          else {
            const sign = this.tileOf.get(id - ((id - ID_BASE) % TILE_SPAN));
            unhide = sign !== undefined ? this.signs.hide(sign, index) : null;
          }
          this.breakaway.knock(id, spec, px, py, pz, vx, vz, unhide);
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
    const cx = Math.floor(x / PROP_CELL), cz = Math.floor(z / PROP_CELL);
    for (let dz = -TRUNK_SEARCH; dz <= TRUNK_SEARCH; dz++) {
      for (let dx = -TRUNK_SEARCH; dx <= TRUNK_SEARCH; dx++) {
        const cell = this.props.get(this.key(cx + dx, cz + dz));
        if (!cell) continue;
        for (let i = 0; i < cell.length; i += STRIDE) {
          if (cell[i + 3] !== TREE || cell[i + 5] === 0) continue;
          const d = (cell[i] - x) ** 2 + (cell[i + 2] - z) ** 2;
          let at: number;
          if (count < TRUNKS) at = count++;
          else if (d < this.nearD[TRUNKS - 1]) at = TRUNKS - 1;
          else continue;
          this.nearD[at] = d;
          this.nearCell[at] = cell;
          this.nearAt[at] = i;
          while (at > 0 && this.nearD[at - 1] > this.nearD[at]) {
            const td = this.nearD[at - 1]; this.nearD[at - 1] = this.nearD[at]; this.nearD[at] = td;
            const tc = this.nearCell[at - 1]; this.nearCell[at - 1] = this.nearCell[at]; this.nearCell[at] = tc;
            const ti = this.nearAt[at - 1]; this.nearAt[at - 1] = this.nearAt[at]; this.nearAt[at] = ti;
            at--;
          }
        }
      }
    }
    for (let s = 0; s < TRUNKS; s++) {
      const cell = s < count ? this.nearCell[s] : null;
      const at = this.nearAt[s];
      const want = cell ? cell[at + 4] : -1;
      if (this.trunkId[s] === want) continue;
      this.trunkId[s] = want;
      const collider = this.trunks[s];
      const body = collider.parent()!;
      if (!cell) {
        body.setTranslation({ x: 0, y: -1000, z: 0 }, false);
        continue;
      }
      collider.setRadius(cell[at + 5]);
      body.setTranslation({ x: cell[at], y: cell[at + 1] + TRUNK_HALF_HEIGHT - 0.2, z: cell[at + 2] }, false);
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
    ctx.alley = road >= 0 && this.streets.kind(road) === 'service';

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
        const cell = this.props.get(this.key(cx + dx, cz + dz));
        if (!cell) continue;
        for (let i = 0; i < cell.length; i += STRIDE) {
          const ox = cell[i] - p.x, oz = cell[i + 2] - p.z;
          if (Math.abs(ox * fwd.x + oz * fwd.z) > HALF.z + 0.3) continue;
          const lateral = Math.abs(ox * right.x + oz * right.z) - HALF.x;
          if (lateral <= Math.max(GRAZE_FLOOR, cell[i + 5] + GRAZE_FLOOR) || lateral >= GRAZE_GAP) continue;
          // A knocked prop is not a near miss; a sign post never paid one.
          const kind = cell[i + 3];
          if (kind === SIGN || this.breakaway.isDown(cell[i + 4])) continue;
          ctx.grazes.push({ id: cell[i + 4], label: LABELS[kind] });
        }
      }
    }
    return ctx;
  }
}
