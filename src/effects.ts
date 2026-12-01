import * as THREE from 'three';
import { LOOK, NIGHT, WET } from './materials';
import type { CarTelemetry } from './car';

/**
 * Tire effects: skid marks laid on the road and toon smoke puffs from the rear wheels whenever
 * the tires slide — handbrake drifts, hard cornering, or locking up the brakes.
 *
 * Also owns the street-light pools: one additive disc per cobra-head luminaire, read from the
 * scenery's own instance matrices, so every pool lands under a real lamp. One draw call, night
 * only.
 */

/** Pool radius (m) around the point under each luminaire; the cobra head reaches ~2 m over the road. */
const POOL_RADIUS = 7;
/** Local offset of the lamp head along the cobra arm, from the pole's base. Mirrors src/map.ts. */
const LAMP_ARM = 2.05;
/** Lift above the pavement: enough to clear the street raster, low enough not to float. */
const POOL_LIFT = 0.07;

const SKID_SEGMENTS = 2400;
const SKID_WIDTH = 0.26;
const SKID_LIFT = 0.06; // just above road markings (0.045)
const SKID_LIFE = 24; // seconds until a mark has faded
const SKID_MIN_STEP = 0.35; // meters between segments

const SMOKE_PARTICLES = 220;
const SMOKE_LIFE = 1.4;

/** How hard the rear tires are sliding, 0..1. */
function slideAmount(t: CarTelemetry): number {
  if (t.grounded === 0 || t.speed < 3) return 0;
  const slip = THREE.MathUtils.smoothstep(t.slipSpeed, 3, 11);
  const lockup = t.braking && !t.drifting && t.forwardSpeed > 8 ? 0.5 : 0;
  return Math.max(slip, lockup, t.drifting ? 0.7 : 0);
}

class SkidMarks {
  readonly mesh: THREE.Mesh;
  private readonly pos: THREE.BufferAttribute;
  private readonly info: THREE.BufferAttribute;
  private next = 0;
  private readonly last = [new THREE.Vector3(), new THREE.Vector3()];
  private readonly active = [false, false];
  private readonly material: THREE.ShaderMaterial;

  constructor() {
    const geo = new THREE.BufferGeometry();
    this.pos = new THREE.BufferAttribute(new Float32Array(SKID_SEGMENTS * 4 * 3), 3);
    this.info = new THREE.BufferAttribute(new Float32Array(SKID_SEGMENTS * 4 * 2).fill(-1e6), 2); // birth time, strength
    this.pos.setUsage(THREE.DynamicDrawUsage);
    this.info.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.pos);
    geo.setAttribute('aInfo', this.info);
    const idx = new Uint32Array(SKID_SEGMENTS * 6);
    for (let i = 0; i < SKID_SEGMENTS; i++) idx.set([i * 4, i * 4 + 1, i * 4 + 2, i * 4, i * 4 + 2, i * 4 + 3], i * 6);
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e5); // positions change every frame
    this.material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
      side: THREE.DoubleSide,
      fog: true,
      uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, { now: { value: 0 } }]),
      vertexShader: /* glsl */ `
        attribute vec2 aInfo;
        uniform float now;
        varying float vAlpha;
        #include <fog_pars_vertex>
        void main() {
          float age = now - aInfo.x;
          vAlpha = aInfo.y * (1.0 - smoothstep(${(SKID_LIFE * 0.4).toFixed(1)}, ${SKID_LIFE.toFixed(1)}, age));
          vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mvPosition;
          #include <fog_vertex>
        }`,
      fragmentShader: /* glsl */ `
        varying float vAlpha;
        #include <fog_pars_fragment>
        void main() {
          gl_FragColor = vec4(0.07, 0.07, 0.08, vAlpha * 0.7);
          #include <colorspace_fragment>
          #include <fog_fragment>
        }`,
    });
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
  }

  update(t: CarTelemetry, now: number) {
    this.material.uniforms.now.value = now;
    const strength = slideAmount(t);
    for (let i = 0; i < t.rear.length; i++) {
      const w = t.rear[i];
      if (!w.grounded || strength <= 0.05) { this.active[i] = false; continue; }
      const prev = this.last[i];
      const y = w.y + SKID_LIFT;
      if (!this.active[i]) {
        prev.set(w.x, y, w.z); this.active[i] = true; continue;
      }
      const dx = w.x - prev.x, dz = w.z - prev.z;
      const len = Math.hypot(dx, dz);
      if (len < SKID_MIN_STEP) continue;
      if (len > 4) { prev.set(w.x, y, w.z); continue; }
      const nx = (-dz / len) * SKID_WIDTH / 2, nz = (dx / len) * SKID_WIDTH / 2;
      const s = this.next;
      this.next = (s + 1) % SKID_SEGMENTS;
      this.pos.setXYZ(s * 4, prev.x + nx, prev.y, prev.z + nz);
      this.pos.setXYZ(s * 4 + 1, prev.x - nx, prev.y, prev.z - nz);
      this.pos.setXYZ(s * 4 + 2, w.x - nx, y, w.z - nz);
      this.pos.setXYZ(s * 4 + 3, w.x + nx, y, w.z + nz);
      for (let k = 0; k < 4; k++) this.info.setXY(s * 4 + k, now, strength);
      this.pos.addUpdateRange(s * 12, 12);
      this.info.addUpdateRange(s * 8, 8);
      this.pos.needsUpdate = this.info.needsUpdate = true;
      prev.set(w.x, y, w.z);
    }
  }
}

class Smoke {
  readonly mesh: THREE.Mesh;
  private readonly offset: THREE.InstancedBufferAttribute;
  private readonly data: THREE.InstancedBufferAttribute;
  private readonly vel = new Float32Array(SMOKE_PARTICLES * 3);
  private readonly age = new Float32Array(SMOKE_PARTICLES).fill(SMOKE_LIFE);
  private next = 0;
  private carry = 0;

  constructor() {
    const geo = new THREE.InstancedBufferGeometry();
    const quad = new THREE.PlaneGeometry(1, 1);
    geo.index = quad.index;
    geo.setAttribute('position', quad.getAttribute('position'));
    geo.setAttribute('uv', quad.getAttribute('uv'));
    this.offset = new THREE.InstancedBufferAttribute(new Float32Array(SMOKE_PARTICLES * 3), 3);
    this.data = new THREE.InstancedBufferAttribute(new Float32Array(SMOKE_PARTICLES * 2), 2); // size, alpha
    this.offset.setUsage(THREE.DynamicDrawUsage);
    this.data.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iOffset', this.offset);
    geo.setAttribute('iData', this.data);
    geo.instanceCount = SMOKE_PARTICLES;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e5);
    const material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      fog: true,
      uniforms: THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
      vertexShader: /* glsl */ `
        attribute vec3 iOffset;
        attribute vec2 iData;
        varying vec2 vUv;
        varying float vAlpha;
        #include <fog_pars_vertex>
        void main() {
          vUv = uv;
          vAlpha = iData.y;
          // Billboard: expand the quad along the camera's right and up axes.
          vec3 right = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
          vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
          vec3 world = iOffset + (right * position.x + up * position.y) * iData.x;
          vec4 mvPosition = viewMatrix * vec4(world, 1.0);
          gl_Position = projectionMatrix * mvPosition;
          #include <fog_vertex>
        }`,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        varying float vAlpha;
        #include <fog_pars_fragment>
        void main() {
          vec2 p = vUv - 0.5;
          float d = length(p);
          // Toon puff: a hard-edged disc, lighter on top.
          float disc = 1.0 - smoothstep(0.44, 0.47, d);
          vec3 col = mix(vec3(0.78, 0.79, 0.8), vec3(0.97), step(0.04, p.y));
          gl_FragColor = vec4(col, disc * vAlpha);
          if (gl_FragColor.a < 0.01) discard;
          #include <colorspace_fragment>
          #include <fog_fragment>
        }`,
    });
    this.mesh = new THREE.Mesh(geo, material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
  }

  update(dt: number, t: CarTelemetry) {
    const strength = slideAmount(t);
    // Emit from both rear tires, faster the harder they slide.
    // Bounded: a physics blow-up (non-finite slip) must never spin this loop forever.
    const emit = strength > 0.25 ? strength * 70 * dt : 0;
    this.carry = Number.isFinite(emit) ? Math.min(this.carry + emit, SMOKE_PARTICLES) : 0;
    while (this.carry >= 1) {
      this.carry -= 1;
      const i = this.next;
      this.next = (i + 1) % SMOKE_PARTICLES;
      const w = t.rear[i % 2];
      if (!w.grounded) continue;
      this.offset.setXYZ(i, w.x + (Math.random() - 0.5) * 0.3, w.y + 0.25, w.z + (Math.random() - 0.5) * 0.3);
      this.vel.set([(Math.random() - 0.5) * 1.6, 0.9 + Math.random() * 0.9, (Math.random() - 0.5) * 1.6], i * 3);
      this.age[i] = 0;
    }
    for (let i = 0; i < SMOKE_PARTICLES; i++) {
      if (this.age[i] >= SMOKE_LIFE) {
        this.data.setXY(i, 0, 0);
        continue;
      }
      this.age[i] = Math.min(SMOKE_LIFE, this.age[i] + dt);
      const life = this.age[i] / SMOKE_LIFE;
      this.offset.setXYZ(
        i,
        this.offset.getX(i) + this.vel[i * 3] * dt,
        this.offset.getY(i) + this.vel[i * 3 + 1] * dt,
        this.offset.getZ(i) + this.vel[i * 3 + 2] * dt,
      );
      this.data.setXY(i, 0.7 + life * 3.2, 0.55 * (1 - life) * (1 - life));
    }
    this.offset.needsUpdate = true;
    this.data.needsUpdate = true;
  }

  /** A touchdown: a ring of dust kicked out sideways from both rear tires. */
  puff(t: CarTelemetry, count: number) {
    for (let k = 0; k < count; k++) {
      const i = this.next;
      this.next = (i + 1) % SMOKE_PARTICLES;
      const w = t.rear[k % 2];
      const a = Math.random() * Math.PI * 2;
      this.offset.setXYZ(i, w.x + Math.cos(a) * 0.4, w.y + 0.15, w.z + Math.sin(a) * 0.4);
      this.vel.set([Math.cos(a) * (2 + Math.random() * 2.5), 0.4 + Math.random() * 0.8, Math.sin(a) * (2 + Math.random() * 2.5)], i * 3);
      this.age[i] = SMOKE_LIFE * 0.25; // starts a little grown: a puff, not a trickle
    }
  }
}

/**
 * Gathers every cobra-head luminaire's world transform from the scenery's per-tile instanced
 * meshes, then draws one additive pool under each head. The scenery builds those instances
 * before this class exists (main constructs effects after the map), so the scan is a one-time
 * cost. If the prop implementation changes shape, no pools are drawn rather than wrong ones.
 */
class StreetGlow {
  private readonly mesh: THREE.InstancedMesh | null;

  constructor(scene: THREE.Scene) {
    const matrices: THREE.Matrix4[] = [];
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const p = new THREE.Vector3();
    const s = new THREE.Vector3(POOL_RADIUS * 2, 1, POOL_RADIUS * 2);
    scene.traverse((o) => {
      if (!(o instanceof THREE.InstancedMesh) || !(o.material instanceof THREE.MeshToonMaterial)) return;
      // The luminaire is the only small emissive box in the prop set; signals and the cobra
      // pole itself have no emissive.
      const em = o.material.emissive;
      if (!(o.geometry instanceof THREE.BoxGeometry) || em.r < 0.15 || em.b > em.r * 0.75) return;
      for (let i = 0; i < o.count; i++) {
        o.getMatrixAt(i, m);
        const e = m.elements;
        // The box is translated up the pole and along the arm in local space; rotate that arm
        // offset into the world, and keep the pool on the ground at the pole's base height.
        p.set(e[12] + e[8] * LAMP_ARM, e[13] + POOL_LIFT, e[14] + e[10] * LAMP_ARM);
        matrices.push(new THREE.Matrix4().compose(p, q.identity(), s));
      }
    });
    if (!matrices.length) {
      this.mesh = null;
      return;
    }
    const geo = new THREE.CircleGeometry(1, 20).rotateX(-Math.PI / 2);
    const material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      uniforms: {
        night: NIGHT,
        wet: WET,
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        varying vec3 vWorld;
        void main() {
          vUv = uv;
          vec4 world = modelMatrix * instanceMatrix * vec4(position, 1.0);
          vWorld = world.xyz;
          gl_Position = projectionMatrix * viewMatrix * world;
        }`,
      fragmentShader: /* glsl */ `
        uniform float night, wet;
        varying vec2 vUv;
        varying vec3 vWorld;
        void main() {
          float d = length(vUv * 2.0 - 1.0);
          // A hot core with a soft halo; quantised a little so it reads as painted light.
          float core = 1.0 - smoothstep(0.12, 0.72, d);
          float halo = 1.0 - smoothstep(0.62, 1.0, d);
          float stepBand = step(d, 0.52) * 0.18;
          float fade = 1.0 - smoothstep(90.0, 190.0, distance(cameraPosition.xz, vWorld.xz));
          float a = (core * 0.4 + halo * 0.1 + stepBand) * night * (1.0 + wet * 0.7) * fade;
          gl_FragColor = vec4(vec3(1.0, 0.7, 0.36) * a, a);
        }`,
    });
    this.mesh = new THREE.InstancedMesh(geo, material, matrices.length);
    for (let i = 0; i < matrices.length; i++) this.mesh.setMatrixAt(i, matrices[i]);
    this.mesh.instanceMatrix.needsUpdate = true;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
    this.mesh.visible = false;
    scene.add(this.mesh);
  }

  update() {
    if (this.mesh) this.mesh.visible = NIGHT.value > 0.02 && LOOK.pools > 0.5;
  }
}

/** Landing dust: puffs per m/s of landing speed, and the smallest landing that kicks any up. */
const DUST_PER_SPEED = 1.6;
const DUST_MIN_SPEED = 3;
const DUST_MAX = 28;

export class TireEffects {
  private readonly skids = new SkidMarks();
  private readonly smoke = new Smoke();
  private readonly glow: StreetGlow;
  private landings = 0;

  constructor(scene: THREE.Scene) {
    scene.add(this.skids.mesh, this.smoke.mesh);
    this.glow = new StreetGlow(scene);
  }

  update(dt: number, telemetry: CarTelemetry, now: number) {
    if (telemetry.landings !== this.landings) {
      this.landings = telemetry.landings;
      if (telemetry.landSpeed > DUST_MIN_SPEED) this.smoke.puff(telemetry, Math.min(DUST_MAX, Math.round(telemetry.landSpeed * DUST_PER_SPEED)));
    }
    this.skids.update(telemetry, now);
    this.smoke.update(dt, telemetry);
    this.glow.update();
  }
}
