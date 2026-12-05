import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { instancedDepth } from './materials';

/**
 * Where people live outside: tents and tarps on the sidewalks under I-5, by City Hall Park and on
 * 3rd Ave, RVs along Dexter, an outreach van, a naloxone vending machine. Drawn with the same care
 * as everything else, never as hazards or targets: nothing here pays a bounty, and SeaTaxi
 * won't train on footage of them.
 *
 * Between shifts the city sweeps one or two sites: the camp reappears a block down the same street.
 * The sweep is announced on dispatch; the housing never is.
 *
 * The map build places every site in each sweep state (scripts/lib/encampments.ts); this draws the
 * current states and gives them colliders.
 */

export type CampKind = 'tent' | 'tarp' | 'cart' | 'rv' | 'van' | 'machine';
/** One placed thing: kind, position, yaw, uniform scale, colour as 0xrrggbb. */
export type CampItem = [kind: CampKind, x: number, y: number, z: number, yaw: number, scale: number, color: number];
/** A site in one sweep state: its centre, what stands there, and the outreach van if it parks here. */
export interface CampState { x: number; z: number; items: CampItem[]; van: CampItem[] }
/** States in order: where the camp started, swept a block on, swept a block back. */
export interface CampSite { name: string; states: CampState[] }
export interface CampMap {
  sites: CampSite[];
  machine: CampItem | null;
  /** Instances drawn per kind; anything past it still collides. */
  capacity: Record<CampKind, number>;
}

/** The taxi counts as passing a camp within this distance of its center. */
const NEAR = 26;

const HALF: Record<CampKind, [number, number, number]> = {
  tent: [1.1, 0.6, 1.3],
  tarp: [1.3, 0.8, 1.6],
  cart: [0.35, 0.5, 0.5],
  rv: [1.2, 1.5, 3.8],
  van: [1.0, 1.2, 2.7],
  machine: [0.5, 0.95, 0.4],
};

function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function geometryFor(kind: CampKind): THREE.BufferGeometry {
  switch (kind) {
    case 'tent': // a dome tent: a low half-sphere, stretched along its length
      return new THREE.SphereGeometry(1, 10, 5, 0, Math.PI * 2, 0, Math.PI / 2).scale(1.1, 1.15, 1.35);
    case 'tarp': { // a tarp lean-to: a sloped sheet over a low frame
      const g = new THREE.BoxGeometry(2.6, 0.05, 3.2).rotateZ(0.42);
      return g.translate(0, 0.85, 0);
    }
    case 'cart':
      return new THREE.BoxGeometry(0.6, 0.55, 0.95).translate(0, 0.65, 0);
    case 'rv':
      return new THREE.BoxGeometry(2.4, 2.9, 7.6).translate(0, 1.75, 0);
    case 'van':
      return new THREE.BoxGeometry(2.0, 2.3, 5.4).translate(0, 1.4, 0);
    case 'machine':
      return new THREE.BoxGeometry(1.0, 1.9, 0.8).translate(0, 0.95, 0);
  }
}

export class Encampments {
  private readonly meshes = new Map<CampKind, THREE.InstancedMesh>();
  private readonly body: RAPIER.RigidBody;
  private colliders: RAPIER.Collider[] = [];
  /** Blocks each site has been swept down its street (0 = where it started). */
  private readonly moved: number[];
  private readonly random = mulberry32(1792);
  private readonly dummy = new THREE.Object3D();
  private readonly color = new THREE.Color();
  private vanSite = 0;

  constructor(
    scene: THREE.Scene,
    private readonly physics: RAPIER.World,
    private readonly camps: CampMap,
    gradient: THREE.Texture,
  ) {
    this.moved = camps.sites.map(() => 0);
    const material = new THREE.MeshToonMaterial({ gradientMap: gradient });
    for (const kind of Object.keys(camps.capacity) as CampKind[]) {
      const capacity = camps.capacity[kind];
      const mesh = new THREE.InstancedMesh(geometryFor(kind), material, capacity);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.name = `encampment-${kind}`;
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
      mesh.customDepthMaterial = instancedDepth(mesh);
      this.meshes.set(kind, mesh);
      scene.add(mesh);
    }
    this.body = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    this.layout();
  }

  /**
   * Sweep `count` sites a block down their street; returns their names. The outreach van moves to
   * whichever camp was just swept, since that's where people now need their things replaced.
   */
  sweep(count: number): string[] {
    const sites = this.camps.sites;
    const order = sites.map((_, i) => i).sort(() => this.random() - 0.5).slice(0, count);
    for (const i of order) this.moved[i] = this.moved[i] === 0 ? 1 : this.moved[i] === 1 ? -1 : 0;
    if (order.length) this.vanSite = order[0];
    this.layout();
    return order.map((i) => sites[i].name);
  }

  /** Index of the camp the taxi is passing (within NEAR of its center), or -1. */
  near(x: number, z: number): number {
    const sites = this.camps.sites;
    for (let i = 0; i < sites.length; i++) {
      const c = this.state(i);
      if ((c.x - x) ** 2 + (c.z - z) ** 2 < NEAR * NEAR) return i;
    }
    return -1;
  }

  siteName(i: number): string {
    return this.camps.sites[i].name;
  }

  /** Site i as its sweeps left it (states run start, a block on, a block back). */
  private state(i: number): CampState {
    const moved = this.moved[i];
    return this.camps.sites[i].states[moved === 0 ? 0 : moved === 1 ? 1 : 2];
  }

  private layout() {
    const items: CampItem[] = [];
    this.camps.sites.forEach((_, i) => items.push(...this.state(i).items));
    if (this.camps.sites.length) items.push(...this.state(this.vanSite).van);
    if (this.camps.machine) items.push(this.camps.machine);

    // Instances.
    const counts = new Map<CampKind, number>();
    for (const [kind, x, y, z, yaw, scale, color] of items) {
      const mesh = this.meshes.get(kind)!;
      const n = counts.get(kind) ?? 0;
      if (n >= mesh.instanceMatrix.count) continue;
      this.dummy.position.set(x, y, z);
      this.dummy.rotation.set(0, yaw, 0);
      this.dummy.scale.setScalar(scale);
      this.dummy.updateMatrix();
      mesh.setMatrixAt(n, this.dummy.matrix);
      mesh.setColorAt(n, this.color.setHex(color));
      counts.set(kind, n + 1);
    }
    for (const [kind, mesh] of this.meshes) {
      mesh.count = counts.get(kind) ?? 0;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
    }

    // Colliders: you can't drive through someone's home.
    for (const c of this.colliders) this.physics.removeCollider(c, false);
    this.colliders = items.filter(([kind]) => kind !== 'cart').map(([kind, x, y, z, yaw, scale]) => {
      const [hx, hy, hz] = HALF[kind];
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
      return this.physics.createCollider(
        RAPIER.ColliderDesc.cuboid(hx * scale, hy * scale, hz * scale)
          .setTranslation(x, y + hy * scale, z)
          .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
          .setFriction(0.8),
        this.body,
      );
    });
  }
}
