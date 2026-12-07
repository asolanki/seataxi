// world:check props: street furniture, trees, park kits, street-name posts, sitters and encampment
// items standing in a drivable lane; tree canopies and posts (lights, signals, name posts) through a
// deck over them; walks people take along a freeway's shoulder. Reads the tiles' baked scenery,
// map.json's signs, sitters and encampments, and tables.bin's walking graph (scripts/check/loadmap.ts).
import type { CampMap } from '../../src/encampments.ts';
import { Group, sceneryTemplates, type SceneryView } from '../../src/scenerykit.ts';
import { viewOf } from '../../src/binview.ts';
import type { StreamTileMeta } from '../../src/streamtiles.ts';
import type { MapTile } from './loadmap.ts';
import { mergeNear, SegmentGrid, severityOf, TileSurfaces, type Finding, type World } from './worldgeo.ts';

export const PROP_KINDS = ['prop-in-lane', 'canopy-deck', 'post-deck', 'walk-on-freeway'] as const;

/** How far inside a roadway's edge a prop's foot stands (m): minor, major, severe (a lane is ~3.3 m). */
const LANE_LIMITS = [0.5, 1.5, 3];
/** A prop at the road's level: its foot within this of the road surface (m). */
const LEVEL = 1.5;
/** A deck's structure under its road surface (scripts/lib/parks.ts DECK_DEPTH): a canopy reaching into it, through it, well through it (m). */
const DECK_DEPTH = 2.5;
const CANOPY_LIMITS = [0.3, DECK_DEPTH, DECK_DEPTH + 3];
/** A post's top reaching into a deck over it (m), as for canopies: a light's head at the deck's underside is minor. */
const POST_LIMITS = CANOPY_LIMITS;
/** A street-name post's top: its blades (src/signs.ts FIRST_BLADE_Y and the blades over it). */
const SIGN_TOP = 3.6;
/** Walks are sampled this often (m) at the middle of the band walkers keep to. */
const WALK_STEP = 3;
/** Closed-walk runs this long (m): minor, major, severe. */
const WALK_LIMITS = [3, 15, 60];
/** Freeway classes nobody walks beside (scripts/lib/tables.ts NO_FOOT). */
const FREEWAY = /^(motorway|trunk)(_link)?$/;
/** Walkers keep to this band of a sidewalk (src/streetlife.ts WALK_EDGE_MIN, WALK_EDGE_PAD). */
const WALK_EDGE_MIN = 1.7;
const WALK_EDGE_PAD = 0.5;
const MERGE = 6;
/** A walk runs alongside a freeway when their directions are within ~35° (cosine). */
const PARALLEL = 0.8;

const GROUP_NAMES: Record<number, string> = {
  [Group.Trunk]: 'tree', [Group.Signal]: 'signal', [Group.Lamp]: 'lamp', [Group.Hydrant]: 'hydrant', [Group.Bin]: 'bin',
};

/** Something standing on the ground: what it is, its foot and, for a post or a kit, its top. */
export interface Prop {
  what: string;
  x: number;
  y: number;
  z: number;
  top?: number;
}

/** A tree canopy: its centre, radius and vertical span. */
export interface Canopy {
  x: number;
  z: number;
  r: number;
  base: number;
  top: number;
}

/** A recall case's edit to what the props section reads. */
export interface PropEdit {
  props?(props: Prop[]): void;
  canopies?(canopies: Canopy[]): void;
  /** life.walkClosed, per road point. */
  walkClosed?(closed: Uint8Array): void;
}

/** The tile's baked scenery (src/scenery.ts Scenery.add): props by their foot, canopies by their bounds. */
export function tileScenery(tile: MapTile): { props: Prop[]; canopies: Canopy[] } {
  const view = tile.header.scenery as SceneryView | undefined;
  const props: Prop[] = [];
  const canopies: Canopy[] = [];
  if (!view) return { props, canopies };
  const matrix = viewOf<Float32Array>(tile.buffer, view.matrix, tile.base);
  let m = 0;
  for (const cell of view.cells) {
    for (const { group, count } of cell.groups) {
      const box = templateBox(group);
      for (let i = 0; i < count; i++, m++) {
        const e = matrix.subarray(m * 16, m * 16 + 16);
        const x = e[12], y = e[13], z = e[14];
        if (group === Group.Fir || group === Group.Leafy) {
          const sx = Math.hypot(e[0], e[1], e[2]), sy = Math.hypot(e[4], e[5], e[6]);
          canopies.push({ x, z, r: sx * box.r, base: y + sy * box.y0, top: y + sy * box.y1 });
        } else if (group !== Group.Trunk) {
          const sy = Math.hypot(e[4], e[5], e[6]);
          props.push({ what: GROUP_NAMES[group] ?? 'park kit', x, y, z, top: y + sy * box.y1 });
        } else {
          props.push({ what: GROUP_NAMES[group], x, y, z });
        }
      }
    }
  }
  return { props, canopies };
}

const boxes = new Map<number, { r: number; y0: number; y1: number }>();
/** A scenery template's reach (m, at scale 1): horizontal radius and vertical span. */
function templateBox(group: number) {
  let box = boxes.get(group);
  if (box) return box;
  let r = 0, y0 = Infinity, y1 = -Infinity;
  for (const t of sceneryTemplates(group)) {
    t.fine.computeBoundingBox();
    const b = t.fine.boundingBox!;
    r = Math.max(r, b.max.x, -b.min.x, b.max.z, -b.min.z);
    y0 = Math.min(y0, b.min.y);
    y1 = Math.max(y1, b.max.y);
  }
  box = { r, y0, y1 };
  boxes.set(group, box);
  return box;
}

export function checkProps(world: World, edit?: PropEdit): Finding[] {
  const { map } = world;
  const found: Finding[] = [];
  const decks = new TileSurfaces(world, ['decks']);
  const size = map.meta.tiles.size;
  const tiles = world.tiles();
  const inTiles = (x: number, z: number) => tiles.some((t) => x >= t.x && x < t.x + size && z >= t.z && z < t.z + size);

  // Things standing on the street side: the tiles' scenery, the street-name posts, sitters, camps.
  const props: Prop[] = [];
  const canopies: { c: Canopy; tile: MapTile }[] = [];
  for (const meta of tiles) {
    const tile = map.tile(meta);
    const s = tileScenery(tile);
    props.push(...s.props);
    for (const c of s.canopies) canopies.push({ c, tile });
  }
  for (const s of map.meta.signs as { x: number; y: number; z: number }[]) if (inTiles(s.x, s.z)) props.push({ what: 'street sign', x: s.x, y: s.y, z: s.z, top: s.y + SIGN_TOP });
  const sitters = map.meta.sitters as number[];
  for (let i = 0; i < sitters.length; i += 8) if (inTiles(sitters[i], sitters[i + 2])) props.push({ what: 'sitter', x: sitters[i], y: sitters[i + 1], z: sitters[i + 2] });
  const camps = map.meta.encampments as CampMap;
  for (const site of camps.sites) {
    for (const state of site.states) {
      for (const [kind, x, y, z] of [...state.items, ...state.van]) if (inTiles(x, z)) props.push({ what: `${kind} (${site.name})`, x, y, z });
    }
  }
  edit?.props?.(props);
  for (const p of props) {
    let depth = -Infinity, road = '', dy = 0;
    for (const hit of world.roads.near(p.x, p.z, (l) => l.half - LANE_LIMITS[0])) {
      if (Number.isNaN(hit.y) || Math.abs(hit.y - p.y) > LEVEL) continue;
      // Freeway lamps stand on the median and shoulder barriers, inside OSM's roadway width by design.
      if (p.what === 'lamp' && FREEWAY.test(hit.line.kind)) continue;
      if (hit.line.half - hit.d > depth) { depth = hit.line.half - hit.d; road = hit.line.name || hit.line.kind; dy = p.y - hit.y; }
    }
    const sev = severityOf(depth, LANE_LIMITS);
    if (sev) found.push({ section: 'props', kind: 'prop-in-lane', severity: sev, name: `${p.what} on ${road}`, x: p.x, y: p.y, z: p.z, value: depth, unit: 'm', detail: `${p.what} stands ${depth.toFixed(1)} m inside the roadway of ${road}, ${dy.toFixed(2)} m over its surface` });
  }

  // Canopies into a deck over them: the deck's road surface less its structure.
  const flat = canopies.map((k) => k.c);
  edit?.canopies?.(flat);
  for (let i = 0; i < flat.length; i++) {
    const c = flat[i];
    const tile = canopies[i]?.tile ?? map.tile(tiles.find((t) => c.x >= t.x && c.x < t.x + size && c.z >= t.z && c.z < t.z + size)!);
    const grid = decks.around(tile);
    let worst = -Infinity;
    // The crown's core: a canopy's rim brushing a deck's edge is not through it.
    for (const [dx, dz] of [[0, 0], [0.35, 0], [-0.35, 0], [0, 0.35], [0, -0.35]]) {
      for (const h of grid.heights(c.x + dx * c.r, c.z + dz * c.r)) {
        // A deck over the canopy's foot: how far the canopy reaches into its structure.
        if (h < c.base + 0.5) continue;
        worst = Math.max(worst, c.top - (h - DECK_DEPTH));
      }
    }
    const sev = severityOf(worst, CANOPY_LIMITS);
    if (sev) found.push({ section: 'props', kind: 'canopy-deck', severity: sev, name: world.nearName(c.x, c.z), x: c.x, y: c.top, z: c.z, value: worst, unit: 'm', detail: `canopy top ${worst.toFixed(1)} m into the structure of the deck over it` });
  }

  // Posts into a deck over them: a freeway light under the street spanning it, its head through the deck.
  const byTile = new Map<StreamTileMeta, Prop[]>();
  for (const p of props) {
    if (p.top === undefined) continue;
    const meta = tiles.find((t) => p.x >= t.x && p.x < t.x + size && p.z >= t.z && p.z < t.z + size);
    if (!meta) continue;
    const list = byTile.get(meta);
    if (list) list.push(p);
    else byTile.set(meta, [p]);
  }
  for (const [meta, posts] of byTile) {
    const grid = decks.around(map.tile(meta));
    for (const p of posts) {
      let worst = -Infinity;
      // Only a deck overhead: a surface at the post's own level is the barrier a freeway light stands on.
      for (const h of grid.heights(p.x, p.z)) if (h > p.y + DECK_DEPTH) worst = Math.max(worst, p.top! - (h - DECK_DEPTH));
      const sev = severityOf(worst, POST_LIMITS);
      if (sev) found.push({ section: 'props', kind: 'post-deck', severity: sev, name: `${p.what} at ${world.nearName(p.x, p.z)}`, x: p.x, y: p.top!, z: p.z, value: worst, unit: 'm', detail: `${p.what}'s top ${worst.toFixed(1)} m into the structure of the deck over it` });
    }
  }

  // Walks along a freeway: the middle of each open sidewalk band, at the walk's level, inside a freeway's roadway or shoulder.
  const t = map.tables();
  const closed = new Uint8Array(t.life.walkClosed);
  edit?.walkClosed?.(closed);
  const freeways = world.roads.lines.filter((l) => FREEWAY.test(l.kind) || l.freeway);
  const freewayGrid = new SegmentGrid(freeways);
  for (const line of world.walks.lines) {
    const start = t.streets.start[line.id];
    const n = line.pts.length / 2;
    let run = 0, worst = 0, wx = 0, wz = 0, freewayName = '';
    const flush = () => {
      const sev = severityOf(worst, WALK_LIMITS);
      if (sev) found.push({ section: 'props', kind: 'walk-on-freeway', severity: sev, name: `${line.name || line.kind} beside ${freewayName}`, x: wx, z: wz, value: worst, unit: 'm', detail: `${worst.toFixed(0)} m of open sidewalk on ${freewayName}'s roadway or shoulder` });
      worst = 0;
    };
    for (const side of [1, -1]) {
      run = 0;
      for (let i = 0; i < n - 1; i++) {
        if (closed[start + i] & (side > 0 ? 1 : 2)) { if (run > worst) worst = run; run = 0; continue; }
        const ax = line.pts[i * 2], az = line.pts[i * 2 + 1], bx = line.pts[i * 2 + 2], bz = line.pts[i * 2 + 3];
        const len = Math.hypot(bx - ax, bz - az);
        if (len < 0.01) continue;
        const nx = -(bz - az) / len * side, nz = (bx - ax) / len * side;
        const off = line.half + (WALK_EDGE_MIN + line.sidewalk - WALK_EDGE_PAD) / 2;
        const steps = Math.max(1, Math.round(len / WALK_STEP));
        for (let k = 0; k < steps; k++) {
          const f = (k + 0.5) / steps;
          const x = ax + (bx - ax) * f + nx * off, z = az + (bz - az) * f + nz * off;
          const h = line.hint;
          const y = h ? h[i] * (1 - f) + h[i + 1] * f : world.terrain.at(x, z);
          // Alongside: a crossing's walk (a crosswalk over a ramp's mouth) runs across the freeway, not with it.
          const on = freewayGrid.near(x, z, (l) => l.half + 1).find((hit) => {
            if (Number.isNaN(hit.y) || Math.abs(hit.y - y) > LEVEL) return false;
            const q = hit.line.pts, j = hit.i * 2;
            const fx = q[j + 2] - q[j], fz = q[j + 3] - q[j + 1];
            return Math.abs(fx * (bx - ax) + fz * (bz - az)) / (Math.hypot(fx, fz) * len || 1) > PARALLEL;
          });
          if (on) {
            run += len / steps;
            freewayName = on.line.name || on.line.kind;
            if (run > worst) { worst = run; wx = x; wz = z; }
          } else run = 0;
        }
      }
    }
    flush();
  }
  return mergeNear(found, MERGE);
}

