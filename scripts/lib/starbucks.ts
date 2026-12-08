/**
 * The Starbucks Center, 2401 Utah Ave S in SoDo: Sears, Roebuck and Co.'s 1912 catalog house and
 * its 1915 north addition, Seattle's largest building by floor area, Starbucks' headquarters since
 * 1997 (https://en.wikipedia.org/wiki/Starbucks_Center). OSM draws the whole complex as one outline
 * (way 103052725); the extruder stood all of it at one height. Here it is drawn as it stands on
 * Utah Ave S, east of the rail yard:
 *
 *  - the nine-storey red brick block in the middle, its windows grouped in wide bays between brick
 *    piers with white sills, a white belt under the top floor and a white coping;
 *  - the clock tower on the brick block's east face over the main entrance: three window bays a
 *    face, two storeys over the roof, a white cap, then an inset clock stage with a white clock on
 *    each face and stepped white shoulders at the corners, and on the parapet, one on each face, the
 *    sculpted top of the Siren's head (green hair, her face to just under the eyes, crown and star)
 *    peeking over the edge;
 *  - the white concrete wing north of the brick block and the lower greige block to its south
 *    (today Amazon Fresh Pickup), and the low loading wing behind it.
 *
 * Plan: OSM's outline, cut where the lidar and the photos put the wings' walls (the brick block from
 * 57 m to 134.6 m south of the outline's north wall, the line where the 2021 lidar roof drops to the
 * south block's). The tower stands on OSM's own tower jog in the east wall (14.3 m, a square). Heights
 * are the USGS 3DEP King County 2021 lidar points over the building (NAVD88, the game's y): ground
 * 4.9 m; brick roof 39.0 m and parapet 40.4 m; north wing 39.5 m; south block 29.1 m; loading wing
 * 10.8 m; the tower's corners 56.4 m, its parapet 64.6 m, the Sirens' stars 74-77 m.
 *
 * Look: Wikimedia Commons, Category:Starbucks corporate headquarters: "Starbuckscenter.jpg"
 * (Coolcaesar, CC BY-SA 4.0, 2016, the east front from Utah Ave S), "Starbucks Soto Headquarters.jpg"
 * (Mannivu, CC BY-SA 4.0, 2023), "Starbucks Clock Tower - Flickr - Peter Kaminski.jpg" (CC BY 2.0,
 * the clock stage and two Sirens), "Seattle - Sodo Center 01.jpg", "Seattle - Sodo Center detail 01.jpg",
 * "Seattle - Starbucks HQ from Harbor Island 01.jpg" (Joe Mabel, CC BY-SA 3.0), and Mapillary
 * (CC BY-SA 4.0) images 538317797186443 (the entrance) and 3754724757970560 (the north wing). The
 * Siren is Starbucks' own published vector logo (scripts/data/landmarks/starbucks-siren.json).
 */
import { readFileSync } from 'node:fs';
import type { RecordedWalls } from './facades.ts';
import { project, signedArea, type Ring } from './mapdata.ts';
import type { ArtPiece } from './storefrontart.ts';
import type { LandmarkArt } from './storefrontkit.ts';
import type { Piece, PieceFacade, Structure } from './downtown.ts';

/** The OSM outline the Starbucks Center stands in for. */
export const STARBUCKS_WAY = 103052725;

// ---------- plan ----------
/** The brick block's walls across the outline: its north wall (lat), the south block's north wall (lat) and its west wall (lon). */
const BRICK_NORTH = project(-122.3352718, 47.581141)[1];
const SOUTH_BLOCK_NORTH = project(-122.3352718, 47.580439)[1];
const SOUTH_BLOCK_WEST = project(-122.3359266, 47.580439)[0];
/** The tower: OSM's jog in the east wall (nodes 1189880725 and 2350548877), a 14.3 m square. */
const [TOWER_EAST, TOWER_NORTH] = project(-122.3352562, 47.5808314);
const TOWER_SOUTH = project(-122.3352562, 47.580702)[1];
const TOWER_SIDE = TOWER_SOUTH - TOWER_NORTH;
const TOWER_X = TOWER_EAST - TOWER_SIDE / 2;
const TOWER_Z = (TOWER_NORTH + TOWER_SOUTH) / 2;
/** The clock stage is set in from the shaft's faces by this much (m). */
const STAGE_INSET = 1;

// ---------- heights (lidar, NAVD88 m) ----------
const BRICK_ROOF = 39.2;
const BRICK_PARAPET = 40.4;
const NORTH_ROOF = 39.5;
const NORTH_PARAPET = 40.3;
const SOUTH_ROOF = 29.1;
const LOADING_ROOF = 10.8;
/** Tower: top of its window bays (two storeys over the roof), its cap, the clock stage, the parapet the Sirens stand on. */
const TOWER_WINDOWS = 47;
const TOWER_CAP = 56.4;
const STAGE_TOP = 63.9;
const PARAPET = 64.6;
const CLOCK_Y = 60;
const CLOCK_R = 2.3;
const FLAGPOLE = 79;
/**
 * Stair and elevator penthouses on the roof, from the lidar: [west lon, north lat, east lon, south
 * lat, top NAVD88 m]; brick like the stair tower the Colorado Ave S photo shows on the west face.
 */
const PENTHOUSES: [number, number, number, number, number][] = [
  [-122.3357645, 47.5811501, -122.3354849, 47.5809692, 44.7],
  [-122.3359909, 47.5812134, -122.3358711, 47.5810415, 43.7],
  [-122.3361507, 47.5811591, -122.3360043, 47.5810234, 43.6],
  [-122.3365103, 47.5805078, -122.3363106, 47.5804445, 45.1],
  [-122.3358578, 47.5807249, -122.3357512, 47.5806525, 44.9],
  [-122.3361108, 47.5807249, -122.3360043, 47.5806525, 45],
  [-122.335698, 47.5805078, -122.3356047, 47.5804445, 45.6],
];

// ---------- palette (sampled from the photographs; the green is the logo's) ----------
const BRICK = '#a4503c';
const TRIM = '#f4f1ea';
const NORTH_WALL = '#dcd9cf';
const SOUTH_WALL = '#b9ae95';
const ROOF = '#c9c8c1';
const SIREN_GREEN = '#00704a';
const SIREN_WHITE = '#f1efe9';
const CLOCK_FACE = '#f6f3ea';
const INK = '#1d2226';
const ENTRY_GLASS = '#2b3238';

/** Walls: brick in wide three-light bays between piers (nine floors over 34.3 m), dark sashes, white sills. */
const BRICK_WALLS: RecordedWalls = { material: 'brick', windows: 'triple', bay: 6.2, width: 0.62, height: 0.58, frame: 'dark', floor: 3.81 };
/** The tower's three narrower bays a face, on the same floors. */
const TOWER_WALLS: RecordedWalls = { ...BRICK_WALLS, windows: 'paired', bay: TOWER_SIDE / 3, width: 0.55 };
const BRICK_BLANK: RecordedWalls = { ...BRICK_WALLS, windows: 'none' };
/** The north wing: white precast, large light-framed windows on eight floors. */
const NORTH_WALLS: RecordedWalls = { material: 'concrete', windows: 'triple', bay: 6, width: 0.7, height: 0.62, frame: 'light', floor: 4.33 };
/** The south block: greige concrete, paired windows on six floors. */
const SOUTH_WALLS: RecordedWalls = { material: 'concrete', windows: 'paired', bay: 6.4, width: 0.6, height: 0.5, frame: 'dark', floor: 4.05 };

/** The Siren sculpture (scripts/data/landmarks/starbucks-siren.json): her hair dome, the art on its face, and her crown's outline. */
const SIREN = JSON.parse(readFileSync(new URL('../data/landmarks/starbucks-siren.json', import.meta.url), 'utf8')) as {
  head: { domeRx: number; domeRy: number; art: ArtPiece[]; crown: [number, number][] };
};

// ---------- ring helpers ----------
/** The part of `ring` on one side of the line where coordinate `axis` (0: x, 1: z) is `at`: `above` keeps the larger side. */
function clip(ring: Ring, axis: 0 | 1, at: number, above: boolean): Ring {
  const inside = (p: [number, number]) => (above ? p[axis] >= at : p[axis] <= at);
  const out: Ring = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    if (inside(a)) out.push(a);
    if (inside(a) !== inside(b)) {
      const t = (at - a[axis]) / (b[axis] - a[axis]);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out.filter(([x, z], i) => {
    const [px, pz] = out[(i + out.length - 1) % out.length];
    return Math.hypot(x - px, z - pz) > 0.05;
  });
}

/** The ring's walls moved out (d > 0) or in by d m, mitred at the corners. */
function offset(ring: Ring, d: number): Ring {
  const s = signedArea(ring) > 0 ? 1 : -1;
  const normal = (a: [number, number], b: [number, number]): [number, number] => {
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return [(s * (b[1] - a[1])) / l, (-s * (b[0] - a[0])) / l];
  };
  return ring.map((p, i) => {
    const n1 = normal(ring[(i + ring.length - 1) % ring.length], p);
    const n2 = normal(p, ring[(i + 1) % ring.length]);
    const k = d / Math.max(0.3, 1 + n1[0] * n2[0] + n1[1] * n2[1]);
    return [p[0] + (n1[0] + n2[0]) * k, p[1] + (n1[1] + n2[1]) * k];
  });
}

/** A square about the tower's axis, `half` m from it to each face. */
const towerSquare = (half: number): Ring => [
  [TOWER_X - half, TOWER_Z - half], [TOWER_X + half, TOWER_Z - half], [TOWER_X + half, TOWER_Z + half], [TOWER_X - half, TOWER_Z + half],
];

/** A prism: the same ring at two heights, with recorded walls when given. */
function prism(ring: Ring, y0: number, y1: number, wall: string, facade: PieceFacade, roof?: string, grounded = false, walls?: RecordedWalls): Piece {
  return { sections: [{ y: y0, ring }, { y: y1, ring }], wall, facade, roof, grounded, walls };
}

/** How far the Siren's face stands out from the clock stage's face (m). */
const SIREN_FRONT = 0.25;
/** The crown's depth (m from the clock stage's face): behind the dome's front, so the dome hides its foot. */
const CROWN_BACK = -0.35;
const CROWN_FRONT = 0.1;

/** One face of the clock stage: its middle, outward normal n, right (as seen facing it), and plan points and boxes on it. */
interface StageFace {
  cx: number;
  cz: number;
  nx: number;
  nz: number;
  rx: number;
  rz: number;
  /** Plan point `r` m right of the face's middle and `f` m out from it. */
  p: (r: number, f: number) => [number, number];
  /** A box on the face: r0..r1 across it, f0..f1 out from it, y0..y1. */
  slab: (r0: number, r1: number, f0: number, f1: number, y0: number, y1: number, wall: string, facade: PieceFacade) => Piece;
}

function stageFaces(): StageFace[] {
  const half = TOWER_SIDE / 2 - STAGE_INSET;
  return ([[0, -1], [1, 0], [0, 1], [-1, 0]] as [number, number][]).map(([nx, nz]) => {
    const cx = TOWER_X + nx * half;
    const cz = TOWER_Z + nz * half;
    const rx = nz;
    const rz = -nx;
    const p = (r: number, f: number): [number, number] => [cx + rx * r + nx * f, cz + rz * r + nz * f];
    const slab = (r0: number, r1: number, f0: number, f1: number, y0: number, y1: number, wall: string, facade: PieceFacade) =>
      prism([p(r0, f0), p(r1, f0), p(r1, f1), p(r0, f1)], y0, y1, wall, facade, wall);
    return { cx, cz, nx, nz, rx, rz, p, slab };
  });
}

// ---------- the structure ----------
/** The tower's clock on one face: a white surround, the lit face, its twelve hour marks and two hands at ten past ten. */
function clock(face: StageFace): Piece[] {
  const { p, slab } = face;
  const out: Piece[] = [slab(-2.65, 2.65, -0.1, 0.1, CLOCK_Y - 2.65, CLOCK_Y + 2.65, TRIM, 'plain')];
  // The face, lofted from horizontal slices of the disc.
  out.push({
    sections: Array.from({ length: 13 }, (_, k) => {
      const a = -Math.PI / 2 + (k / 12) * Math.PI;
      const w = Math.max(0.03, CLOCK_R * Math.cos(a));
      return { y: CLOCK_Y + CLOCK_R * Math.sin(a), ring: [p(-w, 0), p(w, 0), p(w, 0.22), p(-w, 0.22)] };
    }),
    wall: CLOCK_FACE, facade: 'neon',
  });
  for (let h = 0; h < 12; h++) {
    const a = (h / 12) * Math.PI * 2;
    const r = CLOCK_R * 0.84;
    const big = h % 3 === 0 ? 0.2 : 0.12;
    const x = Math.sin(a) * r;
    const y = CLOCK_Y + Math.cos(a) * r;
    out.push(slab(x - big, x + big, 0.2, 0.26, y - big * 1.6, y + big * 1.6, INK, 'plain'));
  }
  // Hands: lofted from the centre to the tip (never level, so the loft never flattens).
  for (const [a, len] of [[-Math.PI / 3, 1.15], [Math.PI / 3, 1.75]]) {
    const sq = (c: [number, number], h: number): Ring => [[c[0] - h, c[1] - h], [c[0] + h, c[1] - h], [c[0] + h, c[1] + h], [c[0] - h, c[1] + h]];
    out.push({
      sections: [{ y: CLOCK_Y, ring: sq(p(0, 0.3), 0.09) }, { y: CLOCK_Y + Math.cos(a) * len, ring: sq(p(Math.sin(a) * len, 0.3), 0.07) }],
      wall: INK, facade: 'plain',
    });
  }
  return out;
}

/** The Siren's green hair on one face: a half-elliptic dome standing on the parapet, its front where the art goes. */
function sirenDome(face: StageFace): Piece {
  const { domeRx, domeRy } = SIREN.head;
  return {
    sections: Array.from({ length: 9 }, (_, k) => {
      const a = (k / 8) * (Math.PI / 2);
      const w = Math.max(0.05, domeRx * Math.cos(a));
      return { y: PARAPET + domeRy * Math.sin(a), ring: [face.p(-w, -0.7), face.p(w, -0.7), face.p(w, SIREN_FRONT), face.p(-w, SIREN_FRONT)] };
    }),
    wall: SIREN_GREEN, facade: 'neon', roof: SIREN_GREEN,
  };
}

/**
 * The Siren's crown and star on one face, standing behind the dome's front: their outline (r across
 * the face, up from the parapet) as a solid, one lofted slab per band between the outline's vertex
 * heights, a slab per stretch of the band inside the outline.
 */
function sirenCrown(face: StageFace): Piece[] {
  const outline = SIREN.head.crown;
  const levels = [...new Set(outline.map(([, y]) => y))].sort((a, b) => a - b);
  const ring = (l: number, r: number): Ring => {
    const m = (l + r) / 2;
    const h = Math.max(0.01, (r - l) / 2);
    return [face.p(m - h, CROWN_BACK), face.p(m + h, CROWN_BACK), face.p(m + h, CROWN_FRONT), face.p(m - h, CROWN_FRONT)];
  };
  const out: Piece[] = [];
  for (let k = 1; k < levels.length; k++) {
    const [y0, y1] = [levels[k - 1], levels[k]];
    const ym = (y0 + y1) / 2;
    // The outline's edges across this band, as their r at its foot and its head, left to right.
    const edges: [number, number][] = [];
    outline.forEach(([ar, ay], i) => {
      const [br, by] = outline[(i + 1) % outline.length];
      if ((ay - ym) * (by - ym) >= 0) return;
      edges.push([ar + ((br - ar) * (y0 - ay)) / (by - ay), ar + ((br - ar) * (y1 - ay)) / (by - ay)]);
    });
    edges.sort((a, b) => a[0] + a[1] - b[0] - b[1]);
    for (let e = 0; e + 1 < edges.length; e += 2) {
      out.push({
        sections: [{ y: PARAPET + y0, ring: ring(edges[e][0], edges[e + 1][0]) }, { y: PARAPET + y1, ring: ring(edges[e][1], edges[e + 1][1]) }],
        wall: SIREN_WHITE, facade: 'neon',
      });
    }
  }
  return out;
}

export function starbucksCenter(find: (id: number) => Ring | null): Structure | null {
  const outline = find(STARBUCKS_WAY);
  if (!outline) return null;
  const north = clip(outline, 1, BRICK_NORTH, false);
  const brick = clip(clip(outline, 1, BRICK_NORTH, true), 1, SOUTH_BLOCK_NORTH, false);
  const southAll = clip(outline, 1, SOUTH_BLOCK_NORTH, true);
  const south = clip(southAll, 0, SOUTH_BLOCK_WEST, true);
  const loading = clip(southAll, 0, SOUTH_BLOCK_WEST, false);
  const street = 4.9;
  const pieces: Piece[] = [
    // The north wing, its parapet and coping.
    prism(north, 0, NORTH_ROOF, NORTH_WALL, 'punched', undefined, true, NORTH_WALLS),
    prism(north, NORTH_ROOF, NORTH_PARAPET, NORTH_WALL, 'punched', undefined, false, { ...NORTH_WALLS, windows: 'none' }),
    prism(offset(north, 0.12), NORTH_PARAPET, NORTH_PARAPET + 0.2, TRIM, 'plain', ROOF),
    // The brick block: nine floors, its brick parapet, the white belt under the top floor and the coping.
    prism(brick, 0, BRICK_ROOF, BRICK, 'punched', undefined, true, BRICK_WALLS),
    prism(brick, BRICK_ROOF, BRICK_PARAPET, BRICK, 'punched', undefined, false, BRICK_BLANK),
    prism(offset(brick, 0.15), street + 8 * BRICK_WALLS.floor - 0.45, street + 8 * BRICK_WALLS.floor, TRIM, 'plain'),
    prism(offset(brick, 0.2), BRICK_PARAPET - 0.25, BRICK_PARAPET + 0.15, TRIM, 'plain', ROOF),
    // The south block and the loading wing behind it.
    prism(south, 0, SOUTH_ROOF, SOUTH_WALL, 'punched', undefined, true, SOUTH_WALLS),
    prism(offset(south, 0.1), SOUTH_ROOF, SOUTH_ROOF + 0.25, '#cfc6b0', 'plain', ROOF),
    prism(loading, 0, LOADING_ROOF, SOUTH_WALL, 'plain', ROOF, true),
  ];

  // The clock tower: its window bays, the plain brick over them up to the white cap.
  const shaft = towerSquare(TOWER_SIDE / 2);
  pieces.push(
    prism(shaft, 0, TOWER_WINDOWS, BRICK, 'punched', undefined, true, TOWER_WALLS),
    prism(shaft, TOWER_WINDOWS, TOWER_CAP, BRICK, 'punched', undefined, false, BRICK_BLANK),
    prism(offset(shaft, 0.12), TOWER_WINDOWS - 0.3, TOWER_WINDOWS, TRIM, 'plain'),
    prism(offset(shaft, 0.25), TOWER_CAP - 0.5, TOWER_CAP + 0.1, TRIM, 'plain', TRIM),
  );
  // The clock stage, the white band under its coping, the coping the Sirens stand on, the flagpole.
  const stage = towerSquare(TOWER_SIDE / 2 - STAGE_INSET);
  pieces.push(
    prism(stage, TOWER_CAP + 0.1, STAGE_TOP, BRICK, 'punched', undefined, false, BRICK_BLANK),
    prism(offset(stage, 0.1), STAGE_TOP - 1.6, STAGE_TOP - 1.2, TRIM, 'plain'),
    prism(offset(stage, 0.2), STAGE_TOP, PARAPET, TRIM, 'plain', TRIM),
    prism(towerSquare(0.08), PARAPET, FLAGPOLE, '#e4e4e0', 'plain', '#e4e4e0'),
  );
  // Stepped shoulders at the corners: a brick pier climbing the stage's corner under two white steps.
  for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    const corner = (out: number, size: number): Ring => {
      const x0 = TOWER_X + sx * (TOWER_SIDE / 2 + out);
      const z0 = TOWER_Z + sz * (TOWER_SIDE / 2 + out);
      const x1 = x0 - sx * size;
      const z1 = z0 - sz * size;
      return [[Math.min(x0, x1), Math.min(z0, z1)], [Math.max(x0, x1), Math.min(z0, z1)], [Math.max(x0, x1), Math.max(z0, z1)], [Math.min(x0, x1), Math.max(z0, z1)]];
    };
    pieces.push(
      prism(corner(0, 2), TOWER_CAP + 0.1, CLOCK_Y - 0.6, BRICK, 'punched', BRICK, false, BRICK_BLANK),
      prism(corner(0.1, 2.2), CLOCK_Y - 0.6, CLOCK_Y - 0.1, TRIM, 'plain', TRIM),
      prism(corner(-0.4, 1.4), CLOCK_Y - 0.1, CLOCK_Y + 0.9, TRIM, 'plain', TRIM),
    );
  }
  for (const face of stageFaces()) pieces.push(...clock(face), sirenDome(face), ...sirenCrown(face));
  for (const [west, north, east, south, top] of PENTHOUSES) {
    const [x0, z0] = project(west, north);
    const [x1, z1] = project(east, south);
    pieces.push(prism([[x0, z0], [x1, z0], [x1, z1], [x0, z1]], BRICK_ROOF, top, BRICK, 'punched', ROOF, false, BRICK_BLANK));
  }
  // The main entrance under the tower: a two-storey dark glass bay standing out of its east face.
  const entryHalf = 3.6;
  pieces.push(prism([
    [TOWER_EAST - 0.2, TOWER_Z - entryHalf], [TOWER_EAST + 0.6, TOWER_Z - entryHalf], [TOWER_EAST + 0.6, TOWER_Z + entryHalf], [TOWER_EAST - 0.2, TOWER_Z + entryHalf],
  ], 0, street + 8.6, ENTRY_GLASS, 'curtain', ENTRY_GLASS, true));
  return { name: 'Starbucks Center', way: STARBUCKS_WAY, base: outline, pieces };
}

/**
 * The Siren's face on each face of the clock stage: Starbucks' logo art (her face, eyes and the
 * white of her hair, lit after dark) on the front of the green dome.
 */
export function starbucksArt(outline: Ring | null): LandmarkArt[] {
  if (!outline) return [];
  const { domeRx, domeRy, art } = SIREN.head;
  return stageFaces().map(({ cx, cz, nx, nz, rx, rz }) => ({
    pieces: art,
    at: { x: cx + nx * SIREN_FRONT - rx * domeRx, y: PARAPET + domeRy, z: cz + nz * SIREN_FRONT - rz * domeRx, rx, rz, fx: nx, fz: nz },
    lit: true,
  }));
}
