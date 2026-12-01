import * as THREE from 'three';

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

/** A single-channel texture (the build's atlas, or a 1-texel blank until it arrives). */
function maskTexture(pixels: Uint8Array, width: number, height: number, anisotropy: number): THREE.DataTexture {
  const texture = new THREE.DataTexture(pixels, width, height, THREE.RedFormat, THREE.UnsignedByteType);
  texture.internalFormat = 'R8';
  texture.generateMipmaps = width > 1;
  texture.minFilter = width > 1 ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.anisotropy = anisotropy;
  texture.needsUpdate = true;
  return texture;
}

/** One tile's signs in the scene: the blades (one draw on the shared atlas) and the posts. */
export interface SignSet {
  readonly group: THREE.Group;
  readonly poles: THREE.InstancedMesh;
  /** Geometry bytes the set holds (the atlas is shared), for the memory stats. */
  readonly bytes: number;
  readonly blades: THREE.Mesh;
}

/**
 * Street-name signs, a tile at a time. Every tile's blades sample the one atlas the build
 * rasterised (public/map/signs.bin, ~11 MB of R8 on the GPU, the bytes dropped once uploaded);
 * a tile owns only its blade quads and post instances, so streaming signs in and out allocates no
 * texture and never recompiles a shader. Until the atlas arrives the blades show plain green.
 */
export class SignKit {
  private readonly poleGeometry = new THREE.CylinderGeometry(0.05, 0.05, POLE_HEIGHT, 6).translate(0, POLE_HEIGHT / 2, 0);
  private readonly poleMaterial = new THREE.MeshLambertMaterial({ color: '#9aa0a6' });
  private readonly material: THREE.MeshBasicMaterial;
  private table: SignAtlas | null = null;

  constructor(private readonly anisotropy: number) {
    this.material = bladeMaterial(maskTexture(new Uint8Array(1), 1, 1, 1));
  }

  /** The build's slot table now (before any tile builds its signs) and its pixels when they arrive. */
  setAtlas(table: SignAtlas, pixels: Promise<ArrayBuffer>) {
    this.table = table;
    pixels
      .then((buffer) => {
        const texture = maskTexture(new Uint8Array(buffer), table.width, table.height, this.anisotropy);
        // The GPU keeps the only copy: drop the bytes once they are uploaded.
        texture.onUpdate = () => {
          texture.image.data = null;
        };
        const blank = this.material.map;
        this.material.map = texture;
        blank?.dispose();
      })
      .catch((error) => console.warn('SeaTaxi: street sign atlas failed to load', error));
  }

  build(signs: SignData[]): SignSet {
    const atlas = this.table;
    const pos: number[] = [];
    const uv: number[] = [];
    const idx: number[] = [];
    const up = new THREE.Vector3(0, 1, 0);
    const pxPerM = atlas ? atlas.slot / BLADE_HEIGHT : 1;
    for (const sign of signs) {
      sign.blades.forEach((blade, i) => {
        const slot = atlas?.slots[blade.text];
        if (!atlas || !slot) return;
        const [sx, sy, sw] = slot;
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
    const blades = new THREE.Mesh(geo, this.material);
    blades.matrixAutoUpdate = false;

    const poles = new THREE.InstancedMesh(this.poleGeometry, this.poleMaterial, Math.max(1, signs.length));
    poles.count = signs.length;
    const m = new THREE.Matrix4();
    signs.forEach((s, i) => poles.setMatrixAt(i, m.makeTranslation(s.x, s.y, s.z)));
    poles.castShadow = true;
    poles.computeBoundingSphere();
    poles.matrixAutoUpdate = false;

    const group = new THREE.Group();
    group.add(blades, poles);
    return { group, poles, blades, bytes: (pos.length + uv.length + idx.length) * 4 + signs.length * 64 };
  }

  /** Free a set's geometry and instances (the atlas and materials are shared). */
  release(set: SignSet) {
    set.blades.geometry.dispose();
    set.poles.dispose();
  }
}
