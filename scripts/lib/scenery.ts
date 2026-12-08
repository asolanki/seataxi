import * as THREE from 'three';
import { parkPropKey, parkPropScale } from '../../src/parkprops.ts';
import { streetPropKey } from '../../src/streetprops.ts';
import { coloured, Group, poseMatrix, SCENERY_BLOCK, SCENERY_CELL, sceneryTemplates, type SceneryCellView } from '../../src/scenerykit.ts';
import type { BinWriter, Section } from './binpack.ts';
import type { Tree } from './city.ts';

/**
 * The scenery's placement, done once here instead of on every load: every tree, street post and
 * park kit becomes an instance pose (origin to the centimetre, yaw in 65536ths of a turn, scale
 * per axis in thousandths) and, for canopies, an sRGB colour, of its group in its 300 m prop cell,
 * ordered by the runtime's SCENERY_BLOCK blocks. The runtime turns poses into instance matrices
 * (src/scenerykit.ts sceneryInstances). Trees come exact to the centimetre and the thousandth
 * (tables.bin asserts it).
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
  /** Group id -> instance poses (x, y, z cm, yaw, sx, sy, sz thousandths: POSE each) and sRGB colour bytes, in placement order. */
  groups: Map<number, { poses: number[]; colors: number[] }>;
}

/** Numbers per instance in a pose list: x, y, z (cm), yaw (65536ths of a turn), scale x, y, z (thousandths). */
const POSE = 7;

/** One group's instances in a cell: poses (POSE numbers each) and colour bytes (3 each, coloured groups). */
export interface SceneryRun {
  group: number;
  poses: Int32Array;
  colors: Uint8Array | null;
  sphere: [number, number, number, number];
}

export interface SceneryCell {
  x: number;
  z: number;
  groups: SceneryRun[];
}

/**
 * How a tree stands, from its foot: the trunk's height and the crown's origin height and vertical
 * scale (its horizontal scale is the kit's width times `s` and `w`). `b`, a pruned street tree's
 * crown base: the crown is lifted to it on a longer trunk, keeping its top where it was unless
 * that would squash it below 60% of its height. Kits: a broadleaf cluster spans -0.07..1.37 of its
 * vertical scale from its origin and is 3.6 s wide (0.9 radius); a fir's cones -0.025..2.35, 1.9 s.
 */
export function treeShape(conifer: boolean, s: number, w = 1, v = 1, b?: number): { trunk: number; y: number; sy: number; r: number; base: number; top: number } {
  if (conifer) {
    let sy = ((7 + 7 * s) * v) / 2.4;
    let y = 1.2;
    let trunk = 1.6 * s * v;
    const top = y + 2.35 * sy;
    if (b !== undefined && b > y - 0.025 * sy) {
      sy = Math.max(0.6 * sy, (top - b) / 2.375);
      y = b + 0.025 * sy;
      // From 0.2 m into the ground to past the lowest cone.
      trunk = Math.max(trunk, y + 0.7);
    }
    return { trunk, y, sy, r: 1.9 * s * w, base: y - 0.025 * sy, top: y + 2.35 * sy };
  }
  const crown = 3.6 * s;
  let trunk = 2.2 * s * v;
  let sy = crown * 0.95 * v;
  const top = trunk - 0.4 + 1.37 * sy;
  if (b !== undefined && b > trunk - 0.4 - 0.07 * sy) {
    sy = Math.max(0.6 * sy, (top - b) / 1.44);
    trunk = b + 0.4 + 0.07 * sy;
  }
  return { trunk, y: trunk - 0.4, sy, r: 0.9 * crown * w, base: trunk - 0.4 - 0.07 * sy, top: trunk - 0.4 + 1.37 * sy };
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
 * `[kind, x, y, z, yaw, variant]` tuples of src/streetprops.ts kits. A build that writes only
 * some tiles (scripts/lib/lattice.ts `owns`: a lattice square's, or the core's beside listed
 * squares) passes only what stands in its tiles, so a prop cell its line cuts rides in the owned
 * tile nearest its centre; the neighbour carries the rest of that prop cell.
 */
export function bakeScenery(
  trees: Tree[],
  props: ScenePosts,
  parkProps: number[],
  streetProps: number[],
  tileSize: number,
  owns: (x: number, z: number) => boolean = () => true,
): Map<string, SceneryCell[]> {
  const cells = new Map<string, CellBuild>();
  const cellAt = (x: number, z: number) => {
    const i = Math.floor(x / SCENERY_CELL), j = Math.floor(z / SCENERY_CELL);
    const key = `${i},${j}`;
    let cell = cells.get(key);
    if (!cell) cells.set(key, (cell = { i, j, groups: new Map() }));
    return cell;
  };
  const one = new THREE.Vector3(1, 1, 1);
  const scale = new THREE.Vector3();
  const rgb = { r: 0, g: 0, b: 0 };
  const turn = Math.PI * 2;
  const thousandths = (v: number) => {
    const q = Math.round(v * 1000);
    if (q <= 0 || q > 0xffff) throw new Error(`scenery: scale ${v} outside the pose format's (0, 65.535]`);
    return q;
  };
  const byte = (v: number) => Math.min(255, Math.max(0, Math.round(v * 255)));
  const place = (group: number, x: number, y: number, z: number, r: number, s: THREE.Vector3, color?: THREE.Color) => {
    const cell = cellAt(x, z);
    let list = cell.groups.get(group);
    if (!list) cell.groups.set(group, (list = { poses: [], colors: [] }));
    const yaw = Math.round((((r / turn) % 1) + 1) % 1 * 65536) & 0xffff;
    list.poses.push(Math.round(x * 100), Math.round(y * 100), Math.round(z * 100), yaw, thousandths(s.x), thousandths(s.y), thousandths(s.z));
    if (color) {
      color.getRGB(rgb, THREE.SRGBColorSpace);
      list.colors.push(byte(rgb.r), byte(rgb.g), byte(rgb.b));
    }
  };

  const tint = new THREE.Color();
  for (const { x, y, z, s, r, t, c = 0, w = 1, v = 1, b } of trees) {
    const shade = 0.9 + ((r * 977) % 1) * 0.2;
    if (t === 2) {
      // A shrub: no trunk, a squat bush standing on the ground.
      const crown = 2 * s;
      place(Group.Leafy, x, y - 0.02, z, r, scale.set(crown, crown * 0.8, crown), tint.copy(LEAF_COLORS[c] ?? LEAF_COLORS[5]!).multiplyScalar(shade));
    } else if (t === 1) {
      const shape = treeShape(true, s, w, v, b);
      const needle = c ? NEEDLE_COLORS[c] : null;
      place(Group.Trunk, x, y - 0.2, z, r, scale.set(0.9, shape.trunk, 0.9));
      place(Group.Fir, x, y + shape.y, z, r, scale.set(1.9 * s * w, shape.sy, 1.9 * s * w),
        needle ? tint.copy(needle).multiplyScalar(shade) : tint.setHSL(0.36 + (r % 0.3) * 0.1, 0.32, 0.17 + (s - 0.75) * 0.06));
    } else {
      const shape = treeShape(false, s, w, v, b);
      const crown = 3.6 * s;
      const pick = (r * 1000) % 1;
      const leaf = c ? LEAF_COLORS[c] : null;
      place(Group.Trunk, x, y - 0.2, z, r, scale.set(s, shape.trunk, s));
      place(Group.Leafy, x, y + shape.y, z, r, scale.set(crown * w, shape.sy, crown * w),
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
  const m = new THREE.Matrix4();
  const e = new Float32Array(16);
  const sphereOf = (group: number, poses: Int32Array): [number, number, number, number] => {
    let bounds = spheres.get(group);
    if (!bounds) spheres.set(group, (bounds = sceneryTemplates(group).map((t) => (t.fine.computeBoundingSphere(), t.fine.boundingSphere!))));
    const out = new THREE.Sphere();
    const one = new THREE.Sphere();
    out.makeEmpty();
    for (let k = 0; k < poses.length; k += POSE) {
      poseMatrix(e, 0, poses[k] / 100, poses[k + 1] / 100, poses[k + 2] / 100, poses[k + 3], poses[k + 4] / 1000, poses[k + 5] / 1000, poses[k + 6] / 1000);
      m.fromArray(e);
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
    const key = ownedTileNear(x, z, tileSize, owns);
    const groups = [...cell.groups].sort((a, b) => a[0] - b[0]).map(([group, list]): SceneryRun => {
      // By block, as the runtime draws them (src/scenery.ts split), placement order within one.
      const x0 = cell.i * SCENERY_CELL, z0 = cell.j * SCENERY_CELL, side = Math.ceil(SCENERY_CELL / SCENERY_BLOCK);
      const blockOf = (k: number) => {
        const bx = Math.min(side - 1, Math.max(0, Math.floor((list.poses[k * POSE] / 100 - x0) / SCENERY_BLOCK)));
        const bz = Math.min(side - 1, Math.max(0, Math.floor((list.poses[k * POSE + 2] / 100 - z0) / SCENERY_BLOCK)));
        return bz * side + bx;
      };
      const count = list.poses.length / POSE;
      const order = Array.from({ length: count }, (_, k) => k).sort((a, b) => blockOf(a) - blockOf(b) || a - b);
      const poses = new Int32Array(count * POSE);
      const colors = list.colors.length ? new Uint8Array(count * 3) : null;
      order.forEach((k, at) => {
        for (let n = 0; n < POSE; n++) poses[at * POSE + n] = list.poses[k * POSE + n];
        if (colors) for (let n = 0; n < 3; n++) colors[at * 3 + n] = list.colors[k * 3 + n];
      });
      return { group, poses, colors, sphere: sphereOf(group, poses) };
    });
    let tile = byTile.get(key);
    if (!tile) byTile.set(key, (tile = []));
    tile.push({ x, z, groups });
  }
  return byTile;
}

/**
 * The stream tile ("i,j") a prop cell centred at (x, z) rides in: the tile holding its centre when
 * this build owns it, else the owned tile the cell overlaps nearest its centre (the cell's props all
 * stand in owned tiles, so there is one).
 */
function ownedTileNear(x: number, z: number, tileSize: number, owns: (x: number, z: number) => boolean): string {
  const ci = Math.floor(x / tileSize), cj = Math.floor(z / tileSize);
  if (owns(ci * tileSize, cj * tileSize)) return `${ci},${cj}`;
  const half = SCENERY_CELL / 2;
  let best: string | null = null;
  let bestD = Infinity;
  for (let j = Math.floor((z - half) / tileSize); j <= Math.floor((z + half - 1e-6) / tileSize); j++) {
    for (let i = Math.floor((x - half) / tileSize); i <= Math.floor((x + half - 1e-6) / tileSize); i++) {
      if (!owns(i * tileSize, j * tileSize)) continue;
      const d = Math.hypot(Math.max(i * tileSize - x, x - (i + 1) * tileSize, 0), Math.max(j * tileSize - z, z - (j + 1) * tileSize, 0));
      if (d < bestD) {
        bestD = d;
        best = `${i},${j}`;
      }
    }
  }
  if (!best) throw new Error(`scenery: the prop cell at ${x},${z} overlaps no tile this build writes`);
  return best;
}

/** A tile header's `scenery` (src/scenerykit.ts SceneryView). */
export interface SceneryTileView { x: Section; y: Section; z: Section; yaw: Section; scale: Section; color?: Section; cells: SceneryCellView[] }

/** The number of instances in a run. */
export const runCount = (run: SceneryRun) => run.poses.length / POSE;

/** Write a stream tile's scenery sections; the view goes in the tile header. */
export function packScenery(cells: SceneryCell[], writer: BinWriter): SceneryTileView {
  const runs = cells.flatMap((cell) => cell.groups);
  const n = runs.reduce((sum, run) => sum + runCount(run), 0);
  const x = new Int32Array(n), y = new Int32Array(n), z = new Int32Array(n);
  const yaw = new Uint16Array(n), scale = new Uint16Array(n * 3);
  const color: number[] = [];
  let at = 0;
  for (const run of runs) {
    const { poses, colors } = run;
    for (let k = 0; k < poses.length; k += POSE, at++) {
      x[at] = poses[k];
      y[at] = poses[k + 1];
      z[at] = poses[k + 2];
      yaw[at] = poses[k + 3];
      scale[at * 3] = poses[k + 4];
      scale[at * 3 + 1] = poses[k + 5];
      scale[at * 3 + 2] = poses[k + 6];
    }
    if (coloured(run.group)) for (const b of colors!) color.push(b);
  }
  return {
    x: writer.addPacked('scenery.x', x),
    y: writer.addPacked('scenery.y', y),
    z: writer.addPacked('scenery.z', z),
    yaw: writer.addPlanes('scenery.yaw', yaw),
    scale: writer.addPlanes('scenery.scale', scale),
    ...(color.length ? { color: writer.add('scenery.color', Uint8Array.from(color)) } : {}),
    cells: cells.map((cell) => ({ x: cell.x, z: cell.z, groups: cell.groups.map((run) => ({ group: run.group, count: runCount(run), sphere: run.sphere })) })),
  };
}
