import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { HALF, type Car } from './car';
import type { MapMeta } from './map';
import type { StreetLookup } from './streets';
import type { StuntContext } from './stunts';

/** Walls are felt out to this far beside the body (m). */
const WALL_REACH = 1.6;
/** Side rays at these offsets along the car (m from center). */
const RAY_STATIONS = [-1.5, 0, 1.5];
/** Street furniture this close beside the body (m) is a near miss; closer than the floor is a clip. */
const GRAZE_GAP = 0.9;
const GRAZE_FLOOR = 0.05;
const PROP_CELL = 8;

/**
 * What's around the taxi, for training-data detection: where it is, which lane it's in (and
 * whether that's an alley), how close the nearest wall runs beside it (physics rays), and which
 * street furniture it just slipped past.
 */
export class Surroundings {
  private readonly props = new Map<number, number[]>(); // cell -> [x, z, kind, id, ...]
  private readonly kinds: string[] = [];
  private readonly ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
  private readonly fwd = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly ctx: StuntContext = { lane: 'ok', wallGap: Infinity, grazes: [], people: [], x: 0, y: 0, z: 0, alley: false };

  constructor(private readonly meta: MapMeta, private readonly physics: RAPIER.World, private readonly streets: StreetLookup) {
    let id = 0;
    const add = (label: string, list: { x: number; z: number }[]) => {
      const kind = this.kinds.push(label) - 1;
      for (const p of list) {
        const key = this.key(Math.floor(p.x / PROP_CELL), Math.floor(p.z / PROP_CELL));
        const cell = this.props.get(key);
        if (cell) cell.push(p.x, p.z, kind, id++);
        else this.props.set(key, [p.x, p.z, kind, id++]);
      }
    };
    add('lamp post', meta.lamps);
    add('traffic signal', meta.signals);
    add('hydrant', meta.hydrants);
    add('trash can', meta.bins);
    add('street tree', meta.trees);
  }

  private key(cx: number, cz: number) {
    return (cx + 4096) * 8192 + (cz + 4096);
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
    ctx.alley = road >= 0 && this.meta.streets.roads[road].h === 'service';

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
    const cx = Math.floor(p.x / PROP_CELL), cz = Math.floor(p.z / PROP_CELL);
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cell = this.props.get(this.key(cx + dx, cz + dz));
        if (!cell) continue;
        for (let i = 0; i < cell.length; i += 4) {
          const ox = cell[i] - p.x, oz = cell[i + 1] - p.z;
          if (Math.abs(ox * fwd.x + oz * fwd.z) > HALF.z + 0.3) continue;
          const lateral = Math.abs(ox * right.x + oz * right.z) - HALF.x;
          if (lateral > GRAZE_FLOOR && lateral < GRAZE_GAP) ctx.grazes.push({ id: cell[i + 3], label: this.kinds[cell[i + 2]] });
        }
      }
    }
    return ctx;
  }
}
