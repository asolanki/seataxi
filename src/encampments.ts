import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { Districts, Road } from './districts';
import type { HeightSampler } from './streamtiles';
import { streetBudget } from './streets';

/**
 * Where people live outside: tents and tarps on the sidewalks under I-5, by City Hall Park and on
 * 3rd Ave, RVs along Dexter, an outreach van, a naloxone vending machine. Drawn with the same care
 * as everything else, never as hazards or targets: nothing here pays a bounty, and SeaTaxi
 * won't train on footage of them.
 *
 * Between shifts the city sweeps one or two sites: the camp reappears a block down the same street.
 * The sweep is announced on dispatch; the housing never is.
 *
 * Sites are real places where encampments have stood (game meters, projected from lon/lat);
 * each one lays its tents along the sidewalk of the nearest city street. A camp is laid out only
 * while every district and stream tile around it is in (its streets complete, the 2 m building
 * footprints known) and is taken down when they leave.
 */

interface Site {
  name: string;
  x: number;
  z: number;
  tents: number;
  tarps: number;
  rvs: number;
}

const SITES: Site[] = [
  { name: 'Cherry St under I-5', x: 521, z: 945, tents: 14, tarps: 4, rvs: 0 },
  { name: 'City Hall Park', x: 266, z: 1134, tents: 12, tarps: 3, rvs: 0 },
  { name: '3rd Ave & Blanchard', x: -746, z: -200, tents: 8, tarps: 2, rvs: 0 },
  { name: 'Seneca St under I-5', x: 566, z: 478, tents: 10, tarps: 3, rvs: 0 },
  { name: 'Dexter Ave N', x: -603, z: -890, tents: 2, tarps: 1, rvs: 5 },
];
/** Public Health's naloxone vending machine, 3rd & Yesler. */
const NALOXONE = { x: 191, z: 1190 };

/** A sweep moves a camp this far down the same street (one Seattle block). */
const SWEEP_BLOCK = 90;
/** Roads a camp can line: no freeways, bridges or alleys. */
const MIN_RANK = 2;
const MAX_RANK = 5;
const SEARCH = 70;
/** Tents sit this far past the curb, on the sidewalk. */
const SIDEWALK_OFFSET = 1.7;
/** RVs park this far inside the curb. */
const CURB_INSET = 1.4;
const TENT_SPACING = 3.6;
const RV_SPACING = 9;
/** The taxi counts as passing a camp within this distance of its center. */
const NEAR = 26;
/**
 * Everything a site's layout reads lies within this of it (m): a sweep block, the street search,
 * the spread of tents and RVs along the curb, and the widest camp street's half width.
 */
const REACH = 300;
/** Frames between rechecks of one site's districts and tiles (round robin): tiles come and go too. */
const CHECK_FRAMES = 8;
/** A layout (~1 ms) starts only with this much of the frame's street budget left (see streetBudget). */
const LAYOUT_MS = 1.5;
/** Where each site, then the naloxone machine, looks for its street. */
const ANCHORS = [...SITES.map((s) => ({ x: s.x, z: s.z })), NALOXONE];
const MACHINE = SITES.length;
/** The anchors' bounds: a segment whose REACH box misses them misses every anchor. */
const AREA = {
  x0: Math.min(...ANCHORS.map((a) => a.x)),
  x1: Math.max(...ANCHORS.map((a) => a.x)),
  z0: Math.min(...ANCHORS.map((a) => a.z)),
  z1: Math.max(...ANCHORS.map((a) => a.z)),
};

/** A street segment a camp can line: its road (id), its index along the road and the road's width. */
interface Seg { x1: number; z1: number; x2: number; z2: number; road: number; i: number; w: number }

/** The streamed ground camps stand on (MapRuntime fits). */
export interface CampGround {
  /** Heights, and the 2 m building footprints where a tile is resident. */
  terrain: HeightSampler;
  /** True when every stream tile overlapping (x, z) is resident. */
  readyAt(x: number, z: number): boolean;
}

const TENT_COLORS = ['#3b6fb6', '#3f7a4a', '#7d8288', '#c9702c', '#8f463c', '#b9a67a', '#4a4f8c', '#2f6f6a'].map((c) => new THREE.Color(c));
const TARP = new THREE.Color('#2f6db5');
const RV_COLORS = ['#e7e2d6', '#d8d3c4', '#c9c2ae', '#efeee8'].map((c) => new THREE.Color(c));

type Kind = 'tent' | 'tarp' | 'cart' | 'rv' | 'van' | 'machine';
interface Item { kind: Kind; x: number; y: number; z: number; yaw: number; color: THREE.Color; scale: number }

const HALF: Record<Kind, [number, number, number]> = {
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

function geometryFor(kind: Kind): THREE.BufferGeometry {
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
  private readonly meshes = new Map<Kind, THREE.InstancedMesh>();
  private readonly body: RAPIER.RigidBody;
  private colliders: RAPIER.Collider[] = [];
  /** Blocks each site has been swept down its street (0 = where it started). */
  private readonly moved = SITES.map(() => 0);
  private readonly centers = SITES.map(() => new THREE.Vector3());
  /** Sites laid out now; near() reports only these. */
  private readonly placed = SITES.map(() => false);
  /** Per anchor: every district and tile around it was in at the last check. */
  private readonly ready = ANCHORS.map(() => false);
  /** Segments of loaded camp streets near any anchor, in road id order. */
  private segs: Seg[] = [];
  /** The layout is stale: a street near the anchors or an anchor's readiness changed. */
  private dirty = false;
  /** Districts came or went: recheck every anchor at the next update. */
  private recheck = false;
  private frame = 0;
  private readonly random = mulberry32(1792);
  private readonly dummy = new THREE.Object3D();
  private vanSite = 0;

  constructor(
    scene: THREE.Scene,
    private readonly physics: RAPIER.World,
    private readonly districts: Districts,
    private readonly ground: CampGround,
    gradient: THREE.Texture,
  ) {
    this.takeRoads(districts.roads.values(), []);
    districts.onRoads((added, removed) => {
      if (this.takeRoads(added, removed)) this.dirty = true;
      this.recheck = true;
    });
    const capacity: Record<Kind, number> = { tent: 0, tarp: 0, cart: 0, rv: 0, van: 1, machine: 1 };
    for (const s of SITES) { capacity.tent += s.tents; capacity.tarp += s.tarps; capacity.cart += Math.ceil(s.tents / 4); capacity.rv += s.rvs; }
    const material = new THREE.MeshToonMaterial({ gradientMap: gradient });
    for (const kind of Object.keys(capacity) as Kind[]) {
      const mesh = new THREE.InstancedMesh(geometryFor(kind), material, capacity[kind]);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.name = `encampment-${kind}`;
      mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity[kind] * 3), 3);
      this.meshes.set(kind, mesh);
      scene.add(mesh);
    }
    this.body = physics.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    for (let k = 0; k < ANCHORS.length; k++) this.ready[k] = this.areaReady(ANCHORS[k].x, ANCHORS[k].z);
    this.layout();
  }

  /**
   * Per frame: lay the camps out again once their streets or tiles have come or gone, in a turn of
   * the shared street budget. Every anchor is rechecked after a district change, else one every
   * CHECK_FRAMES frames (for the tiles).
   */
  update() {
    const ms = streetBudget.take(this, LAYOUT_MS);
    if (!ms) return;
    const t0 = performance.now();
    if (this.recheck) {
      this.recheck = false;
      for (let k = 0; k < ANCHORS.length; k++) this.refresh(k);
    } else if (++this.frame % CHECK_FRAMES === 0) {
      this.refresh((this.frame / CHECK_FRAMES) % ANCHORS.length);
    }
    if (this.dirty && ms >= LAYOUT_MS) this.layout();
    streetBudget.spend(performance.now() - t0);
  }

  /**
   * Sweep `count` sites a block down their street; returns their names. The outreach van moves to
   * whichever camp was just swept, since that's where people now need their things replaced.
   */
  sweep(count: number): string[] {
    const order = SITES.map((_, i) => i).sort(() => this.random() - 0.5).slice(0, count);
    for (const i of order) this.moved[i] = this.moved[i] === 0 ? 1 : this.moved[i] === 1 ? -1 : 0;
    if (order.length) this.vanSite = order[0];
    this.layout();
    return order.map((i) => SITES[i].name);
  }

  /** Index of the camp the taxi is passing (within NEAR of its center), or -1. */
  near(x: number, z: number): number {
    for (let i = 0; i < this.centers.length; i++) {
      if (!this.placed[i]) continue;
      const c = this.centers[i];
      if ((c.x - x) ** 2 + (c.z - z) ** 2 < NEAR * NEAR) return i;
    }
    return -1;
  }

  siteName(i: number): string {
    return SITES[i].name;
  }

  /** Keep the camp-street segments near the anchors as roads come and go; true if they changed. */
  private takeRoads(added: Iterable<Road>, removed: Road[]): boolean {
    const before = this.segs.length;
    if (removed.length) {
      const gone = new Set(removed.map((road) => road.id));
      this.segs = this.segs.filter((s) => !gone.has(s.road));
    }
    let changed = this.segs.length !== before;
    for (const road of added) {
      if (road.k < MIN_RANK || road.k > MAX_RANK || road.b) continue;
      const p = road.p;
      for (let i = 2; i < p.length; i += 2) {
        const x1 = p[i - 2], z1 = p[i - 1], x2 = p[i], z2 = p[i + 1];
        const minX = Math.min(x1, x2) - REACH, maxX = Math.max(x1, x2) + REACH;
        const minZ = Math.min(z1, z2) - REACH, maxZ = Math.max(z1, z2) + REACH;
        if (maxX < AREA.x0 || minX > AREA.x1 || maxZ < AREA.z0 || minZ > AREA.z1) continue;
        if (!ANCHORS.some((a) => a.x >= minX && a.x <= maxX && a.z >= minZ && a.z <= maxZ)) continue;
        this.segs.push({ x1, z1, x2, z2, road: road.id, i: i / 2 - 1, w: road.w });
        changed = true;
      }
    }
    // Whole-map order (road id, then along the road): nearestSegment keeps the first of equals.
    if (changed) this.segs.sort((a, b) => a.road - b.road || a.i - b.i);
    return changed;
  }

  /**
   * Every district and stream tile within REACH of (x, z) is in, so the streets there are complete
   * and the 2 m footprints known. The probes stand REACH apart, closer than a tile is wide, so
   * each tile (and district) overlapping the box holds at least one.
   */
  private areaReady(x: number, z: number): boolean {
    for (let a = -1; a <= 1; a++) {
      for (let b = -1; b <= 1; b++) {
        const px = x + a * REACH;
        const pz = z + b * REACH;
        if (!this.districts.loadedAt(px, pz) || !this.ground.readyAt(px, pz)) return false;
      }
    }
    return true;
  }

  private refresh(k: number) {
    const ready = this.areaReady(ANCHORS[k].x, ANCHORS[k].z);
    if (ready === this.ready[k]) return;
    this.ready[k] = ready;
    this.dirty = true;
  }

  /** Camps, the van and the machine where their areas are in; everything else is taken down. */
  private layout() {
    this.dirty = false;
    const items: Item[] = [];
    SITES.forEach((site, i) => {
      this.placed[i] = this.ready[i] && this.placeSite(site, i, items);
    });
    if (this.placed[this.vanSite]) {
      const van = this.centers[this.vanSite];
      items.push(...this.alongCurb(van.x, van.z, 1, 0, 'van', () => new THREE.Color('#f2f2ee')));
    }
    const machine = this.ready[MACHINE] ? this.sidewalkSpot(NALOXONE.x, NALOXONE.z) : null;
    if (machine) items.push({ kind: 'machine', ...machine, color: new THREE.Color('#2d5fa8'), scale: 1 });

    // Instances.
    const counts = new Map<Kind, number>();
    for (const it of items) {
      const mesh = this.meshes.get(it.kind)!;
      const n = counts.get(it.kind) ?? 0;
      if (n >= mesh.instanceMatrix.count) continue;
      this.dummy.position.set(it.x, it.y, it.z);
      this.dummy.rotation.set(0, it.yaw, 0);
      this.dummy.scale.setScalar(it.scale);
      this.dummy.updateMatrix();
      mesh.setMatrixAt(n, this.dummy.matrix);
      mesh.setColorAt(n, it.color);
      counts.set(it.kind, n + 1);
    }
    for (const [kind, mesh] of this.meshes) {
      mesh.count = counts.get(kind) ?? 0;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
    }

    // Colliders: you can't drive through someone's home.
    for (const c of this.colliders) this.physics.removeCollider(c, false);
    this.colliders = items.filter((it) => it.kind !== 'cart').map((it) => {
      const [hx, hy, hz] = HALF[it.kind];
      const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), it.yaw);
      return this.physics.createCollider(
        RAPIER.ColliderDesc.cuboid(hx * it.scale, hy * it.scale, hz * it.scale)
          .setTranslation(it.x, it.y + hy * it.scale, it.z)
          .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
          .setFriction(0.8),
        this.body,
      );
    });
  }

  private placeSite(site: Site, i: number, items: Item[]): boolean {
    const rnd = mulberry32(i * 7919 + 13);
    const seg = this.nearestSegment(site.x, site.z);
    if (!seg) return false;
    // Slide the anchor along the street by the blocks this site has been swept.
    const dx = seg.x2 - seg.x1, dz = seg.z2 - seg.z1;
    const len = Math.hypot(dx, dz) || 1;
    const ux = dx / len, uz = dz / len;
    const ax = site.x + ux * SWEEP_BLOCK * this.moved[i];
    const az = site.z + uz * SWEEP_BLOCK * this.moved[i];
    this.centers[i].set(ax, 0, az);
    const tentColor = () => TENT_COLORS[Math.floor(rnd() * TENT_COLORS.length)];
    let placed = 0;
    for (const spot of this.alongSidewalk(ax, az, site.tents + site.tarps, TENT_SPACING, rnd)) {
      const tarp = placed % 4 === 3 && placed / 4 < site.tarps;
      items.push({ ...spot, kind: tarp ? 'tarp' : 'tent', color: tarp ? TARP : tentColor(), scale: 0.85 + rnd() * 0.3 });
      // A shopping cart beside every few tents.
      if (placed % 4 === 1) items.push({ ...spot, kind: 'cart', x: spot.x + Math.sin(spot.yaw) * 1.8, z: spot.z + Math.cos(spot.yaw) * 1.8, color: new THREE.Color('#9aa0a6'), scale: 1 });
      placed++;
    }
    if (site.rvs) items.push(...this.alongCurb(ax, az, site.rvs, RV_SPACING, 'rv', () => RV_COLORS[Math.floor(rnd() * RV_COLORS.length)]));
    return true;
  }

  /** Spots on the sidewalk beside the street nearest (x, z), spreading both ways from it. */
  private alongSidewalk(x: number, z: number, n: number, spacing: number, rnd: () => number) {
    const out: { x: number; y: number; z: number; yaw: number }[] = [];
    const seg = this.nearestSegment(x, z);
    if (!seg) return out;
    const dx = seg.x2 - seg.x1, dz = seg.z2 - seg.z1;
    const len = Math.hypot(dx, dz) || 1;
    const ux = dx / len, uz = dz / len;
    const t = THREE.MathUtils.clamp((x - seg.x1) * ux + (z - seg.z1) * uz, 0, len);
    const cx = seg.x1 + ux * t, cz = seg.z1 + uz * t;
    // The side of the street the site is on (or the left, if it sits on the centerline).
    const side = (x - cx) * -uz + (z - cz) * ux >= 0 ? 1 : -1;
    const off = seg.w / 2 + SIDEWALK_OFFSET;
    for (let k = 0, tries = 0; out.length < n && tries < n * 3; tries++, k++) {
      const along = (k % 2 === 0 ? 1 : -1) * Math.ceil(k / 2) * spacing + (rnd() - 0.5) * 0.8;
      const px = cx + ux * along + -uz * off * side;
      const pz = cz + uz * along + ux * off * side;
      if (this.ground.terrain.footprintAt(px, pz) || this.inRoadway(px, pz, seg.road)) continue;
      out.push({ x: px, y: this.ground.terrain.heightAt(px, pz), z: pz, yaw: Math.atan2(ux, uz) + (rnd() - 0.5) * 0.4 });
    }
    return out;
  }

  /** Vehicles parked inside the curb of the street nearest (x, z), nose to tail. */
  private alongCurb(x: number, z: number, n: number, spacing: number, kind: 'rv' | 'van', color: () => THREE.Color): Item[] {
    const seg = this.nearestSegment(x, z);
    if (!seg) return [];
    const dx = seg.x2 - seg.x1, dz = seg.z2 - seg.z1;
    const len = Math.hypot(dx, dz) || 1;
    const ux = dx / len, uz = dz / len;
    const t = THREE.MathUtils.clamp((x - seg.x1) * ux + (z - seg.z1) * uz, 0, len);
    const off = seg.w / 2 - CURB_INSET;
    const out: Item[] = [];
    for (let k = 0, tries = 0; out.length < n && tries < n * 4; tries++, k++) {
      const along = t + (k % 2 === 0 ? 1 : -1) * Math.ceil(k / 2) * spacing;
      const px = seg.x1 + ux * along + -uz * off;
      const pz = seg.z1 + uz * along + ux * off;
      if (this.inRoadway(px, pz, seg.road)) continue; // never parked across a junction
      out.push({ kind, x: px, y: this.ground.terrain.heightAt(px, pz), z: pz, yaw: Math.atan2(ux, uz), color: color(), scale: 1 });
    }
    return out;
  }

  /** (x, z) lies on the roadway of a street other than `except` (a cross street or junction). */
  private inRoadway(x: number, z: number, except: number) {
    for (const s of this.segs) {
      if (s.road === except) continue;
      const dx = s.x2 - s.x1, dz = s.z2 - s.z1;
      const l2 = dx * dx + dz * dz || 1;
      const t = THREE.MathUtils.clamp(((x - s.x1) * dx + (z - s.z1) * dz) / l2, 0, 1);
      const half = s.w / 2 + 1.5;
      if ((x - s.x1 - dx * t) ** 2 + (z - s.z1 - dz * t) ** 2 < half * half) return true;
    }
    return false;
  }

  private sidewalkSpot(x: number, z: number) {
    return this.alongSidewalk(x, z, 1, 0, () => 0.5)[0] ?? null;
  }

  private nearestSegment(x: number, z: number) {
    let best: Seg | null = null;
    let bestD = SEARCH * SEARCH;
    for (const s of this.segs) {
      const dx = s.x2 - s.x1, dz = s.z2 - s.z1;
      const l2 = dx * dx + dz * dz || 1;
      const t = THREE.MathUtils.clamp(((x - s.x1) * dx + (z - s.z1) * dz) / l2, 0, 1);
      const d = (x - s.x1 - dx * t) ** 2 + (z - s.z1 - dz * t) ** 2;
      if (d < bestD) { bestD = d; best = s; }
    }
    return best;
  }
}
