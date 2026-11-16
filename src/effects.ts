import * as THREE from 'three';
import type { CarTelemetry } from './car';

/**
 * Tire effects: skid marks laid on the road and toon smoke puffs from the rear wheels whenever
 * the tires slide — handbrake drifts, hard cornering, or locking up the brakes.
 */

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
  private readonly last: (THREE.Vector3 | null)[] = [null, null];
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
    t.rear.forEach((w, i) => {
      if (!w.grounded || strength <= 0.05) {
        this.last[i] = null;
        return;
      }
      const p = new THREE.Vector3(w.x, w.y + SKID_LIFT, w.z);
      const prev = this.last[i];
      if (!prev) {
        this.last[i] = p;
        return;
      }
      const dx = p.x - prev.x;
      const dz = p.z - prev.z;
      const len = Math.hypot(dx, dz);
      if (len < SKID_MIN_STEP) return;
      if (len > 4) {
        // Teleported or respawned: start a new mark rather than streak across the map.
        this.last[i] = p;
        return;
      }
      const nx = (-dz / len) * (SKID_WIDTH / 2);
      const nz = (dx / len) * (SKID_WIDTH / 2);
      const s = this.next;
      this.next = (this.next + 1) % SKID_SEGMENTS;
      const verts = [
        [prev.x + nx, prev.y, prev.z + nz],
        [prev.x - nx, prev.y, prev.z - nz],
        [p.x - nx, p.y, p.z - nz],
        [p.x + nx, p.y, p.z + nz],
      ];
      verts.forEach((v, k) => {
        this.pos.setXYZ(s * 4 + k, v[0], v[1], v[2]);
        this.info.setXY(s * 4 + k, now, strength);
      });
      this.pos.needsUpdate = true;
      this.info.needsUpdate = true;
      this.last[i] = p;
    });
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
    this.carry += strength > 0.25 ? strength * 70 * dt : 0;
    while (this.carry >= 1) {
      this.carry -= 1;
      const w = t.rear[this.next % 2];
      if (!w.grounded) continue;
      const i = this.next;
      this.next = (this.next + 1) % SMOKE_PARTICLES;
      this.offset.setXYZ(i, w.x + (Math.random() - 0.5) * 0.3, w.y + 0.25, w.z + (Math.random() - 0.5) * 0.3);
      this.vel.set([(Math.random() - 0.5) * 1.6, 0.9 + Math.random() * 0.9, (Math.random() - 0.5) * 1.6], i * 3);
      this.age[i] = 0;
    }
    for (let i = 0; i < SMOKE_PARTICLES; i++) {
      if (this.age[i] >= SMOKE_LIFE) {
        this.data.setXY(i, 0, 0);
        continue;
      }
      this.age[i] += dt;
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
}

export class TireEffects {
  private readonly skids = new SkidMarks();
  private readonly smoke = new Smoke();

  constructor(scene: THREE.Scene) {
    scene.add(this.skids.mesh, this.smoke.mesh);
  }

  update(dt: number, telemetry: CarTelemetry, now: number) {
    this.skids.update(telemetry, now);
    this.smoke.update(dt, telemetry);
  }
}
