import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * Challenge ghosts: the taxi's line on a personal-best run, recorded at a fixed rate, stored per
 * challenge on the device, and driven back as a see-through taxi on the next attempt.
 *
 * Storage is compact: each sample is the position in centimetres and the orientation as a
 * quaternion in 1/4096ths, every channel delta-of-delta coded as zigzag varints, then base64.
 * A five-minute run is about 30 KB. Anything that fails to parse, or whose gates no longer stand
 * where the route now puts them, is dropped rather than shown wrong.
 */

const STORAGE_PREFIX = 'seataxi.ghost.';
const FORMAT = 1;
/** Samples per second. Catmull-Rom between them keeps corners round at 10 Hz. */
export const GHOST_HZ = 10;
const STEP = 1 / GHOST_HZ;
/** Longer runs are not kept: a ghost is for racing, not for a ten-minute tour. */
const MAX_SECONDS = 600;
const MAX_SAMPLES = MAX_SECONDS * GHOST_HZ + 2;
const CHANNELS = 7; // x, y, z, qx, qy, qz, qw
const POS_SCALE = 100; // cm
const ROT_SCALE = 4096;
/** A stored gate further than this from where the route now puts it means the route changed. */
const GATE_MATCH = 2; // m

const GHOST_TINT = '#86dcff';
const GHOST_OPACITY = 0.62;
/** The ghost thins out when it sits on the taxi or the camera, so it never blinds the drive. */
const NEAR_CAR = [2.5, 9] as const;
const NEAR_CAMERA = [3, 10] as const;
const MIN_FADE = 0.18;
/** Seconds the ghost waits at its finish before it fades away. */
const END_HOLD = 0.6;
const END_FADE = 0.8;

/** A recorded best run: samples at GHOST_HZ from GO, and the elapsed time at each gate. */
export interface GhostRun {
  /** Seconds from GO to the finish gate. */
  time: number;
  /** Elapsed seconds at gates 1..n (the finish last). */
  splits: number[];
  /** Gate positions (x, z pairs, start first) the run was driven through. */
  gates: number[];
  /** CHANNELS floats per sample: x, y, z, qx, qy, qz, qw. */
  samples: Float32Array;
  count: number;
}

interface StoredGhost {
  v: number;
  hz: number;
  time: number;
  splits: number[];
  gates: number[];
  n: number;
  d: string;
}

const zig = (v: number) => (v >= 0 ? v * 2 : -v * 2 - 1);
const unzig = (u: number) => (u % 2 === 0 ? u / 2 : -(u + 1) / 2);

function encode(q: Int32Array, count: number): string {
  const out = new Uint8Array(count * CHANNELS * 5);
  let o = 0;
  const prev = new Float64Array(CHANNELS);
  const delta = new Float64Array(CHANNELS);
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < CHANNELS; c++) {
      const v = q[i * CHANNELS + c];
      const d = i === 0 ? 0 : v - prev[c];
      let u = zig(i === 0 ? v : d - delta[c]);
      prev[c] = v;
      delta[c] = d;
      while (u >= 128) {
        out[o++] = (u % 128) | 128;
        u = Math.floor(u / 128);
      }
      out[o++] = u;
    }
  }
  let s = '';
  for (let i = 0; i < o; i += 0x8000) s += String.fromCharCode(...out.subarray(i, Math.min(o, i + 0x8000)));
  return btoa(s);
}

/** Null on anything malformed: a wrong length, a truncated varint, trailing bytes. */
function decode(data: string, count: number): Float32Array | null {
  const raw = atob(data);
  const out = new Float32Array(count * CHANNELS);
  const prev = new Float64Array(CHANNELS);
  const delta = new Float64Array(CHANNELS);
  let o = 0;
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < CHANNELS; c++) {
      let u = 0;
      let mul = 1;
      for (;;) {
        if (o >= raw.length || mul > 2 ** 35) return null;
        const b = raw.charCodeAt(o++);
        u += (b & 127) * mul;
        if (b < 128) break;
        mul *= 128;
      }
      const z = unzig(u);
      const d = i === 0 ? 0 : delta[c] + z;
      const v = i === 0 ? z : prev[c] + d;
      prev[c] = v;
      delta[c] = d;
      out[i * CHANNELS + c] = v / (c < 3 ? POS_SCALE : ROT_SCALE);
    }
  }
  return o === raw.length ? out : null;
}

const finite = (a: unknown): a is number[] => Array.isArray(a) && a.every((v) => typeof v === 'number' && Number.isFinite(v));

/** Forget a challenge's stored ghost. */
export function dropGhost(id: string) {
  try { localStorage.removeItem(STORAGE_PREFIX + id); } catch { /* nothing to drop */ }
}

/**
 * The stored best run for a challenge, or null. A ghost from a route whose gates have moved since
 * (a map or routing change) is deleted, as is anything corrupt.
 */
export function loadGhost(id: string, gates: number[]): GhostRun | null {
  let raw: string | null;
  try { raw = localStorage.getItem(STORAGE_PREFIX + id); } catch { return null; }
  if (!raw) return null;
  let run: GhostRun | null = null;
  try {
    const s = JSON.parse(raw) as Partial<StoredGhost>;
    const { v, hz, d, time, n, splits, gates: at } = s;
    const ok = v === FORMAT && hz === GHOST_HZ && typeof d === 'string' &&
      typeof time === 'number' && time > 0 && time <= MAX_SECONDS &&
      typeof n === 'number' && Number.isInteger(n) && n >= 2 && n <= MAX_SAMPLES &&
      finite(splits) && finite(at) && splits.length * 2 + 2 === at.length &&
      // Same route: every gate where the route now puts it.
      at.length === gates.length && at.every((x, i) => i % 2 === 1 || Math.hypot(x - gates[i], at[i + 1] - gates[i + 1]) <= GATE_MATCH);
    if (ok) {
      const samples = decode(d, n);
      if (samples) run = { time, splits, gates: at, samples, count: n };
    }
  } catch {
    // Malformed JSON or base64: dropped below.
  }
  if (!run) dropGhost(id);
  return run;
}

/** Keep a best run. Out of room (or a private window): the ghost is dropped, the run still counts. Returns the stored size in bytes, or 0. */
export function saveGhost(id: string, run: GhostRun, quantized: Int32Array): number {
  try {
    const stored: StoredGhost = {
      v: FORMAT,
      hz: GHOST_HZ,
      time: Math.round(run.time * 1000) / 1000,
      splits: run.splits.map((t) => Math.round(t * 1000) / 1000),
      gates: run.gates.map((v) => Math.round(v * 10) / 10),
      n: run.count,
      d: encode(quantized, run.count),
    };
    const text = JSON.stringify(stored);
    localStorage.setItem(STORAGE_PREFIX + id, text);
    return text.length;
  } catch {
    dropGhost(id);
    return 0;
  }
}

/**
 * Samples the taxi at GHOST_HZ on an exact grid from GO: each grid time falls between two frames,
 * and the pose there is interpolated, so a frame-rate hitch does not bend the line.
 */
export class GhostRecorder {
  private readonly quant = new Int32Array(MAX_SAMPLES * CHANNELS);
  private readonly real = new Float32Array(MAX_SAMPLES * CHANNELS);
  private count = 0;
  private overflow = false;
  private lastT = 0;
  private readonly lastPos = new THREE.Vector3();
  private readonly lastQuat = new THREE.Quaternion();
  private readonly pos = new THREE.Vector3();
  private readonly quat = new THREE.Quaternion();
  private readonly prevQ = new THREE.Quaternion();

  start(pos: THREE.Vector3, quat: THREE.Quaternion) {
    this.count = 0;
    this.overflow = false;
    this.lastT = 0;
    this.lastPos.copy(pos);
    this.lastQuat.copy(quat);
    this.prevQ.copy(quat);
    this.write(pos, quat);
  }

  /** The taxi's pose at `t` seconds after GO (called once a frame, t increasing). */
  push(t: number, pos: THREE.Vector3, quat: THREE.Quaternion) {
    if (this.overflow || t <= this.lastT) return;
    for (let next = this.count * STEP; next <= t; next = this.count * STEP) {
      if (this.count >= MAX_SAMPLES) { this.overflow = true; return; }
      const f = (next - this.lastT) / (t - this.lastT);
      this.pos.lerpVectors(this.lastPos, pos, f);
      this.quat.slerpQuaternions(this.lastQuat, quat, f);
      this.write(this.pos, this.quat);
    }
    this.lastT = t;
    this.lastPos.copy(pos);
    this.lastQuat.copy(quat);
  }

  /** The finished run, with one closing sample at the finish; null if it ran past MAX_SECONDS. */
  finish(time: number, splits: number[], gates: number[], pos: THREE.Vector3, quat: THREE.Quaternion): { run: GhostRun; quantized: Int32Array } | null {
    if (this.overflow || this.count >= MAX_SAMPLES) return null;
    this.push(time, pos, quat);
    if (this.overflow || this.count >= MAX_SAMPLES) return null;
    // The last grid sample is before the finish; one more, extrapolated to the next grid time,
    // keeps the ghost moving through the line instead of stopping just short of it.
    const span = time - (this.count - 1) * STEP;
    if (span > 1e-4) {
      const i = (this.count - 1) * CHANNELS;
      this.pos.set(this.real[i], this.real[i + 1], this.real[i + 2]);
      // finish + (finish - last sample) × (time to the next grid step / time since the last one)
      this.pos.sub(pos).multiplyScalar(-(STEP - span) / span).add(pos);
      this.write(this.pos, quat);
    }
    const quantized = this.quant.slice(0, this.count * CHANNELS);
    const samples = new Float32Array(this.count * CHANNELS);
    for (let i = 0; i < samples.length; i++) samples[i] = quantized[i] / (i % CHANNELS < 3 ? POS_SCALE : ROT_SCALE);
    return { run: { time, splits: splits.slice(), gates: gates.slice(), samples, count: this.count }, quantized };
  }

  private write(pos: THREE.Vector3, quat: THREE.Quaternion) {
    // q and -q are the same turn; keep the sign continuous so the deltas stay small.
    const q = this.prevQ.dot(quat) < 0 ? this.quat.set(-quat.x, -quat.y, -quat.z, -quat.w) : this.quat.copy(quat);
    this.prevQ.copy(q);
    const i = this.count * CHANNELS;
    const v = [pos.x, pos.y, pos.z, q.x, q.y, q.z, q.w];
    for (let c = 0; c < CHANNELS; c++) {
      this.real[i + c] = v[c];
      this.quant[i + c] = Math.round(v[c] * (c < 3 ? POS_SCALE : ROT_SCALE));
    }
    this.count++;
  }
}

/**
 * The see-through taxi. Its body is the taxi's own parts merged into one geometry (one draw call),
 * painted in a single translucent rim-lit material: no collider, no shadow, no depth write, so
 * it neither blocks the road nor picks up the post pass's ink outline.
 */
export class GhostCar {
  private mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> | null = null;
  private run: GhostRun | null = null;
  private readonly a = new THREE.Quaternion();
  private readonly b = new THREE.Quaternion();
  private enabled = true;
  private active = false;

  constructor(private readonly scene: THREE.Scene, private readonly source: THREE.Object3D) {}

  /** The menu setting. */
  setEnabled(on: boolean) {
    this.enabled = on;
    if (!on && this.mesh) this.mesh.visible = false;
  }

  /** Race this run from GO (or show nothing for null). */
  load(run: GhostRun | null) {
    this.run = run;
    this.active = false;
    if (this.mesh) this.mesh.visible = false;
  }

  /** Park at the start for the countdown; `update` drives it from there. */
  begin() {
    this.active = !!this.run;
  }

  stop() {
    this.active = false;
    if (this.mesh) this.mesh.visible = false;
  }

  get position(): THREE.Vector3 | null {
    return this.mesh?.visible ? this.mesh.position : null;
  }

  /** Pose at `t` seconds after GO; fades near the taxi and the camera. */
  update(t: number, car: THREE.Vector3, camera: THREE.Vector3) {
    const run = this.run;
    if (!run || !this.active || !this.enabled) {
      if (this.mesh) this.mesh.visible = false;
      return;
    }
    const mesh = this.mesh ?? this.build();
    const end = run.time + END_HOLD + END_FADE;
    if (t >= end) { mesh.visible = false; return; }
    const s = run.samples;
    const last = run.count - 1;
    const k = Math.min(Math.max(t, 0) * GHOST_HZ, last);
    const i = Math.min(Math.floor(k), last - 1);
    const f = k - i;
    const i0 = Math.max(i - 1, 0) * CHANNELS, i1 = i * CHANNELS, i2 = (i + 1) * CHANNELS, i3 = Math.min(i + 2, last) * CHANNELS;
    // Catmull-Rom through the samples: exact at every sample, round between them.
    const f2 = f * f, f3 = f2 * f;
    const w0 = -0.5 * f3 + f2 - 0.5 * f;
    const w1 = 1.5 * f3 - 2.5 * f2 + 1;
    const w2 = -1.5 * f3 + 2 * f2 + 0.5 * f;
    const w3 = 0.5 * f3 - 0.5 * f2;
    mesh.position.set(
      s[i0] * w0 + s[i1] * w1 + s[i2] * w2 + s[i3] * w3,
      s[i0 + 1] * w0 + s[i1 + 1] * w1 + s[i2 + 1] * w2 + s[i3 + 1] * w3,
      s[i0 + 2] * w0 + s[i1 + 2] * w1 + s[i2 + 2] * w2 + s[i3 + 2] * w3,
    );
    this.a.set(s[i1 + 3], s[i1 + 4], s[i1 + 5], s[i1 + 6]).normalize();
    this.b.set(s[i2 + 3], s[i2 + 4], s[i2 + 5], s[i2 + 6]).normalize();
    mesh.quaternion.slerpQuaternions(this.a, this.b, f);
    const p = mesh.position;
    const near = Math.min(
      THREE.MathUtils.smoothstep(p.distanceTo(car), NEAR_CAR[0], NEAR_CAR[1]),
      THREE.MathUtils.smoothstep(p.distanceTo(camera), NEAR_CAMERA[0], NEAR_CAMERA[1]),
    );
    const out = t > run.time + END_HOLD ? 1 - (t - run.time - END_HOLD) / END_FADE : 1;
    mesh.material.uniforms.uOpacity.value = GHOST_OPACITY * (MIN_FADE + (1 - MIN_FADE) * near) * out;
    mesh.visible = true;
  }

  private build() {
    const root = this.source;
    root.updateWorldMatrix(true, true);
    const inv = root.matrixWorld.clone().invert();
    const local = new THREE.Matrix4();
    const parts: THREE.BufferGeometry[] = [];
    root.traverse((o) => {
      // The taxi's solid parts: decals and the boost flash don't write depth and are left off.
      if (!(o instanceof THREE.Mesh) || !(o.material as THREE.Material).depthWrite || !o.visible) return;
      const src = o.geometry as THREE.BufferGeometry;
      const flat = src.index ? src.toNonIndexed() : src;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', flat.getAttribute('position').clone());
      g.setAttribute('normal', flat.getAttribute('normal').clone());
      if (flat !== src) flat.dispose();
      g.applyMatrix4(local.multiplyMatrices(inv, o.matrixWorld));
      parts.push(g);
    });
    const geometry = mergeGeometries(parts)!;
    for (const g of parts) g.dispose();
    const material = new THREE.ShaderMaterial({
      uniforms: { uColor: { value: new THREE.Color(GHOST_TINT) }, uOpacity: { value: GHOST_OPACITY } },
      transparent: true,
      depthWrite: false,
      vertexShader: /* glsl */ `
        varying vec3 vNormal;
        varying vec3 vView;
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vNormal = normalize(normalMatrix * normal);
          vView = -mv.xyz;
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform float uOpacity;
        varying vec3 vNormal;
        varying vec3 vView;
        void main() {
          float facing = abs(dot(normalize(vNormal), normalize(vView)));
          float rim = 1.0 - facing;
          float top = 0.5 + 0.5 * normalize(vNormal).y;
          vec3 color = uColor * (0.45 + 0.35 * top) + vec3(0.9, 1.0, 1.0) * pow(rim, 3.0) * 0.8;
          gl_FragColor = vec4(color, uOpacity * (0.3 + 0.7 * rim * rim));
          #include <colorspace_fragment>
        }`,
    });
    // Default castShadow/receiveShadow (false): the ghost casts and takes no shadow.
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'ghost-taxi';
    mesh.renderOrder = 2;
    mesh.visible = false;
    this.scene.add(mesh);
    this.mesh = mesh;
    return mesh;
  }
}
