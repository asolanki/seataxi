import * as THREE from 'three';
import type { Car } from './car';

/**
 * OVERRIDE boost, made visible: twin light trails off the rear corners, a shockwave ring on the
 * road and a rear flash at ignition, a warm screen-edge veneer, and a costume for the car's own
 * lights (see Car.setBoost). Everything is additive geometry in three draw calls, written into
 * preallocated ring buffers: no allocation, no per-frame geometry churn.
 */

/** Meters between trail samples: distance-based, so the ribbon is frame-rate independent. */
const TRAIL_STEP = 0.75;
/** Samples kept per trail: with TRAIL_STEP this is ~23 m of history (0.6 s at 90 mph). */
const TRAIL_SEGMENTS = 32;
/** Seconds a sample lives: the tail fades out over this long after the boost lets go. */
const TRAIL_LIFE = 0.6;
/** Half-width (m) of the ribbon at its head; it tapers to nothing at the tail. */
const TRAIL_WIDTH = 0.26;
/** Local rear-corner light positions on the car: just outside the rear light bar. */
const REAR_X = 0.72;
const REAR_Y = 0.1;
const REAR_Z = -2.42;
/** A jump longer than this (respawn, teleport) breaks the ribbon instead of smearing the map. */
const TRAIL_BREAK = 8;

const RING_LIFE = 0.55;
const RING_RADIUS_START = 1.2;
const RING_RADIUS_END = 8;
const RING_ALPHA = 0.95;
const RING_LIFT = 0.06; // above the road, clear of the markings

const FLASH_LIFE = 0.3;
const FLASH_PEAK = 0.8;
/** Seed samples written at ignition, so the trail reads as thrust on the very first frame. */
const TRAIL_SEED = 5;
const TRAIL_SEED_STEP = 1.1; // m between seeds
const TRAIL_SEED_AGE = 0.06; // s of age per seed, newest first

/** Screen-edge heat eases in fast and out slowly (s), and its full opacity. */
const LEVEL_IN = 0.08;
const LEVEL_OUT = 0.35;
const VIGNETTE_MAX = 0.55;

/** s between ignitions: releasing and re-tapping must not machine-gun rings and flashes. */
const IGNITE_MIN = 0.3;

/** Trail ramp: hot white-cyan core, through cyan and magenta, to a red tail. */
const TRAIL_HEAD = new THREE.Color('#e8ffff');
const TRAIL_CYAN = new THREE.Color('#22d6ff');
const TRAIL_MAGENTA = new THREE.Color('#ff2f9a');
const TRAIL_RED = new THREE.Color('#ff1c2b');

const VIGNETTE_STYLE = `
  /* OVERRIDE edge heat: sits with the speed lines, under the HUD's glass panels. The radial
     radii are smaller than the viewport so the last stops actually land on the screen edges. */
  #boost-vignette {
    position: fixed; inset: 0; z-index: 1; pointer-events: none; opacity: 0; will-change: opacity;
    background: radial-gradient(70% 56% at 50% 50%,
      rgba(255, 64, 24, 0) 44%, rgba(255, 74, 24, 0.34) 78%, rgba(255, 164, 44, 0.62) 100%);
    box-shadow: inset 0 0 110px 10px rgba(255, 88, 28, 0.3);
  }
`;

/** Soft round glow for the ignition flash, drawn once: a hard additive rectangle reads as a box. */
function glowTexture(): THREE.Texture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, 'rgba(255, 255, 255, 1)');
  g.addColorStop(0.3, 'rgba(214, 250, 255, 0.6)');
  g.addColorStop(0.65, 'rgba(120, 220, 255, 0.18)');
  g.addColorStop(1, 'rgba(80, 200, 255, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Ring buffer of trail samples: positions, ages, and the index of the newest one. */
interface TrailSamples {
  readonly pts: Float32Array;
  readonly age: Float32Array;
  head: number;
  count: number;
}

/** Vertices per trail: every possible quad (the live head plus each sample), two triangles each. */
const TRAIL_VERTS = TRAIL_SEGMENTS * 6;
/** Nodes per trail in a build: every sample plus the live head at the car. */
const TRAIL_NODES = TRAIL_SEGMENTS + 1;

export class BoostFX {
  private readonly car: Car;
  private readonly trails: TrailSamples[] = [];

  /** One mesh, two ribbons, additive: the whole trail is a single draw call. */
  private readonly trailGeo = new THREE.BufferGeometry();
  private readonly trailMesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  private readonly trailPos = new Float32Array(TRAIL_VERTS * 2 * 3);
  private readonly trailCol = new Float32Array(TRAIL_VERTS * 2 * 4);
  private readonly trailPosAttr: THREE.BufferAttribute;
  private readonly trailColAttr: THREE.BufferAttribute;

  /** Per-build node arrays: samples newest-first, with the live head prepended while boosting. */
  private readonly nodeP = new Float32Array(TRAIL_NODES * 3);
  private readonly nodeA = new Float32Array(TRAIL_NODES);
  private readonly side = new Float32Array(TRAIL_NODES * 3);
  private readonly nodeCol = new Float32Array(TRAIL_NODES * 4);
  private readonly tint = new THREE.Color();
  private readonly corner = [new THREE.Vector3(), new THREE.Vector3()];
  private readonly scratch = new THREE.Vector3();
  private widthScale = 1;

  private readonly ring: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  private ringAge = Infinity;

  private readonly flash: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  private flashAge = Infinity;

  private readonly vignette: HTMLDivElement;
  private vignetteShown = -1;

  /** 0..1 screen-heat level, eased so the edge glow breathes in and out. */
  private level = 0;
  private clock = 0;
  private lastIgnite = -Infinity;
  private wasBoosting = false;

  constructor(scene: THREE.Scene, car: Car) {
    this.car = car;
    for (let i = 0; i < 2; i++) {
      this.trails.push({
        pts: new Float32Array(TRAIL_SEGMENTS * 3),
        age: new Float32Array(TRAIL_SEGMENTS),
        head: TRAIL_SEGMENTS - 1,
        count: 0,
      });
    }

    this.trailPosAttr = new THREE.BufferAttribute(this.trailPos, 3).setUsage(THREE.DynamicDrawUsage);
    this.trailColAttr = new THREE.BufferAttribute(this.trailCol, 4).setUsage(THREE.DynamicDrawUsage);
    this.trailGeo.setAttribute('position', this.trailPosAttr);
    this.trailGeo.setAttribute('color', this.trailColAttr);
    this.trailGeo.setDrawRange(0, 0);
    // forceSinglePass on all three materials: three draws a double-sided transparent mesh in
    // two passes (front, then back) for correct sorting, which additive blending never needs.
    this.trailMesh = new THREE.Mesh(
      this.trailGeo,
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        forceSinglePass: true,
      }),
    );
    this.trailMesh.visible = false;
    // The ribbon is world-space and rebuilt every frame: culling by hand is cheaper than a
    // bounding-sphere recompute, and it is one draw call when it is on screen at all.
    this.trailMesh.frustumCulled = false;
    this.trailMesh.renderOrder = 2;
    scene.add(this.trailMesh);

    this.ring = new THREE.Mesh(
      new THREE.RingGeometry(0.6, 1, 48).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({
        color: '#bdf6ff',
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        forceSinglePass: true,
      }),
    );
    this.ring.visible = false;
    this.ring.frustumCulled = false;
    this.ring.renderOrder = 2;
    scene.add(this.ring);

    // The ignition flash rides with the car, so it needs no transform work per frame.
    this.flash = new THREE.Mesh(
      new THREE.PlaneGeometry(3.6, 1.9),
      new THREE.MeshBasicMaterial({
        map: glowTexture(),
        color: '#d9fbff',
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        forceSinglePass: true,
      }),
    );
    this.flash.position.set(0, REAR_Y, REAR_Z - 0.08);
    this.flash.visible = false;
    this.flash.renderOrder = 3;
    car.mesh.add(this.flash);

    let vignette = document.getElementById('boost-vignette') as HTMLDivElement | null;
    if (!vignette) {
      if (!document.getElementById('boost-vignette-style')) {
        const style = document.createElement('style');
        style.id = 'boost-vignette-style';
        style.textContent = VIGNETTE_STYLE;
        document.head.append(style);
      }
      vignette = document.createElement('div');
      vignette.id = 'boost-vignette';
      document.body.append(vignette);
    }
    this.vignette = vignette;
  }

  /** Call every frame with REAL (unscaled) dt, car.telemetry.boosting and car.speed (m/s). */
  update(dt: number, boosting: boolean, speed: number): void {
    this.clock += dt;
    this.widthScale = 1 + 0.35 * Math.min(1, Math.max(0, speed) / 55);

    if (boosting && !this.wasBoosting && this.clock - this.lastIgnite >= IGNITE_MIN) {
      this.lastIgnite = this.clock;
      this.ignite();
    }
    this.wasBoosting = boosting;

    // Screen heat: slams on with the ignition, cools off after the release.
    const step = dt / (boosting ? LEVEL_IN : LEVEL_OUT);
    this.level += THREE.MathUtils.clamp((boosting ? 1 : 0) - this.level, -step, step);
    this.level = THREE.MathUtils.clamp(this.level, 0, 1);

    this.updateTrails(dt, boosting);
    this.updateRing(dt);
    this.updateFlash(dt);
    this.updateVignette();
  }

  /** Rear flash and road ring at the moment the meter fires. */
  private ignite(): void {
    this.flashAge = 0;
    this.flash.visible = true;
    this.flash.scale.set(0.8, 0.8, 1);
    this.flash.material.opacity = FLASH_PEAK;

    this.ringAge = 0;
    this.ring.visible = true;
    this.ring.scale.set(RING_RADIUS_START, 1, RING_RADIUS_START);
    this.ring.material.opacity = RING_ALPHA;
    const p = this.car.mesh.position;
    const q = this.car.mesh.quaternion;
    this.scratch.set(0, 0, -1).applyQuaternion(q);
    this.ring.position.set(p.x + this.scratch.x * 2.5, this.groundY(), p.z + this.scratch.z * 2.5);

    // Seed a short bright streak behind the corners, so the very first frame already looks like
    // thrust instead of a trail that has to grow from nothing.
    for (let s = 0; s < 2; s++) {
      const c = this.corner[s].set(s === 0 ? REAR_X : -REAR_X, REAR_Y, REAR_Z).applyQuaternion(q).add(p);
      const tr = this.trails[s];
      tr.count = 0;
      tr.head = TRAIL_SEGMENTS - 1;
      for (let i = TRAIL_SEED - 1; i >= 0; i--) {
        this.writeSample(tr, c.x + this.scratch.x * TRAIL_SEED_STEP * i, c.y, c.z + this.scratch.z * TRAIL_SEED_STEP * i);
      }
      for (let i = 0; i < tr.count; i++) tr.age[(tr.head - i + TRAIL_SEGMENTS) % TRAIL_SEGMENTS] = i * TRAIL_SEED_AGE;
    }
  }

  /** Road height under the car's rear axle: the shockwave has to sit on the asphalt. */
  private groundY(): number {
    const rear = this.car.telemetry.rear;
    let sum = 0;
    let grounded = 0;
    for (const wheel of rear) {
      if (!wheel.grounded) continue;
      sum += wheel.y;
      grounded++;
    }
    return (grounded > 0 ? sum / grounded : this.car.mesh.position.y - 0.45) + RING_LIFT;
  }

  private updateTrails(dt: number, boosting: boolean): void {
    for (const tr of this.trails) {
      for (let i = 0; i < TRAIL_SEGMENTS; i++) {
        if (tr.age[i] < TRAIL_LIFE) tr.age[i] = Math.min(TRAIL_LIFE, tr.age[i] + dt);
      }
    }

    if (boosting) {
      const p = this.car.mesh.position;
      const q = this.car.mesh.quaternion;
      for (let s = 0; s < 2; s++) {
        this.corner[s].set(s === 0 ? REAR_X : -REAR_X, REAR_Y, REAR_Z).applyQuaternion(q).add(p);
        const c = this.corner[s];
        this.pushSample(this.trails[s], c.x, c.y, c.z);
      }
    }

    let verts = 0;
    for (let s = 0; s < 2; s++) verts += this.buildTrail(s, boosting, verts);

    this.trailGeo.setDrawRange(0, verts);
    if (verts === 0) {
      this.trailMesh.visible = false;
      return;
    }
    this.trailMesh.visible = true;
    this.trailPosAttr.needsUpdate = true;
    this.trailColAttr.needsUpdate = true;
  }

  /** Record a sample once the car has moved far enough from the newest one. */
  private pushSample(tr: TrailSamples, x: number, y: number, z: number): void {
    if (tr.count === 0) {
      this.writeSample(tr, x, y, z);
      return;
    }
    const i = tr.head * 3;
    const dx = x - tr.pts[i];
    const dy = y - tr.pts[i + 1];
    const dz = z - tr.pts[i + 2];
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > TRAIL_BREAK * TRAIL_BREAK) {
      tr.count = 0;
      this.writeSample(tr, x, y, z);
    } else if (d2 >= TRAIL_STEP * TRAIL_STEP) {
      this.writeSample(tr, x, y, z);
    }
  }

  private writeSample(tr: TrailSamples, x: number, y: number, z: number): void {
    tr.head = (tr.head + 1) % TRAIL_SEGMENTS;
    const i = tr.head * 3;
    tr.pts[i] = x;
    tr.pts[i + 1] = y;
    tr.pts[i + 2] = z;
    tr.age[tr.head] = 0;
    if (tr.count < TRAIL_SEGMENTS) tr.count++;
  }

  /**
   * Lay one ribbon into the shared buffers, starting at `base` vertices. The live head (the
   * car's rear corner this frame) leads the newest sample while the boost is on; once it lets
   * go, the ribbon stays behind and fades.
   */
  private buildTrail(s: number, live: boolean, base: number): number {
    const tr = this.trails[s];
    let nodes = 0;
    if (live) {
      const c = this.corner[s];
      this.nodeP[0] = c.x;
      this.nodeP[1] = c.y;
      this.nodeP[2] = c.z;
      this.nodeA[0] = 0;
      nodes = 1;
    }
    for (let i = 0; i < tr.count && nodes < TRAIL_NODES; i++) {
      const k = (tr.head - i + TRAIL_SEGMENTS) % TRAIL_SEGMENTS;
      const age = tr.age[k];
      if (age >= TRAIL_LIFE) break;
      const j = nodes * 3;
      const p = k * 3;
      this.nodeP[j] = tr.pts[p];
      this.nodeP[j + 1] = tr.pts[p + 1];
      this.nodeP[j + 2] = tr.pts[p + 2];
      this.nodeA[nodes] = age;
      nodes++;
    }
    if (nodes < 2) return 0;

    // Side vectors (horizontal, perpendicular to the ribbon) and per-node colors.
    for (let i = 0; i < nodes; i++) {
      const a = (i > 0 ? i - 1 : 0) * 3;
      const b = (i + 1 < nodes ? i + 1 : nodes - 1) * 3;
      const dx = this.nodeP[a] - this.nodeP[b];
      const dz = this.nodeP[a + 2] - this.nodeP[b + 2];
      const t = this.nodeA[i] / TRAIL_LIFE;
      // Nearly full width for most of the ribbon, tapering only in the last third.
      const w = TRAIL_WIDTH * this.widthScale * (1 - 0.82 * t * t);
      const len = Math.sqrt(dx * dx + dz * dz);
      const j = i * 3;
      if (len > 1e-4) {
        this.side[j] = (dz / len) * w;
        this.side[j + 1] = 0;
        this.side[j + 2] = (-dx / len) * w;
      } else {
        this.side[j] = 0;
        this.side[j + 1] = 0;
        this.side[j + 2] = 0;
      }
      const c = this.tint;
      if (t < 0.12) c.lerpColors(TRAIL_HEAD, TRAIL_CYAN, t / 0.12);
      else if (t < 0.45) c.lerpColors(TRAIL_CYAN, TRAIL_MAGENTA, (t - 0.12) / 0.33);
      else c.lerpColors(TRAIL_MAGENTA, TRAIL_RED, (t - 0.45) / 0.55);
      const o = i * 4;
      this.nodeCol[o] = c.r;
      this.nodeCol[o + 1] = c.g;
      this.nodeCol[o + 2] = c.b;
      // Bright most of the way down, gone at the very tail.
      this.nodeCol[o + 3] = (1 - t) ** 0.55;
    }

    const pos = this.trailPos;
    const col = this.trailCol;
    let v = (base * 3) | 0;
    let cv = (base * 4) | 0;
    for (let i = 0; i < nodes - 1; i++) {
      const ai = i * 3;
      const bi = (i + 1) * 3;
      const ax = this.nodeP[ai];
      const ay = this.nodeP[ai + 1];
      const az = this.nodeP[ai + 2];
      const bx = this.nodeP[bi];
      const by = this.nodeP[bi + 1];
      const bz = this.nodeP[bi + 2];
      const asx = this.side[ai];
      const asz = this.side[ai + 2];
      const bsx = this.side[bi];
      const bsz = this.side[bi + 2];
      // aL, aR, bR then aL, bR, bL.
      pos[v] = ax + asx; pos[v + 1] = ay; pos[v + 2] = az + asz;
      pos[v + 3] = ax - asx; pos[v + 4] = ay; pos[v + 5] = az - asz;
      pos[v + 6] = bx - bsx; pos[v + 7] = by; pos[v + 8] = bz - bsz;
      pos[v + 9] = ax + asx; pos[v + 10] = ay; pos[v + 11] = az + asz;
      pos[v + 12] = bx - bsx; pos[v + 13] = by; pos[v + 14] = bz - bsz;
      pos[v + 15] = bx + bsx; pos[v + 16] = by; pos[v + 17] = bz + bsz;
      v += 18;

      const ao = i * 4;
      const bo = (i + 1) * 4;
      col[cv] = this.nodeCol[ao]; col[cv + 1] = this.nodeCol[ao + 1];
      col[cv + 2] = this.nodeCol[ao + 2]; col[cv + 3] = this.nodeCol[ao + 3];
      col[cv + 4] = this.nodeCol[ao]; col[cv + 5] = this.nodeCol[ao + 1];
      col[cv + 6] = this.nodeCol[ao + 2]; col[cv + 7] = this.nodeCol[ao + 3];
      col[cv + 8] = this.nodeCol[bo]; col[cv + 9] = this.nodeCol[bo + 1];
      col[cv + 10] = this.nodeCol[bo + 2]; col[cv + 11] = this.nodeCol[bo + 3];
      col[cv + 12] = this.nodeCol[ao]; col[cv + 13] = this.nodeCol[ao + 1];
      col[cv + 14] = this.nodeCol[ao + 2]; col[cv + 15] = this.nodeCol[ao + 3];
      col[cv + 16] = this.nodeCol[bo]; col[cv + 17] = this.nodeCol[bo + 1];
      col[cv + 18] = this.nodeCol[bo + 2]; col[cv + 19] = this.nodeCol[bo + 3];
      col[cv + 20] = this.nodeCol[bo]; col[cv + 21] = this.nodeCol[bo + 1];
      col[cv + 22] = this.nodeCol[bo + 2]; col[cv + 23] = this.nodeCol[bo + 3];
      cv += 24;
    }
    return (v / 3) | 0;
  }

  private updateRing(dt: number): void {
    if (this.ringAge === Infinity) return;
    this.ringAge += dt;
    const t = this.ringAge / RING_LIFE;
    if (t >= 1) {
      this.ringAge = Infinity;
      this.ring.visible = false;
      return;
    }
    const e = 1 - (1 - t) * (1 - t); // decelerating expansion
    const r = RING_RADIUS_START + (RING_RADIUS_END - RING_RADIUS_START) * e;
    this.ring.scale.set(r, 1, r);
    const f = 1 - t;
    this.ring.material.opacity = RING_ALPHA * f * f;
  }

  private updateFlash(dt: number): void {
    if (this.flashAge === Infinity) return;
    this.flashAge += dt;
    const t = this.flashAge / FLASH_LIFE;
    if (t >= 1) {
      this.flashAge = Infinity;
      this.flash.visible = false;
      return;
    }
    const s = 0.8 + 0.55 * Math.sqrt(t); // bloom outward
    this.flash.scale.set(s * 1.35, s, 1);
    this.flash.material.opacity = FLASH_PEAK * (1 - t) ** 1.5;
  }

  private updateVignette(): void {
    const pulse = 0.84 + 0.16 * Math.sin(this.clock * 11);
    const want = this.level * VIGNETTE_MAX * pulse;
    // Quantized so a steady boost writes the DOM once, not 120 times a second.
    const q = Math.round(want * 64) / 64;
    if (q !== this.vignetteShown) {
      this.vignetteShown = q;
      this.vignette.style.opacity = String(q);
    }
  }
}
