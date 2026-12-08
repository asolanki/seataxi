import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { DEBRIS_GROUPS } from './car';
import { instancedDepth } from './materials';

/**
 * Street furniture the taxi knocks over. The caller hides the standing prop where it is drawn
 * (Scenery.hide for posts and kits, StreetSigns.hide for a street sign) and hands over what puts
 * it back; a stand-in of the same size and colour (a cylinder for a post, a box for a kit with a
 * footprint) tumbles away as a pooled dynamic body for a few seconds. The original comes back
 * once the taxi is well away from it.
 */

export interface BreakSpec {
  /** Footprint radius the taxi has to touch (m). */
  radius: number;
  /** Share of horizontal speed one costs the taxi. */
  cost: number;
  /** Stand-in: height and radius (m), colour, mass (kg). */
  height: number;
  thick: number;
  color: string;
  mass: number;
  /** A box stand-in instead of a cylinder: its width (along its yaw's x) and depth (m). */
  box?: { width: number; depth: number };
}

const DEBRIS = 8;
const DEBRIS_LIFE = 4; // s a stand-in tumbles before it is put away
/** The original comes back once the taxi is this far away (and its stand-in is gone). */
const RESTORE_DISTANCE = 70;

interface Piece {
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  age: number;
  /** The stand-in's draw (0 cylinder, 1 box) and its size along x, y, z. */
  shape: number;
  sx: number;
  sy: number;
  sz: number;
}

interface Knocked {
  id: number;
  x: number;
  z: number;
  piece: Piece | null;
  /** Puts the original back (null: it was not found where it is drawn). */
  unhide: (() => void) | null;
}

export class Breakaway {
  private readonly pieces: Piece[] = [];
  /** Cylinder and box stand-ins, a slot per piece in each (the other's slot drawn empty). */
  private readonly meshes: THREE.InstancedMesh[];
  private readonly knocked: Knocked[] = [];
  private readonly down = new Set<number>();
  private next = 0;
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly p = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly color = new THREE.Color();

  constructor(scene: THREE.Scene, physics: RAPIER.World) {
    const geometries = [new THREE.CylinderGeometry(1, 1, 1, 8), new THREE.BoxGeometry(1, 1, 1)];
    this.meshes = geometries.map((geometry, k) => {
      const mesh = new THREE.InstancedMesh(geometry, new THREE.MeshLambertMaterial(), DEBRIS);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(DEBRIS * 3), 3);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.customDepthMaterial = instancedDepth(mesh);
      mesh.count = 0;
      mesh.name = k ? 'breakaway-debris-box' : 'breakaway-debris';
      scene.add(mesh);
      return mesh;
    });
    for (let i = 0; i < DEBRIS; i++) {
      const body = physics.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setCcdEnabled(true).setLinearDamping(0.3).setAngularDamping(0.4));
      const collider = physics.createCollider(
        RAPIER.ColliderDesc.cylinder(0.5, 0.1).setCollisionGroups(DEBRIS_GROUPS).setFriction(0.6).setRestitution(0.2),
        body,
      );
      body.setEnabled(false);
      this.pieces.push({ body, collider, age: DEBRIS_LIFE, shape: 0, sx: 0.1, sy: 1, sz: 0.1 });
    }
  }

  /** The prop is lying in the street (or its stand-in is): it cannot be hit or grazed again. */
  isDown(id: number): boolean {
    return this.down.has(id);
  }

  /**
   * Knock prop `id` over: `unhide` puts back the original its caller hid, and a stand-in standing
   * at (x, y, z) turned `yaw` (radians about +y) goes tumbling the way the taxi was going (vx, vz).
   */
  knock(id: number, spec: BreakSpec, x: number, y: number, z: number, vx: number, vz: number, unhide: (() => void) | null, yaw = 0) {
    const piece = this.launch(spec, x, y, z, vx, vz, yaw);
    this.knocked.push({ id, x, z, piece, unhide });
    this.down.add(id);
  }

  /** Per physics step: stand-ins follow their bodies, expire, and originals come back out of view. */
  update(dt: number, carX: number, carZ: number) {
    let count = 0;
    for (let i = 0; i < DEBRIS; i++) {
      const piece = this.pieces[i];
      if (piece.age >= DEBRIS_LIFE) continue;
      piece.age += dt;
      const mesh = this.meshes[piece.shape];
      if (piece.age >= DEBRIS_LIFE) {
        piece.body.setEnabled(false);
        mesh.setMatrixAt(i, this.m.makeScale(0, 0, 0));
      } else {
        const t = piece.body.translation();
        const r = piece.body.rotation();
        this.p.set(t.x, t.y, t.z);
        this.q.set(r.x, r.y, r.z, r.w);
        this.s.set(piece.sx, piece.sy, piece.sz);
        mesh.setMatrixAt(i, this.m.compose(this.p, this.q, this.s));
      }
      count = i + 1;
    }
    for (const mesh of this.meshes) {
      if (count === 0 && mesh.count === 0) continue;
      mesh.count = count;
      mesh.instanceMatrix.needsUpdate = true;
    }
    for (let k = this.knocked.length - 1; k >= 0; k--) {
      const prop = this.knocked[k];
      if (prop.piece && prop.piece.age < DEBRIS_LIFE) continue;
      prop.piece = null;
      if (Math.hypot(prop.x - carX, prop.z - carZ) < RESTORE_DISTANCE) continue;
      this.restore(prop);
      this.knocked.splice(k, 1);
      this.down.delete(prop.id);
    }
  }

  private launch(spec: BreakSpec, x: number, y: number, z: number, vx: number, vz: number, yaw: number): Piece {
    // Take a free piece, else the oldest one.
    let at = -1;
    let oldest = -1;
    for (let k = 0; k < DEBRIS; k++) {
      const i = (this.next + k) % DEBRIS;
      if (this.pieces[i].age >= DEBRIS_LIFE) { at = i; break; }
      if (oldest < 0 || this.pieces[i].age > this.pieces[oldest].age) oldest = i;
    }
    if (at < 0) at = oldest;
    this.next = (at + 1) % DEBRIS;
    for (const prop of this.knocked) if (prop.piece === this.pieces[at]) prop.piece = null;
    const piece = this.pieces[at];
    piece.age = 0;
    // The slot's other draw shows nothing (it may hold this piece's last stand-in).
    const shape = spec.box ? 1 : 0;
    this.meshes[1 - shape].setMatrixAt(at, this.m.makeScale(0, 0, 0));
    piece.shape = shape;
    piece.sy = spec.height;
    if (spec.box) {
      piece.sx = spec.box.width;
      piece.sz = spec.box.depth;
      piece.collider.setShape(new RAPIER.Cuboid(spec.box.width / 2, spec.height / 2, spec.box.depth / 2));
    } else {
      piece.sx = piece.sz = spec.thick;
      piece.collider.setShape(new RAPIER.Cylinder(spec.height / 2, spec.thick));
    }
    piece.collider.setMass(spec.mass);
    const body = piece.body;
    body.setEnabled(true);
    body.setTranslation({ x, y: y + spec.height / 2 + 0.05, z }, true);
    body.setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) }, true);
    const speed = Math.hypot(vx, vz);
    // Thrown ahead a little slower than the taxi, popped up, and tipping over away from it.
    body.setLinvel({ x: vx * 0.75 + (Math.random() - 0.5) * 2, y: 2 + Math.min(4, speed * 0.1), z: vz * 0.75 + (Math.random() - 0.5) * 2 }, true);
    const fx = speed > 0.1 ? vx / speed : 0;
    const fz = speed > 0.1 ? vz / speed : 1;
    const spin = Math.min(9, 1.5 + speed / 4) * (spec.height > 2 ? 0.6 : 1);
    body.setAngvel({ x: fz * spin, y: (Math.random() - 0.5) * 3, z: -fx * spin }, true);
    const mesh = this.meshes[shape];
    mesh.setColorAt(at, this.color.set(spec.color));
    mesh.instanceColor!.needsUpdate = true;
    return piece;
  }

  private restore(prop: Knocked) {
    prop.unhide?.();
  }
}
