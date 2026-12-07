/**
 * Downtown's signature buildings, hand-built where OSM's stacked building:parts can't carry the
 * shape: Columbia Center's three concave lobes, Rainier Square Tower's sloping skirt, the Smith
 * Tower's terracotta shaft and pyramid, 1201 Third Avenue's crown, and the Public Market Center
 * sign and clock in red neon at the foot of Pike Street; SoDo's Starbucks Center is described in
 * starbucks.ts and drawn with them.
 *
 * Each is described here as lofted pieces in world meters (x, z as projected; y is NAVD88
 * elevation, the game's own vertical datum) and drawn by city.ts into the building mesh, so they
 * take the building shader's windows and night glow like every other building (and the sign's
 * neon lights up after dark). Plans come from the OSM ways; tower tier tops are read off the USGS
 * 3DEP King County 2021 lidar point cloud (the buildings table has no record for these, because
 * OSM maps them only as parts), and the dimensions and materials from the sources cited with each.
 */
import * as THREE from 'three';
import { dicksStructures, DICKS_WAYS } from './dicks.ts';
import type { RecordedWalls } from './facades.ts';
import { glyphRuns } from './landmarks.ts';
import { project, signedArea, type Ring } from './mapdata.ts';
import { starbucksCenter, STARBUCKS_WAY } from './starbucks.ts';

/** How a piece's walls are shaded (city.ts maps these to its Facade kinds). */
export type PieceFacade = 'punched' | 'curtain' | 'plain' | 'diagrid' | 'neon';

export interface Piece {
  /** Horizontal sections bottom to top: y is NAVD88 meters and every ring has the same vertex count. */
  sections: { y: number; ring: Ring }[];
  wall: string;
  facade: PieceFacade;
  /** Flat roof colour over the top section; omitted where the section closes to a point. */
  roof?: string;
  /** A shaft standing on the street: its first section is carried down to the ground (its own y is ignored). */
  grounded?: boolean;
  /** Walls in a recorded material with its window grid, floors counted from the structure's street (facades.ts), instead of `facade`'s. */
  walls?: RecordedWalls;
}

export interface Structure {
  name: string;
  /** OSM element the structure is keyed to (for the window seed). */
  way: number;
  /** Ground footprint: the street level the facade's floors count from is the lowest ground under it. */
  base: Ring;
  pieces: Piece[];
}

/** Building:parts drawn here instead of extruded from OSM. */
const COLUMBIA = { neWing: 331293871, eastBlock: 418132520, eastInner: 418132515, crescentInner: 418132517, crescent: 418132525 };
const RAINIER_SQUARE_SLABS = [
  686348092, 686348093, 686348094, 686348095, 686348096, 686348097, 686348098, 686348099, 686348100, 686348101,
  686348102, 686348103, 686348104, 686348105, 686348106, 686348107, 686348109, 686348110, 686348111, 686348112, 686348116,
];
const SMITH = { shaft: 418140386, dome: 418140384, spire: 418140385 };
/** 1201 Third: the shaft, crown and spire parts and the two crossed arm parts OSM stacks on the shaft. */
const THIRD_1201 = { shaft: 331322649, crown: 331322650, spire: 331324934, armsEW: 331424981, armsNS: 488923802 };

/** OSM ways the hand-built structures replace: the towers' parts, the Dick's buildings and the Starbucks Center. */
export const TOWER_WAYS = new Set([
  ...Object.values(COLUMBIA), ...RAINIER_SQUARE_SLABS, ...Object.values(SMITH), ...Object.values(THIRD_1201), ...DICKS_WAYS, STARBUCKS_WAY,
]);

// ---------- ring helpers ----------
const centroid = (ring: Ring): [number, number] => [ring.reduce((s, p) => s + p[0], 0) / ring.length, ring.reduce((s, p) => s + p[1], 0) / ring.length];

/** The ring grown (d > 0) or shrunk about its centroid by d meters along each vertex's radius. */
function scaled(ring: Ring, d: number): Ring {
  const [cx, cz] = centroid(ring);
  return ring.map(([x, z]) => {
    const r = Math.hypot(x - cx, z - cz) || 1;
    return [x + ((x - cx) / r) * d, z + ((z - cz) / r) * d];
  });
}

/** A prism: the same ring at two heights. */
const prism = (ring: Ring, y0: number, y1: number, wall: string, facade: PieceFacade, roof?: string, grounded = false): Piece =>
  ({ sections: [{ y: y0, ring }, { y: y1, ring }], wall, facade, roof, grounded });

/** A ring closing to its centroid at `apex`: pyramids and spires. */
function pyramid(ring: Ring, y0: number, apex: number, wall: string, facade: PieceFacade): Piece {
  const c = centroid(ring);
  return { sections: [{ y: y0, ring }, { y: apex, ring: ring.map(() => c) }], wall, facade };
}

/** A local frame: (u, v) meters from `origin` along `ux` and the perpendicular to its left. */
function frame(origin: [number, number], toward: [number, number]) {
  const l = Math.hypot(toward[0] - origin[0], toward[1] - origin[1]);
  const ux = (toward[0] - origin[0]) / l;
  const uz = (toward[1] - origin[1]) / l;
  return (u: number, v: number): [number, number] => [origin[0] + ux * u - uz * v, origin[1] + uz * u + ux * v];
}

// ---------- Columbia Center ----------
/**
 * Columbia Center (Chester L. Lindsey Architects, 1985), 701 Fifth Ave: 76 floors, 284 m (933 ft)
 * to the roof. "Three geometric concave facades with two setbacks, causing the building to appear
 * like three towers standing side by side"; the base is Rosa Purino Carnelian granite, the shaft
 * near-black glass (https://en.wikipedia.org/wiki/Columbia_Center,
 * https://sah-archipedia.org/buildings/WA-01-033-0065).
 * Plan: the OSM parts (Bing traces of the three lobes), which the lidar's roofs fit to a meter.
 * Tier tops from the lidar (NAVD88): the west crescent's roof 321.0 m (284 m over Fifth Avenue's
 * 37 m), its rooftop plant to 327.6 m; the east lobe 264.2 m; the north-east lobe 197.1 m.
 */
const COLUMBIA_GLASS = '#1c1e25';
const COLUMBIA_ROOF = '#3a3634';

function columbiaCenter(find: (id: number) => Ring | null): Structure | null {
  const crescent = find(COLUMBIA.crescent);
  const inner = find(COLUMBIA.crescentInner);
  const east = find(COLUMBIA.eastBlock);
  const ne = find(COLUMBIA.neWing);
  if (!crescent || !inner || !east || !ne) return null;
  return {
    name: 'Columbia Center',
    way: COLUMBIA.crescent,
    base: crescent,
    pieces: [
      prism(ne, 0, 197.1, COLUMBIA_GLASS, 'curtain', COLUMBIA_ROOF, true),
      prism(east, 0, 264.2, COLUMBIA_GLASS, 'curtain', COLUMBIA_ROOF, true),
      prism(crescent, 0, 321.0, COLUMBIA_GLASS, 'curtain', COLUMBIA_ROOF, true),
      // Rooftop plant and window-washing gear behind a screen, set in from the crescent's edges.
      prism(scaled(inner, -3), 321.0, 325.5, '#2b2d31', 'plain', '#4a4744'),
    ],
  };
}

// ---------- Rainier Square Tower ----------
/**
 * Rainier Square Tower (NBBJ, 2020), 401 Union St: 58 floors, 259 m. "A 'sloping' appearance,
 * starting with a wide base and gradually becoming slimmer at higher floors ... the taper was
 * lowered so as not to obscure views of the unique 'pedestal' base of Minoru Yamasaki's adjacent
 * Rainier Tower" (https://en.wikipedia.org/wiki/Rainier_Square_Tower). OSM maps the taper as 21
 * floor slabs (ways 686348092–686348116, heights over a 44.3 m NAVD88 base: the lidar roof at
 * 299.3 m less the tagged 255 m); the table below is each slab's mid-height and its reach toward
 * Fifth Avenue (u) and Union Street (v), lofted into the smooth concave skirt the slabs step along.
 * Frame: OSM nodes 6433168326 (the west corner) toward 6433168329 along the University St face.
 */
const RAINIER_BASE = 44.3;
/** [height over the base, reach along u, reach along v], from the OSM slabs. */
const RAINIER_PROFILE: [number, number, number][] = [
  [9.15, 75.2, 43.3], [17.5, 75.2, 43.3], [28, 72.5, 43.3], [32.2, 69.6, 43.3], [36.4, 66.8, 43.3],
  [40.6, 64.2, 42.8], [44.8, 62.0, 42.3], [48.9, 59.9, 41.9], [53.1, 58.0, 41.4], [57.3, 56.0, 41.0],
  [61.5, 54.3, 40.7], [65.7, 52.8, 40.3], [69.9, 51.3, 40.0], [74.1, 49.9, 39.7], [78.3, 48.7, 39.5],
  [82.5, 47.5, 39.2], [86.7, 46.3, 38.9], [92.9, 44.3, 38.5], [103.4, 42.1, 38.1], [118.1, 40.1, 37.6],
  [137, 38.4, 37.2], [147.4, 36.3, 36.8], [255, 36.3, 36.8],
];
/** Below the 89 m floor the west corner is cut back in a shallow concave curve (the slabs' notch). */
const RAINIER_ARC_TOP = 88.75;

function rainierSquare(find: (id: number) => Ring | null): Structure | null {
  const top = find(686348112);
  if (!top) return null;
  const at = frame(project(-122.3355528, 47.6092072), project(-122.335139, 47.6093775));
  const ring = (h: number, u: number, v: number): Ring => {
    // The notch from (11.85, 0) round to (0, 6): halfway between its chord and a quarter ellipse,
    // as OSM traces it; it closes up into the sharp corner just above RAINIER_ARC_TOP.
    const k = THREE.MathUtils.clamp((h - RAINIER_ARC_TOP) / 8, 0, 1);
    const arc: Ring = [];
    for (let i = 0; i <= 4; i++) {
      const a = (i / 4) * (Math.PI / 2);
      const t = i / 4;
      arc.push(at(((11.85 * Math.cos(a) + 11.85 * (1 - t)) / 2) * (1 - k), ((6 * Math.sin(a) + 6 * t) / 2) * (1 - k)));
    }
    return [...arc, at(0, v), at(u, v), at(u, 0)];
  };
  const sections = RAINIER_PROFILE.map(([h, u, v]) => ({ y: RAINIER_BASE + h, ring: ring(h, u, v) }));
  const crown = ring(255, 36.3, 36.8);
  return {
    name: 'Rainier Square Tower',
    way: 686348112,
    base: top,
    pieces: [
      { sections, wall: '#93a7b2', facade: 'curtain', roof: '#6d7378' },
      // The roof screen: a glass parapet to the lidar's 301.5 m.
      prism(scaled(crown, -0.4), RAINIER_BASE + 255, 301.5, '#a9bac3', 'plain', '#6d7378'),
    ],
  };
}

// ---------- Smith Tower ----------
/**
 * Smith Tower (Gaggin & Gaggin, 1914), 506 Second Ave at Yesler Way: a 22-storey base and a
 * tower to the 35th-floor observation deck under a pyramid, 38 floors, 143 m curb to pyramid top;
 * "clad in granite at the base, and the rest in gleaming white terra cotta", the pyramid crowned by
 * a glass globe lantern (https://en.wikipedia.org/wiki/Smith_Tower). The base stays OSM's way
 * 52781661 (75 m, lidar roof 85.1 m NAVD88); the tower is drawn on OSM's tower part (way
 * 418140386). Lidar (NAVD88): eaves 127.6 m, pyramid 147 m at the lantern, finial 153 m.
 */
const TERRACOTTA = '#e6e2d6';
const SMITH_EAVES = 127.6;

function smithTower(find: (id: number) => Ring | null): Structure | null {
  const shaft = find(SMITH.shaft);
  if (!shaft) return null;
  const deck = SMITH_EAVES - 4.2;
  const [cx, cz] = centroid(shaft);
  const lantern = (r: number): Ring => Array.from({ length: 8 }, (_, i) => {
    const a = (i / 8) * Math.PI * 2;
    return [cx + Math.cos(a) * r, cz + Math.sin(a) * r];
  });
  return {
    name: 'Smith Tower',
    way: SMITH.shaft,
    base: shaft,
    pieces: [
      prism(shaft, 0, SMITH_EAVES, TERRACOTTA, 'punched', TERRACOTTA, true),
      // The 35th-floor observation deck's balcony and its parapet, wrapping the shaft.
      prism(scaled(shaft, 1.1), deck - 0.5, deck, '#d9d4c6', 'plain', '#cfc9ba'),
      prism(scaled(shaft, 1.05), deck, deck + 1.1, '#efebe1', 'plain', '#efebe1'),
      // Cornice under the pyramid.
      prism(scaled(shaft, 0.5), SMITH_EAVES - 0.9, SMITH_EAVES, '#f1eee6', 'plain', TERRACOTTA),
      // The terracotta pyramid with its dormer floors, the glass globe lantern and the finial.
      pyramid(scaled(shaft, 0.2), SMITH_EAVES, 146.6, TERRACOTTA, 'punched'),
      prism(lantern(1.3), 145.4, 148.2, '#e8f0ff', 'neon', '#e8f0ff'),
      pyramid(lantern(0.35), 148.2, 153, '#9aa1a3', 'plain'),
    ],
  };
}

// ---------- 1201 Third Avenue ----------
/**
 * 1201 Third Avenue (Kohn Pedersen Fox, 1988; "the Spark Plug"): 55 floors, 235.3 m to the top of
 * its crown; the first tower under the 1985 downtown plan's call for "interesting profiles"
 * (https://en.wikipedia.org/wiki/1201_Third_Avenue). Granite piers frame bowed glass bays on all
 * four sides; above them a lattice pyramid rises out of four flat-topped screens.
 * Plan: OSM's shaft part (way 331322649: a 44 m square with a bowed bay on each side) and crown
 * part (way 331322650, a 26.7 m square). Lidar tiers (NAVD88): bays 196 m, square shaft 207 m,
 * screens 242 m, pyramid apex 256 m, spire 262 m.
 */
const THIRD_GRANITE = '#a58e84';
const THIRD_GLASS = '#5d7f86';

function thirdAvenue1201(find: (id: number) => Ring | null): Structure | null {
  const shaft = find(THIRD_1201.shaft);
  const crown = find(THIRD_1201.crown);
  if (!shaft || !crown) return null;
  // Crown frame: centre and axes of the crown square (vertex 0 → 1 is +u).
  const c = centroid(crown.slice(0, 4));
  const at = frame(c, [c[0] + crown[1][0] - crown[0][0], c[1] + crown[1][1] - crown[0][1]]);
  const [ox, oz] = at(0, 0);
  const [ux, uz] = at(1, 0);
  const uv = ([x, z]: [number, number]): [number, number] => {
    const dx = x - ox, dz = z - oz;
    const ax = ux - ox, az = uz - oz;
    return [dx * ax + dz * az, -dx * az + dz * ax];
  };
  // The shaft ring's square corners (|u| and |v| both about 22 m) and the bays between them.
  const shaftUV = shaft.map(uv);
  const corner = (p: [number, number]) => Math.abs(Math.abs(p[0]) - Math.abs(p[1])) < 1.5 && Math.abs(p[0]) > 18;
  const square = shaft.filter((_, i) => corner(shaftUV[i]));
  if (square.length !== 4) return null;
  const bays: Ring[] = [];
  for (let i = 0; i < shaft.length; i++) {
    if (!corner(shaftUV[i])) continue;
    // From one bay corner (|u| or |v| ≈ 13.3 on the square's edge) round the arc to the next.
    const run: Ring = [];
    for (let k = 1; k < shaft.length; k++) {
      const p = shaftUV[(i + k) % shaft.length];
      if (corner(p)) break;
      run.push(shaft[(i + k) % shaft.length]);
    }
    if (run.length >= 3) bays.push(run);
  }
  const pieces: Piece[] = [
    prism(square, 0, 207, THIRD_GRANITE, 'punched', '#7d7470', true),
    ...bays.map((b) => prism(b, 0, 196, THIRD_GLASS, 'curtain', '#6f7a7c', true)),
    // The drum under the pyramid, the four screens over the bays, the lattice pyramid and spire.
    prism(crown, 207, 241, THIRD_GLASS, 'curtain', '#6f7a7c'),
    pyramid(crown, 241, 256, '#9fb7b8', 'diagrid'),
    pyramid(scaled(crown, -18.2), 255, 262, '#c4c8c6', 'plain'),
  ];
  for (const [su, sv] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const screen = (along: number, across: number) => at(su * across + sv * along, sv * across - su * along);
    pieces.push(prism([screen(-13.3, 20.4), screen(13.3, 20.4), screen(13.3, 21.6), screen(-13.3, 21.6)], 207, 242, THIRD_GRANITE, 'plain', '#cbbdb4'));
  }
  return { name: '1201 Third Avenue', way: THIRD_1201.shaft, base: square, pieces };
}

// ---------- Public Market Center sign ----------
/**
 * "PUBLIC MARKET CENTER" in red neon on a black steel truss on the Main Arcade's roof, the round
 * Public Market clock at its left end, facing up Pike Street from the foot of the street; the
 * "FARMERS MARKET" board hangs below. The Market Historical Commission (1971 initiative) must
 * approve any change to the Market's signage (https://en.wikipedia.org/wiki/Pike_Place_Market).
 * The sign stands on the roof across Pike Place from the foot of Pike Street, centred on the street
 * so it closes the view up Pike from First Avenue, and faces up the street from OSM node 53142963
 * (Pike St at Pike Place) toward node 53142964 (at First Ave). OSM's "Public Market Clock"
 * (node 4217400413) sits 5.5 m further back and 7 m to the right; with the clock drawn there the
 * sign's right half falls behind the buildings that frame the view down Pike Street.
 */
const PIKE_FOOT = project(-122.3405392, 47.6086732);
const PIKE_UP = project(-122.3400015, 47.6088449);
/** Meters back from the foot of Pike Street, across Pike Place, to the sign. */
const SIGN_SETBACK = 9;
const NEON_RED = '#e3342c';
const SIGN_INK = '#1d2226';
const SIGN_WHITE = '#f2f2ee';
/** The sign's foot: the Main Arcade's roof over Pike Place. */
const SIGN_ROOF = 12.5;

function marketSign(ground: (x: number, z: number) => number): Structure {
  const len = Math.hypot(PIKE_UP[0] - PIKE_FOOT[0], PIKE_UP[1] - PIKE_FOOT[1]);
  const n: [number, number] = [(PIKE_UP[0] - PIKE_FOOT[0]) / len, (PIKE_UP[1] - PIKE_FOOT[1]) / len];
  // Screen-right for someone looking at the sign from up Pike Street.
  const right: [number, number] = [n[1], -n[0]];
  const base = ground(PIKE_FOOT[0], PIKE_FOOT[1]) + SIGN_ROOF;
  // Layout along the sign, from the clock's centre at 0: the clock, PUBLIC MARKET, then CENTER.
  const clockR = 2;
  const bigPx = 0.5;
  const smallPx = 0.28;
  const start = clockR + 0.8;
  const bigW = ('PUBLIC MARKET'.length * 4 - 1) * bigPx;
  const end = start + bigW + 0.6 + ('CENTER'.length * 4 - 1) * smallPx;
  const mid = (end - clockR) / 2;
  const ox = PIKE_FOOT[0] - n[0] * SIGN_SETBACK - right[0] * mid;
  const oz = PIKE_FOOT[1] - n[1] * SIGN_SETBACK - right[1] * mid;
  /** Plan point `r` m to the right of the clock's centre and `f` m toward the viewer. */
  const p = (r: number, f: number): [number, number] => [ox + right[0] * r + n[0] * f, oz + right[1] * r + n[1] * f];
  /** A box: r0..r1 along the sign, f0..f1 toward the viewer, y0..y1. */
  const slab = (r0: number, r1: number, f0: number, f1: number, y0: number, y1: number, wall: string, facade: PieceFacade) =>
    prism([p(r0, f0), p(r1, f0), p(r1, f1), p(r0, f1)], y0, y1, wall, facade, wall);
  /** A disc facing the viewer, lofted from horizontal slices. */
  const disc = (r: number, cy: number, f0: number, f1: number, wall: string, facade: PieceFacade): Piece => ({
    sections: Array.from({ length: 13 }, (_, k) => {
      const a = -Math.PI / 2 + (k / 12) * Math.PI;
      const w = Math.max(0.02, r * Math.cos(a));
      return { y: cy + r * Math.sin(a), ring: [p(-w, f0), p(w, f0), p(w, f1), p(-w, f1)] };
    }),
    wall, facade,
  });
  const pieces: Piece[] = [];
  const text = (s: string, r0: number, y0: number, px: number, depth: number) => {
    for (const { row, from, to } of glyphRuns(s)) {
      const y = y0 + (4 - row) * px;
      pieces.push(slab(r0 + from * px, r0 + (from + (to - from) * 0.96) * px, -depth / 2, depth / 2, y + px * 0.05, y + px * 0.95, NEON_RED, 'neon'));
    }
  };

  // Clock: red neon ring and a white face, black hands.
  const cy = base + 1.75;
  pieces.push(disc(clockR, cy, -0.15, 0.15, NEON_RED, 'neon'), disc(clockR * 0.84, cy, -0.16, 0.16, SIGN_WHITE, 'neon'));
  for (const [ang, hand] of [[-1.05, 1.25], [0.6, 0.9]]) {
    const tip = p(Math.sin(ang) * hand, 0.2);
    const sq = (c: [number, number], h: number): Ring => [[c[0] - h, c[1] - h], [c[0] + h, c[1] - h], [c[0] + h, c[1] + h], [c[0] - h, c[1] + h]];
    pieces.push({ sections: [{ y: cy, ring: sq(p(0, 0.2), 0.06) }, { y: cy + Math.cos(ang) * hand, ring: sq(tip, 0.06) }], wall: SIGN_INK, facade: 'plain' });
  }
  text('PUBLIC MARKET', start, base + 0.5, bigPx, 0.22);
  text('CENTER', start + bigW + 0.6, base + 0.5, smallPx, 0.22);
  // Truss behind the letters: two chords, posts every ~2.4 m down into the roof.
  for (const y of [base + 0.25, base + 3.2]) pieces.push(slab(-clockR - 0.2, end + 0.2, -0.32, -0.18, y - 0.07, y + 0.07, SIGN_INK, 'plain'));
  const posts = Math.round((end + clockR) / 2.4);
  for (let k = 0; k <= posts; k++) {
    const r = -clockR + ((end + clockR) * k) / posts;
    pieces.push(slab(r - 0.07, r + 0.07, -0.32, -0.18, base - 6, base + 3.35, SIGN_INK, 'plain'));
  }
  // "FARMERS MARKET" board hung below the middle of the sign.
  const fmPx = 0.24;
  const fmW = ('FARMERS MARKET'.length * 4 - 1) * fmPx;
  pieces.push(slab(mid - fmW / 2 - 0.4, mid + fmW / 2 + 0.4, -0.06, 0.06, base - 1.6 - (5 * fmPx + 0.5) / 2, base - 1.6 + (5 * fmPx + 0.5) / 2, SIGN_WHITE, 'plain'));
  text('FARMERS MARKET', mid - fmW / 2, base - 1.6 - 2.5 * fmPx, fmPx, 0.2);
  return { name: 'Public Market Center sign', way: 4217400413, base: [p(-clockR, 0), p(end, 0), p(end, -0.3)], pieces };
}

/**
 * The hand-built structures, those whose OSM ways are present (a tower missing its ways is
 * skipped), the Starbucks Center (starbucks.ts), and the three Dick's Drive-Ins (dicks.ts), which
 * wind their own sections.
 */
export function downtownStructures(find: (id: number) => Ring | null, ground: (x: number, z: number) => number): Structure[] {
  const built = [columbiaCenter(find), rainierSquare(find), smithTower(find), thirdAvenue1201(find), marketSign(ground), starbucksCenter(find)].filter((t): t is Structure => !!t);
  // Wind every section like the extruder's walls (negative area), so faces point outward.
  for (const t of built) {
    for (const p of t.pieces) {
      const first = p.sections[0].ring;
      if (signedArea(first) > 0) p.sections = p.sections.map(({ y, ring }) => ({ y, ring: ring.slice().reverse() }));
    }
  }
  return [...built, ...dicksStructures(ground)];
}
