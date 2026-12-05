import * as THREE from 'three';
import { flatMaterial, instancedDepth } from './materials';
import { coloured, sceneryTemplates, SCENERY_CELL, type SceneryView, type Template, type TemplateKind } from './scenerykit';
import { viewOf } from './tables';

/** Props (trees, lights, signals) are sub-pixel well before this; their cells switch off past it. */
const PROP_RANGE = 950;
/**
 * The shadow map only covers 240 m around the car, so a prop cell beyond this contributes no
 * shadow; switching its casters off saves a shadow draw and its instances every frame.
 */
const PROP_SHADOW_RANGE = 240;
/** Past this distance from a cell's near edge the canopy swaps to its cheap silhouette. */
const TREE_LOD_RANGE = 420;

const LAMP_GLOW = new THREE.Color('#ffc978'); // sodium-ish warm white
const LAMP_GLOW_INTENSITY = 1.6;

/** A cell's state bits: the canopy draws its silhouette, the props cast shadows. */
const COARSE = 2;
const CAST = 1;
/** Past PROP_RANGE: the cell's instances are in no draw. */
const HIDDEN = -1;
/** Distances are a few ulps off; a camera this close to a band edge re-checks every frame. */
const BAND_EPSILON = 1e-6;

/** Every loaded instance of one template, split into draws by cell state. */
interface TemplateDraw {
  template: Template;
  coloured: boolean;
  /** Indexed by `COARSE | CAST`; built on first use. */
  buckets: (Bucket | undefined)[];
}

/**
 * One instanced draw: the instances of one template in every cell that shares its LOD and shadow
 * state, copied back to back. It is rebuilt when a cell joins or leaves.
 */
interface Bucket {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  cast: boolean;
  coloured: boolean;
  runs: Run[];
  mesh: THREE.InstancedMesh | null;
  dirty: boolean;
}

/** A cell's instances of one template, and the draw they are in. */
interface Run {
  draw: TemplateDraw;
  matrix: Float32Array;
  /** Coloured templates only; null when the tile carries no colours (drawn white). */
  color: Float32Array | null;
  count: number;
  bucket: Bucket | null;
}

interface Cell {
  x: number;
  z: number;
  runs: Run[];
  /** HIDDEN, or COARSE | CAST bits. */
  state: number;
}

/**
 * Trees, signals, lights, hydrants, bins and park kits, as the map build placed them
 * (scripts/lib/scenery.ts) per 300 m prop cell. Cells arrive and leave with the stream tile holding
 * their centre. Each cell is culled, LOD-switched and shadowed as one: cells beyond PROP_RANGE
 * switch off, casters stop casting past the shadow range, and canopy swaps to a cheap silhouette
 * away from the car. The draws merge across cells: one instanced draw per template and cell state,
 * whose instance list changes only when a cell crosses a band.
 */
export class Scenery {
  readonly group = new THREE.Group();
  private readonly templates = new Map<number, TemplateDraw[]>();
  private readonly materials: Record<TemplateKind, THREE.Material>;
  /** Luminaire glass: its emissive is the night glow (see setNight). */
  private readonly glow: THREE.MeshToonMaterial;
  private readonly cells: Cell[] = [];
  private readonly byTile = new Map<string, Cell[]>();
  private readonly dirty: Bucket[] = [];
  /** Props farther than this from the taxi stop casting shadows (the shadow box is smaller on phones). */
  private shadowRange = PROP_SHADOW_RANGE;
  /** Where the cell states were last worked out, and how far the camera may move from there before any cell changes band. */
  private atX = 0;
  private atZ = 0;
  private slack = -1;

  constructor(gradient: THREE.Texture) {
    this.group.matrixAutoUpdate = false; // never moves
    this.glow = flatMaterial(gradient);
    this.materials = {
      trunk: new THREE.MeshLambertMaterial({ color: '#4a3a2c' }),
      canopy: new THREE.MeshToonMaterial({ gradientMap: gradient }),
      cast: flatMaterial(gradient),
      glow: this.glow,
    };
  }

  /**
   * Add a stream tile's cells. Its scenery sections are copied out of the tile buffer (a few
   * tens of KB) and kept: the merged draws copy them again whenever a cell changes band. New cells
   * draw fine and casting until the next update places them.
   */
  add(tile: string, bin: ArrayBuffer, base: number, view: SceneryView) {
    if (this.byTile.has(tile)) return;
    const own = (b: SceneryView['matrix']) => viewOf<Float32Array>(bin.slice(base + b.offset, base + b.offset + b.length * 4), 0, { ...b, offset: 0 });
    const matrix = own(view.matrix);
    const color = view.color ? own(view.color) : null;
    let m = 0;
    let c = 0;
    const cells: Cell[] = [];
    for (const cellView of view.cells) {
      const cell: Cell = { x: cellView.x, z: cellView.z, runs: [], state: HIDDEN };
      for (const { group, count } of cellView.groups) {
        const runMatrix = matrix.subarray(m * 16, (m + count) * 16);
        m += count;
        let runColor: Float32Array | null = null;
        if (coloured(group) && color) {
          runColor = color.subarray(c * 3, (c + count) * 3);
          c += count;
        }
        let draws = this.templates.get(group);
        if (!draws) {
          const tinted = coloured(group);
          draws = sceneryTemplates(group).map((template) => ({ template, coloured: tinted, buckets: [] }));
          this.templates.set(group, draws);
        }
        for (const draw of draws) cell.runs.push({ draw, matrix: runMatrix, color: runColor, count, bucket: null });
      }
      this.move(cell, CAST);
      cells.push(cell);
      this.cells.push(cell);
    }
    this.byTile.set(tile, cells);
    this.slack = -1;
    this.flush();
  }

  /** Drop a released tile's cells from the draws (the templates and draws stay). */
  remove(tile: string) {
    const cells = this.byTile.get(tile);
    if (!cells) return;
    this.byTile.delete(tile);
    for (const cell of cells) {
      this.move(cell, HIDDEN);
      this.cells.splice(this.cells.indexOf(cell), 1);
    }
    this.flush();
  }

  /**
   * Place every cell by its distance from the camera. Each band edge is a 1-Lipschitz distance,
   * so while the camera stays within the nearest edge's slack of the last placement no cell can
   * change state, and the frame skips the loop.
   */
  update(camera: THREE.Vector3) {
    if (Math.hypot(camera.x - this.atX, camera.z - this.atZ) < this.slack) return;
    const half = SCENERY_CELL / 2;
    let slack = Infinity;
    for (const cell of this.cells) {
      const d = Math.hypot(cell.x - camera.x, cell.z - camera.z);
      if (d >= PROP_RANGE) {
        this.move(cell, HIDDEN);
        slack = Math.min(slack, d - PROP_RANGE);
        continue;
      }
      const dx = Math.max(Math.abs(cell.x - camera.x) - half, 0);
      const dz = Math.max(Math.abs(cell.z - camera.z) - half, 0);
      const near = Math.hypot(dx, dz);
      this.move(cell, (near > TREE_LOD_RANGE ? COARSE : 0) | (near < this.shadowRange ? CAST : 0));
      slack = Math.min(slack, PROP_RANGE - d, Math.abs(near - TREE_LOD_RANGE), Math.abs(near - this.shadowRange));
    }
    this.atX = camera.x;
    this.atZ = camera.z;
    this.slack = slack - BAND_EPSILON;
    this.flush();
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

  /** Move a cell's runs to the draws of its new state. */
  private move(cell: Cell, state: number) {
    if (cell.state === state) return;
    cell.state = state;
    for (const run of cell.runs) {
      const next = state === HIDDEN ? null : this.bucket(run.draw, state);
      if (run.bucket === next) continue;
      if (run.bucket) {
        run.bucket.runs.splice(run.bucket.runs.indexOf(run), 1);
        this.touch(run.bucket);
      }
      if (next) {
        next.runs.push(run);
        this.touch(next);
      }
      run.bucket = next;
    }
  }

  /** The draw a template's instances go to in a cell state: furniture has no silhouette, glass never casts. */
  private bucket(draw: TemplateDraw, state: number): Bucket {
    const { template } = draw;
    const coarse = (state & COARSE) && template.coarse ? COARSE : 0;
    const cast = (state & CAST) && template.kind !== 'glow' ? CAST : 0;
    const key = coarse | cast;
    return (draw.buckets[key] ??= {
      geometry: coarse ? template.coarse! : template.fine,
      material: this.materials[template.kind],
      cast: cast !== 0,
      coloured: draw.coloured,
      runs: [],
      mesh: null,
      dirty: false,
    });
  }

  private touch(bucket: Bucket) {
    if (bucket.dirty) return;
    bucket.dirty = true;
    this.dirty.push(bucket);
  }

  /** Rewrite the instance lists of the draws whose cells changed; the GPU takes them at the next render. */
  private flush() {
    for (const bucket of this.dirty) {
      bucket.dirty = false;
      let n = 0;
      for (const run of bucket.runs) n += run.count;
      let mesh = bucket.mesh;
      if (mesh && n > mesh.instanceMatrix.count) {
        this.group.remove(mesh);
        mesh.dispose(); // frees its instance buffers
        mesh = bucket.mesh = null;
      }
      if (n === 0) {
        if (mesh) mesh.visible = false;
        continue;
      }
      // Headroom, so a cell or two joining reuses the buffers.
      mesh ??= bucket.mesh = this.instanced(bucket, Math.ceil(n * 1.5));
      const matrix = mesh.instanceMatrix;
      const color = mesh.instanceColor;
      let i = 0;
      for (const run of bucket.runs) {
        (matrix.array as Float32Array).set(run.matrix, i * 16);
        if (color) {
          const out = color.array as Float32Array;
          if (run.color) out.set(run.color, i * 3);
          else out.fill(1, i * 3, (i + run.count) * 3);
        }
        i += run.count;
      }
      matrix.clearUpdateRanges();
      matrix.addUpdateRange(0, n * 16);
      matrix.needsUpdate = true;
      if (color) {
        color.clearUpdateRanges();
        color.addUpdateRange(0, n * 3);
        color.needsUpdate = true;
      }
      mesh.count = n;
      mesh.visible = true;
    }
    this.dirty.length = 0;
  }

  private instanced(bucket: Bucket, capacity: number): THREE.InstancedMesh {
    // Built empty: the cells' matrices replace the identity fill InstancedMesh would make.
    const mesh = new THREE.InstancedMesh(bucket.geometry, bucket.material, 0);
    mesh.instanceMatrix = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 16), 16).setUsage(THREE.DynamicDrawUsage);
    if (bucket.coloured) mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(THREE.DynamicDrawUsage);
    mesh.customDepthMaterial = instancedDepth(mesh);
    mesh.castShadow = bucket.cast;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    // The instances ring the camera across many cells: no one bound is worth testing.
    mesh.frustumCulled = false;
    this.group.add(mesh);
    return mesh;
  }
}
