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
/** Past this distance from a cell's near edge the canopy swaps to its cheap silhouette. */
const TREE_LOD_RANGE = 420;

const LAMP_GLOW = new THREE.Color('#ffc978'); // sodium-ish warm white
const LAMP_GLOW_INTENSITY = 1.6;
/** Distances are a few ulps off; a camera this close to a band edge re-checks every frame. */
const BAND_EPSILON = 1e-6;
/** A knocked prop's instance stands this close (m, horizontally) to where the taxi hit it. */
const HIDE_REACH = 0.5;
/** What a hidden instance draws: nothing (every vertex at one point). */
const GONE = new THREE.Matrix4().makeScale(0, 0, 0).elements;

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
  /** Its merged draws (what the camera sees): fine, then (trees only) coarse. */
  merged: [Merged, Merged | null];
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
      const cell: Cell = { x: cellView.x, z: cellView.z, runs: [], state: HIDDEN };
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
        for (const draw of draws) {
          const run: Run = { draw, matrix: runMatrix, color: runColor, count, sphere: bounds, merged: null, seen: false, caster: null };
          if (draw.template.kind !== 'glow') run.caster = this.caster(run);
          cell.runs.push(run);
        }
      }
      this.move(cell, CAST);
      cells.push(cell);
      this.cells.push(cell);
    }
    this.byTile.set(tile, cells);
    this.slack = -1;
    this.rewrite(false);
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
   * Hide the instance of `group` standing nearest (x, z), within HIDE_REACH (knocked over:
   * src/breakaway.ts): its matrix in the cell goes to zero scale in every template of the group
   * (they share it: a lamp's pole and its glass), for the camera draws and the casters alike.
   * Returns what puts it back, or null when no instance of the group stands there. A cell whose
   * tile leaves meanwhile is gone with its copy of the matrices; putting back then does nothing.
   */
  hide(group: number, x: number, z: number): (() => void) | null {
    const draws = this.templates.get(group);
    if (!draws) return null;
    const half = SCENERY_CELL / 2 + HIDE_REACH;
    let cell: Cell | null = null;
    let at = -1;
    let best = HIDE_REACH;
    for (const c of this.cells) {
      if (Math.abs(c.x - x) > half || Math.abs(c.z - z) > half) continue;
      const run = c.runs.find((r) => r.draw === draws[0]);
      if (!run) continue;
      const m = run.matrix;
      for (let i = 0; i < run.count; i++) {
        const d = Math.hypot(m[i * 16 + 12] - x, m[i * 16 + 14] - z);
        if (d < best) {
          best = d;
          cell = c;
          at = i;
        }
      }
    }
    if (!cell) return null;
    const runs = cell.runs.filter((r) => draws.includes(r.draw));
    const matrix = runs[0].matrix;
    const saved = matrix.slice(at * 16, at * 16 + 16);
    const put = (elements: ArrayLike<number>) => {
      matrix.set(elements, at * 16);
      for (const run of runs) {
        if (run.merged) {
          run.merged.dirty = true;
          this.dirty = true;
        }
        if (run.caster) {
          run.caster.instanceMatrix.addUpdateRange(at * 16, 16);
          run.caster.instanceMatrix.needsUpdate = true;
        }
      }
    };
    put(GONE);
    const shown = cell;
    return () => {
      if (this.cells.includes(shown)) put(saved);
    };
  }

  private templateDraw(template: Template, tinted: boolean): TemplateDraw {
    const merged = (geometry: THREE.BufferGeometry): Merged => {
      const draw: Merged = { geometry, material: this.materials[template.kind], coloured: tinted, runs: [], total: 0, mesh: null, dirty: false };
      this.merged.push(draw);
      return draw;
    };
    return { template, coloured: tinted, merged: [merged(template.fine), template.coarse ? merged(template.coarse) : null] };
  }

  private place(x: number, z: number) {
    const half = SCENERY_CELL / 2;
    let slack = Infinity;
    for (const cell of this.cells) {
      const centre = Math.hypot(cell.x - x, cell.z - z);
      if (centre >= PROP_RANGE) {
        this.move(cell, HIDDEN);
        slack = Math.min(slack, centre - PROP_RANGE);
        continue;
      }
      const near = Math.hypot(Math.max(Math.abs(cell.x - x) - half, 0), Math.max(Math.abs(cell.z - z) - half, 0));
      this.move(cell, (near > TREE_LOD_RANGE ? COARSE : 0) | (near < this.shadowRange ? CAST : 0));
      slack = Math.min(slack, PROP_RANGE - centre, Math.abs(near - TREE_LOD_RANGE), Math.abs(near - this.shadowRange));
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
      const coarse = (state & COARSE) && template.coarse ? 1 : 0;
      const next = state === HIDDEN ? null : merged[coarse];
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
