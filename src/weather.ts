import * as THREE from 'three';
import { WET, WET_SKY } from './materials';
import type { Sky } from './sky';

/**
 * Seattle weather: rain that falls in a box around the camera, streets that soak and then dry
 * for a minute afterwards, and an overcast deck that greys the sky (see `Sky.setOvercast`).
 *
 * The rain is one `LineSegments` draw for the whole city. Every drop is animated in the vertex
 * shader from a time uniform, so a downpour costs no per-drop CPU work: `update` only writes a
 * handful of uniforms. Streaks are slanted and lengthened by the car's own velocity, so they
 * whip toward the camera at speed and hang almost straight down when you stop.
 */

/** Drops in the buffer. Density is scaled by hiding drops in the shader, never by re-uploading. */
const MAX_DROPS = 7000;
/** The rain box follows the camera: a 60 m square, tall enough to fill the sky above you. */
const BOX_X = 60;
const BOX_Z = 60;
const BOX_Y = 34;
/** The box rides a few metres above the camera: rain below the lens is wasted. */
const BOX_LIFT = 0.25;
/** Fall speed at full rain, m/s. Drizzle drifts slower. */
const FALL_SPEED = 19;
const STREAK_BASE = 0.22; // m of streak length at rest
const STREAK_PER_SPEED = 0.034; // m per m/s of apparent drop speed
const STREAK_MAX = 1.7; // m
const WIND = new THREE.Vector3(2.4, 0, 1.2); // m/s, from the southwest like every Seattle rain
const RAIN_COLOR = new THREE.Color('#b7c4d1');
/** Time constant of `set()` transitions: ~4 s to settle. */
const SETTLE = 1.15;
/** Pavement takes seconds to soak and the better part of a minute to dry. */
const SOAK = 2.2;
const DRY = 48;
const WET_SKY_CLEAR = new THREE.Color('#c8d4de');
const WET_SKY_OVERCAST = new THREE.Color('#a8b2ba');

/** Rain and cloud cover, each 0..1. */
export interface WeatherState {
  rain: number;
  overcast: number;
}

/**
 * Weather per shift slot (see `SLOTS` in lore.ts): the Monday commute is a drizzle, Friday night
 * is a downpour, Saturday afternoon clears enough for the tourists, Sunday sits under the lid.
 */
export const SHIFT_WEATHER: Record<string, WeatherState> = {
  mon: { rain: 0.35, overcast: 0.75 },
  sat: { rain: 0.05, overcast: 0.35 },
  fri: { rain: 1, overcast: 1 },
  sun: { rain: 0.12, overcast: 0.95 },
};

/** What a free drive gets: the clear-ish autumn afternoon the map was built for. */
export const FREE_DRIVE_WEATHER: WeatherState = { rain: 0, overcast: 0.12 };

const RAIN_VERTEX = /* glsl */ `
  uniform float uTime, uFall, uDensity, uStreakLen;
  uniform vec3 uCenter, uStreak, uBox;
  attribute vec4 aSeed; // x: fall speed, y: streak length, z: density threshold, w: phase
  attribute float aEnd; // 0 = head of the streak, 1 = tail
  varying float vFade;

  void main() {
    // Thresholded density: at drizzle most drops are clipped away before they rasterise.
    if (aSeed.z > uDensity) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      vFade = 0.0;
      return;
    }
    float fall = uFall * (0.72 + 0.56 * aSeed.x);
    // Wrap the fall inside the box so drops recycle forever without CPU work.
    float y = mod(position.y * uBox.y + aSeed.w * uBox.y - uTime * fall, uBox.y) - uBox.y * 0.5;
    vec3 p = vec3(position.x * uBox.x, y + uBox.y * ${BOX_LIFT.toFixed(2)}, position.z * uBox.z);
    // Gusts: a slow lateral drift so the slant never sits perfectly still.
    p.x += sin(uTime * 0.7 + aSeed.w * 6.2832) * 0.4;
    p.z += cos(uTime * 0.55 + aSeed.w * 6.2832) * 0.3;
    vec3 world = uCenter + p - uStreak * (aEnd * uStreakLen * (0.65 + 0.7 * aSeed.y));
    // Fade the box edge instead of popping it, and skip drops right in the lens.
    vFade = (1.0 - smoothstep(uBox.x * 0.28, uBox.x * 0.5, length(p.xz))) * smoothstep(0.35, 1.8, length(p));
    gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
  }
`;

const RAIN_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  varying float vFade;

  void main() {
    gl_FragColor = vec4(uColor, uOpacity * vFade);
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
  private readonly apparent = new THREE.Vector3();
  private readonly mesh: THREE.LineSegments;
  private readonly uniforms: {
    uTime: { value: number };
    uCenter: { value: THREE.Vector3 };
    uStreak: { value: THREE.Vector3 };
    uStreakLen: { value: number };
    uFall: { value: number };
    uDensity: { value: number };
    uBox: { value: THREE.Vector3 };
    uColor: { value: THREE.Color };
    uOpacity: { value: number };
  };

  /**
   * `sky` is optional only so the class can be mounted before the sky exists; pass it and the
   * overcast gets applied to the dome every time the smoothed value moves.
   */
  constructor(scene: THREE.Scene, camera: THREE.Camera, private readonly sky?: Sky) {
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
    this.uniforms = {
      uTime: { value: 0 },
      uCenter: { value: camera.position.clone() },
      uStreak: { value: new THREE.Vector3(0, -1, 0) },
      uStreakLen: { value: STREAK_BASE },
      uFall: { value: FALL_SPEED },
      uDensity: { value: 0 },
      uBox: { value: new THREE.Vector3(BOX_X, BOX_Y, BOX_Z) },
      uColor: { value: RAIN_COLOR },
      uOpacity: { value: 0 },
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

  /** Smoothed cloud cover, 0..1. */
  get overcast() {
    return this.overcastNow;
  }

  /** 0..1 pavement wetness: follows the rain up and dries slowly after it stops. */
  get wet() {
    return this.wetness;
  }

  /** Sets the target weather; `update` eases into it over ~4 s. */
  set(state: WeatherState) {
    this.targetRain = THREE.MathUtils.clamp(state.rain, 0, 1);
    this.targetOvercast = THREE.MathUtils.clamp(state.overcast, 0, 1);
  }

  /** `carVelocity` is the car's world velocity in m/s: it slants the rain at speed. */
  update(dt: number, camera: THREE.Camera, carVelocity: THREE.Vector3) {
    const settle = 1 - Math.exp(-dt / SETTLE);
    this.rainNow += (this.targetRain - this.rainNow) * settle;
    this.overcastNow += (this.targetOvercast - this.overcastNow) * settle;
    // Streets stay wet after the rain: they soak in seconds and dry over the better part of a minute.
    this.wetness += (this.rainNow - this.wetness) * (1 - Math.exp(-dt / (this.rainNow > this.wetness ? SOAK : DRY)));
    WET.value = this.wetness;
    WET_SKY.value.copy(WET_SKY_CLEAR).lerp(WET_SKY_OVERCAST, this.overcastNow);
    if (this.sky && Math.abs(this.overcastNow - this.appliedOvercast) > 0.001) {
      this.appliedOvercast = this.overcastNow;
      this.sky.setOvercast(this.overcastNow);
    }

    this.time += dt;
    const u = this.uniforms;
    u.uTime.value = this.time;
    u.uCenter.value.copy(camera.position);
    // Apparent velocity of a drop seen from the moving car: fall + wind − velocity.
    const gust = 1 + 0.4 * Math.sin(this.time * 0.37) + 0.15 * Math.sin(this.time * 1.9);
    this.apparent.set(WIND.x * gust - carVelocity.x, -FALL_SPEED - carVelocity.y, WIND.z * gust - carVelocity.z);
    const speed = this.apparent.length();
    u.uStreak.value.copy(this.apparent).multiplyScalar(1 / Math.max(speed, 1e-3));
    u.uStreakLen.value = Math.min(STREAK_MAX, STREAK_BASE + speed * STREAK_PER_SPEED);
    u.uFall.value = FALL_SPEED * (0.8 + 0.4 * this.rainNow);
    u.uDensity.value = this.rainNow;
    u.uOpacity.value = 0.1 + 0.42 * this.rainNow;
    this.mesh.visible = this.rainNow > 0.004;
  }

  dispose() {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}
