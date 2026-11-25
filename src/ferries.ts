import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * Washington State Ferries out of Colman Dock: two Jumbo Mark II-style boats on the Bainbridge
 * and Bremerton runs. They're double-ended, so they never turn: each one backs out of its slip
 * by sailing "forward" from the other end, crosses the Sound to the island terminal and comes
 * back. White hull and superstructure, a green band, a pilothouse at each end; the cabin windows
 * glow at night. The far terminal is the real one, now that the horizon ring carries Bainbridge
 * and the Kitsap shore: no boat vanishes mid-Sound.
 * Look: https://en.wikipedia.org/wiki/Jumbo_Mark_II-class_ferry (smaller than real so the bay
 * reads at game scale: 120 m instead of 140 m).
 */

const LENGTH = 120;
const BEAM = 24;
/** Heights above the water line. */
const HULL_TOP = 2.2;
const CAR_DECK_TOP = 7.5;
const CABIN_TOP = 12;
const SUN_DECK = 13;
const CRUISE = 9; // m/s, ~18 knots
const ACCEL = 0.18; // m/s²: a 2,500-ton boat takes its time
const DOCK_SECONDS = 70;
const AWAY_SECONDS = 40;
const WATER_LEVEL = 0.8;

const WHITE = new THREE.Color('#eef0ee');
const GREEN = new THREE.Color('#1f6b4a');
const DARK = new THREE.Color('#2a3036');
const STACK_TOP = new THREE.Color('#1d2226');
const WINDOW = new THREE.Color('#34424c');
const WINDOW_LIT = new THREE.Color('#ffd28a');

/**
 * Slips at Colman Dock (game meters, measured where the pier deck ends), each route's heading
 * toward its island and the distance to its far terminal, from the real terminal coordinates:
 * Eagle Harbor at (-13062, -912), Bremerton at (-22358, 5315).
 */
const ROUTES = [
  { name: 'Bainbridge', slip: new THREE.Vector3(-500, WATER_LEVEL, 1222), toward: new THREE.Vector2(-0.986, -0.168), run: 12400 },
  { name: 'Bremerton', slip: new THREE.Vector3(-520, WATER_LEVEL, 1262), toward: new THREE.Vector2(-0.983, 0.183), run: 22000 },
];

type Phase = 'docked' | 'out' | 'away' | 'in';
interface Boat { group: THREE.Group; slip: THREE.Vector3; dir: THREE.Vector3; s: number; run: number; speed: number; phase: Phase; wait: number }

function box(w: number, h: number, l: number, y0: number, z = 0, color: THREE.Color): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, l).translate(0, y0 + h / 2, z).toNonIndexed();
  const c = new Float32Array(g.attributes.position.count * 3);
  for (let i = 0; i < c.length; i += 3) color.toArray(c, i);
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  return g;
}

/** Hull and superstructure in one merged geometry (vertex colors), +z along the boat. */
function hullGeometry(): THREE.BufferGeometry {
  const parts = [
    box(BEAM, HULL_TOP, LENGTH, -1.5, 0, GREEN),
    box(BEAM + 0.2, CAR_DECK_TOP - HULL_TOP, LENGTH - 6, HULL_TOP, 0, WHITE),
    // Open car-deck bays along each side.
    box(BEAM + 0.3, 2.6, LENGTH - 24, HULL_TOP + 1.2, 0, DARK),
    box(BEAM - 2, CABIN_TOP - CAR_DECK_TOP, LENGTH * 0.62, CAR_DECK_TOP, 0, WHITE),
    box(BEAM - 6, SUN_DECK - CABIN_TOP, LENGTH * 0.5, CABIN_TOP, 0, WHITE),
    // Funnels and the green stripe that runs the length of the cabin.
    box(3.2, 6, 4, SUN_DECK, -8, WHITE), box(3.2, 1.2, 4.2, SUN_DECK + 6, -8, STACK_TOP),
    box(3.2, 6, 4, SUN_DECK, 8, WHITE), box(3.2, 1.2, 4.2, SUN_DECK + 6, 8, STACK_TOP),
    box(BEAM - 1.9, 0.5, LENGTH * 0.62 + 0.1, CAR_DECK_TOP + 0.2, 0, GREEN),
  ];
  // A pilothouse at each end: the boat is double-ended.
  for (const end of [-1, 1]) parts.push(box(10, 3, 5, SUN_DECK, end * (LENGTH * 0.25 - 2.5), WHITE));
  return mergeGeometries(parts)!;
}

function windowGeometry(): THREE.BufferGeometry {
  const parts = [new THREE.BoxGeometry(BEAM - 1.8, 1.5, LENGTH * 0.6).translate(0, CAR_DECK_TOP + 2.6, 0)];
  for (const end of [-1, 1]) parts.push(new THREE.BoxGeometry(10.2, 1.1, 5.2).translate(0, SUN_DECK + 1.8, end * (LENGTH * 0.25 - 2.5)));
  return mergeGeometries(parts.map((g) => g.toNonIndexed()))!;
}

export class Ferries {
  private readonly boats: Boat[] = [];
  private readonly windows: THREE.MeshToonMaterial;
  private clock = 0;

  constructor(scene: THREE.Scene, gradient: THREE.Texture) {
    const hull = hullGeometry();
    const glass = windowGeometry();
    const body = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient });
    this.windows = new THREE.MeshToonMaterial({ color: WINDOW, emissive: WINDOW_LIT, emissiveIntensity: 0, gradientMap: gradient });
    ROUTES.forEach((route, k) => {
      const group = new THREE.Group();
      const shell = new THREE.Mesh(hull, body);
      shell.castShadow = true;
      shell.receiveShadow = true;
      group.add(shell, new THREE.Mesh(glass, this.windows));
      const dir = new THREE.Vector3(route.toward.x, 0, route.toward.y).normalize();
      group.rotation.y = Math.atan2(dir.x, dir.z);
      scene.add(group);
      // Staggered so one boat is usually in the slip and the other out on the bay.
      const boat: Boat = { group, slip: route.slip, dir, s: 0, run: route.run, speed: 0, phase: 'docked', wait: DOCK_SECONDS * 0.5 * (k + 1) };
      // One boat starts inbound a few hundred metres out, so a shift opens with one at the dock
      // and one arriving while the first is still in its slip; the other is at the dock.
      if (k === 1) { boat.phase = 'in'; boat.s = 900; boat.speed = CRUISE; }
      this.boats.push(boat);
    });
    this.update(0);
  }

  setNight(n: number) {
    this.windows.emissiveIntensity = n * 1.2;
  }

  update(dt: number) {
    this.clock += dt;
    for (const b of this.boats) {
      switch (b.phase) {
        case 'docked':
          if ((b.wait -= dt) <= 0) b.phase = 'out';
          break;
        case 'out':
          b.speed = Math.min(CRUISE, b.speed + ACCEL * dt);
          b.s += b.speed * dt;
          if (b.s >= b.run) { b.s = b.run; b.phase = 'away'; b.wait = AWAY_SECONDS; }
          break;
        case 'away':
          if ((b.wait -= dt) <= 0) { b.phase = 'in'; b.speed = CRUISE; }
          break;
        case 'in': {
          // Brake so the boat stops exactly in the slip.
          const stopping = (b.speed * b.speed) / (2 * ACCEL);
          b.speed = stopping >= b.s ? Math.max(0.4, b.speed - ACCEL * dt) : Math.min(CRUISE, b.speed + ACCEL * dt);
          b.s -= b.speed * dt;
          if (b.s <= 0) { b.s = 0; b.speed = 0; b.phase = 'docked'; b.wait = DOCK_SECONDS; }
          break;
        }
      }
      // The away phase is the far terminal, not a hidden pocket: the boat stays at the island.
      b.group.position.copy(b.slip).addScaledVector(b.dir, b.s);
      // A slow roll and pitch in the bay's chop; none in the slip.
      const sway = Math.min(1, b.s / 200);
      const t = this.clock;
      b.group.rotation.z = Math.sin(t * 0.5 + b.slip.z) * 0.006 * sway;
      b.group.position.y = WATER_LEVEL + Math.sin(t * 0.7 + b.slip.x) * 0.15 * sway;
    }
  }
}
