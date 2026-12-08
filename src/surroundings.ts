import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { Breakaway, type BreakSpec } from './breakaway';
import { HALF, SOLID_GROUPS, type Car, type PropStrike } from './car';
import { kitBody, type KitBody } from './kitbodies';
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
/**
 * Prop kinds: the four post lists and the trees in the order the tiles carry them, then signs.
 * A park or street kit's kind is its scenery group (Group.Park and up: src/kitbodies.ts).
 */
const LABELS = ['lamp post', 'traffic signal', 'hydrant', 'trash can', 'street tree', 'street sign'];
const POSTS = ['lamps', 'signals', 'hydrants', 'bins'] as const;
const TREE = 4;
const SIGN = 5;
/** The id slot of a tile's kits (after the posts, trees and signs). */
const KITS = 6;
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
/** Box colliders kept on the nearest solid kits (shelters, planters, stalls, play equipment). */
const SOLIDS = 12;
const COLLIDER_SEARCH = 2; // cells each way
/** Re-place the colliders after the taxi moves this far (m). */
const COLLIDER_REFRESH = 3;
const MIN_BREAK_SPEED = 2; // m/s

/**
 * Prop ids are stable across a tile leaving and coming back: its corner (in 100 m units), the
 * kind (KITS for every kit) and the prop's index in the tile. They start at 2^48, clear of
 * traffic's ids.
 */
const ID_BASE = 2 ** 48;
const KIND_SPAN = 2 ** 20;
const TILE_SPAN = KIND_SPAN * 8;
/**
 * A cell entry: x, y, z, kind, id, footprint radius (a shrub or a kit has none), index in its
 * tile, then a kit's yaw (cos, sin: its x axis is (cos, -sin)) and scale along x, y and z.
 */
const STRIDE = 12;

/** The nearest `size` cell entries of one sort, nearest first, while placing colliders on them. */
class Nearest {
  count = 0;
  readonly d: Float64Array;
  readonly cell: number[][];
  readonly at: Int32Array;
  /** The entry id each collider stands on (-1: parked). */
  readonly placed: Float64Array;

  constructor(readonly size: number) {
    this.d = new Float64Array(size);
    this.cell = new Array(size);
    this.at = new Int32Array(size);
    this.placed = new Float64Array(size).fill(-1);
  }

  offer(d: number, cell: number[], at: number) {
    let k: number;
    if (this.count < this.size) k = this.count++;
    else if (d < this.d[this.size - 1]) k = this.size - 1;
    else return;
    this.d[k] = d;
    this.cell[k] = cell;
    this.at[k] = at;
    while (k > 0 && this.d[k - 1] > this.d[k]) {
      const td = this.d[k - 1]; this.d[k - 1] = this.d[k]; this.d[k] = td;
      const tc = this.cell[k - 1]; this.cell[k - 1] = this.cell[k]; this.cell[k] = tc;
      const ti = this.at[k - 1]; this.at[k - 1] = this.at[k]; this.at[k] = ti;
      k--;
    }
  }
}

/**
 * What's around the taxi, for training-data detection: where it is, which lane it's in (and
 * whether that's an alley), how close the nearest wall runs beside it (physics rays), and which
 * street furniture it just slipped past. It also makes the furniture physical: tree trunks and
 * heavy kits (shelters, planters, stalls, play equipment) are solid colliders near the taxi, and
 * lamps, signals, signs, hydrants, bins and the light kits (lanterns, benches, racks, pay
 * stations, mailboxes, stop posts, bollards) break away. The furniture comes and goes with the
 * stream tiles: the posts from their prop lists, the kits from the instances the scenery draws.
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
  private readonly solids: RAPIER.Collider[] = [];
  private readonly nearTrees = new Nearest(TRUNKS);
  private readonly nearSolids = new Nearest(SOLIDS);
  private placedX = Infinity;
  private placedZ = Infinity;
  private readonly strike: PropStrike = { cost: 0, side: 0 };
  /** A knocked kit's stand-in, sized for its instance (Breakaway reads it only while knocking). */
  private readonly kitBox = { width: 1, depth: 1 };
  private readonly kitSpec: BreakSpec = { radius: 0, cost: 0, height: 1, thick: 0.1, color: '#000000', mass: 1 };
  /** The last kit measured against the taxi (kit()): its footprint centre's offset from the taxi, its reach along the taxi's heading and right, and whether its own axes keep the two apart. */
  private ox = 0;
  private oz = 0;
  private extF = 0;
  private extR = 0;
  private apart = false;
  /** The resident tiles' street signs: a knocked sign post hides its own post and blades. */
  private readonly signs: StreetSigns;
  /** The resident tiles' scenery: a knocked post or kit hides its instance; the kits come from it. */
  private readonly scenery: Scenery;

  constructor(
    private readonly physics: RAPIER.World,
    private readonly streets: StreetLookup,
    source: TilePropsSource & { readonly signs: StreetSigns; readonly scenery: Scenery },
    scene: THREE.Scene,
  ) {
    this.signs = source.signs;
    this.scenery = source.scenery;
    for (const tile of source.residentProps()) this.addTile(tile);
    source.onProps((added, removed) => {
      for (const id of removed) this.removeTile(id);
      for (const tile of added) this.addTile(tile);
    });
    this.breakaway = new Breakaway(scene, physics);
    for (let i = 0; i < TRUNKS; i++) {
      const body = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -1000, 0));
      this.trunks.push(physics.createCollider(RAPIER.ColliderDesc.cylinder(TRUNK_HALF_HEIGHT, 0.2).setFriction(0.3), body));
    }
    for (let i = 0; i < SOLIDS; i++) {
      const body = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -1000, 0));
      this.solids.push(physics.createCollider(RAPIER.ColliderDesc.cuboid(0.5, 0.5, 0.5).setFriction(0.3), body));
    }
  }

  private key(cx: number, cz: number) {
    return (cx + 4096) * 8192 + (cz + 4096);
  }

  /** Index a tile's furniture: its post lists, trees and signs, and the kits its scenery draws (already added). */
  private addTile(tile: TileProps) {
    this.removeTile(tile.id);
    const lo = ID_BASE + ((Math.round(tile.x / 100) + 4096) * 8192 + (Math.round(tile.z / 100) + 4096)) * TILE_SPAN;
    const cells = new Set<number>();
    const put = (x: number, y: number, z: number, kind: number, slot: number, i: number, radius: number, c = 1, s = 0, sx = 1, sy = 1, sz = 1) => {
      const key = this.key(Math.floor(x / PROP_CELL), Math.floor(z / PROP_CELL));
      const cell = this.props.get(key);
      const entry = [x, y, z, kind, lo + slot * KIND_SPAN + i, radius, i, c, s, sx, sy, sz];
      if (cell) cell.push(...entry);
      else this.props.set(key, entry);
      cells.add(key);
    };
    POSTS.forEach((name, kind) => {
      const list = tile[name];
      if (list) for (let i = 0; i < list.count; i++) put(list.x[i], list.y[i], list.z[i], kind, kind, i, BREAKABLE[kind]!.radius);
    });
    const trees = tile.trees;
    // Firs stand on a 0.9-scaled trunk, broadleaf trees on a size-scaled one, shrubs on none.
    if (trees) for (let i = 0; i < trees.count; i++) put(trees.x[i], trees.y[i], trees.z[i], TREE, TREE, i, trees.t[i] === 2 ? 0 : 0.24 * (trees.t[i] === 1 ? 0.9 : trees.s[i]));
    tile.signs?.forEach((s, i) => put(s.x, s.y, s.z, SIGN, SIGN, i, BREAKABLE[SIGN]!.radius));
    // Kits by their instance matrices: origin, yaw from the x column (sx·cos, 0, -sx·sin), scale.
    let n = 0;
    for (const { group, matrix: m, count } of this.scenery.kits(tile.id)) {
      if (!kitBody(group)) {
        n += count;
        continue;
      }
      for (let k = 0; k < count; k++, n++) {
        const e = k * 16;
        const sx = Math.hypot(m[e], m[e + 2]);
        if (!sx) continue; // hidden (knocked): never indexed while it lies there
        put(m[e + 12], m[e + 13], m[e + 14], group, KITS, n, 0, m[e] / sx, -m[e + 2] / sx, sx, m[e + 5], Math.hypot(m[e + 8], m[e + 10]));
      }
    }
    this.tiles.set(tile.id, { cells: [...cells], lo, hi: lo + TILE_SPAN });
    this.tileOf.set(lo, tile.id);
    this.placedX = Infinity; // its kits may need colliders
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
    this.placedX = Infinity;
  }

  /**
   * Measure kit entry `i` of `cell` (its `body`) against the taxi at (x, z) heading (fx, fz),
   * right (rx, rz), into ox, oz, extF, extR and apart.
   */
  private kit(cell: number[], i: number, body: KitBody, x: number, z: number, fx: number, fz: number, rx: number, rz: number) {
    const c = cell[i + 7], s = cell[i + 8], sx = cell[i + 9], sz = cell[i + 11];
    const bx = body.cx * sx, bz = body.cz * sz, hx = body.hx * sx, hz = body.hz * sz;
    const ox = cell[i] + c * bx + s * bz - x, oz = cell[i + 2] - s * bx + c * bz - z;
    // The kit's axes, x (c, -s) and z (s, c), against the taxi's.
    const xf = Math.abs(c * fx - s * fz), xr = Math.abs(c * rx - s * rz);
    const zf = Math.abs(s * fx + c * fz), zr = Math.abs(s * rx + c * rz);
    this.ox = ox;
    this.oz = oz;
    this.extF = hx * xf + hz * zf;
    this.extR = hx * xr + hz * zr;
    this.apart = Math.abs(ox * c - oz * s) > hx + HALF.x * xr + HALF.z * xf || Math.abs(ox * s + oz * c) > hz + HALF.x * zr + HALF.z * zf;
  }

  /**
   * Every physics step (Car.hooks.props): keep trunk and kit colliders on the nearest trees and
   * heavy kits, advance the knocked furniture, and break whatever furniture the taxi's footprint at
   * (x, z) heading (fx, fz) moving (vx, vz) now overlaps. Returns the speed it costs, or null.
   */
  step(dt: number, x: number, z: number, fx: number, fz: number, vx: number, vz: number): PropStrike | null {
    if (Math.hypot(x - this.placedX, z - this.placedZ) > COLLIDER_REFRESH) this.placeColliders(x, z);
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
          const px = cell[i], py = cell[i + 1], pz = cell[i + 2], id = cell[i + 4];
          let spec: BreakSpec;
          let ox: number, oz: number, extF: number, extR: number;
          const body = kind >= Group.Park ? kitBody(kind)! : null;
          if (body) {
            if (!body.spec) continue; // heavy kits are colliders
            this.kit(cell, i, body, x, z, fx, fz, rx, rz);
            if (this.apart) continue;
            spec = body.spec;
            ox = this.ox; oz = this.oz; extF = this.extF; extR = this.extR;
          } else {
            spec = BREAKABLE[kind]!;
            ox = px - x; oz = pz - z; extF = extR = spec.radius;
          }
          const lat = ox * rx + oz * rz;
          if (Math.abs(ox * fx + oz * fz) > HALF.z + extF || Math.abs(lat) > HALF.x + extR) continue;
          if (this.breakaway.isDown(id)) continue;
          const index = cell[i + 6];
          let unhide: (() => void) | null;
          if (body) {
            const c = cell[i + 7], s = cell[i + 8], sx = cell[i + 9], sy = cell[i + 10], sz = cell[i + 11];
            const k = this.kitSpec;
            k.radius = spec.radius;
            k.cost = spec.cost;
            k.color = spec.color;
            k.mass = spec.mass * sx;
            k.height = spec.height * sy;
            k.thick = spec.thick * Math.max(sx, sz);
            if (spec.box) {
              this.kitBox.width = spec.box.width * sx;
              this.kitBox.depth = spec.box.depth * sz;
              k.box = this.kitBox;
            } else k.box = undefined;
            unhide = this.scenery.hide(kind, px, pz);
            this.breakaway.knock(id, k, x + ox, py, z + oz, vx, vz, unhide, Math.atan2(s, c));
          } else {
            if (kind !== SIGN) unhide = this.scenery.hide(POST_GROUPS[kind], px, pz);
            else {
              const sign = this.tileOf.get(id - ((id - ID_BASE) % TILE_SPAN));
              unhide = sign !== undefined ? this.signs.hide(sign, index) : null;
            }
            this.breakaway.knock(id, spec, px, py, pz, vx, vz, unhide);
          }
          strike.cost = Math.min(0.15, strike.cost + spec.cost);
          strike.side = lat >= 0 ? 1 : -1;
        }
      }
    }
    return strike.cost > 0 ? strike : null;
  }

  /** Move the trunk and kit colliders onto the nearest trees and heavy kits (only the ones that change). */
  private placeColliders(x: number, z: number) {
    this.placedX = x;
    this.placedZ = z;
    const trees = this.nearTrees, solids = this.nearSolids;
    trees.count = 0;
    solids.count = 0;
    const cx = Math.floor(x / PROP_CELL), cz = Math.floor(z / PROP_CELL);
    for (let dz = -COLLIDER_SEARCH; dz <= COLLIDER_SEARCH; dz++) {
      for (let dx = -COLLIDER_SEARCH; dx <= COLLIDER_SEARCH; dx++) {
        const cell = this.props.get(this.key(cx + dx, cz + dz));
        if (!cell) continue;
        for (let i = 0; i < cell.length; i += STRIDE) {
          const kind = cell[i + 3];
          const d = (cell[i] - x) ** 2 + (cell[i + 2] - z) ** 2;
          if (kind === TREE) {
            if (cell[i + 5] !== 0) trees.offer(d, cell, i);
          } else if (kind >= Group.Park) {
            const body = kitBody(kind)!;
            if (body.spec) continue;
            // By its footprint's nearest reach, so a long net or a shelter counts before its centre is close.
            const reach = Math.max(body.hx * cell[i + 9], body.hz * cell[i + 11]) + Math.hypot(body.cx * cell[i + 9], body.cz * cell[i + 11]);
            solids.offer(Math.max(0, Math.sqrt(d) - reach), cell, i);
          }
        }
      }
    }
    for (let k = 0; k < TRUNKS; k++) {
      const cell = k < trees.count ? trees.cell[k] : null;
      const at = trees.at[k];
      const want = cell ? cell[at + 4] : -1;
      if (trees.placed[k] === want) continue;
      trees.placed[k] = want;
      const collider = this.trunks[k];
      const body = collider.parent()!;
      if (!cell) {
        body.setTranslation({ x: 0, y: -1000, z: 0 }, false);
        continue;
      }
      collider.setRadius(cell[at + 5]);
      body.setTranslation({ x: cell[at], y: cell[at + 1] + TRUNK_HALF_HEIGHT - 0.2, z: cell[at + 2] }, false);
    }
    for (let k = 0; k < SOLIDS; k++) {
      const cell = k < solids.count ? solids.cell[k] : null;
      const at = solids.at[k];
      const want = cell ? cell[at + 4] : -1;
      if (solids.placed[k] === want) continue;
      solids.placed[k] = want;
      const collider = this.solids[k];
      const rigid = collider.parent()!;
      if (!cell) {
        rigid.setTranslation({ x: 0, y: -1000, z: 0 }, false);
        continue;
      }
      const body = kitBody(cell[at + 3])!;
      const c = cell[at + 7], s = cell[at + 8], sx = cell[at + 9], sy = cell[at + 10], sz = cell[at + 11];
      const bx = body.cx * sx, bz = body.cz * sz, hy = (body.height * sy) / 2;
      collider.setHalfExtents({ x: body.hx * sx, y: hy, z: body.hz * sz });
      rigid.setTranslation({ x: cell[at] + c * bx + s * bz, y: cell[at + 1] + hy, z: cell[at + 2] - s * bx + c * bz }, false);
      const yaw = Math.atan2(s, c);
      rigid.setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) }, false);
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

    // Street furniture: a pass within GRAZE_GAP of the body that did not touch it (a kit's from its footprint's edge).
    ctx.grazes.length = 0;
    const cx = Math.floor(p.x / PROP_CELL), cz = Math.floor(p.z / PROP_CELL);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cell = this.props.get(this.key(cx + dx, cz + dz));
        if (!cell) continue;
        for (let i = 0; i < cell.length; i += STRIDE) {
          const kind = cell[i + 3];
          const kit = kind >= Group.Park ? kitBody(kind)! : null;
          let ox: number, oz: number, extF = 0, lo: number, hi = GRAZE_GAP;
          if (kit) {
            this.kit(cell, i, kit, p.x, p.z, fwd.x, fwd.z, right.x, right.z);
            ox = this.ox; oz = this.oz; extF = this.extF;
            lo = this.extR + GRAZE_FLOOR;
            hi += this.extR;
          } else {
            ox = cell[i] - p.x; oz = cell[i + 2] - p.z;
            lo = Math.max(GRAZE_FLOOR, cell[i + 5] + GRAZE_FLOOR);
          }
          if (Math.abs(ox * fwd.x + oz * fwd.z) > HALF.z + 0.3 + extF) continue;
          const lateral = Math.abs(ox * right.x + oz * right.z) - HALF.x;
          if (lateral <= lo || lateral >= hi) continue;
          // A knocked prop is not a near miss; a sign post never paid one.
          if (kind === SIGN || this.breakaway.isDown(cell[i + 4])) continue;
          ctx.grazes.push({ id: cell[i + 4], label: kit ? kit.label : LABELS[kind] });
        }
      }
    }
    return ctx;
  }
}
