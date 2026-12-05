import * as THREE from 'three';
import { instancedDepth } from './materials';

/** One corner post; each blade runs parallel to its street (yaw = atan2(dx, dz) of the street). */
export interface SignData {
  x: number;
  y: number;
  z: number;
  blades: { text: string; yaw: number }[];
}

/**
 * The blade atlas the build rasterised (scripts/lib/signatlas.ts): public/map/signs.bin holds
 * `width * height` coverage bytes, row 0 at the top; this table, from map.json, places each text.
 */
export interface SignAtlas {
  width: number;
  height: number;
  /** Slot height in texels: one blade. */
  slot: number;
  /** Per blade text: pixel x, y (top) and width of its slot. */
  slots: Record<string, [x: number, y: number, w: number]>;
}

// Seattle blades: white text on green, white border, stacked on one post.
const SIGN_GREEN_SRGB = 'vec3(0.0588, 0.4196, 0.2706)'; // #0f6b45
const BLADE_HEIGHT = 0.3; // m
const FIRST_BLADE_Y = 3.1;
const BLADE_GAP = 0.36;
const POLE_HEIGHT = FIRST_BLADE_Y - BLADE_HEIGHT / 2; // blades sit on top of the post

/** Unlit blades: the atlas byte mixes green and white in sRGB (as a canvas would), then decodes. */
function bladeMaterial(texture: THREE.Texture): THREE.MeshBasicMaterial {
  const material = new THREE.MeshBasicMaterial({ map: texture });
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <map_fragment>',
      `diffuseColor.rgb *= sRGBTransferEOTF(vec4(mix(${SIGN_GREEN_SRGB}, vec3(1.0), texture2D(map, vMapUv).r), 1.0)).rgb;`,
    );
  };
  material.customProgramCacheKey = () => 'street-sign-mask';
  return material;
}

function bladeMesh(signs: SignData[], atlas: SignAtlas, pixels: Uint8Array, anisotropy: number): THREE.Mesh {
  const texture = new THREE.DataTexture(pixels, atlas.width, atlas.height, THREE.RedFormat, THREE.UnsignedByteType);
  texture.internalFormat = 'R8';
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.anisotropy = anisotropy;
  texture.needsUpdate = true;
  // The GPU keeps the only copy: drop the 11 MB of bytes once they are uploaded.
  texture.onUpdate = () => {
    texture.image.data = null;
  };

  const pxPerM = atlas.slot / BLADE_HEIGHT;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const up = new THREE.Vector3(0, 1, 0);
  for (const sign of signs) {
    sign.blades.forEach((blade, i) => {
      const [sx, sy, sw] = atlas.slots[blade.text];
      // Row 0 of the data is v = 0 (no flip), so the slot's top edge has the smaller v.
      const u0 = sx / atlas.width;
      const u1 = (sx + sw) / atlas.width;
      const vBottom = (sy + atlas.slot) / atlas.height;
      const vTop = sy / atlas.height;
      const length = sw / pxPerM;
      const d = new THREE.Vector3(Math.sin(blade.yaw), 0, Math.cos(blade.yaw));
      const n = new THREE.Vector3(d.z, 0, -d.x);
      const c = new THREE.Vector3(sign.x, sign.y + FIRST_BLADE_Y + i * BLADE_GAP, sign.z);
      const half = d.clone().multiplyScalar(length / 2);
      const h = up.clone().multiplyScalar(BLADE_HEIGHT / 2);
      // Two single-sided faces so the text reads left-to-right from either side of the street.
      for (const side of [1, -1]) {
        const o = c.clone().addScaledVector(n, 0.02 * side);
        const along = half.clone().multiplyScalar(side);
        const base = pos.length / 3;
        for (const p of [o.clone().add(along).sub(h), o.clone().sub(along).sub(h), o.clone().sub(along).add(h), o.clone().add(along).add(h)]) {
          pos.push(p.x, p.y, p.z);
        }
        uv.push(u0, vBottom, u1, vBottom, u1, vTop, u0, vTop);
        idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
    });
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  return new THREE.Mesh(geo, bladeMaterial(texture));
}

/** Posts now; the blades join the group once the atlas bytes arrive. */
export function buildSigns(signs: SignData[], atlas: SignAtlas, pixels: Promise<ArrayBuffer>, anisotropy: number): THREE.Group {
  const group = new THREE.Group();
  group.matrixAutoUpdate = false; // never moves
  pixels
    .then((buffer) => group.add(bladeMesh(signs, atlas, new Uint8Array(buffer), anisotropy)))
    .catch((error) => console.warn('SeaTaxi: street sign atlas failed to load', error));

  const poles = new THREE.InstancedMesh(
    new THREE.CylinderGeometry(0.05, 0.05, POLE_HEIGHT, 6).translate(0, POLE_HEIGHT / 2, 0),
    new THREE.MeshLambertMaterial({ color: '#9aa0a6' }),
    signs.length,
  );
  const m = new THREE.Matrix4();
  signs.forEach((s, i) => poles.setMatrixAt(i, m.makeTranslation(s.x, s.y, s.z)));
  poles.castShadow = true;
  poles.customDepthMaterial = instancedDepth(poles);
  group.add(poles);
  return group;
}
