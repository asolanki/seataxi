import * as THREE from 'three';
import { flatMaterial, instancedDepth } from './materials';
import { coloured, Group, PROP_RANGE, propRange, sceneryInstances, sceneryTemplates, SCENERY_BLOCK, SCENERY_CELL, type SceneryView, type Template, type TemplateKind } from './scenerykit';

/**
 * The shadow map only covers 240 m around the car, so a prop cell beyond this contributes no
 * shadow; switching its casters off saves a shadow draw and its instances every frame.
 */
const PROP_SHADOW_RANGE = 240;
/** Where canopy leaves its full detail and where the coarse clusters give way to the far silhouettes (m from a block's near edge; each tier sets its own: setTreeDetail). */
const TREE_LOD_RANGE = 200;
const TREE_FAR_RANGE = 400;
/** A kit batch's first capacity: instances, vertices and indices (it doubles as it fills). */
const BATCH_INSTANCES = 4096;
const BATCH_VERTICES = 32768;

const LAMP_GLOW = new THREE.Color('#ffc978'); // sodium-ish warm white
const LAMP_GLOW_INTENSITY = 1.6;
/** Distances are a few ulps off; a camera this close to a band edge re-checks every frame. */
const BAND_EPSILON = 1e-6;
/** A knocked prop's instance stands this close (m, horizontally) to where the taxi hit it. */
const HIDE_REACH = 0.5;
/** What a hidden instance draws: nothing (every vertex at one point). */
const GONE = new THREE.Matrix4().makeScale(0, 0, 0).elements;

/** A run's state bits: the canopy draws its coarse clusters or its far silhouette, the props cast shadows. */
const FAR = 4;
const COARSE = 2;
const CAST = 1;
/** Out of range: the run's instances are in no draw. */
const HIDDEN = -1;
/**
 * The layer casters draw on: only shadow cameras see it (each gets it enabled), so a casting
 * cell's instances reach the camera through the camera draws and the shadow map through its own.
 */
const SHADOW_ONLY = 1;

/** One cell's instances of a park or street kit (`Group.Park`/`Group.Street` + key): 16 floats each. */
export interface KitRun {
  group: number;
  matrix: Float32Array;
  count: number;
}
const NO_KITS: readonly KitRun[] = [];

/** Every loaded instance of one template. */
interface TemplateDraw {
  template: Template;
  coloured: boolean;
  /** How far (m) its blocks draw (scenerykit.ts propRange). */
  range: number;
  /** Trees: their merged draws (what the camera sees), fine, coarse and far. */
  merged: [Merged, Merged | null, Merged | null] | null;
  /** Kits: the batch of their material, and the template's geometry in it and in the shadow batch (-1: never casts). */
  batch: Batch | null;
  geometry: number;
  shadow: number;
}

/**
 * One instanced draw of a tree template's instances across every shown block, for the camera: the
 * blocks in the camera's frustum, back to back. The shadow pass never sees it.
 */
interface Merged {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  coloured: boolean;
  runs: Run[];
  /** Instances of every run, seen or not: what the buffers must hold. */
  total: number;
  mesh: THREE.InstancedMesh | null;
  /** A run joined or left since the last rewrite. */
  dirty: boolean;
}

/**
 * Every kit template of one material (street furniture, park kits, posts) in one batched draw:
 * a run's instances are added as its block comes into range and shown while it is in view, so
 * thirty-odd kits cost one draw call instead of one each. The shadow batch is the same for the
 * shadow map: every kit of the casting cells, all shown, in one shadow-only draw.
 */
interface Batch {
  material: THREE.Material;
  /** Drawn only into the shadow map (SHADOW_ONLY), every instance shown. */
  shadow: boolean;
  mesh: THREE.BatchedMesh | null;
  /** Instance ids a run out of range gave back (hidden), reused before the batch grows. */
  free: number[];
  /** Its geometry buffers' size: vertices and indices. */
  vertices: number;
  indices: number;
}

/** A cell's or a block's instances of one template. */
interface Run {
  draw: TemplateDraw;
  matrix: Float32Array;
  /** Coloured templates only; null when the tile carries no colours (drawn white). */
  color: Float32Array | null;
  count: number;
  /** Bounds of every instance of the group in the block (shared by the group's templates). */
  sphere: THREE.Sphere;
  /** HIDDEN, or COARSE or FAR | CAST bits. */
  state: number;
  /** The merged draw holding a tree run while its block is shown. */
  merged: Merged | null;
  /** A kit run's instance ids in its batch while it draws: a block's in its material's batch while in range, a cell's in the shadow batch while it casts. */
  ids: Int32Array | null;
  /** In the camera's frustum at the last cull. */
  seen: boolean;
  /**
   * A cell's tree or post run's shadow-map draw (on SHADOW_ONLY, culled by three against the
   * shadow camera), in the group while the cell casts; null for blocks, kits (they cast through the
   * shadow batch) and templates that never cast.
   */
  caster: THREE.InstancedMesh | null;
  /** In the camera's draws: a block's run. A cell's runs only cast. */
  camera: boolean;
}

interface Cell {
  x: number;
  z: number;
  /** Half its side (m): a prop cell's (its runs cast shadows), or a block's (its runs are drawn). */
  half: number;
  runs: Run[];
}

const _matrix = new THREE.Matrix4();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
/** No template stands wider than this from its instance's origin (m), for the segment test's cell and instance rejection. */
const TEMPLATE_REACH = 15;

/** Whether the segment from `a` to `b` passes through `box` (the slab test, clipped to the segment). */
function segmentHitsBox(a: THREE.Vector3, b: THREE.Vector3, box: THREE.Box3): boolean {
  let t0 = 0, t1 = 1;
  for (const axis of ['x', 'y', 'z'] as const) {
    const d = b[axis] - a[axis];
    const lo = box.min[axis], hi = box.max[axis];
    if (Math.abs(d) < 1e-9) {
      if (a[axis] < lo || a[axis] > hi) return false;
      continue;
    }
    let ta = (lo - a[axis]) / d, tb = (hi - a[axis]) / d;
    if (ta > tb) [ta, tb] = [tb, ta];
    t0 = Math.max(t0, ta);
    t1 = Math.min(t1, tb);
    if (t0 > t1) return false;
  }
  return true;
}

/**
 * Trees, signals, lights, hydrants, bins, park kits and street furniture, as the map build placed
 * them (scripts/lib/scenery.ts) per 300 m prop cell. Cells arrive and leave with the stream tile
 * holding their centre. The camera draws each cell by SCENERY_BLOCK blocks, each culled, ranged
 * and LOD-switched on its own: a block switches off past PROP_RANGE, a kit's past its own range
 * (scenerykit.ts propRange), and canopy swaps to cheap silhouettes away from the car. The cells
 * keep the shadow casters, which stop casting past the shadow range. Blocks are only re-placed
 * when the camera may have crossed one of those bands.
 *
 * Every shown block's trees merge into one camera draw per template and LOD, rewritten (from the
 * first block that changed) only when its set of blocks in view changes; every kit of one
 * material is one batched draw, its blocks' instances shown and hidden as they come into view.
 * Each block's bounds are tested against the camera's frustum here. Casting cells keep one
 * shadow-only mesh per tree template, in the scene only while they cast, and their kits join one
 * shadow-only batch.
 */
export class Scenery {
  readonly group = new THREE.Group();
  private readonly templates = new Map<number, TemplateDraw[]>();
  private readonly materials: Record<TemplateKind, THREE.Material>;
  /** Luminaire glass: its emissive is the night glow (see setNight). */
  private readonly glow: THREE.MeshToonMaterial;
  private readonly cells: Cell[] = [];
  private readonly byTile = new Map<string, Cell[]>();
  /** Each resident tile's park and street kits, cell by cell and group by group (Surroundings makes them physical). */
  private readonly kitsByTile = new Map<string, KitRun[]>();
  private readonly merged: Merged[] = [];
  private readonly batches: Partial<Record<TemplateKind, Batch>> = {};
  /** Every casting cell's kits, for the shadow map. */
  private shadowBatch: Batch | null = null;
  /** Kit runs in range: the ones culled against the frustum. */
  private readonly batched = new Set<Run>();
  /** A kit run came into range since the last cull. */
  private batchDirty = false;
  /** Props farther than this from the taxi stop casting shadows (the shadow box is smaller on phones). */
  private shadowRange = PROP_SHADOW_RANGE;
  /** Where canopy leaves its full detail, and where past that the far silhouettes take over from the coarse clusters. */
  private treeRange = TREE_LOD_RANGE;
  private treeFar = TREE_FAR_RANGE;
  /** Kits draw to this share of their range (the tier's). */
  private kitScale = 1;
  /** Per group: its templates' reach (m) from an instance's origin at scale 1. */
  private readonly reaches = new Map<number, number>();
  /** Where the cells were last placed, and how far the camera may move from there before any block changes band. */
  private atX = 0;
  private atZ = 0;
  private slack = -1;
  /** The camera's view-projection at the last cull, and its frustum (the renderer builds the same one). */
  private readonly screen = new THREE.Matrix4();
  private readonly lastScreen = new THREE.Matrix4().makeScale(0, 0, 0);
  /** Until the first update every block counts as in view, as three draws every new mesh at first. */
  private readonly frustum = new THREE.Frustum();
  /** Some merged draw's runs changed since the last rewrite. */
  private dirty = false;
  /** SHADOW_ONLY is enabled on the scene's shadow cameras (at the first tile, the group being in the scene by then). */
  private shadowLayer = false;

  constructor(gradient: THREE.Texture) {
    this.group.matrixAutoUpdate = false; // never moves
    for (const plane of this.frustum.planes) plane.normal.set(0, 0, 0); // every sphere passes
    this.glow = flatMaterial(gradient);
    this.materials = {
      trunk: new THREE.MeshLambertMaterial({ color: '#4a3a2c' }),
      canopy: new THREE.MeshToonMaterial({ gradientMap: gradient }),
      cast: flatMaterial(gradient),
      glow: this.glow,
    };
  }

  /**
   * Add a stream tile's cells. Its poses become instance matrices (a few hundred KB) kept for
   * the tile's life, each run ordered by block in place: the camera draws copy them again as
   * blocks come into view. New blocks draw fine and new cells cast until the next update
   * places them.
   */
  add(tile: string, bin: ArrayBuffer, base: number, view: SceneryView) {
    if (this.byTile.has(tile)) return;
    if (!this.shadowLayer) {
      this.shadowLayer = true;
      this.group.parent?.traverse((o) => {
        if ('shadow' in o && o.shadow instanceof THREE.LightShadow) o.shadow.camera.layers.enable(SHADOW_ONLY);
      });
    }
    const kits: KitRun[] = [];
    const { matrix, color } = sceneryInstances(bin, base, view);
    let m = 0;
    let c = 0;
    const cells: Cell[] = [];
    for (const cellView of view.cells) {
      const cell: Cell = { x: cellView.x, z: cellView.z, half: SCENERY_CELL / 2, runs: [] };
      cells.push(cell);
      /** The cell's blocks (row-major from its low corner), made as a group needs them. */
      const blocks: Cell[] = [];
      for (const { group, count, sphere } of cellView.groups) {
        const bounds = new THREE.Sphere(new THREE.Vector3(sphere[0], sphere[1], sphere[2]), sphere[3]);
        const runMatrix = matrix.subarray(m * 16, (m + count) * 16);
        m += count;
        let runColor: Float32Array | null = null;
        if (coloured(group) && color) {
          runColor = color.subarray(c * 3, (c + count) * 3);
          c += count;
        }
        let draws = this.templates.get(group);
        if (!draws) {
          const range = propRange(group);
          draws = sceneryTemplates(group).map((template) => this.templateDraw(template, coloured(group), range));
          this.templates.set(group, draws);
        }
        for (const draw of draws) {
          if (draw.template.kind === 'glow') continue;
          const run = this.run(draw, runMatrix, runColor, count, bounds, false);
          if (!draw.batch) run.caster = this.caster(run);
          cell.runs.push(run);
        }
        for (const b of this.split(cell, group, runMatrix, runColor, count)) {
          let block = blocks[b.index];
          if (!block) {
            block = blocks[b.index] = { x: b.x, z: b.z, half: SCENERY_BLOCK / 2, runs: [] };
            cells.push(block);
          }
          const blockMatrix = runMatrix.subarray(b.from * 16, (b.from + b.count) * 16);
          const blockColor = runColor ? runColor.subarray(b.from * 3, (b.from + b.count) * 3) : null;
          for (const draw of draws) block.runs.push(this.run(draw, blockMatrix, blockColor, b.count, b.sphere, true));
        }
        if (group >= Group.Park) kits.push({ group, matrix: runMatrix, count });
      }
    }
    for (const cell of cells) {
      for (const run of cell.runs) this.move(run, CAST);
      this.cells.push(cell);
    }
    this.byTile.set(tile, cells);
    if (kits.length) this.kitsByTile.set(tile, kits);
    this.slack = -1;
    this.rewrite(false);
  }

  private run(draw: TemplateDraw, matrix: Float32Array, color: Float32Array | null, count: number, sphere: THREE.Sphere, camera: boolean): Run {
    return { draw, matrix, color, count, sphere, state: HIDDEN, merged: null, ids: null, seen: false, caster: null, camera };
  }

  /**
   * Order a cell's run (in place: the tile's copy) by SCENERY_BLOCK block, and bound each block's
   * instances: their origins' box grown by the largest instance's reach.
   */
  private split(cell: Cell, group: number, matrix: Float32Array, color: Float32Array | null, count: number) {
    const side = Math.ceil((cell.half * 2) / SCENERY_BLOCK);
    const x0 = cell.x - cell.half, z0 = cell.z - cell.half;
    const index = new Uint8Array(count);
    const starts = new Uint32Array(side * side + 1);
    for (let i = 0; i < count; i++) {
      const bx = Math.min(side - 1, Math.max(0, Math.floor((matrix[i * 16 + 12] - x0) / SCENERY_BLOCK)));
      const bz = Math.min(side - 1, Math.max(0, Math.floor((matrix[i * 16 + 14] - z0) / SCENERY_BLOCK)));
      index[i] = bz * side + bx;
      starts[index[i] + 1]++;
    }
    for (let b = 0; b < side * side; b++) starts[b + 1] += starts[b];
    const fromMatrix = matrix.slice();
    const fromColor = color?.slice();
    const next = starts.slice();
    for (let i = 0; i < count; i++) {
      const k = next[index[i]]++;
      matrix.set(fromMatrix.subarray(i * 16, i * 16 + 16), k * 16);
      if (color && fromColor) color.set(fromColor.subarray(i * 3, i * 3 + 3), k * 3);
    }
    let reach = this.reaches.get(group);
    if (reach === undefined) {
      reach = 0;
      for (const { template } of this.templates.get(group)!) {
        template.fine.computeBoundingSphere();
        const s = template.fine.boundingSphere!;
        reach = Math.max(reach, s.radius + s.center.length());
      }
      this.reaches.set(group, reach);
    }
    const blocks: { index: number; x: number; z: number; from: number; count: number; sphere: THREE.Sphere }[] = [];
    for (let b = 0; b < side * side; b++) {
      const from = starts[b], n = starts[b + 1] - from;
      if (!n) continue;
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      let grow = 0;
      for (let i = from; i < from + n; i++) {
        const e = matrix.subarray(i * 16, i * 16 + 16);
        for (let a = 0; a < 3; a++) {
          lo[a] = Math.min(lo[a], e[12 + a]);
          hi[a] = Math.max(hi[a], e[12 + a]);
        }
        grow = Math.max(grow, Math.hypot(e[0], e[1], e[2]), Math.hypot(e[4], e[5], e[6]), Math.hypot(e[8], e[9], e[10]));
      }
      const sphere = new THREE.Sphere(
        new THREE.Vector3((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2),
        Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2 + grow * reach,
      );
      blocks.push({ index: b, x: x0 + ((b % side) + 0.5) * SCENERY_BLOCK, z: z0 + (Math.floor(b / side) + 0.5) * SCENERY_BLOCK, from, count: n, sphere });
    }
    return blocks;
  }

  /** Drop a released tile's cells and their casters (the templates, merged draws and batches stay). */
  remove(tile: string) {
    const cells = this.byTile.get(tile);
    if (!cells) return;
    this.byTile.delete(tile);
    this.kitsByTile.delete(tile);
    for (const cell of cells) {
      for (const run of cell.runs) {
        this.move(run, HIDDEN);
        if (!run.caster) continue;
        this.group.remove(run.caster);
        run.caster.dispose(); // frees its instance buffers
      }
      this.cells.splice(this.cells.indexOf(cell), 1);
    }
    this.rewrite(false);
  }

  /**
   * Place the blocks by distance (only when the camera may have crossed a band edge: each edge is a
   * 1-Lipschitz distance, so within the nearest edge's slack of the last placement no block can
   * change band), then cull the camera draws' blocks against the camera's frustum. Call after the
   * camera's last change of the frame.
   */
  update(camera: THREE.Camera) {
    const { x, z } = camera.position;
    if (!(Math.hypot(x - this.atX, z - this.atZ) < this.slack)) this.place(x, z);
    // The renderer does the same before it culls; done here, the frustum is the one it will use.
    camera.updateMatrixWorld();
    this.screen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const moved = !this.screen.equals(this.lastScreen);
    if (moved) {
      this.lastScreen.copy(this.screen);
      this.frustum.setFromProjectionMatrix(this.screen, THREE.WebGLCoordinateSystem, camera.reversedDepth);
    }
    this.rewrite(moved);
  }

  /** 0 = day, 1 = night: the luminaire glass glows. */
  setNight(n: number) {
    this.glow.emissive.copy(LAMP_GLOW).multiplyScalar(n * LAMP_GLOW_INTENSITY);
  }

  setShadowRange(m: number) {
    if (m === this.shadowRange) return;
    this.shadowRange = m;
    this.slack = -1;
  }

  /**
   * The park and street kits standing in a resident tile: per cell and group, its instances'
   * matrices (block order, stable for the tile's data). A knocked instance's matrix reads zero
   * (hide), so read them as the tile arrives.
   */
  kits(tile: string): readonly KitRun[] {
    return this.kitsByTile.get(tile) ?? NO_KITS;
  }

  /**
   * Hide the instance of `group` standing nearest (x, z), within HIDE_REACH (knocked over:
   * src/breakaway.ts): its matrix goes to zero scale. A tile's runs share one matrix buffer (a
   * cell's casting run and its blocks' camera runs are views of it, and every template of the group
   * reads it: a lamp's pole and its glass), so one write hides it everywhere; each run that draws
   * it is told: merged tree draws rewrite, tree casters re-upload the instance, kit batches take
   * the new matrix for the instance's id. Returns what puts it back, or null when no instance of
   * the group stands there. A tile that leaves meanwhile takes its matrices with it; putting back
   * then does nothing.
   */
  hide(group: number, x: number, z: number): (() => void) | null {
    const draws = this.templates.get(group);
    if (!draws) return null;
    let best = HIDE_REACH;
    let buffer: ArrayBufferLike | null = null;
    let element = -1;
    let owner: Cell | null = null;
    for (const c of this.cells) {
      if (Math.abs(c.x - x) > c.half + HIDE_REACH || Math.abs(c.z - z) > c.half + HIDE_REACH) continue;
      for (const run of c.runs) {
        if (!draws.includes(run.draw)) continue;
        const m = run.matrix;
        for (let i = 0; i < run.count; i++) {
          const d = Math.hypot(m[i * 16 + 12] - x, m[i * 16 + 14] - z);
          if (d < best) {
            best = d;
            buffer = m.buffer;
            element = m.byteOffset / 4 + i * 16;
            owner = c;
          }
        }
      }
    }
    if (!buffer || !owner) return null;
    const store = new Float32Array(buffer, element * 4, 16);
    const saved = store.slice();
    const put = (elements: ArrayLike<number>) => {
      store.set(elements);
      for (const c of this.cells) {
        for (const run of c.runs) {
          const m = run.matrix;
          if (m.buffer !== buffer || !draws.includes(run.draw)) continue;
          const i = (element - m.byteOffset / 4) / 16;
          if (i < 0 || i >= run.count) continue;
          if (run.merged) {
            run.merged.dirty = true;
            this.dirty = true;
          }
          if (run.caster) {
            run.caster.instanceMatrix.addUpdateRange(i * 16, 16);
            run.caster.instanceMatrix.needsUpdate = true;
          }
          if (run.ids) {
            const mesh = (run.camera ? run.draw.batch : this.shadowBatch)?.mesh;
            mesh?.setMatrixAt(run.ids[i], _matrix.fromArray(m, i * 16));
          }
        }
      }
    };
    put(GONE);
    const shown = owner;
    return () => {
      if (this.cells.includes(shown)) put(saved);
    };
  }

  /**
   * Each drawn instance the segment from `a` to `b` passes through (its template's box, in the
   * instance's own frame), as fn(group, x, z) with the instance's position; an instance of a group
   * drawn with several templates (a lamp's pole and glass) can come more than once. Photo mode hides
   * what stands between its lens and the taxi.
   */
  forEachBetween(a: THREE.Vector3, b: THREE.Vector3, fn: (group: number, x: number, z: number) => void): void {
    const groupOf = new Map<TemplateDraw, number>();
    for (const [group, draws] of this.templates) for (const draw of draws) groupOf.set(draw, group);
    const x0 = Math.min(a.x, b.x) - TEMPLATE_REACH, x1 = Math.max(a.x, b.x) + TEMPLATE_REACH;
    const z0 = Math.min(a.z, b.z) - TEMPLATE_REACH, z1 = Math.max(a.z, b.z) + TEMPLATE_REACH;
    for (const cell of this.cells) {
      if (cell.x + cell.half < x0 || cell.x - cell.half > x1 || cell.z + cell.half < z0 || cell.z - cell.half > z1) continue;
      for (const run of cell.runs) {
        if (!run.camera) continue;
        const geo = run.draw.template.fine;
        if (!geo.boundingBox) geo.computeBoundingBox();
        const m = run.matrix;
        for (let i = 0; i < run.count; i++) {
          const e = i * 16;
          const x = m[e + 12], z = m[e + 14];
          // Out of reach, or hidden (zero scale).
          if (x < x0 || x > x1 || z < z0 || z > z1 || (m[e] === 0 && m[e + 1] === 0 && m[e + 2] === 0)) continue;
          _matrix.fromArray(m, e).invert();
          if (segmentHitsBox(_a.copy(a).applyMatrix4(_matrix), _b.copy(b).applyMatrix4(_matrix), geo.boundingBox!)) fn(groupOf.get(run.draw)!, x, z);
        }
      }
    }
  }

  /**
   * Where canopy leaves its full detail and where the far silhouettes take over from the coarse
   * clusters (m from a block's near edge; far <= range skips the coarse band).
   */
  setTreeDetail(range: number, far: number) {
    if (range === this.treeRange && far === this.treeFar) return;
    this.treeRange = range;
    this.treeFar = far;
    this.slack = -1;
  }

  /** Kits draw to this share of their range (scenerykit.ts propRange). */
  setKitRangeScale(scale: number) {
    if (scale === this.kitScale) return;
    this.kitScale = scale;
    this.slack = -1;
  }

  private templateDraw(template: Template, tinted: boolean, range: number): TemplateDraw {
    const material = this.materials[template.kind];
    if (!template.coarse) {
      const batch = (this.batches[template.kind] ??= this.batch(material, false));
      // Luminaire glass never casts.
      const shadow = template.kind === 'glow' ? -1 : this.addGeometry((this.shadowBatch ??= this.batch(material, true)), template.fine);
      return { template, coloured: tinted, range, merged: null, batch, geometry: this.addGeometry(batch, template.fine), shadow };
    }
    const merged = (geometry: THREE.BufferGeometry): Merged => {
      const draw: Merged = { geometry, material, coloured: tinted, runs: [], total: 0, mesh: null, dirty: false };
      this.merged.push(draw);
      return draw;
    };
    return {
      template, coloured: tinted, range, batch: null, geometry: -1, shadow: -1,
      merged: [merged(template.fine), merged(template.coarse), template.far ? merged(template.far) : null],
    };
  }

  private batch(material: THREE.Material, shadow: boolean): Batch {
    return { material, shadow, mesh: null, free: [], vertices: BATCH_VERTICES, indices: BATCH_VERTICES * 2 };
  }

  /** A kit's geometry in a batch, the batch made or grown to hold it. */
  private addGeometry(batch: Batch, geometry: THREE.BufferGeometry): number {
    const vertices = geometry.getAttribute('position').count, indices = geometry.index!.count;
    let mesh = batch.mesh;
    if (!mesh) {
      batch.vertices = Math.max(batch.vertices, vertices);
      batch.indices = Math.max(batch.indices, indices);
      mesh = batch.mesh = new THREE.BatchedMesh(BATCH_INSTANCES, batch.vertices, batch.indices, batch.material);
      // Culled per block here; drawn in the order added (no per-frame sort or bounds scan).
      mesh.perObjectFrustumCulled = false;
      mesh.sortObjects = false;
      mesh.frustumCulled = false;
      mesh.castShadow = batch.shadow;
      mesh.receiveShadow = !batch.shadow;
      if (batch.shadow) mesh.layers.set(SHADOW_ONLY);
      mesh.matrixAutoUpdate = false;
      this.group.add(mesh);
    }
    if (mesh.unusedVertexCount < vertices || mesh.unusedIndexCount < indices) {
      batch.vertices = batch.vertices * 2 + vertices;
      batch.indices = batch.indices * 2 + indices;
      mesh.setGeometrySize(batch.vertices, batch.indices);
    }
    return mesh.addGeometry(geometry);
  }

  private place(x: number, z: number) {
    let slack = Infinity;
    for (const cell of this.cells) {
      const centre = Math.hypot(cell.x - x, cell.z - z);
      if (centre >= PROP_RANGE) {
        for (const run of cell.runs) this.move(run, HIDDEN);
        slack = Math.min(slack, centre - PROP_RANGE);
        continue;
      }
      const near = Math.hypot(Math.max(Math.abs(cell.x - x) - cell.half, 0), Math.max(Math.abs(cell.z - z) - cell.half, 0));
      const band = (near > this.treeFar ? FAR : near > this.treeRange ? COARSE : 0) | (near < this.shadowRange ? CAST : 0);
      slack = Math.min(slack, PROP_RANGE - centre, Math.abs(near - this.treeRange), Math.abs(near - this.treeFar), Math.abs(near - this.shadowRange));
      for (const run of cell.runs) {
        const range = run.draw.batch ? run.draw.range * this.kitScale : run.draw.range;
        if (range < PROP_RANGE) slack = Math.min(slack, Math.abs(near - range));
        this.move(run, near < range ? band : HIDDEN);
      }
    }
    this.atX = x;
    this.atZ = z;
    this.slack = slack - BAND_EPSILON;
  }

  /** Move a run to the camera draws of its new state, and into the shadow map while it casts. */
  private move(run: Run, state: number) {
    if (run.state === state) return;
    run.state = state;
    const { template, merged, batch } = run.draw;
    const coarse = (state & (COARSE | FAR)) !== 0 && !!template.coarse;
    const casts = state !== HIDDEN && (state & CAST) !== 0;
    if (run.caster) {
      // In the group only while it casts: hidden, it would still cost the scene walks every frame.
      if (casts !== (run.caster.parent === this.group)) {
        if (casts) this.group.add(run.caster);
        else this.group.remove(run.caster);
      }
      run.caster.geometry = coarse ? template.coarse! : template.fine;
    }
    if (!run.camera) {
      if (batch && !casts) this.release(run, this.shadowBatch!);
      else if (batch && !run.ids) this.allocate(run, this.shadowBatch!, run.draw.shadow);
      return;
    }
    if (batch) {
      if (state === HIDDEN) this.release(run, batch);
      else if (!run.ids) this.allocate(run, batch, run.draw.geometry);
      return;
    }
    const next = state === HIDDEN ? null : merged![!coarse ? 0 : (state & FAR) && merged![2] ? 2 : 1];
    if (run.merged === next) return;
    if (run.merged) {
      run.merged.runs.splice(run.merged.runs.indexOf(run), 1);
      run.merged.total -= run.count;
      run.merged.dirty = true;
    }
    if (next) {
      next.runs.push(run);
      next.total += run.count;
      next.dirty = true;
    }
    run.merged = next;
    this.dirty = true;
  }

  /**
   * A kit run comes into range or starts casting: its instances join the batch, a camera batch's
   * hidden until the next cull sees them.
   */
  private allocate(run: Run, batch: Batch, geometry: number) {
    const mesh = batch.mesh!;
    const room = mesh.maxInstanceCount - mesh.instanceCount + batch.free.length;
    if (room < run.count) mesh.setInstanceCount(mesh.maxInstanceCount * 2 + run.count);
    const ids = new Int32Array(run.count);
    for (let i = 0; i < run.count; i++) {
      const reused = batch.free.pop();
      const id = reused ?? mesh.addInstance(geometry);
      if (reused !== undefined) mesh.setGeometryIdAt(id, geometry);
      mesh.setMatrixAt(id, _matrix.fromArray(run.matrix, i * 16));
      mesh.setVisibleAt(id, batch.shadow);
      ids[i] = id;
    }
    run.ids = ids;
    if (batch.shadow) return;
    run.seen = false;
    this.batched.add(run);
    this.batchDirty = true;
  }

  /** A kit run leaves range or stops casting: its instances are hidden and their ids kept for the next run (deleting them would re-sort the batch's free list per add). */
  private release(run: Run, batch: Batch) {
    if (!run.ids) return;
    for (const id of run.ids) {
      batch.mesh!.setVisibleAt(id, false);
      batch.free.push(id);
    }
    run.ids = null;
    run.seen = false;
    this.batched.delete(run);
  }

  /** A cell's shadow-map draw of one template: its instances as they are, culled by three; in the group while the cell casts. */
  private caster(run: Run): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(run.draw.template.fine, this.materials[run.draw.template.kind], 0);
    mesh.instanceMatrix = new THREE.InstancedBufferAttribute(run.matrix, 16);
    if (run.draw.coloured) mesh.instanceColor = new THREE.InstancedBufferAttribute(run.color ?? new Float32Array(run.count * 3).fill(1), 3);
    mesh.customDepthMaterial = instancedDepth(mesh);
    mesh.count = run.count;
    mesh.boundingSphere = run.sphere;
    mesh.castShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.layers.set(SHADOW_ONLY);
    return mesh;
  }

  /**
   * Bring the camera draws up to date: after a camera change every merged draw and every kit run in
   * range, else the merged draws whose runs changed and the kit runs new in range. A merged draw is
   * rewritten from its first run whose membership or view changed (the GPU takes that range at the
   * next render); a kit run shows or hides its instances in the batch.
   */
  private rewrite(moved: boolean) {
    if (moved || this.batchDirty) {
      for (const run of this.batched) {
        const seen = this.frustum.intersectsSphere(run.sphere);
        if (seen === run.seen) continue;
        run.seen = seen;
        const mesh = run.draw.batch!.mesh!;
        for (const id of run.ids!) mesh.setVisibleAt(id, seen);
      }
      this.batchDirty = false;
    }
    if (!moved && !this.dirty) return;
    for (const draw of this.merged) {
      if (!moved && !draw.dirty) continue;
      const full = draw.dirty;
      draw.dirty = false;
      let n = 0;
      let from = -1;
      for (const run of draw.runs) {
        const seen = this.frustum.intersectsSphere(run.sphere);
        if (from < 0 && (full || seen !== run.seen)) from = n;
        run.seen = seen;
        if (seen) n += run.count;
      }
      if (from < 0) {
        if (!full) continue;
        from = 0; // every run left
      }
      let mesh = draw.mesh;
      if (mesh && draw.total > mesh.instanceMatrix.count) {
        this.group.remove(mesh);
        mesh.dispose(); // frees its instance buffers
        mesh = draw.mesh = null;
        from = 0;
      }
      if (!mesh && n > 0) {
        // Headroom, so blocks coming back into range reuse the buffers.
        mesh = draw.mesh = this.instanced(draw, Math.ceil(draw.total * 1.5));
        from = 0;
      }
      if (!mesh) continue;
      const matrix = mesh.instanceMatrix;
      const color = mesh.instanceColor;
      let i = 0;
      for (const run of draw.runs) {
        if (!run.seen) continue;
        if (i >= from) {
          (matrix.array as Float32Array).set(run.matrix, i * 16);
          if (color) {
            const out = color.array as Float32Array;
            if (run.color) out.set(run.color, i * 3);
            else out.fill(1, i * 3, (i + run.count) * 3);
          }
        }
        i += run.count;
      }
      if (n > from) {
        matrix.clearUpdateRanges();
        matrix.addUpdateRange(from * 16, (n - from) * 16);
        matrix.needsUpdate = true;
        if (color) {
          color.clearUpdateRanges();
          color.addUpdateRange(from * 3, (n - from) * 3);
          color.needsUpdate = true;
        }
      }
      mesh.count = n;
      mesh.visible = n > 0;
    }
    this.dirty = false;
  }

  private instanced(draw: Merged, capacity: number): THREE.InstancedMesh {
    // Built empty: the blocks' matrices replace the identity fill InstancedMesh would make.
    const mesh = new THREE.InstancedMesh(draw.geometry, draw.material, 0);
    mesh.instanceMatrix = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 16), 16).setUsage(THREE.DynamicDrawUsage);
    if (draw.coloured) mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(THREE.DynamicDrawUsage);
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    // Culled per block above. A fixed bound only orders it among opaque draws (no per-instance scan).
    mesh.frustumCulled = false;
    mesh.boundingSphere = new THREE.Sphere();
    this.group.add(mesh);
    return mesh;
  }
}
