import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { flatMaterial } from './materials';
import { parkPropParts, parkPropScale } from './parkprops';
import { SignKit, type SignAtlasRef, type SignData, type SignSet } from './signs';
import type { PropPoints, TileProps, TreePoints } from './streamtiles';

/**
 * Trees, signals, lights, corner props, park kit and street-name signs, built per stream tile as
 * the tile attaches and freed when it leaves, so what is resident never depends on the map's size.
 *
 * Each tile's props are batched per quarter (250 m): fine enough that culling and canopy LOD act
 * on a few blocks at a time, coarse enough to keep the draw count low. Trees stay instanced
 * (every tile shares four small canopy geometries); the street furniture, a few dozen boxes and
 * cylinders per quarter whose transforms never move, is baked into one mesh per quarter so a
 * whole block of lamps, signals, hydrants and bins costs two draws instead of five. Quarters
 * outside the view (or the shadow frustum) are culled, quarters beyond PROP_RANGE switch off,
 * and canopy swaps to a cheap silhouette away from the car. A tile's street-name signs carry
 * their own atlas texture, so they are only built while the camera is near the tile.
 */

/** Side of a prop batch: a quarter of a 500 m stream tile. */
const QUAD = 250;
/** Props (trees, lights, signals) are sub-pixel well before this; their quarters switch off past it. */
const PROP_RANGE = 950;
/**
 * The shadow map only covers 240 m around the car, so a prop quarter beyond this contributes no
 * shadow; switching its casters off saves a shadow draw and its instances every frame.
 */
const PROP_SHADOW_RANGE = 240;
/** Past this distance from a quarter's near edge the canopy swaps to its cheap silhouette. */
const TREE_LOD_RANGE = 420;
/**
 * Street-name blades are 0.3 m tall: half a pixel 600 m out. A tile's signs show while its centre
 * is inside PROP_RANGE, are built once it comes within SIGN_BUILD (ahead of the taxi at any
 * speed) and freed past SIGN_DROP, so only a dozen or so tiles hold an atlas at a time.
 */
const SIGN_BUILD = PROP_RANGE + 150;
const SIGN_DROP = PROP_RANGE + 450;
/** Tree instances filled, and furniture vertices baked, per loader job (~1 ms each). */
const TREE_SLICE = 2000;
const BAKE_SLICE = 24000;
/** Park kit kinds and play-equipment colour schemes (parkprops.ts), built before the first tile. */
const PARK_KINDS = 14;
const PARK_SCHEMES = 4;

const LAMP_GLOW = new THREE.Color('#ffc978'); // sodium-ish warm white
const LAMP_GLOW_INTENSITY = 1.6;

const SIGNAL_COLOR = new THREE.Color('#3f4a43');
const POLE_COLOR = new THREE.Color('#7d8580');
const HYDRANT_COLOR = new THREE.Color('#e0b632');
const BIN_COLOR = new THREE.Color('#2f4a3a');
// November in Seattle: evergreens stay dark, a share of the street maples have turned.
const AUTUMN = ['#c98a2e', '#d6a23a', '#b5532f'].map((c) => new THREE.Color(c));
// Colour classes the build gives mapped and curated trees (scripts/lib/species.ts: Leaf and Needle):
// maples, oaks, planes and ginkgos have turned; magnolia and the conifers have not. Class 0 is the
// default mix; shrubs without a class are glossy evergreens.
const LEAF_COLORS = ['', '#cf7a25', '#a8402f', '#d9b23a', '#9a6232', '#2e5a3a', '#b4743a', '#b79a58', '#4e8040'].map((c) => (c ? new THREE.Color(c) : null));
const NEEDLE_COLORS = ['', '#3d6560', '#477a3c', '#b4742f'].map((c) => (c ? new THREE.Color(c) : null));
/** A tree's colour class byte when the build gave it none. */
const NO_CLASS = 255;

const UP = new THREE.Vector3(0, 1, 0);
const ONE = new THREE.Vector3(1, 1, 1);
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _scale = new THREE.Vector3();
const _matrix = new THREE.Matrix4();
const _normal = new THREE.Matrix3();
const _color = new THREE.Color();

/** One instance transform: position, yaw about +y and scale, world space. */
const at = (x: number, y: number, z: number, r: number, scale = ONE) =>
  _matrix.compose(_v.set(x, y, z), _q.setFromAxisAngle(UP, r), scale);

/** A furniture geometry's arrays, read once per kit rather than per baked part. */
interface GeoInfo {
  pos: ArrayLike<number>;
  nor: ArrayLike<number>;
  idx: ArrayLike<number> | null;
  verts: number;
  indices: number;
}

/** One geometry instance baked into a quarter's merged street-furniture mesh. */
interface BakePart {
  geo: GeoInfo;
  r8: number;
  g8: number;
  b8: number;
  glow: boolean;
  x: number;
  y: number;
  z: number;
  yaw: number;
  scale: THREE.Vector3;
}

/** One draw of a quarter, with its canopy LOD pair if it is a tree batch. */
interface PropDraw {
  mesh: THREE.Mesh | THREE.InstancedMesh;
  fine?: THREE.BufferGeometry;
  coarse?: THREE.BufferGeometry;
  canCast: boolean;
}

/** A quarter of a tile: its draws, culled and LOD-switched together around its centre. */
interface PropQuad {
  tile: PropTile;
  x: number;
  z: number;
  group: THREE.Group;
  draws: PropDraw[];
}

/** One stream tile's props in the scene. */
interface PropTile {
  id: string;
  /** Centre of the tile and its half side. */
  x: number;
  z: number;
  half: number;
  group: THREE.Group;
  quads: PropQuad[];
  signs: SignData[] | null;
  signAtlas: SignAtlasRef | null;
  signSet: SignSet | null;
  removed: boolean;
  draws: number;
  instances: number;
  parts: number;
  bytes: number;
}

/** What a quarter will hold, sorted out before anything is built. */
interface QuadWork {
  trees: number[];
  cast: BakePart[];
  soft: BakePart[];
}

/** A tile's props under construction: `step` does one loader job's worth; false when done. */
export interface PropBuild {
  step(): boolean;
}

export interface PropStats {
  /** Tiles with props in the scene. */
  tiles: number;
  /** Draws: instanced canopy batches plus baked furniture meshes. */
  draws: number;
  /** Tree instances (trunks, firs and leafy crowns) and baked furniture parts. */
  instances: number;
  parts: number;
  /** CPU bytes of instance and baked vertex buffers (the GPU holds a copy of each). */
  bytes: number;
  /** Tiles whose street-name signs are built, and their atlas pixels in bytes. */
  signTiles: number;
  signBytes: number;
}

/** A tile's furniture merged into one draw, written a vertex budget at a time. */
class Bake {
  readonly bytes: number;
  private readonly pos: Float32Array;
  private readonly nor: Int8Array;
  private readonly col: Uint8Array;
  private readonly glow: Uint8Array;
  private readonly idx: Uint16Array | Uint32Array;
  private part = 0;
  private vBase = 0;
  private iAt = 0;

  constructor(private readonly parts: BakePart[]) {
    let verts = 0;
    let indices = 0;
    for (const p of parts) {
      verts += p.geo.verts;
      indices += p.geo.indices;
    }
    this.pos = new Float32Array(verts * 3);
    this.nor = new Int8Array(verts * 3);
    this.col = new Uint8Array(verts * 3);
    this.glow = new Uint8Array(verts);
    this.idx = verts <= 65535 ? new Uint16Array(indices) : new Uint32Array(indices);
    this.bytes = this.pos.byteLength + this.nor.byteLength + this.col.byteLength + this.glow.byteLength + this.idx.byteLength;
  }

  /** Bake whole parts until about `budget` more vertices are written; true once every part is in. */
  step(budget: number): boolean {
    const end = this.vBase + budget;
    while (this.part < this.parts.length && this.vBase < end) this.write(this.parts[this.part++]);
    return this.part >= this.parts.length;
  }

  /**
   * Positions and normals transformed into world space, the part's colour into vertex colours,
   * and a 1-bit glow flag for the luminaire glass (the only part that changes with night).
   * Quantized normals/colours keep the merged mesh at ~19 bytes a vertex instead of 36.
   */
  private write(p: BakePart) {
    const e = at(p.x, p.y, p.z, p.yaw, p.scale).elements;
    const n = _normal.getNormalMatrix(_matrix).elements;
    const { pos, nor, col, glow, idx } = this;
    const { verts, idx: gi } = p.geo;
    const pa = p.geo.pos;
    const na = p.geo.nor;
    const vBase = this.vBase;
    const g = p.glow ? 255 : 0;
    let o = vBase * 3;
    for (let i = 0; i < verts; i++) {
      const x = pa[i * 3], y = pa[i * 3 + 1], z = pa[i * 3 + 2];
      pos[o] = x * e[0] + y * e[4] + z * e[8] + e[12];
      pos[o + 1] = x * e[1] + y * e[5] + z * e[9] + e[13];
      pos[o + 2] = x * e[2] + y * e[6] + z * e[10] + e[14];
      const nx = na[i * 3], ny = na[i * 3 + 1], nz = na[i * 3 + 2];
      nor[o] = Math.round((nx * n[0] + ny * n[3] + nz * n[6]) * 127);
      nor[o + 1] = Math.round((nx * n[1] + ny * n[4] + nz * n[7]) * 127);
      nor[o + 2] = Math.round((nx * n[2] + ny * n[5] + nz * n[8]) * 127);
      col[o] = p.r8;
      col[o + 1] = p.g8;
      col[o + 2] = p.b8;
      glow[vBase + i] = g;
      o += 3;
    }
    let iAt = this.iAt;
    if (gi) {
      for (let i = 0; i < gi.length; i++) idx[iAt++] = vBase + gi[i];
    } else {
      for (let i = 0; i < verts; i++) idx[iAt++] = vBase + i;
    }
    this.iAt = iAt;
    this.vBase = vBase + verts;
  }

  mesh(material: THREE.Material, shadow: boolean): THREE.Mesh {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(this.nor, 3, true));
    geo.setAttribute('color', new THREE.BufferAttribute(this.col, 3, true));
    geo.setAttribute('aGlow', new THREE.BufferAttribute(this.glow, 1, true));
    geo.setIndex(new THREE.BufferAttribute(this.idx, 1));
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, material);
    mesh.castShadow = shadow;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    return mesh;
  }
}

/**
 * The props of every resident stream tile. StreamWorld owns it: it starts a tile's build as one of
 * the tile's loader jobs, removes the tile when it releases, and calls `update` once per frame.
 */
export class PropLayer {
  readonly group = new THREE.Group();
  private readonly tiles = new Map<string, PropTile>();
  /** Every quarter in the scene, for the per-frame pass. */
  private readonly quads: PropQuad[] = [];
  /** Tiles that carry signs, built or not. */
  private readonly signTiles: PropTile[] = [];
  private readonly signs: SignKit;
  /** The nearest tile whose signs should be built, picked by `update`. */
  private signWant: PropTile | null = null;
  /** Camera position of the last update; new draws take their LOD and shadows from it. */
  private camX = Infinity;
  private camZ = Infinity;
  /** Props farther than this from the taxi stop casting shadows (the shadow box is smaller on phones). */
  private shadowRange = PROP_SHADOW_RANGE;
  private readonly glowLevel = { value: 0 };
  private readonly totals = { draws: 0, instances: 0, parts: 0, bytes: 0, signTiles: 0, signBytes: 0 };

  private readonly trunkFine: THREE.BufferGeometry;
  private readonly trunkCoarse: THREE.BufferGeometry;
  private readonly firFine: THREE.BufferGeometry;
  private readonly firCoarse: THREE.BufferGeometry;
  private readonly leafFine: THREE.BufferGeometry;
  private readonly leafCoarse: THREE.BufferGeometry;
  private readonly signal: GeoInfo;
  private readonly pole: GeoInfo;
  private readonly luminaire: GeoInfo;
  private readonly hydrant: GeoInfo;
  private readonly bin: GeoInfo;
  /** Park kit parts' arrays, by geometry (parkprops.ts caches the kits themselves). */
  private readonly kits = new Map<THREE.BufferGeometry, GeoInfo>();
  private readonly trunkMaterial = new THREE.MeshLambertMaterial({ color: '#4a3a2c' });
  private readonly toon: THREE.MeshToonMaterial;
  private readonly castingMaterial: THREE.Material;
  private readonly softMaterial: THREE.MeshToonMaterial;

  constructor(gradient: THREE.Texture, anisotropy: number) {
    this.signs = new SignKit(anisotropy);
    // Two canopy silhouettes: a stacked-cone Douglas fir and a lumpy broadleaf cluster. Each has a
    // cheap variant sharing the same instance transforms, so the distance swap is one pointer.
    const firGeo = (seg: number) => mergeGeometries([
      new THREE.ConeGeometry(1.0, 1.35, seg).translate(0, 0.65, 0),
      new THREE.ConeGeometry(0.78, 1.15, seg).translate(0, 1.25, 0),
      new THREE.ConeGeometry(0.52, 1.0, seg).translate(0, 1.85, 0),
    ]);
    // Lumps get sphere normals (not facet normals) so the toon ramp paints soft, readable bands.
    const lump = (detail: number, r: number, x: number, y: number, z: number) => {
      const g = new THREE.IcosahedronGeometry(r, detail);
      const p = g.attributes.position as THREE.BufferAttribute;
      const n = g.attributes.normal as THREE.BufferAttribute;
      for (let i = 0; i < p.count; i++) {
        const v3 = new THREE.Vector3().fromBufferAttribute(p, i).normalize();
        n.setXYZ(i, v3.x, v3.y, v3.z);
      }
      return g.translate(x, y, z);
    };
    const broadleafGeo = (detail: number) => mergeGeometries([
      lump(detail, 0.62, 0, 0.55, 0),
      lump(detail, 0.48, 0.42, 0.42, 0.18),
      lump(detail, 0.46, -0.38, 0.45, -0.2),
      lump(detail, 0.42, 0.05, 0.95, -0.1),
    ]);
    const trunkGeo = (seg: number) => new THREE.CylinderGeometry(0.14, 0.24, 1, seg).translate(0, 0.5, 0);
    this.trunkFine = trunkGeo(5);
    this.trunkCoarse = trunkGeo(4);
    this.firFine = firGeo(7);
    this.firCoarse = firGeo(4);
    this.leafFine = broadleafGeo(1);
    this.leafCoarse = broadleafGeo(0);

    // Street furniture: one geometry per kind, then baked with a colour. The lamp is a pole plus
    // the flat luminaire glass whose vertices carry the glow flag.
    this.signal = this.info(mergeGeometries([
      new THREE.CylinderGeometry(0.09, 0.11, 5.2, 6).translate(0, 2.6, 0),
      new THREE.CylinderGeometry(0.07, 0.07, 4.2, 5).rotateZ(Math.PI / 2).translate(2.1, 5.05, 0),
      new THREE.BoxGeometry(0.34, 1.0, 0.3).translate(3.7, 4.45, 0),
    ]));
    this.pole = this.info(mergeGeometries([
      new THREE.CylinderGeometry(0.09, 0.14, 8.6, 6).translate(0, 4.3, 0),
      new THREE.CylinderGeometry(0.05, 0.05, 2.0, 5).rotateX(Math.PI / 2 - 0.12).translate(0, 8.75, 0.95),
    ]));
    this.luminaire = this.info(new THREE.BoxGeometry(0.42, 0.16, 0.85).translate(0, 8.82, 2.05));
    this.hydrant = this.info(mergeGeometries([
      new THREE.CylinderGeometry(0.16, 0.19, 0.62, 8).translate(0, 0.31, 0),
      new THREE.SphereGeometry(0.17, 8, 4, 0, Math.PI * 2, 0, Math.PI / 2).translate(0, 0.62, 0),
      new THREE.CylinderGeometry(0.06, 0.06, 0.46, 6).rotateZ(Math.PI / 2).translate(0, 0.42, 0),
    ]));
    this.bin = this.info(mergeGeometries([
      new THREE.CylinderGeometry(0.32, 0.29, 0.95, 10).translate(0, 0.475, 0),
      new THREE.CylinderGeometry(0.34, 0.34, 0.08, 10).translate(0, 0.99, 0),
    ]));
    // Every park kit up front (behind the loading screen): a tile's first bench or play tower must
    // not build its kit inside a loader job.
    for (let kind = 0; kind < PARK_KINDS; kind++) {
      for (let scheme = 0; scheme < PARK_SCHEMES; scheme++) {
        for (const part of parkPropParts(kind, scheme) ?? []) {
          if (!this.kits.has(part.geo)) this.kits.set(part.geo, this.info(part.geo));
        }
      }
    }

    this.toon = new THREE.MeshToonMaterial({ gradientMap: gradient });
    this.castingMaterial = flatMaterial(gradient);
    // Night glow on the luminaire glass. It replaces the old per-lamp emissive material, so the
    // lamps and the street furniture can share one draw; intensity matches LAMP_GLOW_INTENSITY.
    const glowLevel = this.glowLevel;
    const glowColor = { value: LAMP_GLOW.clone() };
    this.softMaterial = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient });
    this.softMaterial.onBeforeCompile = (shader) => {
      shader.uniforms.glowLevel = glowLevel;
      shader.uniforms.glowColor = glowColor;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aGlow;\nvarying float vGlow;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlow = aGlow;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vGlow;\nuniform float glowLevel;\nuniform vec3 glowColor;')
        .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += glowColor * vGlow * glowLevel;');
    };
  }

  private info(geo: THREE.BufferGeometry): GeoInfo {
    const verts = geo.attributes.position.count;
    return {
      pos: geo.attributes.position.array as ArrayLike<number>,
      nor: geo.attributes.normal.array as ArrayLike<number>,
      idx: geo.index ? (geo.index.array as ArrayLike<number>) : null,
      verts,
      indices: geo.index ? geo.index.count : verts,
    };
  }

  /**
   * Start a tile's props (x0, z0: its min corner; size: its side). Its quarters appear as they
   * finish; call `step` once per loader job until it returns false.
   */
  begin(data: TileProps, x0: number, z0: number, size: number): PropBuild {
    this.remove(data.id);
    const tile: PropTile = {
      id: data.id,
      x: x0 + size / 2,
      z: z0 + size / 2,
      half: size / 2,
      group: new THREE.Group(),
      quads: [],
      signs: data.signs?.length && data.signAtlas ? data.signs : null,
      signAtlas: data.signAtlas ?? null,
      signSet: null,
      removed: false,
      draws: 0,
      instances: 0,
      parts: 0,
      bytes: 0,
    };
    this.tiles.set(tile.id, tile);
    this.group.add(tile.group);
    if (tile.signs) this.signTiles.push(tile);
    const build = this.build(tile, data, x0, z0, size);
    return { step: () => !tile.removed && !build.next().done };
  }

  /** Free everything a tile's props created: instance buffers, baked meshes, its sign atlas. */
  remove(id: string) {
    const tile = this.tiles.get(id);
    if (!tile) return;
    tile.removed = true;
    this.tiles.delete(id);
    this.group.remove(tile.group);
    for (const quad of tile.quads) {
      for (const d of quad.draws) {
        if (d.mesh instanceof THREE.InstancedMesh) d.mesh.dispose();
        else d.mesh.geometry.dispose();
      }
    }
    let w = 0;
    for (const quad of this.quads) if (quad.tile !== tile) this.quads[w++] = quad;
    this.quads.length = w;
    if (tile.signs) {
      this.dropSigns(tile);
      this.signTiles.splice(this.signTiles.indexOf(tile), 1);
      if (this.signWant === tile) this.signWant = null;
    }
    this.totals.draws -= tile.draws;
    this.totals.instances -= tile.instances;
    this.totals.parts -= tile.parts;
    this.totals.bytes -= tile.bytes;
  }

  /** Per frame: quarters past PROP_RANGE switch off, canopy LOD and prop shadows follow the camera. */
  update(camera: THREE.Vector3) {
    this.camX = camera.x;
    this.camZ = camera.z;
    for (let i = 0; i < this.quads.length; i++) this.applyQuad(this.quads[i]);
    let want: PropTile | null = null;
    let wantDist = SIGN_BUILD;
    for (let i = 0; i < this.signTiles.length; i++) {
      const tile = this.signTiles[i];
      const dist = Math.hypot(tile.x - camera.x, tile.z - camera.z);
      const set = tile.signSet;
      if (!set) {
        if (dist <= wantDist) { want = tile; wantDist = dist; }
        continue;
      }
      if (dist > SIGN_DROP) {
        this.dropSigns(tile);
        continue;
      }
      this.applySigns(tile, set, dist);
    }
    this.signWant = want;
  }

  /** The loader job building the nearest wanted tile's signs, if any (StreamWorld runs it). */
  signJob(): { tile: string; label: string; run: () => void } | null {
    const tile = this.signWant;
    if (!tile) return null;
    this.signWant = null;
    return { tile: tile.id, label: 'signs', run: () => this.buildSigns(tile) };
  }

  /** Build the signs of every tile around (x, z) at once (the spawn ring, before the first frame). */
  primeSigns(x: number, z: number) {
    for (const tile of this.signTiles) {
      if (Math.hypot(tile.x - x, tile.z - z) <= SIGN_BUILD) this.buildSigns(tile);
    }
  }

  setNight(n: number) {
    this.glowLevel.value = n * LAMP_GLOW_INTENSITY;
  }

  /** Where the district blade atlases come from (public/map/signs/<id>.bin, see SignKit). */
  setSignSource(fetch: (id: string) => Promise<ArrayBuffer>) {
    this.signs.setSource(fetch);
  }

  setShadowRange(m: number) {
    this.shadowRange = m;
  }

  stats(): PropStats {
    return { tiles: this.tiles.size, ...this.totals };
  }

  private buildSigns(tile: PropTile) {
    if (tile.removed || tile.signSet || !tile.signs) return;
    const set = this.signs.build(tile.signs, tile.signAtlas!);
    tile.signSet = set;
    tile.group.add(set.group);
    this.totals.signTiles++;
    this.totals.signBytes += set.bytes;
    this.applySigns(tile, set, Math.hypot(tile.x - this.camX, tile.z - this.camZ));
  }

  private dropSigns(tile: PropTile) {
    const set = tile.signSet;
    if (!set) return;
    tile.signSet = null;
    tile.group.remove(set.group);
    this.signs.release(set);
    this.totals.signTiles--;
    this.totals.signBytes -= set.bytes;
  }

  /** Signs show inside PROP_RANGE of the tile centre; their posts cast like the other props. */
  private applySigns(tile: PropTile, set: SignSet, dist: number) {
    const visible = dist < PROP_RANGE;
    if (set.group.visible !== visible) set.group.visible = visible;
    if (!visible) return;
    const dx = Math.max(Math.abs(tile.x - this.camX) - tile.half, 0);
    const dz = Math.max(Math.abs(tile.z - this.camZ) - tile.half, 0);
    const cast = Math.hypot(dx, dz) < this.shadowRange;
    if (set.poles.castShadow !== cast) set.poles.castShadow = cast;
  }

  private applyQuad(quad: PropQuad) {
    const cx = this.camX;
    const cz = this.camZ;
    if (Math.hypot(quad.x - cx, quad.z - cz) >= PROP_RANGE) {
      if (quad.group.visible) quad.group.visible = false;
      return;
    }
    if (!quad.group.visible) quad.group.visible = true;
    const dx = Math.max(Math.abs(quad.x - cx) - QUAD / 2, 0);
    const dz = Math.max(Math.abs(quad.z - cz) - QUAD / 2, 0);
    const near = Math.hypot(dx, dz);
    const far = near > TREE_LOD_RANGE;
    const shadow = near < this.shadowRange;
    const draws = quad.draws;
    for (let i = 0; i < draws.length; i++) {
      const d = draws[i];
      if (d.fine && d.coarse) {
        const want = far ? d.coarse : d.fine;
        if (d.mesh.geometry !== want) d.mesh.geometry = want;
      }
      const cast = d.canCast && shadow;
      if (d.mesh.castShadow !== cast) d.mesh.castShadow = cast;
    }
  }

  private addDraw(quad: PropQuad, draw: PropDraw, instances: number, parts: number, bytes: number) {
    quad.draws.push(draw);
    quad.group.add(draw.mesh);
    const tile = quad.tile;
    tile.draws++;
    tile.instances += instances;
    tile.parts += parts;
    tile.bytes += bytes;
    this.totals.draws++;
    this.totals.instances += instances;
    this.totals.parts += parts;
    this.totals.bytes += bytes;
    this.applyQuad(quad);
  }

  /**
   * A tile's props as loader jobs: sort every prop into its quarter, then per quarter fill the
   * canopy instances and bake each furniture batch in jobs of their own (a slice at a time when
   * big). Each `yield` ends one job.
   */
  private *build(tile: PropTile, data: TileProps, x0: number, z0: number, size: number): Generator<void, void, void> {
    const half = size / 2;
    const work: QuadWork[] = [];
    for (let k = 0; k < 4; k++) work.push({ trees: [], cast: [], soft: [] });
    const quarter = (x: number, z: number) => {
      const qx = Math.min(1, Math.max(0, Math.floor((x - x0) / half)));
      const qz = Math.min(1, Math.max(0, Math.floor((z - z0) / half)));
      return work[qz * 2 + qx];
    };
    const trees = data.trees;
    if (trees) for (let i = 0; i < trees.count; i++) quarter(trees.x[i], trees.z[i]).trees.push(i);
    const furniture = (list: PropPoints | undefined, geo: GeoInfo, color: THREE.Color, glow: boolean) => {
      if (!list) return;
      const r8 = Math.round(color.r * 255), g8 = Math.round(color.g * 255), b8 = Math.round(color.b * 255);
      for (let i = 0; i < list.count; i++) {
        const x = list.x[i], z = list.z[i];
        const q = quarter(x, z);
        (glow ? q.soft : q.cast).push({ geo, r8, g8, b8, glow, x, y: list.y[i], z, yaw: list.r[i], scale: ONE });
      }
    };
    // Signals, lamp poles, hydrants and bins share the shadow-casting batch; the lamp glass rides
    // in the no-shadow batch whose vertices carry the night glow.
    furniture(data.signals, this.signal, SIGNAL_COLOR, false);
    furniture(data.lamps, this.pole, POLE_COLOR, false);
    furniture(data.lamps, this.luminaire, POLE_COLOR, true);
    furniture(data.hydrants, this.hydrant, HYDRANT_COLOR, false);
    furniture(data.bins, this.bin, BIN_COLOR, false);
    // Park furniture and play equipment: kits scaled by the build's size, baked with the lamps and bins.
    const park = data.parkProps;
    if (park) {
      for (let i = 0; i + 5 < park.length; i += 6) {
        const kind = park[i], x = park[i + 1], y = park[i + 2], z = park[i + 3], yaw = park[i + 4], s = park[i + 5];
        const parts = parkPropParts(kind, s);
        if (!parts) continue;
        const q = quarter(x, z);
        const scale = parkPropScale(kind, s);
        for (const part of parts) {
          let geo = this.kits.get(part.geo);
          if (!geo) {
            geo = this.info(part.geo);
            this.kits.set(part.geo, geo);
          }
          const c = part.color;
          (part.glow ? q.soft : q.cast).push({
            geo, r8: Math.round(c.r * 255), g8: Math.round(c.g * 255), b8: Math.round(c.b * 255), glow: part.glow, x, y, z, yaw, scale,
          });
        }
      }
    }

    for (let k = 0; k < 4; k++) {
      const w = work[k];
      if (!w.trees.length && !w.cast.length && !w.soft.length) continue;
      const quad: PropQuad = {
        tile,
        x: x0 + ((k & 1) + 0.5) * half,
        z: z0 + ((k >> 1) + 0.5) * half,
        group: new THREE.Group(),
        draws: [],
      };
      tile.quads.push(quad);
      tile.group.add(quad.group);
      this.quads.push(quad);
      this.applyQuad(quad);
      if (w.trees.length && trees) {
        yield;
        yield* this.plant(quad, trees, w.trees);
      }
      if (w.cast.length) {
        yield;
        yield* this.bake(quad, w.cast, this.castingMaterial, true);
      }
      if (w.soft.length) {
        yield;
        yield* this.bake(quad, w.soft, this.softMaterial, false);
      }
    }
  }

  /** A quarter's canopy: trunks, firs and leafy crowns as three instanced draws. */
  private *plant(quad: PropQuad, trees: TreePoints, list: number[]): Generator<void, void, void> {
    let trunkCount = 0;
    let firCount = 0;
    let leafyCount = 0;
    for (const i of list) {
      const t = trees.t[i];
      if (t === 2) leafyCount++;
      else if (t === 1) { trunkCount++; firCount++; } else { trunkCount++; leafyCount++; }
    }
    const trunks = trunkCount ? new THREE.InstancedMesh(this.trunkFine, this.trunkMaterial, trunkCount) : null;
    const firs = firCount ? new THREE.InstancedMesh(this.firFine, this.toon, firCount) : null;
    const leafy = leafyCount ? new THREE.InstancedMesh(this.leafFine, this.toon, leafyCount) : null;
    let ti = 0;
    let fi = 0;
    let li = 0;
    let done = 0;
    for (const i of list) {
      const x = trees.x[i], y = trees.y[i], z = trees.z[i], s = trees.s[i], r = trees.r[i];
      const cls = trees.c[i];
      const c = cls === NO_CLASS ? undefined : cls;
      const shade = 0.9 + ((r * 977) % 1) * 0.2;
      const t = trees.t[i];
      if (t === 2) {
        // A shrub: no trunk, a squat bush standing on the ground.
        const crown = 2 * s;
        leafy!.setMatrixAt(li, at(x, y - 0.02, z, r, _scale.set(crown, crown * 0.8, crown)));
        leafy!.setColorAt(li++, _color.copy(LEAF_COLORS[c ?? 5] ?? LEAF_COLORS[5]!).multiplyScalar(shade));
      } else if (t === 1) {
        const h = 7 + s * 7;
        const needle = c ? NEEDLE_COLORS[c] : null;
        trunks!.setMatrixAt(ti++, at(x, y - 0.2, z, r, _scale.set(0.9, 1.6 * s, 0.9)));
        firs!.setMatrixAt(fi, at(x, y + 1.2, z, r, _scale.set(1.9 * s, h / 2.4, 1.9 * s)));
        firs!.setColorAt(fi++, needle ? _color.copy(needle).multiplyScalar(shade) : _color.setHSL(0.36 + (r % 0.3) * 0.1, 0.32, 0.17 + (s - 0.75) * 0.06));
      } else {
        const trunkH = 2.2 * s;
        const crown = 3.6 * s;
        const pick = (r * 1000) % 1;
        const leaf = c ? LEAF_COLORS[c] : null;
        trunks!.setMatrixAt(ti++, at(x, y - 0.2, z, r, _scale.set(s, trunkH, s)));
        leafy!.setMatrixAt(li, at(x, y + trunkH - 0.4, z, r, _scale.set(crown, crown * 0.95, crown)));
        leafy!.setColorAt(li++, leaf
          ? _color.copy(leaf).multiplyScalar(shade)
          : pick < 0.16 ? AUTUMN[Math.floor(pick * 18.75) % AUTUMN.length] : _color.setHSL(0.24 + pick * 0.05, 0.42, 0.27 + (s - 0.75) * 0.08));
      }
      if (++done % TREE_SLICE === 0) yield;
    }
    const add = (mesh: THREE.InstancedMesh | null, fine: THREE.BufferGeometry, coarse: THREE.BufferGeometry) => {
      if (!mesh) return;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.computeBoundingSphere();
      const bytes = mesh.instanceMatrix.array.byteLength + (mesh.instanceColor ? mesh.instanceColor.array.byteLength : 0);
      this.addDraw(quad, { mesh, fine, coarse, canCast: true }, mesh.count, 0, bytes);
    };
    add(trunks, this.trunkFine, this.trunkCoarse);
    add(firs, this.firFine, this.firCoarse);
    add(leafy, this.leafFine, this.leafCoarse);
  }

  /** A quarter's furniture batch baked into one mesh, BAKE_SLICE vertices per job. */
  private *bake(quad: PropQuad, parts: BakePart[], material: THREE.Material, shadow: boolean): Generator<void, void, void> {
    const bake = new Bake(parts);
    while (!bake.step(BAKE_SLICE)) yield;
    this.addDraw(quad, { mesh: bake.mesh(material, shadow), canCast: shadow }, 0, parts.length, bake.bytes);
  }
}
