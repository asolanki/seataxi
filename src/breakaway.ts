import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { DEBRIS_GROUPS } from './car';
import { instancedDepth } from './materials';

/**
 * Street furniture the taxi knocks over. The standing prop is hidden where the scenery drew it,
 * and a stand-in of the same size and colour tumbles away as a pooled dynamic body for a few
 * seconds. The original comes back once the taxi is well away from it.
 *
 * The scenery bakes a tile's furniture into one merged mesh (src/map.ts) and draws sign posts as
 * one instanced mesh (src/signs.ts); neither has a per-prop handle, so a knocked prop is hidden
 * by collapsing its own run of vertices (or zeroing its instance) and restored from a saved copy.
 * Nothing changes if those meshes are not found: the stand-in still flies, the original stays.
 */

export interface BreakSpec {
  /** Footprint radius the taxi has to touch (m). */
  radius: number;
  /** Share of horizontal speed one costs the taxi. */
  cost: number;
  /** Stand-in cylinder: height and radius (m), colour, mass (kg). */
  height: number;
  thick: number;
  color: string;
  mass: number;
  /** Where the baked vertices are: horizontal reach from the base, and top above it (m). */
  reach: number;
  top: number;
}

const DEBRIS = 8;
const DEBRIS_LIFE = 4; // s a stand-in tumbles before it is put away
/** The original comes back once the taxi is this far away (and its stand-in is gone). */
const RESTORE_DISTANCE = 70;
/** Knocked props hide this far underground until restored. */
const SINK = 50;
/** Lamp luminaire glass: baked in the glow batch, up the pole and out along the arm. */
const LUMINAIRE = { reach: 2.7, from: 8.3, to: 9.4 };

interface Piece {
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  age: number;
  height: number;
  thick: number;
}

/** A run of baked vertices collapsed underground, and what it was. */
interface Hidden {
  attr: THREE.BufferAttribute;
  start: number;
  saved: Float32Array;
}

interface Knocked {
  id: number;
  x: number;
  z: number;
  piece: Piece | null;
  hidden: Hidden[];
  /** Sign post instance to put back (-1: none). */
  sign: number;
}

export class Breakaway {
  private readonly pieces: Piece[] = [];
  private readonly mesh: THREE.InstancedMesh;
  private readonly knocked: Knocked[] = [];
  private readonly down = new Set<number>();
  private next = 0;
  private baked: THREE.Mesh[] | null = null;
  private signPosts: THREE.InstancedMesh | null = null;
  private signBlades: THREE.Mesh | null = null;
  /** First blade vertex per sign (8 per blade: two faces of four). */
  private readonly bladeStart: Int32Array;
  private readonly bladeCount: Int32Array;
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly p = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly color = new THREE.Color();

  constructor(
    private readonly scene: THREE.Scene,
    physics: RAPIER.World,
    private readonly signs: { x: number; y: number; z: number; blades: unknown[] }[],
  ) {
    this.mesh = new THREE.InstancedMesh(new THREE.CylinderGeometry(1, 1, 1, 8), new THREE.MeshLambertMaterial(), DEBRIS);
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(DEBRIS * 3), 3);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = true;
    this.mesh.customDepthMaterial = instancedDepth(this.mesh);
    this.mesh.count = 0;
    this.mesh.name = 'breakaway-debris';
    scene.add(this.mesh);
    for (let i = 0; i < DEBRIS; i++) {
      const body = physics.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setCcdEnabled(true).setLinearDamping(0.3).setAngularDamping(0.4));
      const collider = physics.createCollider(
        RAPIER.ColliderDesc.cylinder(0.5, 0.1).setCollisionGroups(DEBRIS_GROUPS).setFriction(0.6).setRestitution(0.2),
        body,
      );
      body.setEnabled(false);
      this.pieces.push({ body, collider, age: DEBRIS_LIFE, height: 1, thick: 0.1 });
    }
    this.bladeStart = new Int32Array(signs.length);
    this.bladeCount = new Int32Array(signs.length);
    let at = 0;
    signs.forEach((s, i) => {
      this.bladeStart[i] = at;
      this.bladeCount[i] = s.blades.length * 8;
      at += this.bladeCount[i];
    });
  }

  /** The prop is lying in the street (or its stand-in is): it cannot be hit or grazed again. */
  isDown(id: number): boolean {
    return this.down.has(id);
  }

  /**
   * Knock prop `id` over: hide the original (`sign` ≥ 0 is a street-sign index) and send a
   * stand-in tumbling the way the taxi was going (vx, vz).
   */
  knock(id: number, spec: BreakSpec, x: number, y: number, z: number, vx: number, vz: number, sign: number) {
    const piece = this.launch(spec, x, y, z, vx, vz);
    const hidden: Hidden[] = [];
    if (sign >= 0) this.hideSign(sign, hidden);
    else {
      this.hideBaked(x, y, z, spec.reach, -0.3, spec.top, hidden);
      if (spec.top > LUMINAIRE.from) this.hideBaked(x, y, z, LUMINAIRE.reach, LUMINAIRE.from, LUMINAIRE.to, hidden, false);
    }
    this.knocked.push({ id, x, z, piece, hidden, sign });
    this.down.add(id);
  }

  /** Per physics step: stand-ins follow their bodies, expire, and originals come back out of view. */
  update(dt: number, carX: number, carZ: number) {
    let count = 0;
    for (let i = 0; i < DEBRIS; i++) {
      const piece = this.pieces[i];
      if (piece.age >= DEBRIS_LIFE) continue;
      piece.age += dt;
      if (piece.age >= DEBRIS_LIFE) {
        piece.body.setEnabled(false);
        this.mesh.setMatrixAt(i, this.m.makeScale(0, 0, 0));
      } else {
        const t = piece.body.translation();
        const r = piece.body.rotation();
        this.p.set(t.x, t.y, t.z);
        this.q.set(r.x, r.y, r.z, r.w);
        this.s.set(piece.thick, piece.height, piece.thick);
        this.mesh.setMatrixAt(i, this.m.compose(this.p, this.q, this.s));
      }
      count = i + 1;
    }
    if (count > 0 || this.mesh.count > 0) {
      this.mesh.count = count;
      this.mesh.instanceMatrix.needsUpdate = true;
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

  private launch(spec: BreakSpec, x: number, y: number, z: number, vx: number, vz: number): Piece {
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
    piece.height = spec.height;
    piece.thick = spec.thick;
    piece.collider.setShape(new RAPIER.Cylinder(spec.height / 2, spec.thick));
    piece.collider.setMass(spec.mass);
    const body = piece.body;
    body.setEnabled(true);
    body.setTranslation({ x, y: y + spec.height / 2 + 0.05, z }, true);
    body.setRotation({ x: 0, y: 0, z: 0, w: 1 }, true);
    const speed = Math.hypot(vx, vz);
    // Thrown ahead a little slower than the taxi, popped up, and tipping over away from it.
    body.setLinvel({ x: vx * 0.75 + (Math.random() - 0.5) * 2, y: 2 + Math.min(4, speed * 0.1), z: vz * 0.75 + (Math.random() - 0.5) * 2 }, true);
    const fx = speed > 0.1 ? vx / speed : 0;
    const fz = speed > 0.1 ? vz / speed : 1;
    const spin = Math.min(9, 1.5 + speed / 4) * (spec.height > 2 ? 0.6 : 1);
    body.setAngvel({ x: fz * spin, y: (Math.random() - 0.5) * 3, z: -fx * spin }, true);
    this.mesh.setColorAt(at, this.color.set(spec.color));
    this.mesh.instanceColor!.needsUpdate = true;
    return piece;
  }

  /** Scenery batches: merged furniture meshes carry the luminaire glow flag. */
  private bakedMeshes(): THREE.Mesh[] {
    if (!this.baked) {
      const found: THREE.Mesh[] = [];
      this.scene.traverse((o) => {
        if (o instanceof THREE.Mesh && !(o instanceof THREE.InstancedMesh) && o.geometry.getAttribute('aGlow')) found.push(o);
      });
      this.baked = found;
    }
    return this.baked;
  }

  /**
   * Collapse the run of baked vertices that belongs to the prop standing at (x, y, z): find a
   * vertex of it inside the given band, then grow the run both ways while vertices stay within
   * `reach` of the base. A neighbouring prop in the same batch starts outside that reach.
   */
  private hideBaked(x: number, y: number, z: number, reach: number, from: number, to: number, out: Hidden[], nearBase = true) {
    for (const mesh of this.bakedMeshes()) {
      const sphere = mesh.geometry.boundingSphere;
      if (!sphere || Math.hypot(sphere.center.x - x, sphere.center.z - z) > sphere.radius + reach) continue;
      const attr = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
      const a = attr.array as Float32Array;
      const inside = (i: number) => {
        const dy = a[i * 3 + 1] - y;
        return Math.hypot(a[i * 3] - x, a[i * 3 + 2] - z) <= reach && dy >= from - 0.3 && dy <= to + 0.3;
      };
      let seed = -1;
      let best = Infinity;
      for (let i = 0; i < attr.count; i++) {
        const dy = a[i * 3 + 1] - y;
        if (dy < from || dy > to) continue;
        const d = Math.hypot(a[i * 3] - x, a[i * 3 + 2] - z);
        // The pole's foot is the surest vertex of it; the glass only needs to be in reach.
        if (d < best && d <= (nearBase ? 0.5 : reach)) { best = d; seed = i; }
      }
      if (seed < 0) continue;
      let start = seed;
      let end = seed;
      while (start > 0 && inside(start - 1)) start--;
      while (end + 1 < attr.count && inside(end + 1)) end++;
      const saved = a.slice(start * 3, (end + 1) * 3);
      for (let i = start; i <= end; i++) a[i * 3 + 1] -= SINK;
      attr.addUpdateRange(start * 3, saved.length);
      attr.needsUpdate = true;
      out.push({ attr, start, saved });
      return;
    }
  }

  private hideSign(index: number, out: Hidden[]) {
    if (!this.signPosts) {
      this.scene.traverse((o) => {
        if (o instanceof THREE.InstancedMesh && o.count === this.signs.length && o.geometry instanceof THREE.CylinderGeometry) this.signPosts = o;
      });
    }
    const posts = this.signPosts;
    if (!posts) return;
    // The blades arrive with the sign atlas, as the posts' one plain-mesh sibling.
    this.signBlades ??= (posts.parent?.children.find((c) => c instanceof THREE.Mesh && !(c instanceof THREE.InstancedMesh)) as THREE.Mesh | undefined) ?? null;
    posts.setMatrixAt(index, this.m.makeScale(0, 0, 0));
    posts.instanceMatrix.needsUpdate = true;
    const blades = this.signBlades;
    if (!blades) return;
    const attr = blades.geometry.getAttribute('position') as THREE.BufferAttribute;
    const start = this.bladeStart[index];
    const end = start + this.bladeCount[index];
    if (end > attr.count) return;
    const a = attr.array as Float32Array;
    const saved = a.slice(start * 3, end * 3);
    for (let i = start; i < end; i++) a[i * 3 + 1] -= SINK;
    attr.addUpdateRange(start * 3, saved.length);
    attr.needsUpdate = true;
    out.push({ attr, start, saved });
  }

  private restore(prop: Knocked) {
    for (const h of prop.hidden) {
      (h.attr.array as Float32Array).set(h.saved, h.start * 3);
      h.attr.addUpdateRange(h.start * 3, h.saved.length);
      h.attr.needsUpdate = true;
    }
    if (prop.sign >= 0 && this.signPosts) {
      const s = this.signs[prop.sign];
      this.signPosts.setMatrixAt(prop.sign, this.m.makeTranslation(s.x, s.y, s.z));
      this.signPosts.instanceMatrix.needsUpdate = true;
    }
  }
}
