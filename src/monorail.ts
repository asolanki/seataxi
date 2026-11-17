import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * The Seattle Center Monorail's two 1962 Alweg trains, Red and Blue, each shuttling on its own
 * beam between Westlake Center and Seattle Center: dwell, accelerate, cruise, brake, reverse.
 * Four articulated cars straddle the beam (skirts hang down either side of it); each car follows
 * the curve on its own. At night the window band glows.
 * Source for the look: https://en.wikipedia.org/wiki/Seattle_Center_Monorail
 */

const CAR_LENGTH = 9.4;
const CARS = 4;
const TRAIN_LENGTH = CAR_LENGTH * CARS;
const CAR_GAP = 0.25;
const WIDTH = 3.0;
/** Heights relative to the beam top. */
const SKIRT_BOTTOM = -1.35;
const FLOOR = 0.25;
const ROOF = 2.55;
const WINDOW_LOW = 1.0;
const WINDOW_HIGH = 1.85;
const STRIPE_LOW = 0.45;
const STRIPE_HIGH = 0.8;
/** Service: ~45 mph top speed, gentle rail-like accel, a short dwell at each station. */
const CRUISE = 20; // m/s
const ACCEL = 1.1; // m/s²
const DWELL = 18; // s
/** The train stops this far short of the beam's end, inside the station hall. */
const END_MARGIN = 6;
const SILVER = new THREE.Color('#d6dadd');
const DARK = new THREE.Color('#2b3036');
const WINDOW = new THREE.Color('#33404a');
const WINDOW_LIT = new THREE.Color('#ffd28a');

interface Track { pts: THREE.Vector3[]; cum: number[]; length: number }
interface Train { track: Track; cars: THREE.Group[]; tail: number; dir: 1 | -1; speed: number; wait: number }

function track(flat: number[]): Track {
  const pts: THREE.Vector3[] = [];
  for (let i = 0; i < flat.length; i += 3) pts.push(new THREE.Vector3(flat[i], flat[i + 1], flat[i + 2]));
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + pts[i].distanceTo(pts[i - 1]));
  return { pts, cum, length: cum[cum.length - 1] };
}

/** Point at arc length s along the track. */
function at(t: Track, s: number, out: THREE.Vector3): THREE.Vector3 {
  s = THREE.MathUtils.clamp(s, 0, t.length);
  let lo = 0, hi = t.cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (t.cum[mid] <= s) lo = mid; else hi = mid;
  }
  const span = t.cum[hi] - t.cum[lo] || 1;
  return out.lerpVectors(t.pts[lo], t.pts[hi], (s - t.cum[lo]) / span);
}

function colored(geo: THREE.BufferGeometry, color: THREE.Color): THREE.BufferGeometry {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const c = new Float32Array(g.attributes.position.count * 3);
  for (let i = 0; i < c.length; i += 3) color.toArray(c, i);
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  g.deleteAttribute('uv');
  return g;
}

/** One car body along +z, beam top at y = 0; `nose` rounds the leading end (+z) of an end car. */
function carBody(stripe: THREE.Color, nose: 1 | -1 | 0): THREE.BufferGeometry {
  const len = CAR_LENGTH - CAR_GAP;
  const parts = [
    colored(new THREE.BoxGeometry(WIDTH, ROOF - FLOOR, len).translate(0, (ROOF + FLOOR) / 2, 0), SILVER),
    colored(new THREE.BoxGeometry(WIDTH - 0.2, FLOOR - SKIRT_BOTTOM, len).translate(0, (FLOOR + SKIRT_BOTTOM) / 2, 0), SILVER),
    colored(new THREE.BoxGeometry(WIDTH + 0.04, STRIPE_HIGH - STRIPE_LOW, len).translate(0, (STRIPE_LOW + STRIPE_HIGH) / 2, 0), stripe),
    colored(new THREE.BoxGeometry(WIDTH - 0.6, 0.12, len - 0.6).translate(0, ROOF + 0.06, 0), DARK),
  ];
  if (nose) {
    // Rounded cab: a half-cylinder end with a raked windshield band.
    const capR = WIDTH / 2;
    const cap = new THREE.CylinderGeometry(capR, capR, ROOF - SKIRT_BOTTOM, 14, 1, false, -Math.PI / 2, Math.PI)
      .scale(1, 1, 0.7).translate(0, (ROOF + SKIRT_BOTTOM) / 2, len / 2);
    if (nose < 0) cap.rotateY(Math.PI);
    parts.push(colored(cap, SILVER));
  }
  return mergeGeometries(parts)!;
}

function windowBand(nose: 1 | -1 | 0): THREE.BufferGeometry {
  const len = CAR_LENGTH - CAR_GAP;
  const band = new THREE.BoxGeometry(WIDTH + 0.06, WINDOW_HIGH - WINDOW_LOW, len - 1.2).translate(0, (WINDOW_LOW + WINDOW_HIGH) / 2, 0);
  if (!nose) return band;
  const shield = new THREE.CylinderGeometry(WIDTH / 2 + 0.03, WIDTH / 2 + 0.03, WINDOW_HIGH - WINDOW_LOW, 14, 1, true, -Math.PI / 2.4, Math.PI / 1.2)
    .scale(1, 1, 0.72).translate(0, (WINDOW_LOW + WINDOW_HIGH) / 2, len / 2);
  if (nose < 0) shield.rotateY(Math.PI);
  return mergeGeometries([band.toNonIndexed(), shield.toNonIndexed()])!;
}

export class MonorailTrains {
  private readonly trains: Train[] = [];
  private readonly windows: THREE.MeshToonMaterial;
  private readonly a = new THREE.Vector3();
  private readonly b = new THREE.Vector3();

  constructor(scene: THREE.Scene, tracks: number[][], gradient: THREE.Texture) {
    const body = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient });
    this.windows = new THREE.MeshToonMaterial({ color: WINDOW, emissive: WINDOW_LIT, emissiveIntensity: 0, gradientMap: gradient });
    const liveries = [new THREE.Color('#c23a30'), new THREE.Color('#2f5fa8')]; // Red and Blue
    tracks.slice(0, 2).forEach((flat, k) => {
      const t = track(flat);
      if (t.length < TRAIN_LENGTH + 2 * END_MARGIN) return;
      const cars: THREE.Group[] = [];
      for (let i = 0; i < CARS; i++) {
        const nose: 1 | -1 | 0 = i === CARS - 1 ? 1 : i === 0 ? -1 : 0;
        const car = new THREE.Group();
        const shell = new THREE.Mesh(carBody(liveries[k], nose), body);
        const glass = new THREE.Mesh(windowBand(nose), this.windows);
        shell.castShadow = true;
        car.add(shell, glass);
        car.rotation.order = 'YXZ';
        scene.add(car);
        cars.push(car);
      }
      // Each beam's polyline starts at a different station, so both trains starting at their
      // track's start puts them at opposite ends, as they run in service.
      this.trains.push({ track: t, cars, tail: END_MARGIN, dir: 1, speed: 0, wait: DWELL * 0.3 * (k + 1) });
    });
    this.update(0);
  }

  setNight(n: number) {
    this.windows.emissiveIntensity = n * 1.1;
  }

  update(dt: number) {
    for (const tr of this.trains) {
      const lo = END_MARGIN;
      const hi = tr.track.length - END_MARGIN - TRAIN_LENGTH;
      if (tr.wait > 0) {
        tr.wait -= dt;
      } else {
        // Trapezoidal run to the far station: brake when the stopping distance reaches the end.
        const left = tr.dir > 0 ? hi - tr.tail : tr.tail - lo;
        const braking = (tr.speed * tr.speed) / (2 * ACCEL) >= left;
        tr.speed = Math.max(0, Math.min(CRUISE, tr.speed + (braking ? -ACCEL : ACCEL) * dt));
        tr.tail += tr.dir * Math.min(left, tr.speed * dt);
        if (left <= 0.05 || (braking && tr.speed === 0)) {
          tr.tail = tr.dir > 0 ? hi : lo;
          tr.speed = 0;
          tr.dir = tr.dir > 0 ? -1 : 1;
          tr.wait = DWELL;
        }
      }
      tr.cars.forEach((car, i) => {
        const s0 = tr.tail + i * CAR_LENGTH;
        const back = at(tr.track, s0, this.a);
        const front = at(tr.track, s0 + CAR_LENGTH, this.b);
        car.position.lerpVectors(back, front, 0.5);
        car.rotation.set(-Math.atan2(front.y - back.y, Math.hypot(front.x - back.x, front.z - back.z)), Math.atan2(front.x - back.x, front.z - back.z), 0);
      });
    }
  }
}
