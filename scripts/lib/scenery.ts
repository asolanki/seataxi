import * as THREE from 'three';
import { parkPropKey, parkPropScale } from '../../src/parkprops.ts';
import { streetPropKey } from '../../src/streetprops.ts';
import { coloured, Group, SCENERY_CELL, sceneryTemplates, type SceneryCellView } from '../../src/scenerykit.ts';
import type { BinWriter, Section } from './binpack.ts';
import type { Tree } from './city.ts';

/**
 * The scenery's placement, done once here instead of on every load: every tree, street post and
 * park kit becomes an instance matrix (and, for canopies, a colour) of its group in its 300 m prop
 * cell. The runtime hands the arrays to the GPU as they are. Trees come exact to the centimetre and
 * the thousandth (tables.bin asserts it), posts as tables.bin's Float32 values.
 */

/** Posts are x, y, z, yaw per item, as tables.bin stores them. */
export interface ScenePosts {
  lamps: Float32Array;
  signals: Float32Array;
  hydrants: Float32Array;
  bins: Float32Array;
}

interface CellBuild {
  i: number;
  j: number;
  /** Group id -> instance matrices (and colours) in placement order. */
  groups: Map<number, { matrices: number[]; colors: number[] }>;
}

export interface SceneryCell {
  x: number;
  z: number;
  groups: { group: number; matrices: Float32Array; colors: Float32Array | null; sphere: [number, number, number, number] }[];
}

/** November in Seattle: evergreens stay dark, a share of the street maples have turned. */
const AUTUMN = ['#c98a2e', '#d6a23a', '#b5532f'].map((c) => new THREE.Color(c));
/**
 * Colour classes the build gives mapped and curated trees (scripts/lib/species.ts: Leaf and Needle):
 * maples, oaks, planes and ginkgos have turned; magnolia and the conifers have not. Class 0 is the
 * default mix; shrubs without a class are glossy evergreens.
 */
const LEAF_COLORS = ['', '#cf7a25', '#a8402f', '#d9b23a', '#9a6232', '#2e5a3a', '#b4743a', '#b79a58', '#4e8040'].map((c) => (c ? new THREE.Color(c) : null));
const NEEDLE_COLORS = ['', '#3d6560', '#477a3c', '#b4742f'].map((c) => (c ? new THREE.Color(c) : null));

/**
 * Place the scenery and group it by prop cell. Returns the cells by the stream tile (`tileSize`
 * grid, "i,j") holding each cell's centre: a cell streams in with that tile. `streetProps` are
 * `[kind, x, y, z, yaw, variant]` tuples of src/streetprops.ts kits.
 */
export function bakeScenery(trees: Tree[], props: ScenePosts, parkProps: number[], streetProps: number[], tileSize: number): Map<string, SceneryCell[]> {
  const cells = new Map<string, CellBuild>();
  const cellAt = (x: number, z: number) => {
    const i = Math.floor(x / SCENERY_CELL), j = Math.floor(z / SCENERY_CELL);
    const key = `${i},${j}`;
    let cell = cells.get(key);
    if (!cell) cells.set(key, (cell = { i, j, groups: new Map() }));
    return cell;
  };
  const up = new THREE.Vector3(0, 1, 0);
  const q = new THREE.Quaternion();
  const v = new THREE.Vector3();
  const one = new THREE.Vector3(1, 1, 1);
  const m = new THREE.Matrix4();
  const scale = new THREE.Vector3();
  const place = (group: number, x: number, y: number, z: number, r: number, s: THREE.Vector3, color?: THREE.Color) => {
    const cell = cellAt(x, z);
    let list = cell.groups.get(group);
    if (!list) cell.groups.set(group, (list = { matrices: [], colors: [] }));
    m.compose(v.set(x, y, z), q.setFromAxisAngle(up, r), s);
    list.matrices.push(...m.elements);
    if (color) list.colors.push(color.r, color.g, color.b);
  };

  const tint = new THREE.Color();
  for (const { x, y, z, s, r, t, c = 0, w = 1, v = 1 } of trees) {
    const shade = 0.9 + ((r * 977) % 1) * 0.2;
    if (t === 2) {
      // A shrub: no trunk, a squat bush standing on the ground.
      const crown = 2 * s;
      place(Group.Leafy, x, y - 0.02, z, r, scale.set(crown, crown * 0.8, crown), tint.copy(LEAF_COLORS[c] ?? LEAF_COLORS[5]!).multiplyScalar(shade));
    } else if (t === 1) {
      const h = (7 + s * 7) * v;
      const needle = c ? NEEDLE_COLORS[c] : null;
      place(Group.Trunk, x, y - 0.2, z, r, scale.set(0.9, 1.6 * s * v, 0.9));
      place(Group.Fir, x, y + 1.2, z, r, scale.set(1.9 * s * w, h / 2.4, 1.9 * s * w),
        needle ? tint.copy(needle).multiplyScalar(shade) : tint.setHSL(0.36 + (r % 0.3) * 0.1, 0.32, 0.17 + (s - 0.75) * 0.06));
    } else {
      const trunkH = 2.2 * s * v;
      const crown = 3.6 * s;
      const pick = (r * 1000) % 1;
      const leaf = c ? LEAF_COLORS[c] : null;
      place(Group.Trunk, x, y - 0.2, z, r, scale.set(s, trunkH, s));
      place(Group.Leafy, x, y + trunkH - 0.4, z, r, scale.set(crown * w, crown * 0.95 * v, crown * w),
        leaf
          ? tint.copy(leaf).multiplyScalar(shade)
          : pick < 0.16 ? tint.copy(AUTUMN[Math.floor(pick * 18.75) % AUTUMN.length]) : tint.setHSL(0.24 + pick * 0.05, 0.42, 0.27 + (s - 0.75) * 0.08));
    }
  }
  for (const [group, posts] of [[Group.Signal, props.signals], [Group.Lamp, props.lamps], [Group.Hydrant, props.hydrants], [Group.Bin, props.bins]] as const) {
    for (let i = 0; i < posts.length; i += 4) place(group, posts[i], posts[i + 1], posts[i + 2], posts[i + 3], one);
  }
  // Park furniture and play equipment: kits stretched by the build's size.
  for (let i = 0; i + 5 < parkProps.length; i += 6) {
    const [kind, x, y, z, r, size] = parkProps.slice(i, i + 6);
    const key = parkPropKey(kind, size);
    if (key !== null) place(Group.Park + key, x, y, z, r, parkPropScale(kind, size));
  }
  // Street furniture from the City's inventories and OSM (scripts/lib/streetscape.ts).
  for (let i = 0; i + 5 < streetProps.length; i += 6) {
    const [kind, x, y, z, r, variant] = streetProps.slice(i, i + 6);
    const key = streetPropKey(kind, variant);
    if (key !== null) place(Group.Street + key, x, y, z, r, one);
  }

  // Bounds per group, as InstancedMesh would compute them from the full-detail templates.
  const spheres = new Map<number, THREE.Sphere[]>();
  const sphereOf = (group: number, matrices: Float32Array): [number, number, number, number] => {
    let bounds = spheres.get(group);
    if (!bounds) spheres.set(group, (bounds = sceneryTemplates(group).map((t) => (t.fine.computeBoundingSphere(), t.fine.boundingSphere!))));
    const out = new THREE.Sphere();
    const one = new THREE.Sphere();
    out.makeEmpty();
    for (let k = 0; k < matrices.length; k += 16) {
      m.fromArray(matrices, k);
      for (const b of bounds) out.union(one.copy(b).applyMatrix4(m));
    }
    // Centimetres, rounded outwards: plenty for frustum culling.
    const c = out.center;
    return [Math.round(c.x * 100) / 100, Math.round(c.y * 100) / 100, Math.round(c.z * 100) / 100, Math.ceil(out.radius * 100 + 2) / 100];
  };

  const byTile = new Map<string, SceneryCell[]>();
  const order = [...cells.values()].sort((a, b) => a.j - b.j || a.i - b.i);
  for (const cell of order) {
    const x = (cell.i + 0.5) * SCENERY_CELL, z = (cell.j + 0.5) * SCENERY_CELL;
    const key = `${Math.floor(x / tileSize)},${Math.floor(z / tileSize)}`;
    const groups = [...cell.groups].sort((a, b) => a[0] - b[0]).map(([group, list]) => {
      const matrices = new Float32Array(list.matrices);
      return { group, matrices, colors: list.colors.length ? new Float32Array(list.colors) : null, sphere: sphereOf(group, matrices) };
    });
    let tile = byTile.get(key);
    if (!tile) byTile.set(key, (tile = []));
    tile.push({ x, z, groups });
  }
  return byTile;
}

/** A tile header's `scenery` (src/scenerykit.ts SceneryView). */
export interface SceneryTileView { matrix: Section; color?: Section; cells: SceneryCellView[] }

/** Write a stream tile's scenery sections; the view goes in the tile header. */
export function packScenery(cells: SceneryCell[], writer: BinWriter): SceneryTileView {
  const matrices: Float32Array[] = [];
  const colors: Float32Array[] = [];
  const views: SceneryCellView[] = [];
  for (const cell of cells) {
    views.push({
      x: cell.x,
      z: cell.z,
      groups: cell.groups.map(({ group, matrices: list, colors: tints, sphere }) => {
        matrices.push(list);
        if (coloured(group)) colors.push(tints!);
        return { group, count: list.length / 16, sphere };
      }),
    });
  }
  const join = (parts: Float32Array[]) => {
    const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  };
  const color = join(colors);
  return {
    matrix: writer.add('scenery.matrix', join(matrices)),
    ...(color.length ? { color: writer.add('scenery.color', color) } : {}),
    cells: views,
  };
}
