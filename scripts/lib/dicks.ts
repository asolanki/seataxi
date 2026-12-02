/**
 * Dick's Drive-In: the three inside the map, hand-built over their OSM outlines.
 *
 * Wallingford, 111 NE 45th St (OSM way 68666734): the first, opened January 28, 1954, on the lot
 * where Charles Swanson used to sell Christmas trees, picked for Lincoln and Roosevelt highs and
 * the University; Broadway, 115 Broadway E (way 206048450), 1955; Queen Anne, 500 Queen Anne Ave N
 * (way 165771208), 1974, on the old Motor-In Market site and "the only location with indoor
 * seating" (HistoryLink essay 22803, https://www.historylink.org/File/22803; Queen Anne
 * Historical Society, https://www.qahistory.org/articles/dicks-drive-in-queen-anne). The tall
 * orange signs with the starred "Dick's" were designed by Seattle's "Queen of Neon", Bea
 * Haverfield (HistoryLink 22803).
 *
 * The look is read off the Wikimedia Commons photographs (Category:Dick's Drive-In: "Dick's
 * Drive-In Wallingford at night 01/02", "Lunch Stop - Flickr - brewbooks" (Wallingford by day),
 * "Dicks on Broadway 1", "Seattle - Dicks Drive-In, Broadway, circa 2009", "Seattle in October 2022
 * - 183" (Broadway), "DicksQueenAnne", "Seattle, September 7, 2024 - 111/113" (Queen Anne)):
 *
 * - Wallingford and Broadway are the 1950s walk-ups: a long, low box whose front is all glass
 *   over a waist-high counter of beige tile flecked with orange, stainless ledges and mullions,
 *   the kitchen lit like noon behind it, orange-and-white menu boards hung in the windows, and a
 *   flat roof that runs out past the glass as a canopy with an orange fascia and fluorescent
 *   tubes in a white soffit. Wallingford's roof carries a red neon "Dick's" in script; its pole
 *   sign stands at the 45th St edge of the lot: a tilted board (yellow, orange, yellow, the star
 *   on a white square), a red neon arrow under it, "HAMBURGERS Instant Service" on white and the
 *   orange "DICK'S DELUXE 1/4 LB 100% BEEF" board, on a post and a raking leg. Broadway's sign
 *   rises through the canopy at the Broadway end, where the canopy runs out to the sidewalk on
 *   two posts (the walk-up corner): "Dick's★" in navy script outlined in cream with "DRIVE-IN
 *   RESTAURANT" on the tilted orange board, the Deluxe board under it.
 * - Queen Anne is the 1974 one: brick under two shed roofs of green standing-seam metal, big
 *   dining-room windows, red channel-letter "Dick's★" on the brick, and an orange neon oval with
 *   swashes over the porch door.
 *
 * Menu prices are the chain's own (https://ddir.com/menu, read 2026-12): Deluxe $6.45, Special
 * $3.90, Fries $3.10, Shake $4.55. Lots, aisles and outlines are OSM's (the parking ways next to
 * each building); heights and the lot striping are estimates from the photographs.
 *
 * Everything is described as lofted pieces (downtown.ts `Piece`) and drawn by city.ts into the
 * building mesh, so the signs, fascias, soffit tubes and lit windows take the building shader's
 * neon: their own colour, glowing brighter after dark, with no per-frame work.
 */
import * as THREE from 'three';
import { glyphRuns } from './landmarks.ts';
import { project, sampleGrid, signedArea, type MeshData, type Ring } from './mapdata.ts';
import type { Piece, PieceFacade, Structure } from './downtown.ts';

/** The OSM buildings the hand-built Dick's stand in for. */
export const DICKS_WAYS = [68666734, 206048450, 165771208];

// ---------- palette (sampled from the photographs) ----------
const ORANGE = '#f07a1e';
const SIGN_ORANGE = '#ec6a1c';
const YELLOW = '#f2bf32';
const CREAM = '#f4ead2';
const NAVY = '#1f2a44';
const INK = '#1b1c1e';
const NEON_RED = '#e5262e';
const WHITE = '#f3efe4';
const STEEL = '#c5cacd';
const STEEL_DARK = '#8d9396';
const TILE = '#d8b79e';
const STUCCO = '#d9c38f';
const BEIGE = '#d6cab3';
const SOFFIT = '#ece8dc';
const TUBE = '#fff6dc';
/** The kitchen behind the glass: fluorescent-lit stainless, bright at noon and blazing at 1 AM. */
const LIT = '#e6dab8';
const BRICK = '#8b4a3a';
const BRICK_DARK = '#6f3a2e';
const SEAM_GREEN = '#5d8a70';
/** The dining room behind tinted glass: dark by day, a warm glow after dark. */
const DINING = '#5e5040';
const HEDGE = '#3d6a34';
const ROOF = '#8f8b84';

// ---------- frames ----------
/** Plan point from two local coordinates. */
type Plan = (a: number, b: number) => [number, number];

/** A site's frame: meters east (e) and north (n) of its origin; world z runs south. */
function siteFrame(lon: number, lat: number): Plan {
  const [x0, z0] = project(lon, lat);
  return (e, n) => [x0 + e, z0 - n];
}

/**
 * A face's frame on a site: r along it, to the right of someone looking at it, and f toward that
 * viewer, from (e0, n0); `front` is the (east, north) unit vector the face looks along.
 */
function faceFrame(site: Plan, e0: number, n0: number, front: [number, number]): Plan {
  const [fe, fn] = front;
  return (r, f) => site(e0 - fn * r + fe * f, n0 + fe * r + fn * f);
}

const rect = (p: Plan, a0: number, a1: number, b0: number, b1: number): Ring => [p(a0, b0), p(a1, b0), p(a1, b1), p(a0, b1)];

// ---------- pieces ----------
function box(p: Plan, a0: number, a1: number, b0: number, b1: number, y0: number, y1: number, wall: string, facade: PieceFacade = 'plain', grounded = false): Piece {
  const ring = rect(p, a0, a1, b0, b1);
  return { sections: [{ y: y0, ring }, { y: y1, ring }], wall, facade, roof: wall, grounded };
}

/** A post from (a0, y0) to (a1, y1) in a face's plane, `w` wide along it and b0..b1 through it. */
function leg(p: Plan, a0: number, y0: number, a1: number, y1: number, w: number, b0: number, b1: number, wall: string, facade: PieceFacade = 'plain'): Piece {
  return {
    sections: [{ y: y0, ring: rect(p, a0 - w / 2, a0 + w / 2, b0, b1) }, { y: y1, ring: rect(p, a1 - w / 2, a1 + w / 2, b0, b1) }],
    wall, facade, roof: wall,
  };
}

/**
 * A slab whose face in the (a, y) plane is the convex quad `corners`, running b0..b1 through the
 * plane: a pitched canopy, a leaning fascia, a sign board rising to one end, a neon tube. Sliced
 * at its corner heights, so each loft between slices is exact and the top and bottom close on
 * themselves.
 */
function slab(p: Plan, corners: [number, number][], b0: number, b1: number, wall: string, facade: PieceFacade = 'plain'): Piece {
  const levels = [...new Set(corners.map(([, y]) => y))].sort((m, n) => m - n);
  const sections = levels.map((y) => {
    let lo = Infinity;
    let hi = -Infinity;
    for (let k = 0; k < corners.length; k++) {
      const [a0, y0] = corners[k];
      const [a1, y1] = corners[(k + 1) % corners.length];
      if ((y < Math.min(y0, y1) - 1e-6) || (y > Math.max(y0, y1) + 1e-6)) continue;
      const t = Math.abs(y1 - y0) < 1e-9 ? 0 : (y - y0) / (y1 - y0);
      const a = a0 + (a1 - a0) * Math.min(1, Math.max(0, t));
      lo = Math.min(lo, a);
      hi = Math.max(hi, a);
    }
    return { y, ring: rect(p, lo, hi, b0, b1) };
  });
  return { sections, wall, facade };
}

/** A box turned by `angle` (radians, counter-clockwise as the viewer sees it) about its centre in the (a, y) plane. */
function tilted(p: Plan, ac: number, yc: number, ha: number, hy: number, angle: number, b0: number, b1: number, wall: string, facade: PieceFacade = 'plain'): Piece {
  if (Math.abs(angle) < 1e-4) return box(p, ac - ha, ac + ha, b0, b1, yc - hy, yc + hy, wall, facade);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const corners = ([[-1, -1], [1, -1], [1, 1], [-1, 1]] as const).map(([i, j]): [number, number] => [ac + c * i * ha - s * j * hy, yc + s * i * ha + c * j * hy]);
  return slab(p, corners, b0, b1, wall, facade);
}

/** A shed: the plan rectangle up to `eaves` on the low side, rising to `ridge` along the high side. */
function shed(p: Plan, a0: number, a1: number, b0: number, b1: number, eaves: number, ridge: number, highAt: number, wall: string): Piece[] {
  const ring = rect(p, a0, a1, b0, b1);
  return [
    { sections: [{ y: 0, ring }, { y: eaves, ring }], wall, facade: 'plain', grounded: true },
    { sections: [{ y: eaves, ring }, { y: ridge, ring: rect(p, highAt, highAt, b0, b1) }], wall, facade: 'plain' },
  ];
}

// ---------- lettering ----------
/**
 * A sign face: its frame, the (r, y) centre of the face, and its rise (meters up per meter
 * along): the tilted boards climb to the right with plumb ends, as in the photographs.
 */
interface Board { p: Plan; rc: number; yc: number; rise: number }

/** The board itself, s0..s1 by t0..t1 about its centre. */
function plate(board: Board, s0: number, s1: number, t0: number, t1: number, b0: number, b1: number, wall: string, facade: PieceFacade): Piece {
  const { p, rc, yc, rise } = board;
  if (!rise) return box(p, rc + s0, rc + s1, b0, b1, yc + t0, yc + t1, wall, facade);
  return slab(p, [[rc + s0, yc + t0 + rise * s0], [rc + s1, yc + t0 + rise * s1], [rc + s1, yc + t1 + rise * s1], [rc + s0, yc + t1 + rise * s0]], b0, b1, wall, facade);
}

/**
 * One stroke of a letter, s0..s1 by t0..t1 on the board, leaning `slant` meters right per meter
 * above `base` (the script's italic). On a rising board a stroke rides up whole, so it stays two
 * horizontal sections; strokes are short enough that the steps don't show. No cap: lettering is
 * read from the street below.
 */
function stroke(board: Board, s0: number, s1: number, t0: number, t1: number, slant: number, base: number, b0: number, b1: number, wall: string, facade: PieceFacade): Piece {
  const { p, rc, yc, rise } = board;
  const y = yc + (rise * (s0 + s1)) / 2;
  const l0 = slant * (t0 - base);
  const l1 = slant * (t1 - base);
  return {
    sections: [{ y: y + t0, ring: rect(p, rc + s0 + l0, rc + s1 + l0, b0, b1) }, { y: y + t1, ring: rect(p, rc + s0 + l1, rc + s1 + l1, b0, b1) }],
    wall, facade,
  };
}

/**
 * The lit cells of a pixel bitmap (rows top to bottom) as rectangles: each row's runs, stacked
 * where the same run continues in the next row, so a stem is one stroke instead of five.
 */
function cells(rows: string[]): { c0: number; c1: number; r0: number; r1: number }[] {
  const out: { c0: number; c1: number; r0: number; r1: number }[] = [];
  let open = new Map<string, { c0: number; c1: number; r0: number; r1: number }>();
  rows.forEach((line, r) => {
    const next = new Map<string, { c0: number; c1: number; r0: number; r1: number }>();
    for (let c = 0; c < line.length; c++) {
      if (line[c] !== '1' || line[c - 1] === '1') continue;
      let e = c;
      while (line[e] === '1') e++;
      const key = `${c},${e}`;
      let cell = open.get(key);
      if (!cell) {
        cell = { c0: c, c1: e, r0: r, r1: r };
        out.push(cell);
      }
      cell.r1 = r + 1;
      next.set(key, cell);
    }
    open = next;
  });
  return out;
}

/** Block capitals (landmarks.ts pixel font) centred at s, bottom at t0, `px` meters a pixel. */
function capitals(board: Board, text: string, s: number, t0: number, px: number, b0: number, b1: number, wall: string, facade: PieceFacade): Piece[] {
  const width = text.length * 4 - 1;
  const rows = Array.from({ length: 5 }, () => new Array<string>(width).fill('0'));
  for (const { row, from, to } of glyphRuns(text)) for (let c = from; c < to; c++) rows[row][c] = '1';
  const left = s - (width * px) / 2;
  return cells(rows.map((r) => r.join(''))).map(({ c0, c1, r0, r1 }) =>
    stroke(board, left + c0 * px, left + (c1 - 0.06) * px, t0 + (5 - r1) * px, t0 + (5 - r0) * px, 0, 0, b0, b1, wall, facade));
}

/**
 * The "Dick's" script as a pixel bitmap, seven rows over a lowercase x-height of five, slanted
 * like the logo; the star that dots the i is drawn on its own (`STAR`).
 */
const SCRIPT = [
  '1110 0 000 100 1 000',
  '1001 0 000 100 1 000',
  '1001 1 011 101 0 011',
  '1001 1 100 110 0 100',
  '1001 1 100 110 0 010',
  '1001 1 100 101 0 001',
  '1110 1 011 101 0 110',
].map((row) => row.replaceAll(' ', '0'));
const SCRIPT_COLS = SCRIPT[0].length;
/** Column of the i, which the star dots. */
const SCRIPT_I = 5;
const STAR = ['00100', '00100', '11111', '01110', '01010'];
const SLANT = 0.3;

/** "Dick's", centred at s with its baseline at t0; `pad` grows each stroke (the cream outline). */
function script(board: Board, s: number, t0: number, px: number, b0: number, b1: number, wall: string, facade: PieceFacade, pad = 0): Piece[] {
  const left = s - (SCRIPT_COLS * px + SLANT * 7 * px) / 2;
  const pieces = cells(SCRIPT).map(({ c0, c1, r0, r1 }) =>
    stroke(board, left + c0 * px - pad, left + c1 * px + pad, t0 + (7 - r1) * px - pad, t0 + (7 - r0) * px + pad, SLANT, t0, b0, b1, wall, facade));
  // The star over the i, upright, at three fifths of a pixel a cell.
  const sp = px * 0.6;
  const sx = left + (SCRIPT_I + 0.5) * px + SLANT * 8.2 * px - 2.5 * sp;
  const sy = t0 + 7.3 * px;
  for (const { c0, c1, r0, r1 } of cells(STAR)) {
    pieces.push(stroke(board, sx + c0 * sp - pad, sx + c1 * sp + pad, sy + (5 - r1) * sp - pad, sy + (5 - r0) * sp + pad, 0, 0, b0, b1, wall, facade));
  }
  return pieces;
}

/** A polyline of neon tube on a level face, points as (s, t) from the board's centre. */
function tube(board: Board, pts: [number, number][], thick: number, b0: number, b1: number, wall: string): Piece[] {
  const out: Piece[] = [];
  for (let k = 1; k < pts.length; k++) {
    const [s0, t0] = pts[k - 1];
    const [s1, t1] = pts[k];
    const len = Math.hypot(s1 - s0, t1 - t0) + thick * 0.6;
    out.push(tilted(board.p, board.rc + (s0 + s1) / 2, board.yc + (t0 + t1) / 2, len / 2, thick / 2, Math.atan2(t1 - t0, s1 - s0), b0, b1, wall, 'neon'));
  }
  return out;
}

// ---------- shared parts ----------
/** The menu boards hung in the windows: an orange header over the item in black and its price in red. */
const MENU: [string, string][] = [['DELUXE', '6.45'], ['SPECIAL', '3.90'], ['FRIES', '3.10'], ['SHAKE', '4.55']];

function menuBoard(face: Plan, r: number, y: number, item: [string, string], f: number): Piece[] {
  const board: Board = { p: face, rc: r, yc: y, rise: 0 };
  const w = 1.7;
  return [
    box(face, r - w / 2, r + w / 2, f, f + 0.03, y - 0.28, y + 0.16, WHITE, 'neon'),
    box(face, r - w / 2, r + w / 2, f, f + 0.035, y + 0.16, y + 0.32, ORANGE, 'neon'),
    ...capitals(board, item[0], -0.32, -0.04, 0.04, f + 0.03, f + 0.045, INK, 'plain'),
    ...capitals(board, item[1], 0.52, -0.04, 0.04, f + 0.03, f + 0.045, NEON_RED, 'neon'),
  ];
}

/**
 * A walk-up front: the beige-and-orange tile counter, the stainless ledge, the lit kitchen glass
 * between stainless mullions, a header band, and the menu boards. `face` looks out of the glass;
 * r runs from r0 to r1 along it, ground at y = g.
 */
function walkUpFront(face: Plan, r0: number, r1: number, g: number, top: number, menus: number[]): Piece[] {
  const pieces: Piece[] = [
    box(face, r0, r1, 0, 0.12, 0, g + 1.0, TILE, 'plain', true),
    box(face, r0, r1, 0, 0.45, g + 1.0, g + 1.07, STEEL),
    box(face, r0, r1, 0, 0.06, g + 1.07, g + top - 0.3, LIT, 'neon'),
    box(face, r0, r1, 0, 0.1, g + top - 0.3, g + top, STEEL),
  ];
  // The flecks in the tile: orange squares scattered over the beige, as in the photographs.
  for (let r = r0 + 0.25; r < r1 - 0.1; r += 0.6) {
    const y = Math.round(r / 0.6) % 2 ? 0.62 : 0.32;
    pieces.push(box(face, r, r + 0.08, 0.12, 0.13, g + y, g + y + 0.08, ORANGE));
  }
  const bays = Math.max(1, Math.round((r1 - r0) / 2.3));
  for (let k = 0; k <= bays; k++) {
    const r = r0 + ((r1 - r0) * k) / bays;
    pieces.push(box(face, r - 0.05, r + 0.05, 0.06, 0.12, g + 1.07, g + top - 0.3, STEEL));
  }
  for (let k = 0; k < menus.length; k++) pieces.push(...menuBoard(face, menus[k], g + 2.3, MENU[k % MENU.length], 0.065));
  return pieces;
}

/**
 * The flat roof run out as a canopy, pitched up toward its outer edge (`a` across, rising from
 * the wall at a0 to the edge at a1 > a0; `b` along), with the orange fascia leaning out over that
 * edge and the soffit's tubes.
 */
function canopy(p: Plan, a0: number, a1: number, b0: number, b1: number, yIn: number, yOut: number, tubes: number[]): Piece[] {
  const span = a1 - a0;
  const angle = Math.atan2(yOut - yIn, span);
  const half = Math.hypot(span, yOut - yIn) / 2;
  const pieces: Piece[] = [
    tilted(p, (a0 + a1) / 2, (yIn + yOut) / 2 + 0.1, half, 0.1, angle, b0, b1, SOFFIT),
    // The roof membrane over it, for anyone looking down from the apartments.
    tilted(p, (a0 + a1) / 2, (yIn + yOut) / 2 + 0.21, half, 0.01, angle, b0, b1, ROOF),
  ];
  // The fascia: an orange band leaning out 15 degrees over the edge.
  pieces.push(tilted(p, a1 + 0.06, yOut + 0.12, 0.05, 0.36, -0.26, b0 - 0.06, b1 + 0.06, ORANGE, 'neon'));
  for (const a of tubes) {
    const y = yIn + ((a - a0) / span) * (yOut - yIn) - 0.03;
    pieces.push(tilted(p, a, y, 0.06, 0.03, angle, b0 + 0.6, b1 - 0.6, TUBE, 'neon'));
  }
  return pieces;
}

/**
 * Both faces of a double-sided board: `build` draws one face given the board for it. From behind,
 * r still runs to the viewer's right, so the far face is the near one mirrored.
 */
function bothSides(board: Board, build: (b: Board) => Piece[]): Piece[] {
  const { p } = board;
  return [...build(board), ...build({ p: (r, f) => p(-r, -f), rc: -board.rc, yc: board.yc, rise: -board.rise })];
}

/** The Deluxe board: orange in a black frame, DICK'S, DELUXE in white, 1/4 LB 100% BEEF. */
function deluxeBoard(p: Plan, rc: number, yc: number, w: number, h: number, beef: string): Piece[] {
  const pieces: Piece[] = [box(p, rc - w / 2, rc + w / 2, -0.12, 0.12, yc - h / 2, yc + h / 2, SIGN_ORANGE, 'neon')];
  const fr = 0.06;
  pieces.push(
    box(p, rc - w / 2 - fr, rc + w / 2 + fr, -0.13, 0.13, yc + h / 2, yc + h / 2 + fr, INK),
    box(p, rc - w / 2 - fr, rc + w / 2 + fr, -0.13, 0.13, yc - h / 2 - fr, yc - h / 2, INK),
    box(p, rc - w / 2 - fr, rc - w / 2, -0.13, 0.13, yc - h / 2, yc + h / 2, INK),
    box(p, rc + w / 2, rc + w / 2 + fr, -0.13, 0.13, yc - h / 2, yc + h / 2, INK),
  );
  // DICK'S small along the top, DELUXE large across the middle, the beef line along the bottom.
  const big = (w * 0.8) / 23;
  const small = (w * 0.86) / (beef.length * 4 - 1);
  pieces.push(...bothSides({ p, rc, yc, rise: 0 }, (b) => [
    ...capitals(b, "DICK'S", 0, h / 2 - 0.08 - big * 0.45 * 5, big * 0.45, 0.12, 0.14, INK, 'plain'),
    ...capitals(b, 'DELUXE', 0, -2.5 * big + 0.04, big, 0.12, 0.15, WHITE, 'neon'),
    ...capitals(b, beef, 0, -h / 2 + 0.08, small, 0.12, 0.14, INK, 'plain'),
  ]));
  return pieces;
}

// ---------- Wallingford ----------
const WALLINGFORD = siteFrame(-122.32781993, 47.66105743);

function wallingford(ground: (x: number, z: number) => number): Structure {
  const s = WALLINGFORD;
  const g = ground(...s(3, 8.5));
  const pieces: Piece[] = [];
  // The building: OSM's outline with the glass front 3 m behind its north line, which is the
  // canopy's edge; the restroom and storage wing behind is tan stucco with orange doors.
  const body: Ring = ([[-5.4, 7.0], [11.5, 7.0], [11.4, 0.3], [13.7, 0.3], [13.6, -9.0], [-6.6, -8.9], [-6.6, -7.2], [-10.4, -7.2], [-10.4, 0.7], [-5.5, 0.6]] as const).map(([e, n]) => s(e, n));
  pieces.push({ sections: [{ y: 0, ring: body }, { y: g + 3.2, ring: body }], wall: STUCCO, facade: 'plain', roof: ROOF, grounded: true });
  const north = faceFrame(s, 3, 7.0, [0, 1]);
  pieces.push(...walkUpFront(north, -8.25, 8.25, g, 3.2, [-5.5, -1.8, 1.9, 5.6]));
  // The glass wraps the west end of the front, where the line turns the corner.
  const west = faceFrame(s, -5.45, 3.8, [-1, 0]);
  pieces.push(...walkUpFront(west, -3.0, 2.9, g, 3.2, []));
  for (const n of [-7.0, -4.0, -1.0]) {
    pieces.push(box(faceFrame(s, 13.65, n, [1, 0]), -0.5, 0.5, 0, 0.06, g + 0.02, g + 2.15, ORANGE));
  }
  // The canopy: the roof run 3.4 m out over the walk, pitched up to its fascia, wrapping the west end.
  const across: Plan = (a, b) => s(b, a);
  pieces.push(...canopy(across, 5.6, 10.4, -9.6, 12.6, g + 3.15, g + 3.45, [7.6, 9.3]));
  const westward: Plan = (a, b) => s(-a, b);
  pieces.push(...canopy(westward, 5.4, 9.6, 0.4, 5.6, g + 3.15, g + 3.4, [7.4, 8.8]));
  // The main canopy's two open ends get their fascia too.
  for (const e of [-9.66, 12.66]) pieces.push(box(s, e - 0.05, e + 0.05, 5.6, 10.46, g + 3.2, g + 3.85, ORANGE, 'neon'));
  for (const [e, n] of [[-9.1, 9.9], [-9.1, 1.0]]) pieces.push(box(s, e - 0.07, e + 0.07, n - 0.07, n + 0.07, 0, g + 3.3, STEEL, 'plain', true));
  // Rooftop: the hoods and fans over the grill, and the red neon script facing 45th.
  pieces.push(box(s, 2, 4.4, -4.5, -2.6, g + 3.2, g + 4.3, STEEL));
  pieces.push(box(s, 6.5, 8.3, -6.6, -4.9, g + 3.2, g + 4.0, STEEL_DARK));
  for (const [e, n] of [[3.2, -6.5], [9.5, -1.6]]) pieces.push(box(s, e - 0.45, e + 0.45, n - 0.45, n + 0.45, g + 3.2, g + 4.6, STEEL));
  // The neon stands on a frame at the front of the roof, high enough to clear the canopy from 45th.
  const roofFace = faceFrame(s, -1.0, 5.9, [0, 1]);
  const roofSign: Board = { p: roofFace, rc: 0, yc: g + 4.5, rise: 0 };
  for (const r of [-2.6, 0, 2.6]) pieces.push(box(roofFace, r - 0.05, r + 0.05, -0.25, -0.15, g + 3.2, g + 6.5, INK));
  pieces.push(box(roofFace, -3.3, 3.3, -0.25, -0.15, g + 4.4, g + 4.5, INK));
  pieces.push(...script(roofSign, 0, 0, 0.27, -0.1, 0.06, NEON_RED, 'neon'));
  pieces.push(...wallingfordSign(faceFrame(s, 29, 21.2, [-1, 0]), ground(...s(29, 21.2))));
  return { name: "Dick's Drive-In Wallingford", way: 68666734, base: body, pieces };
}

/**
 * The pole sign at the lot's 45th Street edge: the tilted starred board, the red neon arrow, the
 * HAMBURGERS board and the Deluxe board, on a post and a raking leg.
 */
function wallingfordSign(p: Plan, g: number): Piece[] {
  const pieces: Piece[] = [
    box(p, -0.2, 0.2, -0.1, 0.1, 0, g + 8.4, SIGN_ORANGE, 'plain', true),
    leg(p, 1.25, g - 0.5, 2.62, g + 7.55, 0.32, -0.12, 0.12, SIGN_ORANGE),
  ];
  // The top board, rising to the right.
  const top: Board = { p, rc: 0.25, yc: g + 9.15, rise: 0.14 };
  pieces.push(plate(top, -2.3, 2.3, -0.85, 0.85, -0.15, 0.15, SIGN_ORANGE, 'neon'));
  pieces.push(...bothSides(top, (b) => [
    plate(b, -2.3, -1.45, -0.85, 0.85, 0.15, 0.17, YELLOW, 'neon'),
    plate(b, 1.45, 2.3, -0.85, 0.85, 0.15, 0.17, YELLOW, 'neon'),
    plate(b, -0.85, -0.15, 0.25, 0.83, 0.15, 0.17, WHITE, 'neon'),
    ...script(b, 0, -0.8, 0.155, 0.17, 0.22, INK, 'plain'),
  ]));
  // The red neon arrow under the board, its head pointing up 45th.
  const flat: Board = { p, rc: 0, yc: g, rise: 0 };
  const arrow = (b: Board) => [
    ...tube(b, [[-2.85, 7.55], [2.7, 7.55], [2.7, 9.75]], 0.16, -0.08, 0.08, NEON_RED),
    ...tube(b, [[-2.85, 7.55], [-2.4, 8.0]], 0.16, -0.08, 0.08, NEON_RED),
    ...tube(b, [[-2.85, 7.55], [-2.4, 7.1]], 0.16, -0.08, 0.08, NEON_RED),
  ];
  pieces.push(...arrow(flat));
  // HAMBURGERS, Instant Service: red on white.
  pieces.push(box(p, -2.0, 2.0, -0.12, 0.12, g + 5.95, g + 7.05, WHITE, 'neon'));
  pieces.push(...bothSides({ p, rc: 0, yc: g + 6.5, rise: 0 }, (b) => [
    ...capitals(b, 'HAMBURGERS', 0, -0.05, 0.085, 0.12, 0.15, NEON_RED, 'neon'),
    ...capitals(b, 'INSTANT SERVICE', 0, -0.42, 0.045, 0.12, 0.14, NEON_RED, 'neon'),
  ]));
  pieces.push(...deluxeBoard(p, 0, g + 5.1, 2.5, 1.15, '1/4 LB 100% BEEF'));
  return pieces;
}

// ---------- Broadway ----------
const BROADWAY = siteFrame(-122.32123234, 47.61931688);

function broadway(ground: (x: number, z: number) => number): Structure {
  const s = BROADWAY;
  const g = ground(...s(6, 3.5));
  const pieces: Piece[] = [];
  // The box: OSM's outline, the glass front 2.8 m behind its north line; the office and restrooms
  // at the alley end stand forward of the glass.
  const body: Ring = ([[-9.6, -3.2], [15.6, -3.3], [15.6, 1.9], [-2.4, 1.9], [-2.4, 3.7], [-9.8, 3.7]] as const).map(([e, n]) => s(e, n));
  pieces.push({ sections: [{ y: 0, ring: body }, { y: g + 3.0, ring: body }], wall: BEIGE, facade: 'plain', roof: ROOF, grounded: true });
  pieces.push(...walkUpFront(faceFrame(s, 6.6, 1.9, [0, 1]), -8.6, 8.6, g, 3.0, [-6.2, -2.4, 1.4, 5.2]));
  // The walk-up corner: the Broadway end is glass too, its window facing the sidewalk.
  pieces.push(...walkUpFront(faceFrame(s, 15.6, -0.6, [1, 0]), -2.5, 2.3, g, 3.0, [0]));
  // One flat roof over everything, run out as the canopy on the lot side and to the sidewalk on
  // two posts at the Broadway end, pitched up toward the lot.
  const across: Plan = (a, b) => s(b, a);
  pieces.push(...canopy(across, -3.7, 5.5, -10.0, 19.3, g + 3.1, g + 3.65, [2.9, 4.4]));
  // The fascia across the Broadway end follows the pitch.
  const east = faceFrame(s, 19.3, 0.9, [1, 0]);
  pieces.push(tilted(east, 0, g + 3.5, 4.6, 0.3, Math.atan2(0.55, 9.2), 0, 0.1, ORANGE, 'neon'));
  for (const n of [1.6, 5.0]) pieces.push(box(s, 18.9, 19.1, n - 0.1, n + 0.1, 0, g + 3.4, STEEL, 'plain', true));
  pieces.push(tilted(across, -1.0, g + 3.2, 0.05, 0.03, Math.atan2(0.55, 9.2), 16.0, 19.0, TUBE, 'neon'));
  // Rooftop kit.
  pieces.push(box(s, 1, 3.6, -2.6, -0.6, g + 3.6, g + 4.6, STEEL));
  pieces.push(box(s, 8, 9, -2.4, -1.4, g + 3.6, g + 5.1, STEEL));
  pieces.push(box(s, -8.5, -5, -2.5, 2.5, g + 3.6, g + 4.2, STEEL_DARK));
  pieces.push(...broadwaySign(faceFrame(s, 18.0, -2.3, [Math.SQRT1_2, Math.SQRT1_2]), ground(...s(18.0, -2.3))));
  return { name: "Dick's Drive-In Broadway", way: 206048450, base: body, pieces };
}

/** Broadway's sign: "Dick's★ DRIVE-IN RESTAURANT" tilted over two posts and a raking leg, the Deluxe board hung below. */
function broadwaySign(p: Plan, g: number): Piece[] {
  const pieces: Piece[] = [
    box(p, -1.18, -0.82, -0.18, 0.18, 0, g + 8.4, SIGN_ORANGE, 'plain', true),
    box(p, 0.82, 1.18, -0.18, 0.18, 0, g + 8.6, SIGN_ORANGE, 'plain', true),
    leg(p, -1.0, g - 0.3, -3.2, g + 8.3, 0.42, -0.08, 0.08, SIGN_ORANGE),
  ];
  const top: Board = { p, rc: 0, yc: g + 9.25, rise: 0.1 };
  pieces.push(plate(top, -3.2, 3.2, -0.85, 0.85, -0.15, 0.15, SIGN_ORANGE, 'neon'));
  pieces.push(...bothSides(top, (b) => [
    ...script(b, -1.55, -0.7, 0.15, 0.15, 0.18, CREAM, 'neon', 0.045),
    ...script(b, -1.55, -0.7, 0.15, 0.18, 0.21, NAVY, 'plain'),
    ...capitals(b, 'DRIVE-IN', 1.7, 0.05, 0.08, 0.15, 0.18, CREAM, 'neon'),
    ...capitals(b, 'RESTAURANT', 1.7, -0.5, 0.06, 0.15, 0.18, CREAM, 'neon'),
  ]));
  pieces.push(...deluxeBoard(p, -2.6, g + 6.7, 2.8, 1.5, '1/4 LB. 100% BEEF'));
  return pieces;
}

// ---------- Queen Anne ----------
const QUEEN_ANNE = siteFrame(-122.35645307, 47.62346157);

function queenAnne(ground: (x: number, z: number) => number): Structure {
  const s = QUEEN_ANNE;
  const g = ground(...s(-4.7, 7));
  const pieces: Piece[] = [];
  const base: Ring = ([[-10.6, -8.8], [19.4, -9.0], [19.6, 10.1], [1.1, 10.3], [1.1, 3.7], [-10.5, 3.8]] as const).map(([e, n]) => s(e, n));
  // Two brick sheds, OSM's two halves: the dining room along Queen Anne Ave rising east to 7 m,
  // the kitchen and counter falling east from 6 m, each under green standing-seam metal.
  pieces.push(...shed(s, -10.6, 1.1, -8.8, 3.8, g + 4.4, g + 7.0, 1.1, BRICK));
  pieces.push(...shed(s, 1.1, 19.5, -9.0, 10.2, g + 3.6, g + 6.0, 1.1, BRICK));
  const westRoof = Math.atan2(2.6, 11.7);
  pieces.push(tilted(s, -4.75, g + 5.78, Math.hypot(12.3, 2.73) / 2, 0.08, westRoof, -9.1, 4.1, SEAM_GREEN));
  const eastRoof = -Math.atan2(2.4, 18.4);
  pieces.push(tilted(s, 10.3, g + 4.88, Math.hypot(19.0, 2.48) / 2, 0.08, eastRoof, -9.3, 10.5, SEAM_GREEN));
  // The porch in the notch: a flat roof on a brick pier, the oval over the door.
  pieces.push(box(s, -10.6, 1.1, 3.8, 10.3, g + 4.2, g + 4.5, BRICK_DARK));
  pieces.push(box(s, -10.6, 1.1, 10.1, 10.35, g + 3.9, g + 4.5, '#4a3a2e'));
  pieces.push(box(s, -10.6, -9.8, 9.5, 10.3, 0, g + 4.2, BRICK, 'plain', true));
  const porchBack = faceFrame(s, -4.7, 3.8, [0, 1]);
  pieces.push(box(porchBack, -3.2, 3.2, 0, 0.05, g + 2.5, g + 4.2, '#2a2826'));
  pieces.push(box(porchBack, -3.1, -1.1, 0, 0.06, g, g + 2.3, DINING, 'neon'));
  const oval: Board = { p: porchBack, rc: 0, yc: g + 3.35, rise: 0 };
  const ring: [number, number][] = [];
  for (let k = 0; k <= 24; k++) {
    const a = (k / 24) * Math.PI * 2;
    ring.push([Math.cos(a) * 1.3, Math.sin(a) * 0.62]);
  }
  pieces.push(...tube(oval, ring, 0.12, 0.08, 0.15, ORANGE));
  for (const side of [-1, 1]) {
    pieces.push(...tube(oval, [[side * 1.25, -0.08], [side * 1.7, -0.22], [side * 2.15, -0.2], [side * 2.6, -0.02]], 0.1, 0.08, 0.15, ORANGE));
  }
  pieces.push(...script(oval, 0, -0.45, 0.085, 0.08, 0.15, ORANGE, 'neon'));
  // Red channel letters on the brick: over the dining-room windows on Queen Anne Ave, and over
  // the counter windows facing the lot.
  const west = faceFrame(s, -10.6, -2.5, [-1, 0]);
  pieces.push(...script({ p: west, rc: 0, yc: g + 2.75, rise: 0 }, 0, 0, 0.18, 0, 0.12, NEON_RED, 'neon'));
  for (const r of [-4.5, -1.5, 1.5, 4.5]) pieces.push(box(west, r - 1.2, r + 1.2, 0, 0.05, g + 0.75, g + 2.5, DINING, 'neon'));
  const lot = faceFrame(s, 8.5, 10.2, [0, 1]);
  pieces.push(...script({ p: lot, rc: 0, yc: g + 3.1, rise: 0 }, 0, 0, 0.18, 0, 0.12, NEON_RED, 'neon'));
  for (const r of [-7.5, -5, -2.5, 0, 2.5, 5]) pieces.push(box(lot, r - 1.0, r + 1.0, 0, 0.05, g + 0.7, g + 2.7, DINING, 'neon'));
  const south = faceFrame(s, -4.75, -8.8, [0, -1]);
  for (const r of [-3.6, 0, 3.6]) pieces.push(box(south, r - 1.2, r + 1.2, 0, 0.05, g + 0.75, g + 2.5, DINING, 'neon'));
  // The brick planter and hedge along the Queen Anne Ave sidewalk.
  pieces.push(box(s, -11.4, -10.6, -8.5, 3.5, 0, g + 0.55, BRICK_DARK, 'plain', true));
  pieces.push(box(s, -11.3, -10.65, -8.4, 3.4, g + 0.55, g + 1.25, HEDGE));
  return { name: "Dick's Drive-In Queen Anne", way: 165771208, base, pieces };
}

/** Every loft wound like the extruder's walls (negative area), judged on its widest section. */
function wind(t: Structure): Structure {
  for (const p of t.pieces) {
    let widest = p.sections[0].ring;
    for (const { ring } of p.sections) if (Math.abs(signedArea(ring)) > Math.abs(signedArea(widest))) widest = ring;
    if (signedArea(widest) > 0) p.sections = p.sections.map(({ y, ring }) => ({ y, ring: ring.slice().reverse() }));
  }
  return t;
}

/** The three Dick's, drawn by city.ts with the downtown structures. */
export function dicksStructures(ground: (x: number, z: number) => number): Structure[] {
  return [wallingford(ground), broadway(ground), queenAnne(ground)].map(wind);
}

// ---------- lots: striping, the drop-off bonus, the lines at the windows ----------
interface LotPlan {
  place: string;
  frame: Plan;
  /** OSM parking areas (local e, n). */
  lots: [number, number][][];
  /** OSM's building outline, which runs out to the canopy's edge: the walk under it is concrete. */
  outline: [number, number][];
  /** Stall lines: [e0, n0, e1, n1]. */
  stripes: [number, number, number, number][];
  /** Lines at the windows: head at the window, then the way the line runs back. */
  queues: [number, number, number, number][];
}

/** Stall dividers every 2.75 m along a row: `along` is 'e' (lines run north-south) or 'n'. */
function stalls(along: 'e' | 'n', from: number, count: number, a: number, b: number): [number, number, number, number][] {
  return Array.from({ length: count }, (_, k) => {
    const c = from + k * 2.75;
    return along === 'e' ? [c, a, c, b] : [a, c, b, c];
  });
}

const LOTS: LotPlan[] = [
  {
    place: "Dick's Drive-In Wallingford",
    frame: WALLINGFORD,
    lots: [[[13.6, -9.0], [33.6, -9.2], [33.6, 23.7], [-29.2, 24.3], [-29.6, -9.5], [-10.3, -9.5], [-10.4, 0.7], [-5.5, 0.6], [-5.4, 10.2], [11.5, 10.0], [11.4, 0.3], [13.7, 0.3]]],
    outline: [[-5.4, 10.2], [11.5, 10.0], [11.4, 0.3], [13.7, 0.3], [13.6, -9.0], [-6.6, -8.9], [-6.6, -7.2], [-10.4, -7.2], [-10.4, 0.7], [-5.5, 0.6]],
    stripes: [
      ...stalls('e', -8.0, 9, 10.8, 15.6), ...stalls('e', -13.9, 13, 19.9, 24.0),
      ...stalls('n', -8.0, 10, -29.2, -24.4), ...stalls('n', -8.0, 7, 28.8, 33.4),
    ],
    queues: [[-3.6, 7.5, -3.6, 15.5], [1.9, 7.5, 1.9, 15], [-5.9, 3.0, -12.5, 3.0]],
  },
  {
    place: "Dick's Drive-In Broadway",
    frame: BROADWAY,
    lots: [[[-20.6, 18.6], [8.2, 19.0], [14.5, 9.5], [14.7, 5.4], [-20.5, 5.0]], [[-20.6, -4.2], [14.5, -3.8], [14.8, -16.5], [-20.3, -16.9]]],
    outline: [[-2.4, -3.6], [-2.4, -3.1], [-9.6, -3.2], [-9.8, 3.7], [-2.4, 3.8], [-2.4, 4.5], [15.6, 4.8], [15.7, -3.3]],
    stripes: [...stalls('e', -19.4, 13, 5.6, 10.3), ...stalls('e', -19.4, 10, 14.8, 18.8), ...stalls('e', -19.4, 13, -11.8, -16.6)],
    queues: [[-4.3, 2.4, -4.3, 10], [3.0, 2.4, 3.0, 10], [16.1, 0.8, 19.8, 0.8]],
  },
  {
    place: "Dick's Drive-In Queen Anne",
    frame: QUEEN_ANNE,
    lots: [[[-10.5, 48.7], [25.3, 48.7], [25.3, 10.6], [-10.5, 10.6]]],
    outline: [[-10.6, -8.8], [19.4, -9.0], [19.6, 10.1], [1.1, 10.3], [1.1, 3.7], [-10.5, 3.8]],
    stripes: [
      ...stalls('e', -9.8, 13, 11.0, 15.8), ...stalls('e', -9.8, 13, 22.2, 27.0),
      ...stalls('e', -9.8, 13, 31.6, 36.4), ...stalls('e', -9.8, 13, 42.6, 47.4),
    ],
    queues: [[-2.6, 4.4, -2.6, 9.6]],
  },
];

const STRIPE = new THREE.Color('#e9e6dc');

/** White stall lines painted on each lot, draped on the terrain like the street markings. */
export function dicksLotMarks(marks: MeshData, terrain: Float32Array) {
  let count = 0;
  for (const lot of LOTS) {
    for (const [e0, n0, e1, n1] of lot.stripes) {
      const len = Math.hypot(e1 - e0, n1 - n0);
      const we = (-(n1 - n0) / len) * 0.06;
      const wn = ((e1 - e0) / len) * 0.06;
      const v = (e: number, n: number) => {
        const [x, z] = lot.frame(e, n);
        return marks.vert(x, sampleGrid(terrain, x, z) + 0.05, z, STRIPE);
      };
      marks.quad(v(e0 + we, n0 + wn), v(e1 + we, n1 + wn), v(e1 - we, n1 - wn), v(e0 - we, n0 - wn));
      count++;
    }
  }
  return count;
}

/** The ground each Dick's stands on (world rings): paved like its lot, never yard. */
export function dicksAprons(): Ring[] {
  return LOTS.map(({ frame, outline }) => outline.map(([e, n]) => frame(e, n)));
}

/** What the page needs: each Dick's place, its lots (drop-off bonus) and its lines (street life). */
export interface DicksSite {
  place: string;
  /** World [x, z] rings, flattened. */
  lots: number[][];
  /** [headX, headZ, tailX, tailZ] per line. */
  queues: number[][];
}

export function dicksSites(): DicksSite[] {
  // Decimetres are plenty for a lot outline and a line of people.
  const dm = (v: number) => Math.round(v * 10) / 10;
  return LOTS.map(({ place, frame, lots, queues }) => ({
    place,
    lots: lots.map((ring) => ring.flatMap(([e, n]) => frame(e, n).map(dm))),
    queues: queues.map(([e0, n0, e1, n1]) => [...frame(e0, n0), ...frame(e1, n1)].map(dm)),
  }));
}
