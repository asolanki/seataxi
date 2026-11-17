import * as THREE from 'three';
import { STOP_RADIUS, type FareGame, type Offer, type Tier } from './fares';
import type { RouteGraph } from './routing';

/** Distance along the route the guide arrow aims at, measured from the car's nearest point on it. */
const LOOKAHEAD = 22;
/** Curb offset of the waiting rider from the stop node, to the right of the approach. */
const CURB_OFFSET = 6;
const ARROW_HEIGHT = 3.1;
/** Tilt of the arrow's plane toward the chase camera, so it never reads edge-on whatever way it points. */
const ARROW_TILT = 0.75;
const ARM_DOWN = Math.PI - 0.15;
const ARROW_TURN_RATE = 9;
const WALK_SECONDS = 0.7;
const STOP_RING_RADIUS = STOP_RADIUS;
/** Crazy Taxi's code: the ring's color is how far the ride goes. */
export const TIER_COLORS: Record<Tier, string> = { short: '#ff6b5b', medium: '#ffd23f', long: '#4cd964' };
/** Markers for riders waiting elsewhere (one per possible offer). */
const MARKERS = 4;
/** Under this many seconds of patience a waiting rider's ring blinks. */
const IMPATIENT = 15;

interface Marker { group: THREE.Group; ring: THREE.Mesh<THREE.TorusGeometry, THREE.MeshBasicMaterial>; beam: THREE.Mesh<THREE.CylinderGeometry, THREE.MeshBasicMaterial>; rider: THREE.Group }

function chevron(): THREE.BufferGeometry {
  const s = new THREE.Shape();
  s.moveTo(0, 1.2);
  s.lineTo(1.0, 0.1);
  s.lineTo(0.42, 0.1);
  s.lineTo(0.42, -1.0);
  s.lineTo(-0.42, -1.0);
  s.lineTo(-0.42, 0.1);
  s.lineTo(-1.0, 0.1);
  s.closePath();
  // Shape +Y becomes world +Z (forward); the extrusion hangs below.
  return new THREE.ExtrudeGeometry(s, { depth: 0.22, bevelEnabled: false }).rotateX(Math.PI / 2);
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

/**
 * In-world guidance: a gold stop ring with a light beam over the target, the waiting rider
 * on the curb, a flat arrow above the taxi that follows the route, and riders walking
 * between the curb and the car on pickup and drop-off.
 */
export class Navigation {
  private readonly beacon = new THREE.Group();
  private readonly ring: THREE.Mesh<THREE.TorusGeometry, THREE.MeshBasicMaterial>;
  private readonly fill: THREE.Mesh<THREE.CircleGeometry, THREE.MeshBasicMaterial>;
  private readonly waiting = rider('#e49561');
  private readonly walker = rider('#e49561');
  private readonly arrow = new THREE.Group();
  private readonly curb = new THREE.Vector3();
  private readonly walkFrom = new THREE.Vector3();
  private readonly walkTo = new THREE.Vector3();
  private walkTime = WALK_SECONDS;
  private arrowYaw = 0;
  private readonly basis = new THREE.Matrix4();
  private readonly ax = new THREE.Vector3();
  private readonly ay = new THREE.Vector3();
  private readonly az = new THREE.Vector3();
  private arrowShown = false;
  private lastPhase = '';
  private lastTarget: unknown = null;
  private readonly markers: Marker[] = [];
  /** One neighbour per graph node, to face a waiting rider along their street (built on first use). */
  private neighbour: Int32Array | null = null;

  constructor(scene: THREE.Scene) {
    const gold = new THREE.MeshBasicMaterial({ color: '#f2b33d', transparent: true, opacity: 0.85, depthWrite: false });
    this.ring = new THREE.Mesh(new THREE.TorusGeometry(STOP_RING_RADIUS, 0.18, 6, 64), gold);
    this.ring.rotation.x = -Math.PI / 2;
    this.ring.position.y = 0.15;
    this.fill = new THREE.Mesh(
      new THREE.CircleGeometry(STOP_RING_RADIUS, 48),
      new THREE.MeshBasicMaterial({ color: '#1fb5a8', transparent: true, opacity: 0.35, depthWrite: false }),
    );
    this.fill.rotation.x = -Math.PI / 2;
    this.fill.position.y = 0.13;
    const beam = new THREE.Mesh(
      new THREE.CylinderGeometry(0.7, 0.7, 70, 12, 1, true),
      new THREE.MeshBasicMaterial({ color: '#f2b33d', transparent: true, opacity: 0.28, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide }),
    );
    beam.position.y = 35;
    this.beacon.add(this.ring, this.fill, beam);

    const teal = new THREE.MeshBasicMaterial({ color: '#1fb5a8' });
    const edge = new THREE.MeshBasicMaterial({ color: '#0d4d48' });
    const top = new THREE.Mesh(chevron(), teal);
    const rim = new THREE.Mesh(chevron(), edge);
    rim.scale.set(1.14, 1, 1.14);
    rim.position.set(0, -0.06, -0.04);
    this.arrow.add(top, rim);
    this.arrow.scale.setScalar(0.8);
    this.walker.getObjectByName('arm')!.rotation.z = ARM_DOWN;

    scene.add(this.beacon, this.waiting, this.walker, this.arrow);
    for (let i = 0; i < MARKERS; i++) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(STOP_RING_RADIUS, 0.18, 6, 48), new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.15;
      const beam = new THREE.Mesh(
        new THREE.CylinderGeometry(0.5, 0.5, 40, 10, 1, true),
        new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.22, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide }),
      );
      beam.position.y = 20;
      const waiting = rider('#7d8fa3');
      const group = new THREE.Group();
      group.add(ring, beam, waiting);
      group.visible = false;
      scene.add(group);
      this.markers.push({ group, ring, beam, rider: waiting });
    }
    this.beacon.visible = this.waiting.visible = this.walker.visible = this.arrow.visible = false;
  }

  update(car: THREE.Vector3, camera: THREE.Vector3, game: FareGame, graph: RouteGraph, time: number, dt: number) {
    const target = game.target;
    if (game.phase !== this.lastPhase) {
      // Before the curb moves to the next target: pickup walks curb -> car, drop-off walks car -> curb.
      if (this.lastPhase === 'pickup' && game.phase === 'dropoff') this.walk(this.curb, car);
      else if (this.lastPhase === 'dropoff') this.walk(car, this.curb);
      this.lastPhase = game.phase;
    }
    if (target !== this.lastTarget) {
      this.lastTarget = target;
      if (target) this.placeCurb(game, graph);
    }
    this.animateWalker(dt, time);

    this.beacon.visible = target !== null;
    this.waiting.visible = target !== null && game.phase === 'pickup';
    this.updateMarkers(car, game, graph, time);
    if (!target) { this.arrow.visible = false; this.arrowShown = false; return; }
    const p = graph.nodes[target.node];
    this.beacon.position.set(p[0], p[1], p[2]);
    this.ring.material.opacity = 0.6 + Math.sin(time * 3) * 0.2;
    const progress = game.stopProgress;
    this.fill.visible = progress > 0;
    this.fill.scale.setScalar(Math.max(0.01, progress));
    // Pickup rings show how far the ride goes; the destination ring is gold.
    const tierColor = game.phase === 'pickup' && game.focused ? TIER_COLORS[game.focused.tier] : '#f2b33d';
    this.ring.material.color.set(game.inZone ? '#1fb5a8' : tierColor);

    // The waiting rider faces the street and waves once the taxi is close.
    this.waiting.lookAt(p[0], this.waiting.position.y, p[2]);
    const near = Math.hypot(car.x - p[0], car.z - p[2]);
    const arm = this.waiting.getObjectByName('arm')!;
    arm.rotation.z = near < 80 ? 0.45 + Math.sin(time * 9) * 0.45 : ARM_DOWN;

    this.updateArrow(car, camera, game, graph, p, near, dt, time);
  }

  private placeCurb(game: FareGame, graph: RouteGraph) {
    const p = graph.nodes[game.target!.node];
    const r = game.route;
    let dx = 0, dz = 1;
    if (r.length >= 2) {
      const a = graph.nodes[r[r.length - 2]];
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
  private updateMarkers(car: THREE.Vector3, game: FareGame, graph: RouteGraph, time: number) {
    const aboard = game.phase === 'dropoff';
    const show = game.phase === 'pickup' || aboard;
    let next = 0;
    this.markers.forEach((m, i) => {
      while (next < game.offers.length && game.offers[next] === game.focused) next++;
      const o: Offer | undefined = game.offers[next++];
      m.group.visible = !!o && show;
      if (!o || !show) return;
      const p = graph.nodes[o.place.node];
      m.group.position.set(p[0], p[1], p[2]);
      const color = TIER_COLORS[o.tier];
      m.ring.material.color.set(color);
      m.beam.material.color.set(color);
      const blink = o.patience < IMPATIENT ? 0.5 + 0.5 * Math.sin(time * 10) : 1;
      m.ring.material.opacity = (aboard ? 0.3 : 0.75) * blink;
      m.beam.material.opacity = (aboard ? 0.08 : 0.22) * blink;
      // The rider stands on the curb beside the stop, facing the street, waving when you're close.
      const n = this.neighbourOf(o.place.node, graph);
      const q = graph.nodes[n];
      let dx = q[0] - p[0], dz = q[2] - p[2];
      const len = Math.hypot(dx, dz) || 1;
      dx /= len; dz /= len;
      m.rider.position.set(-dz * CURB_OFFSET, 0.15, dx * CURB_OFFSET);
      m.rider.lookAt(p[0], p[1] + 0.15, p[2]);
      const near = Math.hypot(car.x - p[0], car.z - p[2]);
      m.rider.getObjectByName('arm')!.rotation.z = !aboard && near < 80 ? 0.45 + Math.sin(time * 9 + i) * 0.45 : ARM_DOWN;
    });
  }

  private neighbourOf(node: number, graph: RouteGraph): number {
    if (!this.neighbour) {
      this.neighbour = new Int32Array(graph.nodes.length).fill(-1);
      for (const [a, b] of graph.edges) { if (this.neighbour[a] < 0) this.neighbour[a] = b; if (this.neighbour[b] < 0) this.neighbour[b] = a; }
    }
    const n = this.neighbour[node];
    return n < 0 ? node : n;
  }

  private updateArrow(car: THREE.Vector3, camera: THREE.Vector3, game: FareGame, graph: RouteGraph, end: number[], near: number, dt: number, time: number) {
    const route = game.route;
    if (near < STOP_RING_RADIUS + 4 || route.length === 0) { this.arrow.visible = false; this.arrowShown = false; return; }
    // Nearest point on the route polyline, then walk LOOKAHEAD meters further along it.
    let best = Infinity, seg = 0, along = 0;
    for (let i = 1; i < route.length; i++) {
      const a = graph.nodes[route[i - 1]], b = graph.nodes[route[i]];
      const ex = b[0] - a[0], ez = b[2] - a[2];
      const len2 = ex * ex + ez * ez || 1;
      const t = THREE.MathUtils.clamp(((car.x - a[0]) * ex + (car.z - a[2]) * ez) / len2, 0, 1);
      const d = Math.hypot(a[0] + ex * t - car.x, a[2] + ez * t - car.z);
      if (d < best) { best = d; seg = i; along = t; }
    }
    let tx = end[0], tz = end[2];
    if (route.length >= 2) {
      let left = LOOKAHEAD;
      const a = graph.nodes[route[seg - 1]], s = graph.nodes[route[seg]];
      let sx = a[0] + (s[0] - a[0]) * along, sz = a[2] + (s[2] - a[2]) * along;
      for (let i = seg; i < route.length; i++) {
        const b = graph.nodes[route[i]];
        const step = Math.hypot(b[0] - sx, b[2] - sz);
        if (step >= left) { tx = sx + ((b[0] - sx) / step) * left; tz = sz + ((b[2] - sz) / step) * left; break; }
        left -= step; sx = tx = b[0]; sz = tz = b[2];
      }
    }
    const yaw = Math.atan2(tx - car.x, tz - car.z);
    if (!this.arrowShown) this.arrowYaw = yaw;
    const diff = Math.atan2(Math.sin(yaw - this.arrowYaw), Math.cos(yaw - this.arrowYaw));
    this.arrowYaw += diff * (1 - Math.exp(-ARROW_TURN_RATE * dt));
    this.arrowShown = this.arrow.visible = true;
    this.arrow.position.set(car.x, car.y + ARROW_HEIGHT + Math.sin(time * 3) * 0.08, car.z);
    // Plane normal: up, leaned toward the camera. The arrow points along the route direction
    // projected into that plane, so turns and U-turns all show their full face.
    this.ax.set(camera.x - car.x, 0, camera.z - car.z).normalize();
    this.ay.set(0, Math.cos(ARROW_TILT), 0).addScaledVector(this.ax, Math.sin(ARROW_TILT));
    this.az.set(Math.sin(this.arrowYaw), 0, Math.cos(this.arrowYaw));
    this.az.addScaledVector(this.ay, -this.az.dot(this.ay)).normalize();
    this.ax.crossVectors(this.ay, this.az);
    this.arrow.quaternion.setFromRotationMatrix(this.basis.makeBasis(this.ax, this.ay, this.az));
  }
}
