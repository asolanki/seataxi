import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { HALF, type Car } from './car';
import type { StreetLookup } from './streets';
import type { StuntContext } from './stunts';
import { cellKey, POS_SCALE, PROP_CELL, type Props, type Streets } from './tables';

/** Walls are felt out to this far beside the body (m). */
const WALL_REACH = 1.6;
/** Side rays at these offsets along the car (m from center). */
const RAY_STATIONS = [-1.5, 0, 1.5];
/** Street furniture this close beside the body (m) is a near miss; closer than the floor is a clip. */
const GRAZE_GAP = 0.9;
const GRAZE_FLOOR = 0.05;
/** Prop kinds in the order the build numbers them: the four post lists, then the trees. */
const LABELS = ['lamp post', 'traffic signal', 'hydrant', 'trash can', 'street tree'];

/**
 * What's around the taxi, for training-data detection: where it is, which lane it's in (and
 * whether that's an alley), how close the nearest wall runs beside it (physics rays), and which
 * street furniture it just slipped past.
 */
export class Surroundings {
  /** Lamps, signals, hydrants and bins: x, y, z, yaw per post. */
  private readonly posts: Float32Array[];
  /** The `kind` index of service roads (alleys, parking aisles), or -1. */
  private readonly service: number;
  private readonly ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
  private readonly fwd = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly ctx: StuntContext = { lane: 'ok', wallGap: Infinity, grazes: [], people: [], x: 0, y: 0, z: 0, alley: false };

  constructor(private readonly props: Props, private readonly net: Streets, private readonly physics: RAPIER.World, private readonly streets: StreetLookup) {
    this.posts = [props.lamps, props.signals, props.hydrants, props.bins];
    this.service = net.kinds.indexOf('service');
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
        const hit = this.physics.castRay(this.ray, HALF.x + WALL_REACH, true, undefined, undefined, undefined, car.body,
          (c) => c.shapeType() !== RAPIER.ShapeType.HeightField);
        if (hit) gap = Math.min(gap, hit.timeOfImpact - HALF.x);
      }
    }
    ctx.wallGap = gap;

    // Street furniture has no collider: a pass within GRAZE_GAP of the body (but not through it).
    ctx.grazes.length = 0;
    const { grid, trees } = this.props;
    const cx = Math.floor(p.x / PROP_CELL), cz = Math.floor(p.z / PROP_CELL);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const c = grid.find(cellKey(cx + dx, cz + dz));
        if (c < 0) continue;
        for (let k = grid.start[c]; k < grid.start[c + 1]; k++) {
          const id = grid.items[k];
          let kind = 0;
          let i = id;
          while (kind < this.posts.length && i >= this.posts[kind].length / 4) i -= this.posts[kind++].length / 4;
          const posts = kind < this.posts.length ? this.posts[kind] : null;
          const ox = (posts ? posts[i * 4] : trees.x[i] / POS_SCALE) - p.x;
          const oz = (posts ? posts[i * 4 + 2] : trees.z[i] / POS_SCALE) - p.z;
          if (Math.abs(ox * fwd.x + oz * fwd.z) > HALF.z + 0.3) continue;
          const lateral = Math.abs(ox * right.x + oz * right.z) - HALF.x;
          if (lateral > GRAZE_FLOOR && lateral < GRAZE_GAP) ctx.grazes.push({ id, label: LABELS[kind] });
        }
      }
    }
    return ctx;
  }
}
