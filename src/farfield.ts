import * as THREE from 'three';
import { flatMaterial } from './materials';

/** One far-field layer as written by scripts/lib/farfield.ts. */
export interface FarLayer {
  pos: Float32Array;
  col: Uint8Array;
  idx: Uint32Array;
  /** Per tile: index start, index count, bounds min xyz, bounds max xyz, draw distance. */
  tiles: Float32Array;
}

const TILE_STRIDE = 9;

/**
 * The low-detail land and building masses around the playable map. Each layer keeps one set of
 * vertex buffers; its tiles are index ranges into them, so the GPU holds every vertex once while
 * each tile is frustum-culled and switched off past its draw distance.
 */
export function createFarField(layers: { layer: FarLayer; receiveShadow: boolean }[], gradient: THREE.Texture) {
  const group = new THREE.Group();
  group.name = 'farfield';
  const tiles: { mesh: THREE.Mesh; box: THREE.Box3; range: number }[] = [];
  const material = flatMaterial(gradient);
  for (const { layer, receiveShadow } of layers) {
    const position = new THREE.BufferAttribute(layer.pos, 3);
    const color = new THREE.BufferAttribute(layer.col, 3, true);
    // Normals from the whole layer, so lighting runs smoothly across tile edges.
    const whole = new THREE.BufferGeometry();
    whole.setAttribute('position', position);
    whole.setIndex(new THREE.BufferAttribute(layer.idx, 1));
    whole.computeVertexNormals();
    const normal = whole.getAttribute('normal');
    for (let t = 0; t < layer.tiles.length; t += TILE_STRIDE) {
      const [start, count, x0, y0, z0, x1, y1, z1, range] = layer.tiles.subarray(t, t + TILE_STRIDE);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', position);
      geo.setAttribute('normal', normal);
      geo.setAttribute('color', color);
      geo.setIndex(new THREE.BufferAttribute(layer.idx.subarray(start, start + count), 1));
      const box = new THREE.Box3(new THREE.Vector3(x0, y0, z0), new THREE.Vector3(x1, y1, z1));
      geo.boundingBox = box;
      geo.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
      const mesh = new THREE.Mesh(geo, material);
      mesh.receiveShadow = receiveShadow;
      mesh.matrixAutoUpdate = false;
      group.add(mesh);
      tiles.push({ mesh, box, range });
    }
  }
  return {
    group,
    update(camera: THREE.Vector3) {
      for (const t of tiles) t.mesh.visible = t.box.distanceToPoint(camera) < t.range;
    },
  };
}
