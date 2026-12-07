import * as THREE from 'three';
import { instancedDepth } from './materials';

/** One corner post; each blade runs parallel to its street (yaw = atan2(dx, dz) of the street). */
export interface SignData {
  x: number;
  y: number;
  z: number;
  /** `slot`: the blade's pixel x, y (top) and width in its district's atlas. */
  blades: { text: string; yaw: number; slot: [x: number, y: number, w: number] }[];
}

/**
 * A district's blade atlas as a stream tile names it (scripts/build-map.ts, scripts/lib/signatlas.ts):
 * public/map/signs/<id>.bin holds `width * height` coverage bytes, row 0 at the top, and each
 * blade carries its own slot in it.
 */
export interface SignAtlasRef {
  id: string;
  width: number;
  height: number;
  /** Slot height in texels: one blade. */
  slot: number;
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

/** One tile's signs in the scene: the blades (one draw on its district's atlas) and the posts. */
export interface SignSet {
  readonly group: THREE.Group;
  readonly poles: THREE.InstancedMesh;
  /** Geometry bytes the set holds (the atlas is shared), for the memory stats. */
  readonly bytes: number;
  readonly blades: THREE.Mesh;
  /** Sign k's blade vertices are bladeStart[k] .. bladeStart[k + 1] - 1. */
  readonly bladeStart: Int32Array;
  readonly atlas: string;
}

/** A district atlas in use: its material (blank until the pixels arrive) and the sets drawing it. */
interface AtlasUse {
  ref: SignAtlasRef;
  material: THREE.MeshBasicMaterial;
  users: number;
  /** The pixels were requested (a source was set when the atlas was first used, or since). */
  requested: boolean;
  /** Released while the pixels were still on their way: drop them when they arrive. */
  dropped: boolean;
}

/**
 * Street-name signs, a tile at a time. A tile's blades sample its district's atlas, which the
 * build rasterised (public/map/signs/<id>.bin) and which is fetched when the first tile of the
 * district builds its signs and freed when the last one releases them; a tile owns only its blade
 * quads and post instances. The blade shader is one program for every district. Until a
 * district's atlas arrives its blades show plain green.
 */
export class SignKit {
  private readonly poleGeometry = new THREE.CylinderGeometry(0.05, 0.05, POLE_HEIGHT, 6).translate(0, POLE_HEIGHT / 2, 0);
  private readonly poleMaterial = new THREE.MeshLambertMaterial({ color: '#9aa0a6' });
  private readonly atlases = new Map<string, AtlasUse>();
  private fetch: ((id: string) => Promise<ArrayBuffer>) | null = null;

  constructor(private readonly anisotropy: number) {}

  /** Where the atlases come from; atlases the spawn ring used before this are fetched now. */
  setSource(fetch: (id: string) => Promise<ArrayBuffer>) {
    this.fetch = fetch;
    for (const use of this.atlases.values()) this.request(use);
  }

  private request(use: AtlasUse) {
    if (use.requested || !this.fetch) return;
    use.requested = true;
    const { ref } = use;
    this.fetch(ref.id)
      .then((buffer) => {
        if (use.dropped) return;
        const texture = maskTexture(new Uint8Array(buffer, 0, ref.width * ref.height), ref.width, ref.height, this.anisotropy);
        // The GPU keeps the only copy: drop the bytes once they are uploaded.
        texture.onUpdate = () => {
          texture.image.data = null;
        };
        const blank = use.material.map;
        use.material.map = texture;
        blank?.dispose();
      })
      .catch((error) => console.warn(`SeaTaxi: street sign atlas ${ref.id} failed to load`, error));
  }

  /** District atlases resident now. */
  get atlasCount(): number {
    return this.atlases.size;
  }

  private use(ref: SignAtlasRef): THREE.MeshBasicMaterial {
    let use = this.atlases.get(ref.id);
    if (!use) {
      use = { ref, material: bladeMaterial(maskTexture(new Uint8Array(1), 1, 1, 1)), users: 0, requested: false, dropped: false };
      this.atlases.set(ref.id, use);
      this.request(use);
    }
    use.users++;
    return use.material;
  }

  build(signs: SignData[], atlas: SignAtlasRef): SignSet {
    const material = this.use(atlas);
    const pos: number[] = [];
    const uv: number[] = [];
    const idx: number[] = [];
    const up = new THREE.Vector3(0, 1, 0);
    const pxPerM = atlas.slot / BLADE_HEIGHT;
    const bladeStart = new Int32Array(signs.length + 1);
    signs.forEach((sign, k) => {
      bladeStart[k] = pos.length / 3;
      sign.blades.forEach((blade, i) => {
        const slot = blade.slot;
        if (!slot) return;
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
    });
    bladeStart[signs.length] = pos.length / 3;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setIndex(idx);
    const blades = new THREE.Mesh(geo, material);
    blades.matrixAutoUpdate = false;

    const poles = new THREE.InstancedMesh(this.poleGeometry, this.poleMaterial, Math.max(1, signs.length));
    poles.count = signs.length;
    const m = new THREE.Matrix4();
    signs.forEach((s, i) => poles.setMatrixAt(i, m.makeTranslation(s.x, s.y, s.z)));
    poles.castShadow = true;
    poles.customDepthMaterial = instancedDepth(poles);
    poles.computeBoundingSphere();
    poles.matrixAutoUpdate = false;

    const group = new THREE.Group();
    group.matrixAutoUpdate = false; // never moves
    group.add(blades, poles);
    return { group, poles, blades, bladeStart, bytes: (pos.length + uv.length + idx.length) * 4 + signs.length * 64, atlas: atlas.id };
  }

  /** Free a set's geometry and instances; the last set of a district frees its atlas. */
  release(set: SignSet) {
    set.blades.geometry.dispose();
    set.poles.dispose();
    const use = this.atlases.get(set.atlas);
    if (!use || --use.users > 0) return;
    use.dropped = true;
    use.material.map?.dispose();
    use.material.dispose();
    this.atlases.delete(set.atlas);
  }
}

/** Street-name blades are 0.3 m tall: half a pixel 600 m out; past this a tile's signs switch off. */
const SIGN_RANGE = 950;
/**
 * A tile's signs are built once its centre comes within SIGN_BUILD (ahead of the taxi at any
 * speed) and freed past SIGN_DROP, so only a dozen or so tiles hold an atlas at a time.
 */
const SIGN_BUILD = SIGN_RANGE + 150;
const SIGN_DROP = SIGN_RANGE + 450;
/** The shadow map covers 240 m around the car; posts farther out cast nothing. */
const SIGN_SHADOW_RANGE = 240;

/** One stream tile's signs: built while the camera is near the tile, freed when it is far. */
interface SignTile {
  id: string;
  /** Centre of the tile and its half side. */
  x: number;
  z: number;
  half: number;
  signs: SignData[];
  atlas: SignAtlasRef;
  set: SignSet | null;
}

/**
 * The street-name signs of the resident stream tiles (each tile carries its own, with its
 * district's atlas ref). A tile's set is built by a loader job when the camera comes near
 * (StreamWorld runs `job`), shown inside SIGN_RANGE and freed past SIGN_DROP.
 */
export class StreetSigns {
  readonly group = new THREE.Group();
  private readonly kit: SignKit;
  private readonly tiles = new Map<string, SignTile>();
  /** The nearest tile whose signs should be built, picked by `update`. */
  private want: SignTile | null = null;
  private camX = Infinity;
  private camZ = Infinity;
  private shadowRange = SIGN_SHADOW_RANGE;
  private built = 0;
  private bytes = 0;

  constructor(anisotropy: number) {
    this.group.matrixAutoUpdate = false; // never moves
    this.kit = new SignKit(anisotropy);
  }

  /** A tile's signs arrived with it (x0, z0: its min corner; size: its side). */
  add(id: string, x0: number, z0: number, size: number, signs: SignData[], atlas: SignAtlasRef) {
    this.remove(id);
    this.tiles.set(id, { id, x: x0 + size / 2, z: z0 + size / 2, half: size / 2, signs, atlas, set: null });
  }

  remove(id: string) {
    const tile = this.tiles.get(id);
    if (!tile) return;
    this.drop(tile);
    this.tiles.delete(id);
    if (this.want === tile) this.want = null;
  }

  /** Per frame: sets past SIGN_RANGE hide, far ones are freed, and the nearest unbuilt one is wanted. */
  update(camera: THREE.Vector3) {
    this.camX = camera.x;
    this.camZ = camera.z;
    let want: SignTile | null = null;
    let wantDist = SIGN_BUILD;
    for (const tile of this.tiles.values()) {
      const dist = Math.hypot(tile.x - camera.x, tile.z - camera.z);
      if (!tile.set) {
        if (dist <= wantDist) { want = tile; wantDist = dist; }
        continue;
      }
      if (dist > SIGN_DROP) this.drop(tile);
      else this.apply(tile, tile.set, dist);
    }
    this.want = want;
  }

  /** The loader job building the nearest wanted tile's signs, if any (StreamWorld runs it). */
  job(): { tile: string; label: string; run: () => void } | null {
    const tile = this.want;
    if (!tile) return null;
    this.want = null;
    return { tile: tile.id, label: 'signs', run: () => this.build(tile) };
  }

  /** Build the signs of every tile around (x, z) at once (the spawn ring, before the first frame). */
  prime(x: number, z: number) {
    for (const tile of this.tiles.values()) if (Math.hypot(tile.x - x, tile.z - z) <= SIGN_BUILD) this.build(tile);
  }

  /** Where the district blade atlases come from (public/map/signs/<id>.bin, see SignKit). */
  setSource(fetch: (id: string) => Promise<ArrayBuffer>) {
    this.kit.setSource(fetch);
  }

  setShadowRange(m: number) {
    this.shadowRange = m;
  }

  /**
   * Hide sign `index` of a tile (knocked over: src/breakaway.ts): its post instance and blades.
   * Returns what puts it back, or null when the tile's signs are not built.
   */
  hide(id: string, index: number): (() => void) | null {
    const set = this.tiles.get(id)?.set;
    if (!set) return null;
    const m = new THREE.Matrix4();
    const saved = new THREE.Matrix4();
    set.poles.getMatrixAt(index, saved);
    set.poles.setMatrixAt(index, m.makeScale(0, 0, 0));
    set.poles.instanceMatrix.needsUpdate = true;
    const attr = set.blades.geometry.getAttribute('position') as THREE.BufferAttribute;
    const a = attr.array as Float32Array;
    const start = set.bladeStart[index] * 3;
    const end = set.bladeStart[index + 1] * 3;
    const blades = a.slice(start, end);
    for (let i = start + 1; i < end; i += 3) a[i] -= 50;
    attr.addUpdateRange(start, end - start);
    attr.needsUpdate = true;
    return () => {
      set.poles.setMatrixAt(index, saved);
      set.poles.instanceMatrix.needsUpdate = true;
      a.set(blades, start);
      attr.addUpdateRange(start, end - start);
      attr.needsUpdate = true;
    };
  }

  stats(): { tiles: number; bytes: number } {
    return { tiles: this.built, bytes: this.bytes };
  }

  private build(tile: SignTile) {
    if (tile.set || !this.tiles.has(tile.id)) return;
    const set = this.kit.build(tile.signs, tile.atlas);
    tile.set = set;
    this.group.add(set.group);
    this.built++;
    this.bytes += set.bytes;
    this.apply(tile, set, Math.hypot(tile.x - this.camX, tile.z - this.camZ));
  }

  private drop(tile: SignTile) {
    const set = tile.set;
    if (!set) return;
    tile.set = null;
    this.group.remove(set.group);
    this.kit.release(set);
    this.built--;
    this.bytes -= set.bytes;
  }

  /** Signs show inside SIGN_RANGE of the tile centre; their posts cast near the taxi. */
  private apply(tile: SignTile, set: SignSet, dist: number) {
    const visible = dist < SIGN_RANGE;
    if (set.group.visible !== visible) set.group.visible = visible;
    if (!visible) return;
    const dx = Math.max(Math.abs(tile.x - this.camX) - tile.half, 0);
    const dz = Math.max(Math.abs(tile.z - this.camZ) - tile.half, 0);
    const cast = Math.hypot(dx, dz) < this.shadowRange;
    if (set.poles.castShadow !== cast) set.poles.castShadow = cast;
  }
}
