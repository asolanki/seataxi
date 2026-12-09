import * as THREE from 'three';
import { NIGHT, WET, WET_SKY } from './materials';
import type { Sky } from './sky';

/**
 * Seattle weather: rain that falls in a box around the camera, streets that soak and then dry
 * for a minute afterwards, and an overcast deck that greys the sky (see `Sky.setOvercast`).
 *
 * Seattle rain is mostly a fine, steady drizzle: short faint streaks close to the lens, mist
 * (the scene fog, see `applyLight` in main.ts) doing the work further out, and a full grey lid
 * whenever anything is falling. The rain is one `LineSegments` draw for the whole city. Every drop
 * is animated in the vertex shader from a time uniform, and the rain level only moves the draw
 * range, so `update` writes a handful of uniforms and the GPU only touches the drops that fall.
 * Streaks are slanted and lengthened by the car's own velocity; the headlight beam lights the
 * drops it passes through, so at night the rain shows where your lights and the street's are.
 */

/** Drops in the buffer at rain 1 (a downpour); drizzle draws a fraction of them. */
const MAX_DROPS = 4000;
/** The rain box follows the camera. Drops are only legible within ~15 m; mist covers the rest. */
const BOX_X = 36;
const BOX_Z = 36;
const BOX_Y = 18;
/** The box centre leads the camera by this much (m, along the view): the chase camera sits behind the car. */
const BOX_LEAD = 8;
/** The box rides a few metres above the camera: rain below the lens is wasted. */
const BOX_LIFT = 0.25;
/** Fall speed, m/s: drizzle drifts down (~4 m/s), a downpour falls about twice as fast. */
const FALL_DRIZZLE = 4.5;
const FALL_DOWNPOUR = 8.5;
const STREAK_BASE = 0.16; // m of streak length at rest
const STREAK_PER_SPEED = 0.02; // m per m/s of apparent drop speed
const STREAK_MAX = 0.9; // m
const WIND = new THREE.Vector3(1.6, 0, 0.8); // m/s, from the southwest like every Seattle rain
const RAIN_COLOR = new THREE.Color('#c9d3dc');
const HEADLIGHT_COLOR = new THREE.Color('#fff1d8');
/** Time constant of `set()` transitions: ~4 s to settle. */
const SETTLE = 1.15;
/** Rain waits for the lid: it only falls once the overcast is this far in. */
const RAIN_UNDER = 0.8;
/** Pavement takes seconds to soak and the better part of a minute to dry. */
const SOAK = 2.2;
const DRY = 48;
const WET_SKY_CLEAR = new THREE.Color('#c8d4de');
const WET_SKY_OVERCAST = new THREE.Color('#a8b2ba');
/** At night wet pavement mirrors the low cloud, lit sodium-grey by the city. */
const WET_SKY_NIGHT = new THREE.Color('#6e6256');

/** Rain and cloud cover, each 0..1. Rain: ~0.3 drizzle, 0.5 steady light rain, 1 a (rare) downpour. */
export interface WeatherState {
  rain: number;
  overcast: number;
}

/**
 * Weather per shift slot (see `SLOTS` in lore.ts): the Monday commute is a drizzle, Friday night
 * is a steady light rain, Saturday afternoon clears for the tourists, Sunday sits under the lid
 * with a few drops, and Thursday's sunset is clear. Any rain means a full overcast (`Weather.set`).
 */
export const SHIFT_WEATHER: Record<string, WeatherState> = {
  mon: { rain: 0.3, overcast: 1 },
  sat: { rain: 0, overcast: 0.22 },
  fri: { rain: 0.5, overcast: 1 },
  sun: { rain: 0.12, overcast: 1 },
  thu: { rain: 0, overcast: 0.1 },
};

/** What a free drive gets: the clear-ish autumn afternoon the map was built for. */
export const FREE_DRIVE_WEATHER: WeatherState = { rain: 0, overcast: 0.12 };

const RAIN_VERTEX = /* glsl */ `
  uniform float uTime, uFall, uStreakLen, uHead;
  uniform vec3 uCenter, uStreak, uBox, uHeadPos, uHeadDir;
  attribute vec4 aSeed; // x: fall speed, y: streak length, z: brightness, w: phase
  attribute float aEnd; // 0 = head of the streak, 1 = tail
  varying float vFade;
  varying float vLit;

  void main() {
    float fall = uFall * (0.8 + 0.4 * aSeed.x);
    // Wrap the fall inside the box so drops recycle forever without CPU work.
    float y = mod(position.y * uBox.y + aSeed.w * uBox.y - uTime * fall, uBox.y) - uBox.y * 0.5;
    vec3 p = vec3(position.x * uBox.x, y + uBox.y * ${BOX_LIFT.toFixed(2)}, position.z * uBox.z);
    // Gusts: a slow lateral drift so the slant never sits perfectly still.
    p.x += sin(uTime * 0.7 + aSeed.w * 6.2832) * 0.3;
    p.z += cos(uTime * 0.55 + aSeed.w * 6.2832) * 0.2;
    vec3 world = uCenter + p - uStreak * (aEnd * uStreakLen * (0.6 + 0.8 * aSeed.y));
    // Fade the box edge instead of popping it, and skip drops right in the lens.
    vFade = (1.0 - smoothstep(uBox.x * 0.3, uBox.x * 0.5, length(p.xz))) * smoothstep(0.4, 2.0, length(world - cameraPosition)) * (0.55 + 0.45 * aSeed.z);
    // Drops inside the headlight cone catch the light.
    vec3 toDrop = world - uHeadPos;
    float d = length(toDrop);
    vLit = uHead * smoothstep(0.72, 0.92, dot(toDrop, uHeadDir) / max(d, 1e-3)) * (1.0 - smoothstep(2.0, 22.0, d));
    gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
  }
`;

const RAIN_FRAGMENT = /* glsl */ `
  uniform vec3 uColor, uHeadColor;
  uniform float uOpacity;
  varying float vFade;
  varying float vLit;

  void main() {
    gl_FragColor = vec4(uColor + uHeadColor * vLit, uOpacity * vFade * (1.0 + 3.0 * vLit));
    #include <colorspace_fragment>
  }
`;

export class Weather {
  private targetRain = 0;
  private targetOvercast = 0;
  private rainNow = 0;
  private overcastNow = 0;
  private wetness = 0;
  private time = 0;
  private appliedOvercast = -1;
  /** Fraction of the drops a render tier can afford (a phone draws half). */
  private dropBudget = 1;
  private readonly apparent = new THREE.Vector3();
  private readonly headTarget = new THREE.Vector3();
  private readonly lead = new THREE.Vector3();
  private readonly mesh: THREE.LineSegments;
  private readonly uniforms: {
    uTime: { value: number };
    uCenter: { value: THREE.Vector3 };
    uStreak: { value: THREE.Vector3 };
    uStreakLen: { value: number };
    uFall: { value: number };
    uBox: { value: THREE.Vector3 };
    uColor: { value: THREE.Color };
    uOpacity: { value: number };
    uHead: { value: number };
    uHeadPos: { value: THREE.Vector3 };
    uHeadDir: { value: THREE.Vector3 };
    uHeadColor: { value: THREE.Color };
  };

  /**
   * `sky` is optional only so the class can be mounted before the sky exists; pass it and the
   * overcast gets applied to the dome every time the smoothed value moves. `headlight` lights the
   * drops in its beam while it is on.
   */
  constructor(scene: THREE.Scene, camera: THREE.Camera, private readonly sky?: Sky, private readonly headlight?: THREE.SpotLight) {
    const positions = new Float32Array(MAX_DROPS * 2 * 3);
    const seeds = new Float32Array(MAX_DROPS * 2 * 4);
    const ends = new Float32Array(MAX_DROPS * 2);
    for (let i = 0; i < MAX_DROPS; i++) {
      const x = Math.random() - 0.5;
      const y = Math.random();
      const z = Math.random() - 0.5;
      const s0 = Math.random();
      const s1 = Math.random();
      const s2 = Math.random();
      const s3 = Math.random();
      for (let e = 0; e < 2; e++) {
        const v = i * 2 + e;
        positions[v * 3] = x;
        positions[v * 3 + 1] = y;
        positions[v * 3 + 2] = z;
        seeds[v * 4] = s0;
        seeds[v * 4 + 1] = s1;
        seeds[v * 4 + 2] = s2;
        seeds[v * 4 + 3] = s3;
        ends[v] = e;
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 4));
    geometry.setAttribute('aEnd', new THREE.BufferAttribute(ends, 1));
    geometry.setDrawRange(0, 0);
    this.uniforms = {
      uTime: { value: 0 },
      uCenter: { value: camera.position.clone() },
      uStreak: { value: new THREE.Vector3(0, -1, 0) },
      uStreakLen: { value: STREAK_BASE },
      uFall: { value: FALL_DRIZZLE },
      uBox: { value: new THREE.Vector3(BOX_X, BOX_Y, BOX_Z) },
      uColor: { value: RAIN_COLOR.clone() },
      uOpacity: { value: 0 },
      uHead: { value: 0 },
      uHeadPos: { value: new THREE.Vector3() },
      uHeadDir: { value: new THREE.Vector3(0, 0, 1) },
      uHeadColor: { value: HEADLIGHT_COLOR },
    };
    this.mesh = new THREE.LineSegments(
      geometry,
      new THREE.ShaderMaterial({
        uniforms: this.uniforms,
        vertexShader: RAIN_VERTEX,
        fragmentShader: RAIN_FRAGMENT,
        transparent: true,
        depthWrite: false,
      }),
    );
    this.mesh.name = 'rain';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 8;
    this.mesh.visible = false;
    scene.add(this.mesh);
  }

  /** Smoothed rain now falling, 0..1. */
  get rain() {
    return this.rainNow;
  }

  /** Smoothed cloud cover, 0..1: always 1 while it rains. */
  get overcast() {
    return this.overcastNow;
  }

  /** 0..1 pavement wetness: follows the rain up and dries slowly after it stops. */
  get wet() {
    return this.wetness;
  }

  /**
   * Sets the target weather; `update` eases into it over ~4 s. Seattle never rains under a broken
   * sky: any rain pulls the cover to a full lid, and the rain itself waits until the lid is in.
   */
  set(state: WeatherState) {
    this.targetRain = THREE.MathUtils.clamp(state.rain, 0, 1);
    this.targetOvercast = this.targetRain > 0 ? 1 : THREE.MathUtils.clamp(state.overcast, 0, 1);
  }

  /** Share of the drops to draw: 1 on desktop, less on a phone (see RenderTier). */
  setDropBudget(fraction: number) {
    this.dropBudget = THREE.MathUtils.clamp(fraction, 0, 1);
  }

  /** `carVelocity` is the car's world velocity in m/s: it slants the rain at speed. */
  update(dt: number, camera: THREE.Camera, carVelocity: THREE.Vector3) {
    const settle = 1 - Math.exp(-dt / SETTLE);
    this.overcastNow += (this.targetOvercast - this.overcastNow) * settle;
    const underLid = THREE.MathUtils.smoothstep(this.overcastNow, RAIN_UNDER - 0.25, RAIN_UNDER);
    this.rainNow += (this.targetRain * underLid - this.rainNow) * settle;
    // Streets stay wet after the rain: they soak in seconds and dry over the better part of a minute.
    // Even a drizzle soaks Seattle pavement through: wetness reaches 1 by rain 0.5.
    const soaked = Math.min(1, this.rainNow * 2);
    this.wetness += (soaked - this.wetness) * (1 - Math.exp(-dt / (soaked > this.wetness ? SOAK : DRY)));
    WET.value = this.wetness;
    WET_SKY.value.copy(WET_SKY_CLEAR).lerp(WET_SKY_OVERCAST, this.overcastNow).lerp(WET_SKY_NIGHT, NIGHT.value * this.overcastNow);
    if (this.sky && Math.abs(this.overcastNow - this.appliedOvercast) > 0.001) {
      this.appliedOvercast = this.overcastNow;
      this.sky.setOvercast(this.overcastNow);
    }

    const drops = Math.round(MAX_DROPS * this.rainNow * this.dropBudget);
    this.mesh.visible = drops > 0;
    if (!this.mesh.visible) return;
    this.mesh.geometry.setDrawRange(0, drops * 2);

    this.time += dt;
    const u = this.uniforms;
    u.uTime.value = this.time;
    // The box sits ahead of the lens, where the car and its headlight beam are.
    camera.getWorldDirection(this.lead);
    this.lead.y = 0;
    u.uCenter.value.copy(camera.position).addScaledVector(this.lead.normalize(), BOX_LEAD);
    // Apparent velocity of a drop seen from the moving car: fall + wind − velocity.
    const fall = THREE.MathUtils.lerp(FALL_DRIZZLE, FALL_DOWNPOUR, this.rainNow);
    const gust = 1 + 0.4 * Math.sin(this.time * 0.37) + 0.15 * Math.sin(this.time * 1.9);
    this.apparent.set(WIND.x * gust - carVelocity.x, -fall - carVelocity.y, WIND.z * gust - carVelocity.z);
    const speed = this.apparent.length();
    u.uStreak.value.copy(this.apparent).multiplyScalar(1 / Math.max(speed, 1e-3));
    u.uStreakLen.value = Math.min(STREAK_MAX, STREAK_BASE + speed * STREAK_PER_SPEED);
    u.uFall.value = fall;
    // Faint fine streaks; at night only what the lights catch stands out.
    const night = NIGHT.value;
    u.uOpacity.value = (0.14 + 0.22 * this.rainNow) * (1 - 0.1 * night);
    u.uColor.value.copy(RAIN_COLOR).multiplyScalar(1 - 0.3 * night);
    const head = this.headlight;
    u.uHead.value = head && head.intensity > 0 ? night : 0;
    if (u.uHead.value > 0 && head) {
      u.uHeadPos.value.setFromMatrixPosition(head.matrixWorld);
      this.headTarget.setFromMatrixPosition(head.target.matrixWorld);
      u.uHeadDir.value.subVectors(this.headTarget, u.uHeadPos.value).normalize();
    }
  }

  dispose() {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}
