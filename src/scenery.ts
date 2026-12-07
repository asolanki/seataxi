import * as THREE from 'three';
import { flatMaterial, instancedDepth } from './materials';
import { coloured, sceneryTemplates, SCENERY_CELL, type SceneryView, type Template, type TemplateKind } from './scenerykit';
import { viewOf } from './binview';

/** Props (trees, lights, signals) are sub-pixel well before this; their cells switch off past it. */
const PROP_RANGE = 950;
/**
 * The shadow map only covers 240 m around the car, so a prop cell beyond this contributes no
 * shadow; switching its casters off saves a shadow draw and its instances every frame.
 */
const PROP_SHADOW_RANGE = 240;
/** Past this distance from a cell's near edge the canopy swaps to its cheap silhouette (each tier sets its own: setTreeDetail). */
const TREE_LOD_RANGE = 420;
/**
 * The camera draws a cell's trees by blocks this many metres square, each culled and LOD-switched
 * on its own, so full canopy detail can stay near the camera without the whole 300 m cell.
 */
const TREE_BLOCK = 100;

const LAMP_GLOW = new THREE.Color('#ffc978'); // sodium-ish warm white
const LAMP_GLOW_INTENSITY = 1.6;
/** Distances are a few ulps off; a camera this close to a band edge re-checks every frame. */
const BAND_EPSILON = 1e-6;

/** A cell's state bits: the canopy draws its silhouette, the props cast shadows. */
const COARSE = 2;
const CAST = 1;
/** Past PROP_RANGE: the cell's instances are in no draw. */
const HIDDEN = -1;
/**
 * The layer casters draw on: only shadow cameras see it (each gets it enabled), so a casting
 * cell's instances reach the camera through the merged draws and the shadow map through its own.
 */
const SHADOW_ONLY = 1;

/** Every loaded instance of one template. */
interface TemplateDraw {
  template: Template;
  coloured: boolean;
  /** Its merged draws (what the camera sees): fine, then (trees only) coarse and far. */
  merged: [Merged, Merged | null, Merged | null];
}

/**
 * One instanced draw of a template's instances across every shown cell, for the camera: the cells
 * in the camera's frustum, back to back. The shadow pass never sees it.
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

/** A cell's instances of one template. */
interface Run {
  draw: TemplateDraw;
  matrix: Float32Array;
  /** Coloured templates only; null when the tile carries no colours (drawn white). */
  color: Float32Array | null;
  count: number;
  /** Bounds of every instance of the group in the cell (shared by the group's templates). */
  sphere: THREE.Sphere;
  /** The merged draw holding the run while its cell is shown. */
  merged: Merged | null;
  /** In the camera's frustum at the last cull. */
  seen: boolean;
  /**
   * The run's shadow-map draw (on SHADOW_ONLY, culled by three against the shadow camera), shown
   * while the cell casts; null for templates that never cast.
   */
  caster: THREE.InstancedMesh | null;
  /** In the camera's merged draws; false for a cell's tree casters, whose camera runs are its blocks'. */
  camera: boolean;
}

interface Cell {
  x: number;
  z: number;
  /** Half its side (m): a prop cell's, or a tree block's. */
  half: number;
  runs: Run[];
  /** HIDDEN, or COARSE | CAST bits. */
  state: number;
}

/**
 * Trees, signals, lights, hydrants, bins and park kits, as the map build placed them
 * (scripts/lib/scenery.ts) per 300 m prop cell. Cells arrive and leave with the stream tile holding
 * their centre. Each cell is culled, LOD-switched and shadowed as one: cells beyond PROP_RANGE
 * switch off, casters stop casting past the shadow range, and canopy swaps to a cheap silhouette
 * away from the car. Cells are only re-placed when the camera may have crossed one of those bands.
 *
 * Every shown cell's instances merge into one camera draw per template and LOD, holding the cells
 * three would have drawn: each cell's bounds are tested against the camera's frustum here, and a
 * draw's instance list is rewritten (from the first cell that changed) only when its set of cells
 * in view changes. Casting cells also keep one shadow-only mesh per template, which three culls
 * against the shadow camera as before.
 */
export class Scenery {
  readonly group = new THREE.Group();
  private readonly templates = new Map<number, TemplateDraw[]>();
  private readonly materials: Record<TemplateKind, THREE.Material>;
  /** Luminaire glass: its emissive is the night glow (see setNight). */
  private readonly glow: THREE.MeshToonMaterial;
  private readonly cells: Cell[] = [];
  private readonly byTile = new Map<string, Cell[]>();
  private readonly merged: Merged[] = [];
  /** Props farther than this from the taxi stop casting shadows (the shadow box is smaller on phones). */
  private shadowRange = PROP_SHADOW_RANGE;
  /** Where canopy leaves its full detail, and whether past it the tier draws the far silhouettes. */
  private treeRange = TREE_LOD_RANGE;
  private treeFar = false;
  /** Per tree group: its templates' reach (m) from an instance's origin at scale 1. */
  private readonly reaches = new Map<number, number>();
  /** Where the cells were last placed, and how far the camera may move from there before any cell changes band. */
  private atX = 0;
  private atZ = 0;
  private slack = -1;
  /** The camera's view-projection at the last cull, and its frustum (the renderer builds the same one). */
  private readonly screen = new THREE.Matrix4();
  private readonly lastScreen = new THREE.Matrix4().makeScale(0, 0, 0);
  /** Until the first update every cell counts as in view, as three draws every new mesh at first. */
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
   * Add a stream tile's cells. Its scenery sections are copied out of the tile buffer (a few
   * tens of KB) and kept: the merged draws copy them again as cells come into view. New cells
   * draw fine and casting until the next update places them.
   */
  add(tile: string, bin: ArrayBuffer, base: number, view: SceneryView) {
    if (this.byTile.has(tile)) return;
    if (!this.shadowLayer) {
      this.shadowLayer = true;
      this.group.parent?.traverse((o) => {
        if ('shadow' in o && o.shadow instanceof THREE.LightShadow) o.shadow.camera.layers.enable(SHADOW_ONLY);
      });
    }
    const own = (b: SceneryView['matrix']) => viewOf<Float32Array>(bin.slice(base + b.offset, base + b.offset + b.length * 4), { ...b, offset: 0 });
    const matrix = own(view.matrix);
    const color = view.color ? own(view.color) : null;
    let m = 0;
    let c = 0;
    const cells: Cell[] = [];
    for (const cellView of view.cells) {
      const cell: Cell = { x: cellView.x, z: cellView.z, half: SCENERY_CELL / 2, runs: [], state: HIDDEN };
      cells.push(cell);
      /** The cell's tree blocks (row-major from its low corner), made as a tree group needs them. */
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
          draws = sceneryTemplates(group).map((template) => this.templateDraw(template, coloured(group)));
          this.templates.set(group, draws);
        }
        const tree = !!draws[0].template.coarse;
        for (const draw of draws) {
          // A tree's cell keeps only its shadow casters: the camera draws its blocks.
          const run: Run = { draw, matrix: runMatrix, color: runColor, count, sphere: bounds, merged: null, seen: false, caster: null, camera: !tree };
          if (draw.template.kind !== 'glow') run.caster = this.caster(run);
          cell.runs.push(run);
        }
        if (!tree) continue;
        for (const b of this.split(cell, group, runMatrix, runColor, count)) {
          let block = blocks[b.index];
          if (!block) {
            block = blocks[b.index] = { x: b.x, z: b.z, half: TREE_BLOCK / 2, runs: [], state: HIDDEN };
            cells.push(block);
          }
          const blockMatrix = runMatrix.subarray(b.from * 16, (b.from + b.count) * 16);
          const blockColor = runColor ? runColor.subarray(b.from * 3, (b.from + b.count) * 3) : null;
          for (const draw of draws) block.runs.push({ draw, matrix: blockMatrix, color: blockColor, count: b.count, sphere: b.sphere, merged: null, seen: false, caster: null, camera: true });
        }
      }
    }
    for (const cell of cells) {
      this.move(cell, CAST);
      this.cells.push(cell);
    }
    this.byTile.set(tile, cells);
    this.slack = -1;
    this.rewrite(false);
  }

  /**
   * Order a cell's tree run (in place: the tile's copy) by TREE_BLOCK block, and bound each block's
   * instances: their origins' box grown by the largest instance's reach.
   */
  private split(cell: Cell, group: number, matrix: Float32Array, color: Float32Array | null, count: number) {
    const side = Math.ceil((cell.half * 2) / TREE_BLOCK);
    const x0 = cell.x - cell.half, z0 = cell.z - cell.half;
    const index = new Uint8Array(count);
    const starts = new Uint32Array(side * side + 1);
    for (let i = 0; i < count; i++) {
      const bx = Math.min(side - 1, Math.max(0, Math.floor((matrix[i * 16 + 12] - x0) / TREE_BLOCK)));
      const bz = Math.min(side - 1, Math.max(0, Math.floor((matrix[i * 16 + 14] - z0) / TREE_BLOCK)));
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
      for (const t of sceneryTemplates(group)) {
        t.fine.computeBoundingSphere();
        const s = t.fine.boundingSphere!;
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
      blocks.push({ index: b, x: x0 + ((b % side) + 0.5) * TREE_BLOCK, z: z0 + (Math.floor(b / side) + 0.5) * TREE_BLOCK, from, count: n, sphere });
    }
    return blocks;
  }

  /** Drop a released tile's cells and their casters (the templates and merged draws stay). */
  remove(tile: string) {
    const cells = this.byTile.get(tile);
    if (!cells) return;
    this.byTile.delete(tile);
    for (const cell of cells) {
      this.move(cell, HIDDEN);
      for (const run of cell.runs) {
        if (!run.caster) continue;
        this.group.remove(run.caster);
        run.caster.dispose(); // frees its instance buffers
      }
      this.cells.splice(this.cells.indexOf(cell), 1);
    }
    this.rewrite(false);
  }

  /**
   * Place the cells by distance (only when the camera may have crossed a band edge: each edge is a
   * 1-Lipschitz distance, so within the nearest edge's slack of the last placement no cell can
   * change band), then cull the merged draws' cells against the camera's frustum. Call after the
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
   * Where canopy leaves its full detail (m from a tree block's near edge), and whether past it this
   * tier draws the far silhouettes rather than the coarse ones.
   */
  setTreeDetail(range: number, far: boolean) {
    if (range === this.treeRange && far === this.treeFar) return;
    // Off every draw, so the next placement puts each cell's trees in the new band's draws.
    if (far !== this.treeFar) for (const cell of this.cells) this.move(cell, HIDDEN);
    this.treeRange = range;
    this.treeFar = far;
    this.slack = -1;
  }

  private templateDraw(template: Template, tinted: boolean): TemplateDraw {
    const merged = (geometry: THREE.BufferGeometry): Merged => {
      const draw: Merged = { geometry, material: this.materials[template.kind], coloured: tinted, runs: [], total: 0, mesh: null, dirty: false };
      this.merged.push(draw);
      return draw;
    };
    return {
      template, coloured: tinted,
      merged: [merged(template.fine), template.coarse ? merged(template.coarse) : null, template.far ? merged(template.far) : null],
    };
  }

  private place(x: number, z: number) {
    let slack = Infinity;
    for (const cell of this.cells) {
      const centre = Math.hypot(cell.x - x, cell.z - z);
      if (centre >= PROP_RANGE) {
        this.move(cell, HIDDEN);
        slack = Math.min(slack, centre - PROP_RANGE);
        continue;
      }
      const near = Math.hypot(Math.max(Math.abs(cell.x - x) - cell.half, 0), Math.max(Math.abs(cell.z - z) - cell.half, 0));
      this.move(cell, (near > this.treeRange ? COARSE : 0) | (near < this.shadowRange ? CAST : 0));
      slack = Math.min(slack, PROP_RANGE - centre, Math.abs(near - this.treeRange), Math.abs(near - this.shadowRange));
    }
    this.atX = x;
    this.atZ = z;
    this.slack = slack - BAND_EPSILON;
  }

  /** Move a cell's runs to the camera draws of its new state, and show its casters while it casts. */
  private move(cell: Cell, state: number) {
    if (cell.state === state) return;
    cell.state = state;
    for (const run of cell.runs) {
      const { template, merged } = run.draw;
      const coarse = (state & COARSE) !== 0 && !!template.coarse;
      const next = state === HIDDEN || !run.camera ? null : merged[coarse ? (this.treeFar && merged[2] ? 2 : 1) : 0];
      if (run.caster) {
        run.caster.visible = state !== HIDDEN && (state & CAST) !== 0;
        run.caster.geometry = coarse ? template.coarse! : template.fine;
      }
      if (run.merged === next) continue;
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
  }

  /** A cell's shadow-map draw of one template: its instances as they are, culled by three. */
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
    mesh.visible = false;
    this.group.add(mesh);
    return mesh;
  }

  /**
   * Bring the merged draws up to date: every one after a camera change, else those whose runs
   * changed. A draw is rewritten from its first run whose membership or view changed; the GPU takes
   * that range at the next render.
   */
  private rewrite(moved: boolean) {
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
        // Headroom, so cells coming back into range reuse the buffers.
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
    // Built empty: the cells' matrices replace the identity fill InstancedMesh would make.
    const mesh = new THREE.InstancedMesh(draw.geometry, draw.material, 0);
    mesh.instanceMatrix = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 16), 16).setUsage(THREE.DynamicDrawUsage);
    if (draw.coloured) mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(THREE.DynamicDrawUsage);
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    // Culled per cell above. A fixed bound only orders it among opaque draws (no per-instance scan).
    mesh.frustumCulled = false;
    mesh.boundingSphere = new THREE.Sphere();
    this.group.add(mesh);
    return mesh;
  }
}
