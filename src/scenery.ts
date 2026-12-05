import * as THREE from 'three';
import { flatMaterial, instancedDepth } from './materials';
import { releaseOnUpload } from './meshpack';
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
/** Distances are a few ulps off; a camera this close to a band edge re-checks every frame. */
const BAND_EPSILON = 1e-6;

/** One instanced draw of a cell. */
interface Draw {
  mesh: THREE.InstancedMesh;
  fine: THREE.BufferGeometry;
  coarse?: THREE.BufferGeometry;
  canCast: boolean;
}

interface Cell {
  x: number;
  z: number;
  draws: Draw[];
  shown: boolean;
}

/**
 * Trees, signals, lights, hydrants, bins and park kits, as the map build placed them
 * (scripts/lib/scenery.ts): per 300 m prop cell, one instanced draw per template with the build's
 * matrices uploaded as they are. Cells arrive and leave with the stream tile holding their centre.
 * Cells beyond PROP_RANGE switch off, casters stop casting past the shadow range, and canopy swaps
 * to a cheap silhouette away from the car. Cells are only re-placed when the camera may have
 * crossed one of those bands.
 */
export class Scenery {
  readonly group = new THREE.Group();
  private readonly templates = new Map<number, Template[]>();
  private readonly materials: Record<TemplateKind, THREE.Material>;
  /** Luminaire glass: its emissive is the night glow (see setNight). */
  private readonly glow: THREE.MeshToonMaterial;
  private readonly cells: Cell[] = [];
  private readonly byTile = new Map<string, Cell[]>();
  /** Props farther than this from the taxi stop casting shadows (the shadow box is smaller on phones). */
  private shadowRange = PROP_SHADOW_RANGE;
  /** Where the cells were last placed, and how far the camera may move from there before any cell changes band. */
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
   * tens of KB) so the instance views don't keep the whole tile alive until they upload.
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
      const cell: Cell = { x: cellView.x, z: cellView.z, draws: [], shown: true };
      for (const { group, count, sphere } of cellView.groups) {
        // Nothing reads instance arrays back: the CPU copies go once the GPU has them.
        const instanceMatrix = new THREE.InstancedBufferAttribute(matrix.subarray(m * 16, (m + count) * 16), 16);
        releaseOnUpload(instanceMatrix);
        m += count;
        let instanceColor: THREE.InstancedBufferAttribute | null = null;
        if (coloured(group) && color) {
          instanceColor = new THREE.InstancedBufferAttribute(color.subarray(c * 3, (c + count) * 3), 3);
          releaseOnUpload(instanceColor);
          c += count;
        }
        const bounds = new THREE.Sphere(new THREE.Vector3(sphere[0], sphere[1], sphere[2]), sphere[3]);
        let templates = this.templates.get(group);
        if (!templates) this.templates.set(group, (templates = sceneryTemplates(group)));
        for (const template of templates) {
          // Built empty: the build's matrices replace the identity fill InstancedMesh would make.
          const mesh = new THREE.InstancedMesh(template.fine, this.materials[template.kind], 0);
          mesh.instanceMatrix = instanceMatrix;
          mesh.instanceColor = instanceColor;
          mesh.customDepthMaterial = instancedDepth(mesh);
          mesh.count = count;
          mesh.boundingSphere = bounds;
          mesh.castShadow = template.kind !== 'glow';
          mesh.receiveShadow = true;
          mesh.matrixAutoUpdate = false;
          this.group.add(mesh);
          cell.draws.push({ mesh, fine: template.fine, coarse: template.coarse, canCast: template.kind !== 'glow' });
        }
      }
      cells.push(cell);
      this.cells.push(cell);
    }
    this.byTile.set(tile, cells);
    this.slack = -1; // new cells draw fine and casting until the next update places them
  }

  /** Drop a released tile's cells and their GPU instance buffers (the templates stay). */
  remove(tile: string) {
    const cells = this.byTile.get(tile);
    if (!cells) return;
    this.byTile.delete(tile);
    for (const cell of cells) {
      for (const { mesh } of cell.draws) {
        this.group.remove(mesh);
        mesh.dispose();
      }
      this.cells.splice(this.cells.indexOf(cell), 1);
    }
  }

  /**
   * Place every cell by its distance from the camera. Each band edge is a 1-Lipschitz distance, so
   * while the camera stays within the nearest edge's slack of the last placement no cell can change
   * band, and the frame skips the loop.
   */
  update(camera: THREE.Vector3) {
    if (Math.hypot(camera.x - this.atX, camera.z - this.atZ) < this.slack) return;
    const half = SCENERY_CELL / 2;
    let slack = Infinity;
    for (const cell of this.cells) {
      const centre = Math.hypot(cell.x - camera.x, cell.z - camera.z);
      if (centre >= PROP_RANGE) {
        slack = Math.min(slack, centre - PROP_RANGE);
        if (cell.shown) {
          cell.shown = false;
          for (const d of cell.draws) d.mesh.visible = false;
        }
        continue;
      }
      cell.shown = true;
      const dx = Math.max(Math.abs(cell.x - camera.x) - half, 0);
      const dz = Math.max(Math.abs(cell.z - camera.z) - half, 0);
      const near = Math.hypot(dx, dz);
      slack = Math.min(slack, PROP_RANGE - centre, Math.abs(near - TREE_LOD_RANGE), Math.abs(near - this.shadowRange));
      const lod = near > TREE_LOD_RANGE;
      const cast = near < this.shadowRange;
      for (const d of cell.draws) {
        d.mesh.visible = true;
        if (d.coarse) {
          const want = lod ? d.coarse : d.fine;
          if (d.mesh.geometry !== want) d.mesh.geometry = want;
        }
        const casting = d.canCast && cast;
        if (d.mesh.castShadow !== casting) d.mesh.castShadow = casting;
      }
    }
    this.atX = camera.x;
    this.atZ = camera.z;
    this.slack = slack - BAND_EPSILON;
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
}
