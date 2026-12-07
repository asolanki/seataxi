import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { parkPropParts, type PropPart } from './parkprops';
import { streetPropParts } from './streetprops';
import type { BufferView } from './binview';

/**
 * The scenery's shared vocabulary: the map build (scripts/lib/scenery.ts) places every tree, street
 * post and park kit as an instance matrix of one of these groups, per 300 m prop cell, inside the
 * stream tile that holds the cell's centre; the runtime (src/scenery.ts) uploads those matrices as
 * they are and draws each group's templates instanced. Keep this file free of DOM and renderer
 * state: the build imports it.
 */

/** Prop cells are this many metres square: the unit the build bakes and a stream tile carries, each shadowed as one. */
export const SCENERY_CELL = 300;
/**
 * The camera draws a cell's instances by blocks this many metres square, each culled, ranged and
 * LOD-switched on its own, so full canopy detail and small kits can stay near the camera.
 */
export const SCENERY_BLOCK = 100;
/** Props (trees, lights, signals) are sub-pixel well before this; their blocks switch off past it. */
export const PROP_RANGE = 950;
/** A kit draws to this many metres per metre of its height (about two pixels of a phone's view), and at least KIT_RANGE_MIN. */
const KIT_RANGE_PER_M = 120;
const KIT_RANGE_MIN = 200;

/** What an instance list draws. Park kits are `Group.Park + parkPropKey(kind, size)`. */
export const enum Group {
  Trunk = 0,
  Fir = 1,
  Leafy = 2,
  Signal = 3,
  /** Pole and luminaire glass share the lamp's matrix. */
  Lamp = 4,
  Hydrant = 5,
  Bin = 6,
  Park = 16,
  /** Street furniture kits are `Group.Street + streetPropKey(kind, variant)` (src/streetprops.ts). */
  Street = 128,
}

/** Groups whose instances carry a colour (Float32 RGB, linear), in the tile's `color` section. */
export const coloured = (group: number) => group === Group.Fir || group === Group.Leafy;

/** One group's instances in a cell: `count` matrices (and colours) in tile order, plus their bounds. */
export interface SceneryGroupView {
  group: number;
  count: number;
  /** Bounding sphere of every instance of every template the group draws: x, y, z, radius. */
  sphere: [number, number, number, number];
}

export interface SceneryCellView {
  /** The cell's centre, for distance culling, canopy LOD and shadow range. */
  x: number;
  z: number;
  groups: SceneryGroupView[];
}

/** A stream tile's scenery: matrices (16 floats each) and colours (3 floats) back to back, cell by cell. */
export interface SceneryView {
  matrix: BufferView;
  color?: BufferView;
  cells: SceneryCellView[];
}

/**
 * How a template draws: `canopy` takes the per-instance colour (the toon foliage), `trunk` the bark,
 * `cast` and `glow` the street-furniture material with vertex colours (glow lights the luminaire
 * glass at night and never casts a shadow).
 */
export type TemplateKind = 'trunk' | 'canopy' | 'cast' | 'glow';

export interface Template {
  kind: TemplateKind;
  fine: THREE.BufferGeometry;
  /** Trees only: the cheap silhouette past the LOD range, sharing the instance transforms. */
  coarse?: THREE.BufferGeometry;
  /** Trees only: the cheapest one, which a tier that counts triangles draws there instead (src/perf.ts canopyFar). */
  far?: THREE.BufferGeometry;
}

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
  const v = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i).normalize();
    n.setXYZ(i, v.x, v.y, v.z);
  }
  return g.translate(x, y, z);
};
const broadleafGeo = (detail: number) => mergeGeometries([
  lump(detail, 0.62, 0, 0.55, 0),
  lump(detail, 0.48, 0.42, 0.42, 0.18),
  lump(detail, 0.46, -0.38, 0.45, -0.2),
  lump(detail, 0.42, 0.05, 0.95, -0.1),
]);
const trunkGeo = (seg: number, open = false) => new THREE.CylinderGeometry(0.14, 0.24, 1, seg, 1, open).translate(0, 0.5, 0);
// The far silhouettes: one cone, one lump over the cluster's bounds, a bare three-sided trunk.
const farFirGeo = () => new THREE.ConeGeometry(0.95, 2.35, 5, 1, true).translate(0, 1.175, 0);
const farBroadleafGeo = () => lump(0, 0.78, 0, 0.62, 0).scale(1.05, 0.95, 1.05);

const SIGNAL_COLOR = new THREE.Color('#3f4a43');
const POLE_COLOR = new THREE.Color('#7d8580');
const HYDRANT_COLOR = new THREE.Color('#e0b632');
const BIN_COLOR = new THREE.Color('#2f4a3a');

/** Street furniture: one kit per kind. The lamp is a pole plus the flat luminaire glass that glows. */
function streetParts(group: number): PropPart[] {
  switch (group) {
    case Group.Signal:
      return [{
        geo: mergeGeometries([
          new THREE.CylinderGeometry(0.09, 0.11, 5.2, 6).translate(0, 2.6, 0),
          new THREE.CylinderGeometry(0.07, 0.07, 4.2, 5).rotateZ(Math.PI / 2).translate(2.1, 5.05, 0),
          new THREE.BoxGeometry(0.34, 1.0, 0.3).translate(3.7, 4.45, 0),
        ]),
        color: SIGNAL_COLOR, glow: false,
      }];
    case Group.Lamp:
      return [
        {
          geo: mergeGeometries([
            new THREE.CylinderGeometry(0.09, 0.14, 8.6, 6).translate(0, 4.3, 0),
            new THREE.CylinderGeometry(0.05, 0.05, 2.0, 5).rotateX(Math.PI / 2 - 0.12).translate(0, 8.75, 0.95),
          ]),
          color: POLE_COLOR, glow: false,
        },
        { geo: new THREE.BoxGeometry(0.42, 0.16, 0.85).translate(0, 8.82, 2.05), color: POLE_COLOR, glow: true },
      ];
    case Group.Hydrant:
      return [{
        geo: mergeGeometries([
          new THREE.CylinderGeometry(0.16, 0.19, 0.62, 8).translate(0, 0.31, 0),
          new THREE.SphereGeometry(0.17, 8, 4, 0, Math.PI * 2, 0, Math.PI / 2).translate(0, 0.62, 0),
          new THREE.CylinderGeometry(0.06, 0.06, 0.46, 6).rotateZ(Math.PI / 2).translate(0, 0.42, 0),
        ]),
        color: HYDRANT_COLOR, glow: false,
      }];
    case Group.Bin:
      return [{
        geo: mergeGeometries([
          new THREE.CylinderGeometry(0.32, 0.29, 0.95, 10).translate(0, 0.475, 0),
          new THREE.CylinderGeometry(0.34, 0.34, 0.08, 10).translate(0, 0.99, 0),
        ]),
        color: BIN_COLOR, glow: false,
      }];
    default:
      return group >= Group.Street ? streetPropParts(group - Group.Street) : parkPropParts(group - Group.Park);
  }
}

/**
 * One furniture draw from its parts: position and normal, with the part colour as 8-bit vertex
 * colour, merged. The colour is quantized the way the old per-tile bake did, so the furniture
 * keeps its exact shade.
 */
function furniture(parts: PropPart[]): THREE.BufferGeometry {
  const geos = parts.map(({ geo, color }) => {
    const out = new THREE.BufferGeometry();
    out.setAttribute('position', geo.attributes.position);
    out.setAttribute('normal', geo.attributes.normal);
    const count = geo.attributes.position.count;
    const col = new Uint8Array(count * 3);
    const r = Math.round(color.r * 255), g = Math.round(color.g * 255), b = Math.round(color.b * 255);
    for (let i = 0; i < count; i++) {
      col[i * 3] = r;
      col[i * 3 + 1] = g;
      col[i * 3 + 2] = b;
    }
    out.setAttribute('color', new THREE.BufferAttribute(col, 3, true));
    out.setIndex(geo.index);
    return out;
  });
  // mergeGeometries wants every part indexed or none (the boulder is a bare polyhedron).
  const merged = mergeGeometries(geos.every((g) => g.index) ? geos : geos.map((g) => (g.index ? g.toNonIndexed() : g)))!;
  // Indexed either way: the runtime batches every kit into one draw (src/scenery.ts), which wants all indexed.
  if (!merged.index) merged.setIndex(Array.from({ length: merged.getAttribute('position').count }, (_, i) => i));
  merged.computeBoundingSphere();
  return merged;
}

/** The templates a group draws, built on first use (the build only needs them for bounds). */
export function sceneryTemplates(group: number): Template[] {
  switch (group) {
    case Group.Trunk: return [{ kind: 'trunk', fine: trunkGeo(5), coarse: trunkGeo(4), far: trunkGeo(3, true) }];
    case Group.Fir: return [{ kind: 'canopy', fine: firGeo(7)!, coarse: firGeo(4)!, far: farFirGeo() }];
    case Group.Leafy: return [{ kind: 'canopy', fine: broadleafGeo(1)!, coarse: broadleafGeo(0)!, far: farBroadleafGeo() }];
    default: {
      const parts = streetParts(group);
      const out: Template[] = [];
      const cast = parts.filter((p) => !p.glow);
      const glow = parts.filter((p) => p.glow);
      if (cast.length) out.push({ kind: 'cast', fine: furniture(cast) });
      if (glow.length) out.push({ kind: 'glow', fine: furniture(glow) });
      return out;
    }
  }
}

const ranges = new Map<number, number>();
/** How far (m) a group draws: canopy to PROP_RANGE, a kit to KIT_RANGE_PER_M per metre of its height (at least KIT_RANGE_MIN). */
export function propRange(group: number): number {
  if (group === Group.Trunk || group === Group.Fir || group === Group.Leafy) return PROP_RANGE;
  let range = ranges.get(group);
  if (range === undefined) {
    let top = 0;
    for (const t of sceneryTemplates(group)) {
      t.fine.computeBoundingBox();
      top = Math.max(top, t.fine.boundingBox!.max.y);
    }
    range = Math.min(PROP_RANGE, Math.max(KIT_RANGE_MIN, KIT_RANGE_PER_M * top));
    ranges.set(group, range);
  }
  return range;
}
