import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { HeightSampler } from './streamtiles';
import { cellKey, LOOKUP_CELL, type CellGrid, type Streets } from './tables';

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
 * each one lays its tents along the sidewalk of the nearest city street.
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
  private readonly random = mulberry32(1792);
  private readonly dummy = new THREE.Object3D();
  private vanSite = 0;

  constructor(
    scene: THREE.Scene,
    private readonly physics: RAPIER.World,
    private readonly net: Streets,
    /** StreetLookup's segment grid: a point on a roadway lies in a cell its segment is registered in. */
    private readonly grid: CellGrid,
    private readonly terrain: HeightSampler,
    private readonly footprints: Uint8Array,
    gradient: THREE.Texture,
  ) {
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
    this.layout();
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
      const c = this.centers[i];
      if ((c.x - x) ** 2 + (c.z - z) ** 2 < NEAR * NEAR) return i;
    }
    return -1;
  }

  siteName(i: number): string {
    return SITES[i].name;
  }

  private layout() {
    const items: Item[] = [];
    SITES.forEach((site, i) => this.placeSite(site, i, items));
    const van = this.centers[this.vanSite];
    items.push(...this.alongCurb(van.x, van.z, 1, 0, 'van', () => new THREE.Color('#f2f2ee')));
    const machine = this.sidewalkSpot(NALOXONE.x, NALOXONE.z);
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

  private placeSite(site: Site, i: number, items: Item[]) {
    const rnd = mulberry32(i * 7919 + 13);
    const seg = this.nearestSegment(site.x, site.z);
    if (seg < 0) return;
    const pts = this.net.pts;
    // Slide the anchor along the street by the blocks this site has been swept.
    const dx = pts[seg * 2 + 2] - pts[seg * 2], dz = pts[seg * 2 + 3] - pts[seg * 2 + 1];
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
  }

  /** Spots on the sidewalk beside the street nearest (x, z), spreading both ways from it. */
  private alongSidewalk(x: number, z: number, n: number, spacing: number, rnd: () => number) {
    const out: { x: number; y: number; z: number; yaw: number }[] = [];
    const seg = this.nearestSegment(x, z);
    if (seg < 0) return out;
    const pts = this.net.pts;
    const road = this.net.point[seg];
    const x1 = pts[seg * 2], z1 = pts[seg * 2 + 1];
    const dx = pts[seg * 2 + 2] - x1, dz = pts[seg * 2 + 3] - z1;
    const len = Math.hypot(dx, dz) || 1;
    const ux = dx / len, uz = dz / len;
    const t = THREE.MathUtils.clamp((x - x1) * ux + (z - z1) * uz, 0, len);
    const cx = x1 + ux * t, cz = z1 + uz * t;
    // The side of the street the site is on (or the left, if it sits on the centerline).
    const side = (x - cx) * -uz + (z - cz) * ux >= 0 ? 1 : -1;
    const off = this.net.width[road] / 2 + SIDEWALK_OFFSET;
    for (let k = 0, tries = 0; out.length < n && tries < n * 3; tries++, k++) {
      const along = (k % 2 === 0 ? 1 : -1) * Math.ceil(k / 2) * spacing + (rnd() - 0.5) * 0.8;
      const px = cx + ux * along + -uz * off * side;
      const pz = cz + uz * along + ux * off * side;
      if (this.isBuilding(px, pz) || this.inRoadway(px, pz, road)) continue;
      out.push({ x: px, y: this.terrain.heightAt(px, pz), z: pz, yaw: Math.atan2(ux, uz) + (rnd() - 0.5) * 0.4 });
    }
    return out;
  }

  /** Vehicles parked inside the curb of the street nearest (x, z), nose to tail. */
  private alongCurb(x: number, z: number, n: number, spacing: number, kind: 'rv' | 'van', color: () => THREE.Color): Item[] {
    const seg = this.nearestSegment(x, z);
    if (seg < 0) return [];
    const pts = this.net.pts;
    const road = this.net.point[seg];
    const x1 = pts[seg * 2], z1 = pts[seg * 2 + 1];
    const dx = pts[seg * 2 + 2] - x1, dz = pts[seg * 2 + 3] - z1;
    const len = Math.hypot(dx, dz) || 1;
    const ux = dx / len, uz = dz / len;
    const t = THREE.MathUtils.clamp((x - x1) * ux + (z - z1) * uz, 0, len);
    const off = this.net.width[road] / 2 - CURB_INSET;
    const out: Item[] = [];
    for (let k = 0, tries = 0; out.length < n && tries < n * 4; tries++, k++) {
      const along = t + (k % 2 === 0 ? 1 : -1) * Math.ceil(k / 2) * spacing;
      const px = x1 + ux * along + -uz * off;
      const pz = z1 + uz * along + ux * off;
      if (this.inRoadway(px, pz, road)) continue; // never parked across a junction
      out.push({ kind, x: px, y: this.terrain.heightAt(px, pz), z: pz, yaw: Math.atan2(ux, uz), color: color(), scale: 1 });
    }
    return out;
  }

  /** Camps line ordinary city streets: ranks MIN_RANK..MAX_RANK, never a bridge. */
  private campStreet(road: number) {
    const rank = this.net.rank[road];
    return rank >= MIN_RANK && rank <= MAX_RANK && !this.net.bridge[road];
  }

  /**
   * (x, z) lies on the roadway of a street other than `except` (a cross street or junction).
   * Roadway plus 1.5 m is inside the grid's padding (half the roadway plus 4 m), so the one cell
   * under the point holds every segment that can match.
   */
  private inRoadway(x: number, z: number, except: number) {
    const c = this.grid.find(cellKey(Math.floor(x / LOOKUP_CELL), Math.floor(z / LOOKUP_CELL)));
    if (c < 0) return false;
    const { pts, point } = this.net;
    for (let k = this.grid.start[c]; k < this.grid.start[c + 1]; k++) {
      const s = this.grid.items[k];
      const road = point[s];
      if (road === except || !this.campStreet(road)) continue;
      const x1 = pts[s * 2], z1 = pts[s * 2 + 1];
      const dx = pts[s * 2 + 2] - x1, dz = pts[s * 2 + 3] - z1;
      const l2 = dx * dx + dz * dz || 1;
      const t = THREE.MathUtils.clamp(((x - x1) * dx + (z - z1) * dz) / l2, 0, 1);
      const half = this.net.width[road] / 2 + 1.5;
      if ((x - x1 - dx * t) ** 2 + (z - z1 - dz * t) ** 2 < half * half) return true;
    }
    return false;
  }

  private sidewalkSpot(x: number, z: number) {
    return this.alongSidewalk(x, z, 1, 0, () => 0.5)[0] ?? null;
  }

  /**
   * The camp street segment (its first point) nearest (x, z) within SEARCH, or -1. A tie goes to
   * the first segment in street order, as when every segment was scanned in order.
   */
  private nearestSegment(x: number, z: number): number {
    let best = -1;
    let bestD = SEARCH * SEARCH;
    const { pts, point } = this.net;
    const { start, items } = this.grid;
    const c0 = Math.floor((x - SEARCH) / LOOKUP_CELL), c1 = Math.floor((x + SEARCH) / LOOKUP_CELL);
    const r0 = Math.floor((z - SEARCH) / LOOKUP_CELL), r1 = Math.floor((z + SEARCH) / LOOKUP_CELL);
    for (let cz = r0; cz <= r1; cz++) {
      for (let cx = c0; cx <= c1; cx++) {
        const c = this.grid.find(cellKey(cx, cz));
        if (c < 0) continue;
        for (let k = start[c]; k < start[c + 1]; k++) {
          const s = items[k];
          if (!this.campStreet(point[s])) continue;
          const x1 = pts[s * 2], z1 = pts[s * 2 + 1];
          const dx = pts[s * 2 + 2] - x1, dz = pts[s * 2 + 3] - z1;
          const l2 = dx * dx + dz * dz || 1;
          const t = THREE.MathUtils.clamp(((x - x1) * dx + (z - z1) * dz) / l2, 0, 1);
          const d = (x - x1 - dx * t) ** 2 + (z - z1 - dz * t) ** 2;
          if (d < bestD || (d === bestD && s < best)) { bestD = d; best = s; }
        }
      }
    }
    return best;
  }

  private cellOf(x: number, z: number) {
    const { cols, rows, cell, x0, z0 } = this.terrain.grid;
    const c = THREE.MathUtils.clamp(Math.round((x - x0) / cell), 0, cols - 1);
    const r = THREE.MathUtils.clamp(Math.round((z - z0) / cell), 0, rows - 1);
    return r * cols + c;
  }

  private isBuilding(x: number, z: number) {
    return this.footprints[this.cellOf(x, z)] > 0;
  }
}
