import * as THREE from 'three';
import { Group } from './scenerykit';

/** Each drawn tree, post or street kit the segment from `a` to `b` passes through (Scenery.forEachBetween). */
export type SceneryBetween = (a: THREE.Vector3, b: THREE.Vector3, fn: (group: number, x: number, z: number) => void) => void;
/** Hide the instance of scenery `group` at (x, z) (Scenery.hide); returns what puts it back. */
export type SceneryHide = (group: number, x: number, z: number) => (() => void) | null;

/** A tree is its trunk and its crown: hiding either hides both. */
const TREE_GROUPS: readonly number[] = [Group.Trunk, Group.Fir, Group.Leafy];
/** Half the taxi's length (m): the lens keeps clear sight of its middle and both ends. */
const TAXI_HALF_LENGTH = 2;

/**
 * A clear line from a lens to the taxi, for photo mode's orbit and the shift reel's cameras: every
 * tree, lamp and street kit standing between the lens and the taxi's middle or either end is hidden
 * (the knocked-over furniture path, Scenery.hide), and comes back once it no longer stands there.
 * Worked out again only when the lens or the taxi has moved.
 */
export class ClearSight {
  /** Hidden instances by group and position, with what puts each back. */
  private readonly hidden = new Map<string, () => void>();
  private readonly lastLens = new THREE.Vector3(Infinity, 0, 0);
  private readonly lastTarget = new THREE.Vector3();
  private readonly sight = new THREE.Vector3();
  private readonly along = new THREE.Vector3();

  constructor(private readonly between: SceneryBetween, private readonly hide: SceneryHide) {}

  /** Clear the view from `lens` to `target`, the taxi's centre, the taxi turned by `quaternion`. */
  update(lens: THREE.Vector3, target: THREE.Vector3, quaternion: THREE.Quaternion): void {
    if (lens.distanceToSquared(this.lastLens) < 0.01 && target.distanceToSquared(this.lastTarget) < 0.01) return;
    this.restore();
    this.lastLens.copy(lens);
    this.lastTarget.copy(target);
    this.along.set(0, 0, TAXI_HALF_LENGTH).applyQuaternion(quaternion);
    for (const end of [0, 1, -1]) {
      this.sight.copy(target).addScaledVector(this.along, end);
      this.between(lens, this.sight, (group, x, z) => {
        for (const g of TREE_GROUPS.includes(group) ? TREE_GROUPS : [group]) {
          const key = `${g} ${x} ${z}`;
          if (this.hidden.has(key)) continue;
          const undo = this.hide(g, x, z);
          if (undo) this.hidden.set(key, undo);
        }
      });
    }
  }

  /** Put back everything hidden. */
  restore(): void {
    for (const undo of this.hidden.values()) undo();
    this.hidden.clear();
    this.lastLens.set(Infinity, 0, 0);
  }
}
