import * as THREE from 'three';
import { STOP_RADIUS, type FareGame, type Offer, type Tier } from './fares';
import type { NodePos, Router } from './routing';

/** Curb offset of the waiting rider from the stop node, to the right of the approach. */
const CURB_OFFSET = 6;
const WALK_SECONDS = 0.7;
const STOP_RING_RADIUS = STOP_RADIUS;
/** Crazy Taxi's code: the ring's colour is how far the ride goes, red round the corner to dark green across town. */
export const TIER_COLORS: Record<Tier, string> = { red: '#ff4b3e', orange: '#ff9a1f', yellow: '#ffe03a', green: '#8ee04a', darkGreen: '#1f9e4a' };
/** Ring color once a rider is aboard: no tier to show, the destination is just gold. */
const GOLD = '#f2b33d';
/** Markers for the other riders waiting (fares.ts deals five at once). */
const MARKERS = 4;
const ARM_DOWN = Math.PI - 0.15;
/** The ring's thickness (m) and the height of the pin over a waiting rider (m above the curb). */
const RING_TUBE = 0.35;
const PIN_HEIGHT = 3.4;
/** Past this distance (m) a pin grows, up to 4x; it is drawn over buildings so a rider round the corner still shows. */
const PIN_FULL = 40;

// Road chevrons: a run painted on the tarmac along the route, marching forward.
const CHEVRON_FIRST = 6; // m ahead of the taxi's nearest point on the route, so it never sits on them
const CHEVRON_SPACING = 4.6; // m between chevrons
const CHEVRON_SPAN = 56; // m of route the run covers
const CHEVRON_COUNT = Math.floor((CHEVRON_SPAN - CHEVRON_FIRST) / CHEVRON_SPACING) + 1;
const CHEVRON_LIFT = 0.05; // m above the road surface
const CHEVRON_HALF = 1.6; // half-width of one painted chevron
const CHEVRON_APEX = 1.5; // m its point reaches forward
const CHEVRON_BAND = 0.7; // painted depth of the band
/** Radians per second the crest of light travels, and how far apart crests sit along the run:
 *  rate / spread is the crest's speed in runs per second, tuned to ~10 m/s over the 56 m run. */
const MARCH_RATE = 1.6;
const MARCH_SPREAD = 8.5;

// Turn sign: an upright arcade arrow standing at the next corner the route really turns at.
const TURN_MIN = 0.61; // rad (~35 deg) of heading change that counts as a turn
const TURN_OPPOSITE = 2.62; // rad (~150 deg): past this the route doubles back
const TURN_RANGE = 120; // m ahead of the taxi that a corner gets a sign
const TURN_ARRIVED = 4; // m from the corner at which the sign has done its job
const TURN_LIFT = 2.9; // m the sign's center floats above the road
const TURN_HEIGHT = 3.0; // m from the bottom of the arrow to its tip
/**
 * Camera distance (m) under which the sign shrinks away, and where it is gone. The chase camera
 * trails the taxi by ~8 m at the sign's height, so a corner the taxi has just passed (a reroute
 * that turns back through it) would otherwise put the arrow inside the lens and fill the screen.
 */
const TURN_CAMERA_FULL = 12;
const TURN_CAMERA_GONE = 5;
const SIGN_TURN = '#ffe400';
const SIGN_UTURN = '#ff3b3b';
const SIGN_INK = '#0b0b0d';

type TurnKind = 'none' | 'left' | 'right' | 'uturn-left' | 'uturn-right';

interface Marker {
  group: THREE.Group;
  ring: THREE.Mesh<THREE.TorusGeometry, THREE.MeshBasicMaterial>;
  beam: THREE.Mesh<THREE.CylinderGeometry, THREE.MeshBasicMaterial>;
  rider: THREE.Group;
  pin: THREE.Mesh<THREE.ConeGeometry, THREE.MeshBasicMaterial>;
}

/**
 * A pin bobs and turns so it catches the eye (`phase` keeps neighbours out of step), and grows
 * with distance (`away`, m) so it stays readable down the street.
 */
function bob(m: THREE.Object3D, time: number, phase: number, away: number) {
  const s = THREE.MathUtils.clamp(away / PIN_FULL, 1, 4);
  m.scale.setScalar(s);
  m.position.y = PIN_HEIGHT + (s - 1) * 1.2 + Math.sin(time * 3 + phase) * 0.25;
  m.rotation.y = time * 2 + phase;
}

/** One painted chevron: a V band pointing along local +Z, lying flat in the XZ plane. */
function chevronGeometry(): THREE.BufferGeometry {
  const s = new THREE.Shape();
  s.moveTo(-CHEVRON_HALF, 0);
  s.lineTo(0, CHEVRON_APEX);
  s.lineTo(CHEVRON_HALF, 0);
  s.lineTo(CHEVRON_HALF, -CHEVRON_BAND);
  s.lineTo(0, CHEVRON_APEX - CHEVRON_BAND);
  s.lineTo(-CHEVRON_HALF, -CHEVRON_BAND);
  s.closePath();
  // Shape +Y becomes world +Z (forward along the route); the extrusion hangs below the paint.
  return new THREE.ExtrudeGeometry(s, { depth: 0.02, bevelEnabled: false }).rotateX(Math.PI / 2);
}

/**
 * Big arcade corner arrow, extruded from a bent band so it reads at a glance: up the street,
 * round the bend, and the head pointing where the route goes. Y is road-up, +Z is its face.
 */
function turnGeometry(uturn: boolean): THREE.BufferGeometry {
  const w = 0.3; // half the band's thickness
  const r = uturn ? 0.8 : 0.88; // radius of the bend
  const run = uturn ? 0.95 : 1.2; // straight run before the bend
  const head = uturn ? 0.82 : 0.86; // length of the arrowhead
  const barb = 0.6; // half-width of the head where it meets the band
  const steps = uturn ? 16 : 9;
  const end = uturn ? 0 : Math.PI / 2;
  const pts: [number, number][] = [[-w, 0], [-w, run]];
  // Outer edge of the band, round the bend.
  for (let i = 1; i <= steps; i++) {
    const a = Math.PI + (end - Math.PI) * (i / steps);
    pts.push([r + Math.cos(a) * (r + w), run + Math.sin(a) * (r + w)]);
  }
  if (uturn) {
    // The head comes back down the far side, pointing down.
    pts.push([2 * r + barb, run], [2 * r, run - head], [2 * r - barb, run], [2 * r - w, run]);
    for (let i = 1; i < steps; i++) {
      const a = (Math.PI * i) / steps;
      pts.push([r + Math.cos(a) * (r - w), run + Math.sin(a) * (r - w)]);
    }
  } else {
    // Head continues the bend, pointing across the new street.
    pts.push([r, run + r + barb], [r + head, run + r], [r, run + r - barb], [r, run + r - w]);
    for (let i = 1; i < steps; i++) {
      const a = Math.PI / 2 + (Math.PI / 2) * (i / steps);
      pts.push([r + Math.cos(a) * (r - w), run + Math.sin(a) * (r - w)]);
    }
  }
  pts.push([w, run], [w, 0]);

  const s = new THREE.Shape();
  s.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) s.lineTo(pts[i][0], pts[i][1]);
  s.closePath();
  const geo = new THREE.ExtrudeGeometry(s, { depth: 0.24, bevelEnabled: false });
  // Center on the shape's own box so the black outline is a plain scale-up and mirroring
  // about x is the other hand; then bring it to world size.
  geo.computeBoundingBox();
  const box = geo.boundingBox!;
  const k = TURN_HEIGHT / (box.max.y - box.min.y);
  geo.translate(-(box.min.x + box.max.x) / 2, -(box.min.y + box.max.y) / 2, 0);
  geo.scale(k, k, 1);
  return geo;
}

function rider(coat: string): THREE.Group {
  const g = new THREE.Group();
  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.32, 1.1, 8), new THREE.MeshToonMaterial({ color: coat }));
  body.position.y = 0.85;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.23, 10, 8), new THREE.MeshToonMaterial({ color: '#aa775a' }));
  head.position.y = 1.65;
  const arm = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.7, 0.12), new THREE.MeshToonMaterial({ color: coat }));
  arm.name = 'arm';
  arm.geometry.translate(0, 0.35, 0);
  arm.position.set(0.3, 1.25, 0);
  g.add(body, head, arm);
  return g;
}

/** Crazy Taxi's marker over a waiting rider's head: a pin in the ring's colour, unlit so it reads from down the street. */
function pin(): THREE.Mesh<THREE.ConeGeometry, THREE.MeshBasicMaterial> {
  const m = new THREE.Mesh(new THREE.ConeGeometry(0.75, 1.5, 4), new THREE.MeshBasicMaterial({ color: GOLD, depthTest: false, transparent: true }));
  m.renderOrder = 10;
  m.rotation.x = Math.PI;
  m.position.y = PIN_HEIGHT;
  return m;
}

/**
 * In-world guidance: a ring with a light beam over the target, the waiting rider on the curb,
 * a run of arcade chevrons painted along the route ahead of the taxi, an upright arrow at the
 * next corner, and riders walking between the curb and the car on pickup and drop-off.
 */
export class Navigation {
  private readonly beacon = new THREE.Group();
  private readonly ring: THREE.Mesh<THREE.TorusGeometry, THREE.MeshBasicMaterial>;
  private readonly fill: THREE.Mesh<THREE.CircleGeometry, THREE.MeshBasicMaterial>;
  private readonly waiting = rider('#e49561');
  private readonly walker = rider('#e49561');
  private readonly beam: THREE.Mesh<THREE.CylinderGeometry, THREE.MeshBasicMaterial>;
  private readonly waitingPin = pin();
  private readonly chevrons: THREE.InstancedMesh;
  private readonly chevronPaint: THREE.ShaderMaterial;
  private readonly chevronTint = new THREE.Color(GOLD);
  private readonly turnSign = new THREE.Group();
  private readonly turnFill: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  private readonly turnRim: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  private readonly turnGeometry = turnGeometry(false);
  private readonly uTurnGeometry = turnGeometry(true);
  /** Pickup-tier paints, parsed once so the per-frame tint is a copy, never a string parse. */
  private readonly tierTint = Object.fromEntries(Object.entries(TIER_COLORS).map(([t, c]) => [t, new THREE.Color(c)])) as Record<Tier, THREE.Color>;
  private readonly goldTint = new THREE.Color(GOLD);
  private turnKind: TurnKind = 'none';
  private turnNode = -1;
  private turnPos: NodePos | null = null;
  private turnDist = Infinity;
  private lastTurnNode = -1;
  private punch = 99;
  /** Where the car sits on the route: segment index (its far node), 0..1 along it. */
  private projSeg = 0;
  private projT = 0;
  private projDist = Infinity;
  private projOk = false;
  private readonly curb = new THREE.Vector3();
  private readonly walkFrom = new THREE.Vector3();
  private readonly walkTo = new THREE.Vector3();
  private walkTime = WALK_SECONDS;
  private lastPhase = '';
  private lastTarget: unknown = null;
  private readonly markers: Marker[] = [];
  private readonly place = new THREE.Matrix4();
  /** The current route's resident points and their node ids (rebuilt when the route or the router changes). */
  private pts: NodePos[] = [];
  private ids: number[] = [];
  private ptsRoute: readonly number[] | null = null;
  private ptsVersion = -1;

  constructor(scene: THREE.Scene) {
    const gold = new THREE.MeshBasicMaterial({ color: GOLD, transparent: true, opacity: 0.85, depthWrite: false });
    this.ring = new THREE.Mesh(new THREE.TorusGeometry(STOP_RING_RADIUS, RING_TUBE, 6, 64), gold);
    this.ring.rotation.x = -Math.PI / 2;
    this.ring.position.y = 0.15;
    this.fill = new THREE.Mesh(
      new THREE.CircleGeometry(STOP_RING_RADIUS, 48),
      new THREE.MeshBasicMaterial({ color: '#1fb5a8', transparent: true, opacity: 0.35, depthWrite: false }),
    );
    this.fill.rotation.x = -Math.PI / 2;
    this.fill.position.y = 0.13;
    this.beam = new THREE.Mesh(
      new THREE.CylinderGeometry(0.7, 0.7, 70, 12, 1, true),
      new THREE.MeshBasicMaterial({ color: GOLD, transparent: true, opacity: 0.45, depthWrite: false, side: THREE.DoubleSide }),
    );
    this.beam.position.y = 35;
    this.beacon.add(this.ring, this.fill, this.beam);
    this.waiting.add(this.waitingPin);

    this.walker.getObjectByName('arm')!.rotation.z = ARM_DOWN;

    // The chevron run: one instanced draw call, the crest of light and the far fade in the shader.
    const fade = new Float32Array(CHEVRON_COUNT);
    for (let i = 0; i < CHEVRON_COUNT; i++) fade[i] = i / (CHEVRON_COUNT - 1);
    const paintGeometry = chevronGeometry();
    paintGeometry.setAttribute('aFade', new THREE.InstancedBufferAttribute(fade, 1));
    this.chevronPaint = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uColor: { value: this.chevronTint } },
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
      side: THREE.DoubleSide,
      vertexShader: /* glsl */ `
        attribute float aFade;
        uniform float uTime;
        varying float vGlow;
        varying float vAlpha;
        void main() {
          gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
          // A crest of light runs forward along the run, so the paint reads as travel direction.
          float wave = 0.5 + 0.5 * sin(uTime * ${MARCH_RATE.toFixed(2)} - aFade * ${MARCH_SPREAD.toFixed(2)});
          vGlow = 0.55 + 0.85 * wave * wave;
          // Fade out toward the far end so the run has no hard edge on the road.
          vAlpha = 1.0 - smoothstep(0.55, 1.0, aFade);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        varying float vGlow;
        varying float vAlpha;
        void main() {
          gl_FragColor = vec4(uColor * vGlow, vAlpha * 0.95);
          #include <colorspace_fragment>
        }`,
    });
    this.chevrons = new THREE.InstancedMesh(paintGeometry, this.chevronPaint, CHEVRON_COUNT);
    this.chevrons.instanceMatrix.setUsage(THREE.DynamicDrawUsage); // rewritten as the car moves
    this.chevrons.frustumCulled = false; // the instances move with the car
    this.chevrons.count = 0;
    this.chevrons.visible = false;

    // The corner arrow: a bright fill over a fat ink silhouette, which is the whole 3D look.
    this.turnFill = new THREE.Mesh(this.turnGeometry, new THREE.MeshBasicMaterial({ color: SIGN_TURN, side: THREE.DoubleSide }));
    this.turnRim = new THREE.Mesh(this.turnGeometry, new THREE.MeshBasicMaterial({ color: SIGN_INK, side: THREE.DoubleSide }));
    this.turnRim.scale.set(1.14, 1.14, 1);
    this.turnRim.position.z = -0.02;
    this.turnSign.add(this.turnFill, this.turnRim);
    this.turnSign.visible = false;

    scene.add(this.beacon, this.waiting, this.walker, this.chevrons, this.turnSign);
    // Guidance, not the world: photo mode hides whatever carries this flag.
    for (const o of [this.beacon, this.waiting, this.walker, this.chevrons, this.turnSign]) o.userData.guide = true;
    for (let i = 0; i < MARKERS; i++) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(STOP_RING_RADIUS, RING_TUBE, 6, 48), new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.15;
      const beam = new THREE.Mesh(
        new THREE.CylinderGeometry(0.5, 0.5, 40, 10, 1, true),
        new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.4, depthWrite: false, side: THREE.DoubleSide }),
      );
      beam.position.y = 20;
      const waiting = rider('#7d8fa3');
      const marker = pin();
      waiting.add(marker);
      const group = new THREE.Group();
      group.add(ring, beam, waiting);
      group.visible = false;
      group.userData.guide = true;
      scene.add(group);
      this.markers.push({ group, ring, beam, rider: waiting, pin: marker });
    }
    this.beacon.visible = this.waiting.visible = this.walker.visible = false;
  }

  update(car: THREE.Vector3, camera: THREE.Vector3, game: FareGame, router: Router, time: number, dt: number) {
    this.syncRoute(game.route, router);
    const target = game.target;
    if (game.phase !== this.lastPhase) {
      // Before the curb moves to the next target: pickup walks curb -> car, drop-off walks car -> curb.
      if (this.lastPhase === 'pickup' && game.phase === 'dropoff') this.walk(this.curb, car);
      else if (this.lastPhase === 'dropoff') this.walk(car, this.curb);
      this.lastPhase = game.phase;
    }
    if (target !== this.lastTarget) {
      this.lastTarget = target;
      if (target) this.placeCurb(game, router);
    }
    this.animateWalker(dt, time);

    this.beacon.visible = target !== null;
    this.waiting.visible = target !== null && game.phase === 'pickup';
    this.updateMarkers(car, game, router, time);
    if (!target) {
      this.chevrons.visible = false;
      this.turnSign.visible = false;
      this.projOk = false;
      return;
    }
    const p = router.node(target.node)!;
    this.beacon.position.set(p[0], p[1], p[2]);
    this.ring.material.opacity = 0.6 + Math.sin(time * 3) * 0.2;
    const progress = game.stopProgress;
    this.fill.visible = progress > 0;
    this.fill.scale.setScalar(Math.max(0.01, progress));
    // Pickup rings show how far the ride goes; the destination ring is gold.
    const tierColor = game.phase === 'pickup' && game.focused ? TIER_COLORS[game.focused.tier] : GOLD;
    this.ring.material.color.set(game.inZone ? '#1fb5a8' : tierColor);
    this.beam.material.color.set(tierColor);
    this.waitingPin.material.color.set(tierColor);
    bob(this.waitingPin, time, 0, Math.hypot(car.x - p[0], car.z - p[2]));

    // The waiting rider faces the street and waves once the taxi is close.
    this.waiting.lookAt(p[0], this.waiting.position.y, p[2]);
    const near = Math.hypot(car.x - p[0], car.z - p[2]);
    const arm = this.waiting.getObjectByName('arm')!;
    arm.rotation.z = near < 80 ? 0.45 + Math.sin(time * 9) * 0.45 : ARM_DOWN;

    this.projectOnRoute(car);
    const riding = game.phase === 'pickup' || game.phase === 'dropoff';
    this.updateChevrons(game, time, riding);
    this.updateTurnSign(camera, dt, time, riding);
  }

  /**
   * Resolve the route's node ids to positions once per route (and whenever a district comes or
   * goes). A node whose district has left is skipped: the fare re-plans within the second.
   */
  private syncRoute(route: readonly number[], router: Router) {
    if (route === this.ptsRoute && router.version === this.ptsVersion) return;
    this.ptsRoute = route;
    this.ptsVersion = router.version;
    this.pts = [];
    this.ids = [];
    for (const id of route) {
      const p = router.node(id);
      if (!p) continue;
      this.pts.push(p);
      this.ids.push(id);
    }
  }

  private placeCurb(game: FareGame, router: Router) {
    const p = router.node(game.target!.node)!;
    const r = this.pts;
    let dx = 0, dz = 1;
    if (r.length >= 2) {
      const a = r[r.length - 2];
      dx = p[0] - a[0]; dz = p[2] - a[2];
      const len = Math.hypot(dx, dz) || 1;
      dx /= len; dz /= len;
    }
    // Right of travel in map space (+x east, +z south): (-dz, dx).
    this.curb.set(p[0] - dz * CURB_OFFSET, p[1] + 0.15, p[2] + dx * CURB_OFFSET);
    this.waiting.position.copy(this.curb);
  }

  private walk(from: THREE.Vector3, to: THREE.Vector3) {
    this.walkFrom.copy(from);
    this.walkTo.copy(to);
    // The curb end is always ground level; the car end is its body center.
    this.walkFrom.y = this.walkTo.y = this.curb.y;
    this.walkTime = 0;
    this.walker.visible = true;
  }

  private animateWalker(dt: number, time: number) {
    if (this.walkTime >= WALK_SECONDS) { this.walker.visible = false; return; }
    this.walkTime += dt;
    const t = Math.min(1, this.walkTime / WALK_SECONDS);
    this.walker.position.lerpVectors(this.walkFrom, this.walkTo, t);
    this.walker.position.y += Math.abs(Math.sin(time * 14)) * 0.12;
    this.walker.lookAt(this.walkTo.x, this.walker.position.y, this.walkTo.z);
  }

  /** Rings, beams and waiting riders for everyone else who wants a ride (dimmed while one is aboard). */
  private updateMarkers(car: THREE.Vector3, game: FareGame, router: Router, time: number) {
    const aboard = game.phase === 'dropoff';
    const show = game.phase === 'pickup' || aboard;
    let next = 0;
    this.markers.forEach((m, i) => {
      while (next < game.offers.length && game.offers[next] === game.focused) next++;
      const o: Offer | undefined = game.offers[next++];
      const p = o && router.node(o.place.node);
      m.group.visible = !!p && show;
      if (!o || !p || !show) return;
      m.group.position.set(p[0], p[1], p[2]);
      const color = TIER_COLORS[o.tier];
      m.ring.material.color.set(color);
      m.beam.material.color.set(color);
      m.ring.material.opacity = aboard ? 0.3 : 0.75;
      m.beam.material.opacity = aboard ? 0.1 : 0.4;
      m.pin.material.color.set(color);
      m.pin.visible = !aboard;
      bob(m.pin, time, i, Math.hypot(car.x - p[0], car.z - p[2]));
      // The rider stands on the curb beside the stop, facing the street, waving when you're close.
      const q = o.place.face;
      let dx = q[0] - p[0], dz = q[2] - p[2];
      const len = Math.hypot(dx, dz) || 1;
      dx /= len; dz /= len;
      m.rider.position.set(-dz * CURB_OFFSET, 0.15, dx * CURB_OFFSET);
      m.rider.lookAt(p[0], p[1] + 0.15, p[2]);
      const near = Math.hypot(car.x - p[0], car.z - p[2]);
      m.rider.getObjectByName('arm')!.rotation.z = !aboard && near < 80 ? 0.45 + Math.sin(time * 9 + i) * 0.45 : ARM_DOWN;
    });
  }

  /** Nearest point on the route polyline: which segment the car is beside, and how far along it. */
  private projectOnRoute(car: THREE.Vector3) {
    this.projOk = false;
    this.projDist = Infinity;
    const route = this.pts;
    for (let i = 1; i < route.length; i++) {
      const a = route[i - 1], b = route[i];
      const ex = b[0] - a[0], ez = b[2] - a[2];
      const len2 = ex * ex + ez * ez || 1;
      const t = THREE.MathUtils.clamp(((car.x - a[0]) * ex + (car.z - a[2]) * ez) / len2, 0, 1);
      const dx = a[0] + ex * t - car.x, dz = a[2] + ez * t - car.z;
      const d = dx * dx + dz * dz;
      if (d >= this.projDist) continue;
      this.projDist = d;
      this.projSeg = i;
      this.projT = t;
      this.projOk = true;
    }
  }

  /** Paint the run of chevrons along the route ahead of the taxi, in the current target's color. */
  private updateChevrons(game: FareGame, time: number, riding: boolean) {
    const route = this.pts;
    if (!this.projOk || !riding || game.inZone || route.length < 2) {
      this.chevrons.visible = false;
      return;
    }
    this.chevronTint.copy(game.phase === 'pickup' && game.focused ? this.tierTint[game.focused.tier] : this.goldTint);
    this.chevronPaint.uniforms.uTime.value = time;
    // Walk the polyline forward from the car's nearest point, dropping a chevron every few
    // meters; the road's own node heights are interpolated so they lie on the surface.
    const a = route[this.projSeg - 1], b = route[this.projSeg];
    let cx = a[0] + (b[0] - a[0]) * this.projT;
    let cy = a[1] + (b[1] - a[1]) * this.projT;
    let cz = a[2] + (b[2] - a[2]) * this.projT;
    let seg = this.projSeg;
    let travelled = 0;
    let count = 0;
    const m = this.place;
    for (let k = 0; k < CHEVRON_COUNT; k++) {
      const want = CHEVRON_FIRST + k * CHEVRON_SPACING;
      let placed = false;
      while (seg < route.length) {
        const q = route[seg];
        const ex = q[0] - cx, ey = q[1] - cy, ez = q[2] - cz;
        const len = Math.hypot(ex, ez);
        if (len < 1e-3) { seg++; continue; }
        const need = want - travelled;
        if (need <= len) {
          const f = need / len;
          m.makeRotationY(Math.atan2(ex, ez));
          m.setPosition(cx + ex * f, cy + ey * f + CHEVRON_LIFT, cz + ez * f);
          this.chevrons.setMatrixAt(count++, m);
          placed = true;
          break;
        }
        travelled += len;
        cx = q[0]; cy = q[1]; cz = q[2];
        seg++;
      }
      if (!placed) break;
    }
    this.chevrons.count = count;
    this.chevrons.visible = count > 0;
    if (count > 0) this.chevrons.instanceMatrix.needsUpdate = true;
  }

  /** Upright arrow over the corner where the route turns next, punched in as it becomes next. */
  private updateTurnSign(camera: THREE.Vector3, dt: number, time: number, riding: boolean) {
    this.scanTurn(riding && this.projOk);
    const kind = this.turnKind;
    if (kind === 'none' || this.turnDist < TURN_ARRIVED) {
      this.turnSign.visible = false;
      return;
    }
    const uturn = kind === 'uturn-left' || kind === 'uturn-right';
    const geo = uturn ? this.uTurnGeometry : this.turnGeometry;
    if (this.turnFill.geometry !== geo) {
      this.turnFill.geometry = geo;
      this.turnRim.geometry = geo;
      this.turnFill.material.color.set(uturn ? SIGN_UTURN : SIGN_TURN);
    }
    if (this.turnNode !== this.lastTurnNode) { this.lastTurnNode = this.turnNode; this.punch = 0; }
    else this.punch += dt;
    const p = this.turnPos!;
    const y = p[1] + TURN_LIFT + Math.sin(time * 2.2) * 0.12;
    const near = THREE.MathUtils.smoothstep(Math.hypot(camera.x - p[0], camera.y - y, camera.z - p[2]), TURN_CAMERA_GONE, TURN_CAMERA_FULL);
    if (near === 0) {
      this.turnSign.visible = false;
      return;
    }
    this.turnSign.position.set(p[0], y, p[2]);
    // Billboard about Y only, so it always shows its face and never leans over the road.
    this.turnSign.rotation.y = Math.atan2(camera.x - p[0], camera.z - p[2]);
    const s = (1 + 0.32 * Math.exp(-7 * this.punch) * Math.cos(10 * this.punch)) * near;
    // Mirrored about x for the other hand: the bent band already draws the right-hand arrow.
    this.turnSign.scale.set(kind === 'left' || kind === 'uturn-left' ? -s : s, s, s);
    this.turnSign.visible = true;
  }

  /** First corner ahead where the heading really turns, and how far along the route it is. */
  private scanTurn(ok: boolean) {
    this.turnKind = 'none';
    this.turnNode = -1;
    this.turnPos = null;
    this.turnDist = Infinity;
    const route = this.pts;
    if (!ok || route.length < 3) return;
    const a = route[this.projSeg - 1], b = route[this.projSeg];
    let px = a[0] + (b[0] - a[0]) * this.projT;
    let pz = a[2] + (b[2] - a[2]) * this.projT;
    let dist = 0;
    for (let i = this.projSeg; i < route.length - 1; i++) {
      const c = route[i];
      dist += Math.hypot(c[0] - px, c[2] - pz);
      px = c[0]; pz = c[2];
      if (dist > TURN_RANGE) return;
      const prev = route[i - 1], next = route[i + 1];
      const heading = Math.atan2(c[0] - prev[0], c[2] - prev[2]);
      const onward = Math.atan2(next[0] - c[0], next[2] - c[2]);
      const turn = Math.atan2(Math.sin(onward - heading), Math.cos(onward - heading));
      const size = Math.abs(turn);
      if (size < TURN_MIN) continue;
      this.turnNode = this.ids[i];
      this.turnPos = c;
      this.turnDist = dist;
      // Yaw grows toward +x, and +x is the driver's left: a positive turn is a left-hander.
      this.turnKind = size > TURN_OPPOSITE ? (turn > 0 ? 'uturn-left' : 'uturn-right') : turn > 0 ? 'left' : 'right';
      return;
    }
  }
}
