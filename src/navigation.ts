import * as THREE from 'three';
import type { FareGame } from './fares';
import type { RouteGraph } from './routing';

export class Navigation {
  private readonly beacon = new THREE.Group();
  private readonly person = new THREE.Group();
  private readonly ring: THREE.Mesh<THREE.TorusGeometry, THREE.MeshBasicMaterial>;
  private readonly arrow = new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), new THREE.Vector3(), 2.5, '#1fb5a8', 0.9, 0.8);
  private readonly direction = new THREE.Vector3();

  constructor(scene: THREE.Scene) {
    const gold = new THREE.MeshBasicMaterial({ color: '#f2b33d', transparent: true, opacity: 0.85, depthWrite: false });
    this.ring = new THREE.Mesh(new THREE.TorusGeometry(8, 0.16, 6, 64), gold);
    this.ring.rotation.x = -Math.PI / 2;
    this.ring.position.y = 0.12;
    const pointer = new THREE.Mesh(new THREE.ConeGeometry(0.7, 1.3, 4), gold);
    pointer.rotation.z = Math.PI; pointer.position.y = 5;
    this.beacon.add(this.ring, pointer);
    const coat = new THREE.MeshToonMaterial({ color: '#e49561' });
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.32, 1.1, 8), coat);
    body.position.y = 0.85;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.23, 10, 8), new THREE.MeshToonMaterial({ color: '#aa775a' }));
    head.position.y = 1.65;
    this.person.add(body, head);
    this.person.position.x = 4;
    this.beacon.add(this.person);
    scene.add(this.beacon, this.arrow);
    this.beacon.visible = this.arrow.visible = false;
  }

  update(position: THREE.Vector3, game: FareGame, graph: RouteGraph, time: number) {
    const target = game.target;
    this.beacon.visible = target !== null;
    this.arrow.visible = target !== null && game.route.length > 0;
    if (!target) return;
    const p = graph.nodes[target.node];
    this.beacon.position.set(p[0], p[1], p[2]);
    this.person.visible = game.phase === 'pickup';
    this.ring.material.opacity = 0.6 + Math.sin(time * 3) * 0.2;
    // Aim at a short look-ahead point on the route, not through buildings at the destination.
    let next = p;
    let distance = 0;
    for (let i = 0; i < game.route.length; i++) {
      next = graph.nodes[game.route[i]];
      if (i > 0) {
        const prev = graph.nodes[game.route[i - 1]];
        distance += Math.hypot(next[0] - prev[0], next[2] - prev[2]);
      }
      if (distance > 25) break;
    }
    this.direction.set(next[0] - position.x, 0, next[2] - position.z);
    if (this.direction.lengthSq() < 1) { this.arrow.visible = false; return; }
    this.arrow.position.copy(position); this.arrow.position.y += 3.2;
    this.arrow.setDirection(this.direction.normalize());
  }
}
