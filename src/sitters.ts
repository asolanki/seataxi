import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { FLAG, InstanceSet, POSE, humanGeometry, packLook, rigMaterial, rigMesh } from './streetlife-rig';
import { sameSurface } from './streetlife';

/**
 * People sitting or lying on the sidewalk at a few spots on the pilot blocks (Broadway Market,
 * E Pine's 700 block, a doorway on E Pike): against a wall or in a doorway, some on a sleeping
 * bag or a blanket, a backpack with them. The map build placed the spots (scripts/lib/sitters.ts,
 * map.json `sitters`); here each spot is occupied or not per time slot, seeded by the spot and
 * the slot, so they are only sometimes there. They are people drawn with the pedestrians' own
 * figure (same rig, same instanced geometry), and they are solid: the taxi can't drive through
 * them, and reaching one is the same incident as a pedestrian having to jump clear.
 */

/** Floats per spot in map.json `sitters` (scripts/lib/sitters.ts SITTER_STRIDE). */
const STRIDE = 8;
/** Draw (and test for the taxi) only within this distance of a spot. */
const NEAR = 260;
/** The taxi this close to someone, moving, is an incident; one per spot per cooldown. */
const CONTACT = { sit: 1.35, lie: 1.6 };
const COOLDOWN = 6;

const SKIN = [0xf1c7a5, 0xe0ac86, 0xc68a64, 0x9a6a4a, 0x6e4a33, 0x4a3122];
const HAIR = [0x2a211c, 0x4a3426, 0x8a6a42, 0x9a9a9a, 0x1a1a1a];
const JACKET = [0x3b3f46, 0x5a4b3a, 0x2f4a3a, 0x6b2f2f, 0x48506a, 0x2b2b2e, 0x7a6a4a];
const TROUSERS = [0x2a2d33, 0x3d3a35, 0x4a5560, 0x1f2a3d, 0x5a5048];
const BEANIE = [0x2b2b2e, 0x6b3a2a, 0xc23b3b, 0x2e4057, 0x4a5240];
const PACK = [0x1f2226, 0x2b2f36, 0x3a4a5c, 0x4a3a2a, 0x3f5a3a];
const BAG = ['#3b6fb6', '#c9702c', '#3f7a4a', '#5a5f8c'];
const BLANKET = ['#8f463c', '#6b6f78', '#7a5a3a', '#3e5a6e'];

/** A small deterministic hash to 0..1. */
function hash(a: number, b: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x632be5ab, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function slotNumber(slot: string): number {
  let h = 2166136261;
  for (let i = 0; i < slot.length; i++) h = Math.imul(h ^ slot.charCodeAt(i), 16777619);
  return h >>> 0;
}

export class Sitters {
  /** People the taxi reached this frame: fed to the stunt tracker like pedestrians' near misses. */
  readonly hits: { id: number; label: string }[] = [];

  private readonly people: InstanceSet;
  private readonly bags: THREE.InstancedMesh;
  private readonly body: RAPIER.RigidBody;
  private colliders: RAPIER.Collider[] = [];
  private occupied: number[] = [];
  private readonly lastHit: number[];
  private clock = 0;

  constructor(
    scene: THREE.Scene,
    private readonly physics: RAPIER.World,
    private readonly spots: number[],
    gradient: THREE.Texture,
  ) {
    const count = spots.length / STRIDE;
    this.lastHit = new Array(count).fill(-Infinity);
    const human = humanGeometry();
    this.people = new InstanceSet(rigMesh(human.geometry, rigMaterial(gradient, true), 'sitters'), { iPos: 4, iAnim: 4, iPalA: 4, iPalB: 4 }, Math.max(1, count));
    this.people.mesh.castShadow = true;
    scene.add(this.people.mesh);
    // Sleeping bags and blankets: one instanced draw.
    const bag = new THREE.BoxGeometry(0.78, 0.12, 1.95).translate(0, 0.06, 0);
    this.bags = new THREE.InstancedMesh(bag, new THREE.MeshToonMaterial({ gradientMap: gradient }), Math.max(1, count));
    this.bags.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(1, count) * 3), 3);
    this.bags.receiveShadow = true;
    this.bags.name = 'sitter-bedding';
    this.bags.visible = false;
    scene.add(this.bags);
    this.body = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed());
  }

  /** Roll who is out for this time slot (lore slot and day): deterministic per spot and slot. */
  setSlot(slot: string) {
    const key = slotNumber(slot);
    const spots = this.spots;
    this.occupied = [];
    for (let i = 0; i * STRIDE < spots.length; i++) {
      if (hash(spots[i * STRIDE + 7], key) < spots[i * STRIDE + 6]) this.occupied.push(i);
    }
    const [pos, anim, palA, palB] = this.people.arrays;
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    let bags = 0;
    for (const c of this.colliders) this.physics.removeCollider(c, false);
    this.colliders = [];
    this.occupied.forEach((i, n) => {
      const o = i * STRIDE;
      const [x, y, z, yaw, pose, under] = spots.slice(o, o + 6);
      const seed = spots[o + 7] ^ key;
      const r = (k: number) => hash(seed, k);
      const pick = (list: number[], k: number) => list[Math.floor(r(k) * list.length)];
      const lying = pose > 0.5;
      const lift = under ? 0.12 : 0;
      // Lying: the figure rolled onto its side along the wall (its feet at the spot), body raised off the ground.
      pos.set([x, y + lift + (lying ? 0.17 : 0), z, yaw + (lying ? Math.PI / 2 : 0)], n * 4);
      anim.set([0, 0, 0, lying ? Math.PI / 2 : 0], n * 4);
      let flags: number = FLAG.longSleeves | FLAG.backpack;
      if (r(1) < 0.45) flags |= FLAG.hoodie;
      else if (r(2) < 0.5) flags |= FLAG.beanie;
      if (r(3) < 0.4) flags |= FLAG.puffer;
      palA.set([pick(JACKET, 4), pick(TROUSERS, 5), pick(SKIN, 6), pick(HAIR, 7)], n * 4);
      palB.set([pick(BEANIE, 8), pick(PACK, 9), 0, packLook(flags, lying ? POSE.walk : POSE.sit, Math.floor(r(10) * 16), 2 + Math.floor(r(11) * 12))], n * 4);
      if (under) {
        // Under the whole person: a lying body runs from the spot along the wall (its yaw); a
        // sitter's legs run out from the wall (its yaw too).
        const reach = lying ? 0.85 : 0.55;
        const bx = x + Math.sin(yaw) * reach;
        const bz = z + Math.cos(yaw) * reach;
        m.compose(new THREE.Vector3(bx, y + 0.01, bz), q.setFromAxisAngle(up, yaw), new THREE.Vector3(1, 1, under === 1 ? 1 : 0.8));
        this.bags.setMatrixAt(bags, m);
        this.bags.setColorAt(bags, new THREE.Color(under === 1 ? BAG[Math.floor(r(12) * BAG.length)] : BLANKET[Math.floor(r(12) * BLANKET.length)]));
        bags++;
      }
      // Solid: a box round the person (and whatever they're sitting on).
      const half = lying ? [0.4, 0.3, 1.0] : [0.35, 0.55, 0.55];
      const cx = x + Math.sin(yaw) * (lying ? 0.85 : 0.4);
      const cz = z + Math.cos(yaw) * (lying ? 0.85 : 0.4);
      q.setFromAxisAngle(up, yaw);
      this.colliders.push(this.physics.createCollider(
        RAPIER.ColliderDesc.cuboid(half[0], half[1], half[2]).setTranslation(cx, y + half[1], cz).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }),
        this.body,
      ));
    });
    this.people.commit(this.occupied.length);
    this.bags.count = bags;
    this.bags.instanceMatrix.needsUpdate = true;
    if (this.bags.instanceColor) this.bags.instanceColor.needsUpdate = true;
    this.bags.computeBoundingSphere();
    this.people.mesh.visible = false;
    this.bags.visible = false;
  }

  /** Show the people near the taxi (body centre at x, y, z) and report any it reached (a handful of spots: a few multiplies). */
  update(dt: number, x: number, y: number, z: number, speed: number) {
    this.clock += dt;
    this.hits.length = 0;
    let near = false;
    for (const i of this.occupied) {
      const o = i * STRIDE;
      const dx = this.spots[o] - x;
      const dz = this.spots[o + 2] - z;
      const d2 = dx * dx + dz * dz;
      if (d2 < NEAR * NEAR) near = true;
      const reach = this.spots[o + 4] > 0.5 ? CONTACT.lie : CONTACT.sit;
      if (speed > 1.5 && d2 < (reach + 1.2) ** 2 && sameSurface(this.spots[o + 1], y) && this.clock - this.lastHit[i] > COOLDOWN) {
        this.lastHit[i] = this.clock;
        this.hits.push({ id: 900000 + i, label: 'pedestrian' });
      }
    }
    this.people.mesh.visible = near && this.occupied.length > 0;
    this.bags.visible = near && this.bags.count > 0;
  }
}
