/**
 * Hand-built landmarks. These are stylized, procedural reads of real places —
 * silhouettes and colors sampled from reference photos, no imported art.
 * Each is keyed to real coordinates so the city reads as Seattle from the road.
 */
import * as THREE from 'three';
import { AREA } from '../area.ts';
import { CELL, COLS, hash01, LAKE_LEVEL, MeshData, mulberry32, osmLength, pointInRing, project, relationRings, ROWS, sampleGrid, type OsmData, type Ring, type Tags, signedArea, SEABED, smoothstep, wayRing, X0, Z0 } from './mapdata.ts';
import { DECK_FASCIA, type Road } from './streets.ts';
import { centralWaterfront, PROMENADE } from './waterfront.ts';
import { fremontTroll, streetEdges, type TrollSite } from './troll.ts';

const STEEL = new THREE.Color('#dde1e4');
const WHITE = new THREE.Color('#f2f2ee');
const INK = new THREE.Color('#1d2226');
const GOLD = new THREE.Color('#c9a15f');

// 3x5 pixel font, enough for the Market sign.
const FONT: Record<string, string[]> = {
  A: ['010', '101', '111', '101', '101'], B: ['110', '101', '110', '101', '110'], C: ['011', '100', '100', '100', '011'],
  D: ['110', '101', '101', '101', '110'], E: ['111', '100', '110', '100', '111'], F: ['111', '100', '110', '100', '100'],
  G: ['011', '100', '101', '101', '011'], H: ['101', '101', '111', '101', '101'], I: ['111', '010', '010', '010', '111'],
  J: ['001', '001', '001', '101', '010'], K: ['101', '101', '110', '101', '101'], L: ['100', '100', '100', '100', '111'],
  M: ['101', '111', '111', '101', '101'], N: ['101', '111', '111', '111', '101'], O: ['010', '101', '101', '101', '010'],
  P: ['110', '101', '110', '100', '100'], Q: ['010', '101', '101', '111', '011'], R: ['110', '101', '110', '101', '101'],
  S: ['011', '100', '010', '001', '110'], T: ['111', '010', '010', '010', '010'], U: ['101', '101', '101', '101', '111'],
  V: ['101', '101', '101', '101', '010'], W: ['101', '101', '111', '111', '101'], X: ['101', '101', '010', '101', '101'],
  Y: ['101', '101', '010', '010', '010'], Z: ['111', '001', '010', '100', '111'], ' ': ['000', '000', '000', '000', '000'],
  '-': ['000', '000', '111', '000', '000'], '.': ['000', '000', '000', '000', '010'], "'": ['010', '010', '000', '000', '000'],
  '0': ['111', '101', '101', '101', '111'], '1': ['010', '110', '010', '010', '111'], '2': ['110', '001', '010', '100', '111'],
  '3': ['110', '001', '010', '001', '110'], '4': ['101', '101', '111', '001', '001'], '5': ['111', '100', '110', '001', '110'],
  '6': ['011', '100', '111', '101', '111'], '7': ['111', '001', '010', '010', '010'], '8': ['111', '101', '111', '101', '111'],
  '9': ['111', '101', '111', '001', '110'], '&': ['010', '101', '010', '101', '011'],
  '/': ['001', '001', '010', '100', '100'], '%': ['101', '001', '010', '100', '101'],
};

export function box(mesh: MeshData, center: THREE.Vector3, size: THREE.Vector3, yaw: number, color: THREE.Color) {
  mesh.append(
    new THREE.BoxGeometry(size.x, size.y, size.z),
    new THREE.Matrix4().compose(center, new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw), new THREE.Vector3(1, 1, 1)),
    color,
  );
}

/** Vertical frustum: `rTop` at `yTop`, `rBottom` at `yBottom`. */
function frustum(mesh: MeshData, x: number, z: number, yBottom: number, yTop: number, rBottom: number, rTop: number, color: THREE.Color, segments = 16) {
  const geo = new THREE.CylinderGeometry(rTop, rBottom, yTop - yBottom, segments, 1, false);
  mesh.append(geo, new THREE.Matrix4().makeTranslation(x, (yTop + yBottom) / 2, z), color);
}

/** Rod between two points. */
export function rod(mesh: MeshData, a: THREE.Vector3, b: THREE.Vector3, radius: number, color: THREE.Color, segments = 6) {
  const dir = b.clone().sub(a);
  const len = dir.length();
  const geo = new THREE.CylinderGeometry(radius, radius, len, segments, 1, false);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  mesh.append(geo, new THREE.Matrix4().compose(a.clone().add(b).multiplyScalar(0.5), q, new THREE.Vector3(1, 1, 1)), color);
}

// ---------- pixel text ----------
/**
 * Pixel-font text as horizontal runs of lit pixels: row 0 is the top, columns run from the first
 * letter's left edge (4 columns a letter, the fourth blank). The text is `text.length * 4 - 1` wide.
 */
export function glyphRuns(text: string): { row: number; from: number; to: number }[] {
  const cols = text.length * 4 - 1;
  const runs: { row: number; from: number; to: number }[] = [];
  for (let row = 0; row < 5; row++) {
    let run = -1;
    for (let col = 0; col <= cols; col++) {
      const glyph = FONT[text[Math.floor(col / 4)]?.toUpperCase()] ?? FONT[' '];
      const lit = col < cols && col % 4 !== 3 && glyph[row][col % 4] === '1';
      if (lit && run < 0) run = col;
      if (!lit && run >= 0) {
        runs.push({ row, from: run, to: col });
        run = -1;
      }
    }
  }
  return runs;
}

/**
 * Pixel-font text as run-length boxes (one box per horizontal run of lit pixels),
 * so letters have depth and read from any angle. Returns the text width.
 */
export function blockText(
  mesh: MeshData,
  text: string,
  origin: THREE.Vector3,
  basis: { right: THREE.Vector3; up: THREE.Vector3; q: THREE.Quaternion },
  px: number,
  depth: number,
  color: THREE.Color,
): number {
  const box = new THREE.BoxGeometry(1, 1, 1);
  const m = new THREE.Matrix4();
  for (const { row, from, to } of glyphRuns(text)) {
    const center = origin.clone()
      .addScaledVector(basis.right, ((from + to) / 2) * px)
      .addScaledVector(basis.up, (4.5 - row) * px);
    m.compose(center, basis.q, new THREE.Vector3((to - from) * px * 0.96, px * 0.9, depth));
    mesh.append(box, m, color);
  }
  return (text.length * 4 - 1) * px;
}

// ---------- Seattle Great Wheel ----------
function greatWheel(mesh: MeshData, x: number, z: number) {
  const deckY = PROMENADE + 0.15;
  const hubY = deckY + 30;
  const radius = 26;
  // The wheel stands on the end of Pier 57 in line with the pier, overhanging the bay by ~12 m,
  // so it reads face-on from Alaskan Way. Pier axis: perpendicular to the seawall coastline there.
  const yaw = 0.58;
  box(mesh, new THREE.Vector3(x, deckY - 0.6, z), new THREE.Vector3(34, 1.2, 26), yaw, new THREE.Color('#8a8578'));

  // Rim: a thin torus standing vertical.
  const rim = new THREE.TorusGeometry(radius, 0.42, 6, 48);
  mesh.append(rim, new THREE.Matrix4().compose(new THREE.Vector3(x, hubY, z), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw), new THREE.Vector3(1, 1, 1)), WHITE);
  const rim2 = new THREE.TorusGeometry(radius - 2.4, 0.3, 6, 40);
  mesh.append(rim2, new THREE.Matrix4().compose(new THREE.Vector3(x, hubY, z), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw), new THREE.Vector3(1, 1, 1)), STEEL);

  const axle = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));
  const planeU = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
  const hub = new THREE.Vector3(x, hubY, z);
  rod(mesh, hub.clone().addScaledVector(axle, -3), hub.clone().addScaledVector(axle, 3), 1.2, STEEL);
  // A-frame legs down to the deck.
  for (const s of [-1, 1]) {
    for (const side of [-1, 1]) {
      const foot = hub.clone().addScaledVector(planeU, s * 9).addScaledVector(axle, side * 2.6);
      rod(mesh, hub.clone().addScaledVector(axle, side * 3), new THREE.Vector3(foot.x, deckY, foot.z), 0.5, STEEL, 8);
    }
  }
  // Spokes and gondolas.
  const gondola = ['#c8452f', '#2f6f9f', '#d8a83c', '#3f7d52'];
  for (let i = 0; i < 21; i++) {
    const a = (i / 21) * Math.PI * 2;
    const p = hub.clone().addScaledVector(planeU, Math.cos(a) * radius).add(new THREE.Vector3(0, Math.sin(a) * radius, 0));
    rod(mesh, hub, p, 0.16, STEEL, 4);
    const g = p.clone().add(new THREE.Vector3(0, -1.5, 0));
    box(mesh, g, new THREE.Vector3(2.6, 2.2, 1.9), yaw, new THREE.Color(gondola[i % gondola.length]));
  }
}

// ---------- Space Needle ----------
// 184 m (605 ft) to the spire tip; the top house sits on three pairs of steel legs that pinch to a
// "wasp waist" about a third of the way up, then flare out again under the saucer. The 100-ft level
// banquet ring is at 30.5–36.6 m (OSM building:part), the Loupe's revolving glass floor at 152 m.
// https://en.wikipedia.org/wiki/Space_Needle, https://www.spaceneedle.com/history
const NEEDLE_TOP = 184;
const NEEDLE_SAUCER = 148;
const NEEDLE_WAIST = 61;
const NEEDLE_FOOT_R = 17;
const NEEDLE_WAIST_R = 4.4;
const NEEDLE_SAUCER_R = 7.2;

function spaceNeedle(mesh: MeshData, x: number, z: number, ground: number) {
  const top = ground + NEEDLE_TOP;
  const shaftTop = ground + NEEDLE_SAUCER;
  // Leg profile: distance of a leg pair from the axis, and the half-gap between the pair's two
  // members, both as functions of height. Concave down to the waist, then a slow flare.
  const legR = (h: number) =>
    h < NEEDLE_WAIST
      ? NEEDLE_WAIST_R + (NEEDLE_FOOT_R - NEEDLE_WAIST_R) * Math.pow(1 - h / NEEDLE_WAIST, 1.7)
      : NEEDLE_WAIST_R + (NEEDLE_SAUCER_R - NEEDLE_WAIST_R) * Math.pow((h - NEEDLE_WAIST) / (NEEDLE_SAUCER - NEEDLE_WAIST), 1.6);
  const pairGap = (h: number) => (h < NEEDLE_WAIST ? 1.1 + 1.6 * (1 - h / NEEDLE_WAIST) : 1.1 + 0.5 * ((h - NEEDLE_WAIST) / (NEEDLE_SAUCER - NEEDLE_WAIST)));
  const heights: number[] = [];
  for (let h = 0; h < NEEDLE_SAUCER; h += h < NEEDLE_WAIST + 20 ? 5 : 9) heights.push(h);
  heights.push(NEEDLE_SAUCER + 1);
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2 + 0.4;
    const [ox, oz] = [Math.cos(a), Math.sin(a)];
    const [tx, tz] = [-oz, ox];
    const member = (h: number, side: number) => {
      const r = legR(h);
      const g = pairGap(h) * side;
      return new THREE.Vector3(x + ox * r + tx * g, ground + h, z + oz * r + tz * g);
    };
    for (const side of [1, -1]) {
      for (let k = 1; k < heights.length; k++) rod(mesh, member(heights[k - 1], side), member(heights[k], side), k < 4 ? 0.95 : 0.75, WHITE, 8);
    }
    // Ladder ties between the pair, and a footing.
    for (let k = 2; k < heights.length - 1; k += 2) rod(mesh, member(heights[k], 1), member(heights[k], -1), 0.3, WHITE, 4);
    box(mesh, new THREE.Vector3(x + ox * NEEDLE_FOOT_R, ground + 0.4, z + oz * NEEDLE_FOOT_R), new THREE.Vector3(3.2, 1.6, 7.4), -a, new THREE.Color('#b9bcbc'));
  }
  // Core with the elevator shafts, the 100-ft level ring, and the top house.
  frustum(mesh, x, z, ground, shaftTop, 3.2, 3.0, new THREE.Color('#e6e8e8'), 16);
  frustum(mesh, x, z, ground + 30.5, ground + 31.5, 7.6, 9.6, WHITE, 24);
  frustum(mesh, x, z, ground + 31.5, ground + 35.6, 9.6, 9.6, new THREE.Color('#5d7480'), 24);
  frustum(mesh, x, z, ground + 35.6, ground + 36.6, 9.6, 8.2, WHITE, 24);
  // Saucer: flared rim, the glass observation band, tapering back to the spire.
  frustum(mesh, x, z, shaftTop, shaftTop + 3, 6.5, 17, STEEL, 28);
  frustum(mesh, x, z, shaftTop + 3, shaftTop + 7.5, 17, 17.6, GOLD, 28);
  frustum(mesh, x, z, shaftTop + 7.5, shaftTop + 12, 17.6, 11, STEEL, 28);
  frustum(mesh, x, z, shaftTop + 12, shaftTop + 20, 11, 3.4, STEEL, 24);
  frustum(mesh, x, z, shaftTop + 20, top, 1.8, 0.15, STEEL, 10);
  // The Pavilion at the base: a low, glazed ring wrapped around the legs under a white roof.
  frustum(mesh, x, z, ground, ground + 5.2, 13.5, 13.5, new THREE.Color('#7f98a3'), 24);
  frustum(mesh, x, z, ground + 5.2, ground + 6, 14.5, 14.2, WHITE, 24);
}

// ---------- International Fountain ----------
// Rebuilt 1995 by WET Design: a concave bowl 220 ft (67 m) across around a stainless-steel dome
// 27 ft (8.2 m) wide and 10 ft (3 m) tall, four "super shooters" on top. Open lawn all around.
// https://en.wikipedia.org/wiki/International_Fountain
const FOUNTAIN_R = 33.5;
const FOUNTAIN_FLOOR_R = 7.5;
const FOUNTAIN_DEPTH = 3;
const FOUNTAIN_BLEND = 5;
const DOME_R = 4.1;
const DOME_H = 3;

/** Bowl depth below the rim at distance r from the dome's center. */
const bowlDepth = (r: number) =>
  r <= FOUNTAIN_FLOOR_R ? FOUNTAIN_DEPTH : r >= FOUNTAIN_R ? 0 : FOUNTAIN_DEPTH * Math.pow(1 - (r - FOUNTAIN_FLOOR_R) / (FOUNTAIN_R - FOUNTAIN_FLOOR_R), 1.25);

/** Sinks the bowl into the terrain (so the heightfield collider matches) and draws its surface and dome. */
function internationalFountain(mesh: MeshData, terrain: Float32Array, cx: number, cz: number) {
  let rim = 0;
  for (let k = 0; k < 32; k++) rim += sampleGrid(terrain, cx + Math.cos((k / 32) * Math.PI * 2) * FOUNTAIN_R, cz + Math.sin((k / 32) * Math.PI * 2) * FOUNTAIN_R);
  rim /= 32;
  const reach = FOUNTAIN_R + FOUNTAIN_BLEND;
  const c0 = Math.max(0, Math.floor((cx - reach - X0) / CELL));
  const c1 = Math.min(COLS - 1, Math.ceil((cx + reach - X0) / CELL));
  const r0 = Math.max(0, Math.floor((cz - reach - Z0) / CELL));
  const r1 = Math.min(ROWS - 1, Math.ceil((cz + reach - Z0) / CELL));
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      const d = Math.hypot(X0 + c * CELL - cx, Z0 + r * CELL - cz);
      if (d >= reach) continue;
      const k = r * COLS + c;
      const bowl = rim - bowlDepth(d);
      terrain[k] = d <= FOUNTAIN_R ? bowl : THREE.MathUtils.lerp(bowl, terrain[k], smoothstep(FOUNTAIN_R, reach, d));
    }
  }
  // Bowl surface: pale concrete in rings, darker and wet toward the dome; a light coping at the rim.
  const SEG = 72;
  const radii: number[] = [];
  for (let r = 0; r <= FOUNTAIN_R + 1e-6; r += 1.5) radii.push(Math.min(r, FOUNTAIN_R));
  radii.push(FOUNTAIN_R + 0.9);
  const concrete = new THREE.Color('#d3cfc4');
  const band = new THREE.Color('#bfbab0');
  const wet = new THREE.Color('#7f8a8f');
  const coping = new THREE.Color('#ebe8e0');
  const ringColor = (i: number) => {
    const r = radii[i];
    if (r > FOUNTAIN_R) return coping;
    if (r < FOUNTAIN_FLOOR_R + 1) return wet;
    return Math.floor(r / 4.5) % 2 ? band : concrete;
  };
  let prev: number[] = [];
  for (let i = 0; i < radii.length; i++) {
    const r = radii[i];
    const y = rim - bowlDepth(r) + (r > FOUNTAIN_R ? 0.12 : 0.06);
    const ring: number[] = [];
    for (let s = 0; s < SEG; s++) {
      const a = (s / SEG) * Math.PI * 2;
      ring.push(mesh.vert(cx + Math.cos(a) * r, y, cz + Math.sin(a) * r, ringColor(i)));
    }
    if (i > 0) for (let s = 0; s < SEG; s++) mesh.quad(prev[s], prev[(s + 1) % SEG], ring[(s + 1) % SEG], ring[s]);
    prev = ring;
  }
  // Dome: a spherical cap; the sphere through its rim and crown.
  const floor = rim - FOUNTAIN_DEPTH + 0.06;
  const R = (DOME_R * DOME_R + DOME_H * DOME_H) / (2 * DOME_H);
  mesh.append(
    new THREE.SphereGeometry(R, 40, 10, 0, Math.PI * 2, 0, Math.acos((R - DOME_H) / R)),
    new THREE.Matrix4().makeTranslation(cx, floor + DOME_H - R, cz),
    new THREE.Color('#d9dee1'),
  );
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * Math.PI * 2 + Math.PI / 4;
    const nx = cx + Math.cos(a) * 1.2;
    const nz = cz + Math.sin(a) * 1.2;
    const ny = floor + DOME_H - R + Math.sqrt(R * R - 1.44);
    frustum(mesh, nx, nz, ny - 0.2, ny + 0.35, 0.22, 0.16, INK, 8);
  }
}

// ---------- Volunteer Park ----------
/**
 * Sources for the park's three hand-built pieces:
 *  - Volunteer Park Landmark Nomination (Friends of Seattle's Olmsted Parks, 2011, Seattle.gov):
 *    the Conservatory measures 200 ft (61 m) east–west and 21–41.5 ft (6.4–12.6 m) wide, its
 *    central Palm House is 50 ft (15.2 m) tall with 17 ft (5.2 m) gable wings; the water tower is
 *    a 60 ft (18.3 m) brick-enclosed standpipe on a 16 ft mound with 16 arched view bays, three
 *    16 in granite bands and an 18-segment low slate roof.
 *  - City of Seattle Office of Arts & Culture: Black Sun is a ring 9 ft (2.74 m) in diameter and
 *    3 ft (0.91 m) thick, carved from Brazilian black granite, set in 1969 at the reservoir's
 *    eastern edge so its aperture frames downtown, the Sound and the Space Needle.
 */
// Silver-white glass with a bright wood-and-iron frame: at 100 m the Conservatory should read as
// a glass range, not another green-roofed park building.
const CONSERVATORY_GLASS = new THREE.Color('#c3d8d6');
const CONSERVATORY_FRAME = new THREE.Color('#f4f1e6');
const TOWER_BRICK = new THREE.Color('#8a4b39');
const TOWER_GRANITE = new THREE.Color('#b3aaa0');
const TOWER_SLATE = new THREE.Color('#4e5254');
const TOWER_DARK = new THREE.Color('#241f1d');
const GRANITE_BLACK = new THREE.Color('#15171a');
/** Black Sun's OSM node (772402830), on the reservoir's east lawn opposite the Asian Art Museum. */
const BLACK_SUN_POS = project(-122.315202, 47.6299452);

/** Plan frame of a footprint: centroid, principal axis (longest direction) and its extents. */
function planFrame(ring: Ring) {
  const cx = ring.reduce((s, p) => s + p[0], 0) / ring.length;
  const cz = ring.reduce((s, p) => s + p[1], 0) / ring.length;
  let sxx = 0, szz = 0, sxz = 0;
  for (const [x, z] of ring) {
    sxx += (x - cx) ** 2;
    szz += (z - cz) ** 2;
    sxz += (x - cx) * (z - cz);
  }
  const angle = 0.5 * Math.atan2(2 * sxz, sxx - szz);
  const ux = Math.cos(angle), uz = Math.sin(angle);
  const vx = -uz, vz = ux;
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (const [x, z] of ring) {
    const a = (x - cx) * ux + (z - cz) * uz;
    const b = (x - cx) * vx + (z - cz) * vz;
    u0 = Math.min(u0, a); u1 = Math.max(u1, a);
    v0 = Math.min(v0, b); v1 = Math.max(v1, b);
  }
  return { cx, cz, ux, uz, vx, vz, length: u1 - u0, width: v1 - v0, u0, v0 };
}

/** One gabled glasshouse: glass walls, a glass gable roof and a white ridge/eave frame. */
function glassHouse(
  mesh: MeshData, cx: number, cz: number, yaw: number, length: number, width: number,
  base: number, eave: number, ridge: number, glass: THREE.Color, frame: THREE.Color, ribs: boolean,
) {
  const ux = Math.cos(yaw), uz = Math.sin(yaw);
  const vx = -uz, vz = ux;
  const hx = length / 2, hz = width / 2;
  const P = (a: number, b: number, y: number) => mesh.vert(cx + ux * a + vx * b, y, cz + uz * a + vz * b, glass);
  const both = (a: number[], b: number[]) => { mesh.quad(a[0], a[1], a[2], a[3]); mesh.quad(b[0], b[1], b[2], b[3]); };
  // Four walls to the eaves, doubled so the glass reads from inside the park too.
  for (const s of [-1, 1]) {
    both(
      [P(-hx, s * hz, base), P(hx, s * hz, base), P(hx, s * hz, eave), P(-hx, s * hz, eave)],
      [P(hx, s * hz, base), P(-hx, s * hz, base), P(-hx, s * hz, eave), P(hx, s * hz, eave)],
    );
    both(
      [P(s * hx, hz, base), P(s * hx, -hz, base), P(s * hx, -hz, eave), P(s * hx, hz, eave)],
      [P(s * hx, -hz, base), P(s * hx, hz, base), P(s * hx, hz, eave), P(s * hx, -hz, eave)],
    );
  }
  // Gable roof: two sloped planes along u, and glass gable ends.
  for (const s of [-1, 1]) {
    mesh.quad(P(-hx, s * hz, eave), P(hx, s * hz, eave), P(hx, 0, ridge), P(-hx, 0, ridge));
    mesh.quad(P(hx, s * hz, eave), P(-hx, s * hz, eave), P(-hx, 0, ridge), P(hx, 0, ridge));
    for (const e of [-1, 1]) mesh.tri(P(e * hx, -hz, eave), P(e * hx, 0, ridge), P(e * hx, hz, eave));
  }
  // White frame: ridge, eaves and vertical glazing bars on the long walls.
  rod(mesh, new THREE.Vector3(cx - ux * hx, ridge, cz - uz * hx), new THREE.Vector3(cx + ux * hx, ridge, cz + uz * hx), 0.1, frame, 4);
  for (const s of [-1, 1]) {
    rod(mesh, new THREE.Vector3(cx - ux * hx + vx * s * hz, eave, cz - uz * hx + vz * s * hz), new THREE.Vector3(cx + ux * hx + vx * s * hz, eave, cz + uz * hx + vz * s * hz), 0.09, frame, 4);
    if (!ribs) continue;
    for (let a = -hx + 1; a < hx; a += 2.2) {
      rod(mesh, new THREE.Vector3(cx + ux * a + vx * s * hz, base, cz + uz * a + vz * s * hz), new THREE.Vector3(cx + ux * a + vx * s * hz, eave, cz + uz * a + vz * s * hz), 0.05, frame, 4);
    }
  }
}

/**
 * The 1912 Hitchings conservatory: a 61 m range of five glasshouses, the central Palm House at
 * 15.2 m between 12.6 m-wide wings and lower end houses. Plan and rotation from its OSM outline;
 * the palm house's taller ridge is the silhouette a local sees from 15th Ave E.
 */
function conservatory(mesh: MeshData, ring: Ring, terrain: Float32Array) {
  const f = planFrame(ring);
  const base = Math.min(...ring.map(([x, z]) => sampleGrid(terrain, x, z))) - 0.4;
  const yaw = Math.atan2(f.uz, f.ux);
  const L = Math.min(61, f.length);
  const W = Math.min(12.6, Math.max(6.4, f.width));
  // Five houses along the axis, mirroring Hitchings' plan: two ends, two 17 ft wings and the
  // 50 ft Palm House in the middle, which carries the entry sign toward the park.
  const parts: [share: number, widthShare: number, eave: number, ridge: number, ribs: boolean][] = [
    [0.18, 0.8, 4.4, 6.6, true],
    [0.22, 0.92, 5.2, 9.4, true],
    [0.2, 1.0, 6.4, 15.2, true],
    [0.22, 0.92, 5.2, 9.4, true],
    [0.18, 0.8, 4.4, 6.6, true],
  ];
  let at = -L / 2;
  for (const [i, [share, wShare, eave, ridge, ribs]] of parts.entries()) {
    const len = L * share;
    const mid = at + len / 2;
    at += len;
    glassHouse(mesh, f.cx + f.ux * mid, f.cz + f.uz * mid, yaw, len, W * wShare, base, base + eave, base + ridge, CONSERVATORY_GLASS, CONSERVATORY_FRAME, ribs);
    if (i !== 2) continue;
    const entry = new THREE.Vector3(f.cx + f.ux * mid + f.vx * (W * wShare / 2 + 0.05), base + 3.2, f.cz + f.uz * mid + f.vz * (W * wShare / 2 + 0.05));
    const right = new THREE.Vector3(f.ux, 0, f.uz);
    const up = new THREE.Vector3(0, 1, 0);
    const facing = new THREE.Vector3(f.vx, 0, f.vz);
    const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, up, facing));
    const px = 0.1;
    const width = ('CONSERVATORY'.length * 4 - 1) * px;
    blockText(mesh, 'CONSERVATORY', entry.clone().addScaledVector(right, -width / 2), { right, up, q }, px, 0.06, CONSERVATORY_FRAME);
  }
}

/**
 * The 1906 water tower: a 60 ft (18.3 m) clinker-brick cylinder around the standpipe, three
 * granite bands, sixteen arched view bays at the observation deck, and an 18-segment slate roof.
 * The OSM outline includes the mound and stair, so the tower itself is drawn at its centre from
 * the nomination's description; the observation deck is the band of dark bays at the top.
 */
function waterTower(mesh: MeshData, ring: Ring, terrain: Float32Array) {
  const f = planFrame(ring);
  const r = 6.5;
  const g = Math.min(...ring.map(([x, z]) => sampleGrid(terrain, x, z)));
  const base = g;
  const top = g + 18.3;
  // Shaft, slightly tapered like the real brick drum.
  frustum(mesh, f.cx, f.cz, base, g + 15.6, r, r + 0.15, TOWER_BRICK, 28);
  // Three granite bands with the tightening spacing the nomination describes.
  for (const y of [6.1, 11.2, 15.2]) frustum(mesh, f.cx, f.cz, g + y - 0.2, g + y + 0.2, r + 0.28, r + 0.28, TOWER_GRANITE, 28);
  // Observation stage: a granite sill, dark bays, and the cornice above.
  frustum(mesh, f.cx, f.cz, g + 15.6, g + 16.0, r + 0.25, r + 0.25, TOWER_GRANITE, 28);
  frustum(mesh, f.cx, f.cz, g + 16.0, top - 1.2, r + 0.15, r + 0.15, TOWER_BRICK, 28);
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2;
    const x = f.cx + Math.cos(a) * (r + 0.25);
    const z = f.cz + Math.sin(a) * (r + 0.25);
    box(mesh, new THREE.Vector3(x, g + 16.85, z), new THREE.Vector3(1.35, 1.55, 0.16), a + Math.PI / 2, TOWER_DARK);
  }
  frustum(mesh, f.cx, f.cz, top - 1.2, top, r + 0.45, r + 0.3, TOWER_GRANITE, 28);
  // Low 18-segment slate roof, with the pressed-metal dentil band under it.
  frustum(mesh, f.cx, f.cz, top, top + 0.35, r + 0.3, r + 0.3, TOWER_GRANITE, 18);
  frustum(mesh, f.cx, f.cz, top + 0.35, top + 2.1, r + 0.3, 0.5, TOWER_SLATE, 18);
  // South entry: granite surround, dark door, the Aqua Pura panel above it.
  const door = new THREE.Vector3(f.cx, base + 1.4, f.cz + r + 0.06);
  box(mesh, door, new THREE.Vector3(1.5, 2.8, 0.14), 0, TOWER_DARK);
  box(mesh, door.clone().setY(base + 3.15), new THREE.Vector3(2.0, 0.5, 0.2), 0, TOWER_GRANITE);
  box(mesh, new THREE.Vector3(f.cx, base + 2.8, f.cz + r + 0.08), new THREE.Vector3(1.9, 0.2, 0.16), 0, TOWER_GRANITE);
}

/**
 * Noguchi's Black Sun (1969): a vertical granite ring 2.74 m across and 0.91 m thick, its aperture
 * turned toward the Space Needle so the tower is framed through it, as from the park's concourse.
 */
function blackSun(mesh: MeshData, x: number, z: number, ground: number, toward: [number, number]) {
  const outer = 1.37;
  const inner = 0.46;
  const tube = (outer - inner) / 2;
  const major = (outer + inner) / 2;
  const yaw = Math.atan2(toward[0] - x, toward[1] - z);
  // The torus lies in its local XY plane with +Z as its axis, so a Y rotation makes the ring
  // stand upright and faces the aperture down the given bearing.
  mesh.append(
    new THREE.TorusGeometry(major, tube, 10, 40),
    new THREE.Matrix4().compose(new THREE.Vector3(x, ground + outer, z), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw), new THREE.Vector3(1, 1, 1)),
    GRANITE_BLACK,
  );
  // A low granite pad under the ring, and the irregular ground contact of the real piece.
  frustum(mesh, x, z, ground - 0.15, ground + 0.12, outer + 0.35, outer + 0.3, new THREE.Color('#9a948a'), 16);
}

/**
 * Steven Holl's Chapel of St. Ignatius (1997): "seven bottles of light in a stone box", 6,100 sq ft
 * (567 m²). The OSM outline gives the plan; the box walls are stucco over tilt-up concrete and
 * seven coloured glass light bottles rise from the roof, the tallest over the entry.
 * https://sah-archipedia.org/buildings/WA-01-033-0063, https://en.wikipedia.org/wiki/Chapel_of_St._Ignatius
 */
const CHAPEL_WALL = new THREE.Color('#cfc6b2');
const CHAPEL_GLASS = [new THREE.Color('#7fa8b8'), new THREE.Color('#d8a45e'), new THREE.Color('#8aa06a'), new THREE.Color('#b67c8a'), new THREE.Color('#9a8ab0')];
function chapel(mesh: MeshData, ring: Ring, terrain: Float32Array) {
  const f = planFrame(ring);
  const base = Math.min(...ring.map(([x, z]) => sampleGrid(terrain, x, z))) - 0.3;
  const yaw = Math.atan2(f.uz, f.ux);
  const ux = Math.cos(yaw), uz = Math.sin(yaw);
  const vx = -uz, vz = ux;
  const L = f.length;
  const W = f.width;
  const eave = base + 8.4;
  const roof = base + 9.3;
  const P = (a: number, b: number): [number, number] => [f.cx + ux * a + vx * b, f.cz + uz * a + vz * b];
  const corner = [P(-0.5 * L, -0.5 * W), P(0.5 * L, -0.5 * W), P(0.5 * L, 0.5 * W), P(-0.5 * L, 0.5 * W)];
  // Stone box: four walls (drawn both ways so the inside reads too), a stone deck and its parapet.
  for (let i = 0; i < 4; i++) {
    const [ax, az] = corner[i];
    const [bx, bz] = corner[(i + 1) % 4];
    const w = [
      mesh.vert(ax, base, az, CHAPEL_WALL), mesh.vert(bx, base, bz, CHAPEL_WALL),
      mesh.vert(bx, eave, bz, CHAPEL_WALL), mesh.vert(ax, eave, az, CHAPEL_WALL),
    ];
    mesh.quad(w[0], w[1], w[2], w[3]);
    mesh.quad(w[3], w[2], w[1], w[0]);
  }
  const deckV = corner.map(([x, z]) => mesh.vert(x, roof, z, new THREE.Color('#8f8a7c')));
  mesh.quad(deckV[0], deckV[1], deckV[2], deckV[3]);
  mesh.quad(deckV[3], deckV[2], deckV[1], deckV[0]);
  // Seven light bottles: (u along the plan, v across, radius, height above roof, colour).
  const bottles: [number, number, number, number, number][] = [
    [0.42, 0.12, 2.6, 4.6, 0],
    [0.24, -0.2, 1.7, 2.9, 1],
    [0.05, 0.22, 1.5, 2.2, 2],
    [-0.12, -0.18, 1.9, 3.4, 3],
    [-0.28, 0.16, 1.4, 2.0, 4],
    [-0.4, -0.1, 1.3, 2.6, 1],
    [0.5, -0.26, 1.5, 3.8, 2],
  ];
  for (const [a, b, r, h, ci] of bottles) {
    const [x, z] = P(a * L, b * W);
    const y0 = roof - 0.1;
    frustum(mesh, x, z, y0, y0 + h * 0.55, r, r * 0.96, CHAPEL_WALL, 12);
    frustum(mesh, x, z, y0 + h * 0.55, y0 + h, r * 0.96, r * 0.9, CHAPEL_GLASS[ci], 12);
    frustum(mesh, x, z, y0 + h, y0 + h + 0.18, r * 0.9, r * 0.98, CHAPEL_GLASS[ci], 12);
  }
  // The west entry: dark cedar door and the seven elliptical lenses Holl sets beside it.
  const [dx, dz] = P(0.5 * L + 0.06, 0);
  box(mesh, new THREE.Vector3(dx, base + 1.5, dz), new THREE.Vector3(1.8, 3.0, 0.15), Math.atan2(ux, uz), new THREE.Color('#5a4326'));
  for (let i = 0; i < 7; i++) {
    const [lx, lz] = P(0.5 * L + 0.07, -0.9 + i * 0.3);
    mesh.append(
      new THREE.CylinderGeometry(0.1, 0.1, 0.06, 10).rotateZ(Math.PI / 2),
      new THREE.Matrix4().compose(new THREE.Vector3(lx, base + 3.1 + (i % 3) * 0.18, lz), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(ux, uz)), new THREE.Vector3(1, 1, 1)),
      CHAPEL_GLASS[i % CHAPEL_GLASS.length],
    );
  }
}

/**
 * Lake View Cemetery's granite markers: rows of low headstones (and the occasional obelisk) on
 * the lawn between the cemetery roads, from its OSM landuse outline. Lake View holds roughly
 * 40,000 graves; at 16 m spacing this is a readable few hundred of them, which is what a driver
 * sees from 15th Ave E and the park's north fence.
 */
const STONE_COLORS = ['#b8b3a8', '#9a958b', '#cac3b4', '#7f7b73'].map((c) => new THREE.Color(c));
function headstones(mesh: MeshData, ring: Ring, terrain: Float32Array, canStand: (x: number, z: number) => boolean) {
  const f = planFrame(ring);
  const rnd = mulberry32(1906);
  const yaw = Math.atan2(-f.uz, f.ux);
  const ux = Math.cos(yaw), uz = -Math.sin(yaw);
  const vx = -uz, vz = ux;
  for (let iu = 0; iu * 16 < f.length - 12; iu++) {
    for (let iv = 0; iv * 14 < f.width - 10; iv++) {
      const a = f.u0 + 9 + iu * 16 + (rnd() - 0.5) * 2.4;
      const b = f.v0 + 8 + iv * 14 + (rnd() - 0.5) * 1.5;
      if (rnd() < 0.3) continue;
      const x = f.cx + ux * a + vx * b;
      const z = f.cz + uz * a + vz * b;
      if (!pointInRing(x, z, ring) || !canStand(x, z)) continue;
      const g = sampleGrid(terrain, x, z);
      const stone = STONE_COLORS[Math.floor(rnd() * STONE_COLORS.length)];
      if (rnd() < 0.1) {
        box(mesh, new THREE.Vector3(x, g + 0.15, z), new THREE.Vector3(0.8, 0.3, 0.8), yaw, stone);
        box(mesh, new THREE.Vector3(x, g + 1.35, z), new THREE.Vector3(0.36, 2.1, 0.36), yaw, stone);
        box(mesh, new THREE.Vector3(x, g + 2.5, z), new THREE.Vector3(0.5, 0.2, 0.5), yaw, stone);
      } else {
        box(mesh, new THREE.Vector3(x, g + 0.1, z), new THREE.Vector3(1.0, 0.2, 0.42), yaw, stone.clone().multiplyScalar(0.88));
        box(mesh, new THREE.Vector3(x, g + 0.55, z), new THREE.Vector3(0.72, 0.7, 0.16), yaw, stone);
      }
    }
  }
}

// ---------- monorail ----------
// Alweg straddle-beam monorail (1962): two parallel tracks on prestressed concrete beams 70 ft
// (21 m) long, 5 ft (1.5 m) deep and 3 ft (0.9 m) wide, carried by 68 hollow tapered columns up to
// 30 ft (9 m) above the street, each with a Y-shaped head under both beams.
// https://en.wikipedia.org/wiki/Seattle_Center_Monorail
const MONORAIL_TOP = 9;
const BEAM_W = 0.9;
const BEAM_D = 1.5;
const BEAM_SPAN = 21;
const MONORAIL_CONCRETE = new THREE.Color('#d8d4ca');
const MONORAIL_COLUMN = new THREE.Color('#c9c5bb');

/** OSM splits each track at MoPOP and the stations: join ways that share an end into whole tracks. */
function joinTracks(lines: [number, number][][]): [number, number][][] {
  const same = (a: [number, number], b: [number, number]) => a[0] === b[0] && a[1] === b[1];
  const open = lines.filter((l) => l.length >= 2).map((l) => l.slice());
  const tracks: [number, number][][] = [];
  while (open.length) {
    let track = open.shift()!;
    for (let grew = true; grew; ) {
      grew = false;
      for (let i = 0; i < open.length; i++) {
        const l = open[i];
        const head = track[0];
        const tail = track[track.length - 1];
        if (same(tail, l[0])) track = [...track, ...l.slice(1)];
        else if (same(tail, l[l.length - 1])) track = [...track, ...l.slice(0, -1).reverse()];
        else if (same(head, l[l.length - 1])) track = [...l.slice(0, -1), ...track];
        else if (same(head, l[0])) track = [...l.slice(1).reverse(), ...track];
        else continue;
        open.splice(i, 1);
        grew = true;
        break;
      }
    }
    tracks.push(track);
  }
  return tracks;
}

/** A track's beam-top profile: resampled every few meters, a constant height over the smoothed street. */
function beamProfile(line: [number, number][], terrain: Float32Array): THREE.Vector3[] {
  const STEP = 6;
  const pts: THREE.Vector3[] = [];
  for (let i = 1; i < line.length; i++) {
    const [ax, az] = line[i - 1];
    const [bx, bz] = line[i];
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / STEP));
    for (let k = i === 1 ? 0 : 1; k <= n; k++) {
      const x = ax + ((bx - ax) * k) / n;
      const z = az + ((bz - az) * k) / n;
      pts.push(new THREE.Vector3(x, sampleGrid(terrain, x, z) + MONORAIL_TOP, z));
    }
  }
  // Smooth so the beam glides instead of following every bump.
  for (let pass = 0; pass < 10; pass++) for (let i = 1; i < pts.length - 1; i++) pts[i].y = (pts[i - 1].y + 2 * pts[i].y + pts[i + 1].y) / 4;
  return pts;
}

/** Nearest point on a polyline to p (in plan), with its distance. */
function nearestOn(pts: THREE.Vector3[], p: THREE.Vector3): { q: THREE.Vector3; d: number } {
  let best = { q: pts[0], d: Infinity };
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const vx = b.x - a.x;
    const vz = b.z - a.z;
    const t = THREE.MathUtils.clamp(((p.x - a.x) * vx + (p.z - a.z) * vz) / (vx * vx + vz * vz || 1), 0, 1);
    const q = a.clone().lerp(b, t);
    const d = Math.hypot(p.x - q.x, p.z - q.z);
    if (d < best.d) best = { q, d };
  }
  return best;
}

/** lon, lat of the Seattle Center monorail station: a build whose bounds miss it has no monorail. */
const MONORAIL_SITE: [number, number] = [-122.3497, 47.6215];

/**
 * Seattle Center Monorail along its real OSM alignment, from Westlake Center through MoPOP to the
 * Seattle Center station. Each track is its own slender beam; columns stand every ~21 m where they're
 * clear of every roadway (so a beam simply spans an intersection), with one Y head under both
 * beams where the tracks run as a pair and a one-armed head where they split. Returns the beam
 * tops, one polyline per track, for the trains that run on them.
 */
function monorail(mesh: MeshData, lines: [number, number][][], terrain: Float32Array, canStand: (x: number, z: number) => boolean): THREE.Vector3[][] {
  const tracks = joinTracks(lines).map((l) => beamProfile(l, terrain)).filter((t) => t.length >= 2);
  // A lattice square's build away from Seattle Center has no monorail; inside the bounds a missing track
  // is a broken fetch.
  if (!tracks.length) {
    if (inArea(...at(...MONORAIL_SITE))) throw new Error('Seattle Center Monorail: no OSM railway=monorail way inside the map');
    return tracks;
  }
  for (const pts of tracks) {
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const dir = b.clone().sub(a);
      const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir.clone().normalize());
      const c = a.clone().add(b).multiplyScalar(0.5).add(new THREE.Vector3(0, -BEAM_D / 2, 0));
      mesh.append(new THREE.BoxGeometry(BEAM_W, BEAM_D, dir.length() + 0.15), new THREE.Matrix4().compose(c, q, new THREE.Vector3(1, 1, 1)), MONORAIL_CONCRETE);
    }
  }

  // Columns: walk the longest track; where the other track runs alongside, one column carries both.
  const order = tracks.slice().sort((a, b) => b.length - a.length);
  const lead = order[0];
  const others = order.slice(1);
  const column = (p: THREE.Vector3, heading: number) => {
    const partner = others.map((t) => nearestOn(t, p)).find((n) => n.d > BEAM_W && n.d < 7);
    const beams = partner ? [p, partner.q] : [p];
    const cx = beams.reduce((s, b) => s + b.x, 0) / beams.length;
    const cz = beams.reduce((s, b) => s + b.z, 0) / beams.length;
    if (!canStand(cx, cz)) return false;
    const g = sampleGrid(terrain, cx, cz);
    if (g <= SEABED + 0.5) return false;
    const soffit = Math.min(...beams.map((b) => b.y)) - BEAM_D;
    const head = soffit - 0.9;
    if (head - g < 2) return false;
    // Tapered shaft, slimmer across the track than along it.
    const shaft = new THREE.CylinderGeometry(0.55, 0.75, head - g, 4, 1, false);
    shaft.rotateY(Math.PI / 4);
    shaft.scale(1.5, 1, 1);
    mesh.append(
      shaft,
      new THREE.Matrix4().compose(new THREE.Vector3(cx, (g + head) / 2, cz), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), heading), new THREE.Vector3(1, 1, 1)),
      MONORAIL_COLUMN,
    );
    // Y head: arms flare from the shaft top out under each beam, each topped with a bearing block.
    for (const b of beams) {
      rod(mesh, new THREE.Vector3(cx, head - 1.2, cz), new THREE.Vector3(b.x, soffit - 0.3, b.z), 0.45, MONORAIL_COLUMN, 6);
      box(mesh, new THREE.Vector3(b.x, (soffit - 0.45 + b.y - BEAM_D) / 2, b.z), new THREE.Vector3(1.3, b.y - BEAM_D - soffit + 0.45, 1.3), heading, MONORAIL_COLUMN);
    }
    return true;
  };
  const place = (pts: THREE.Vector3[], skip: (p: THREE.Vector3) => boolean) => {
    let since = BEAM_SPAN;
    for (let i = 1; i < pts.length - 1; i++) {
      since += pts[i].distanceTo(pts[i - 1]);
      if (since < BEAM_SPAN || skip(pts[i])) continue;
      const heading = Math.atan2(pts[i + 1].x - pts[i - 1].x, pts[i + 1].z - pts[i - 1].z);
      if (column(pts[i], heading)) since = 0;
    }
  };
  place(lead, () => false);
  // Stretches where a track runs alone (split columns on the curves into the stations).
  for (const t of others) place(t, (p) => nearestOn(lead, p).d < 7);

  // Stations: one elevated hall over each end of the line, both tracks inside.
  const ends = tracks.flatMap((t) => [{ p: t[0], n: t[1] }, { p: t[t.length - 1], n: t[t.length - 2] }]);
  const done: THREE.Vector3[] = [];
  for (const { p, n } of ends) {
    if (done.some((d) => Math.hypot(d.x - p.x, d.z - p.z) < 20)) continue;
    const mates = ends.filter((e) => Math.hypot(e.p.x - p.x, e.p.z - p.z) < 20);
    const c = mates.reduce((s, e) => s.add(e.p), new THREE.Vector3()).multiplyScalar(1 / mates.length);
    done.push(c);
    const yaw = Math.atan2(p.x - n.x, p.z - n.z);
    // Pulled back along the track so the hall stands over the last stretch of beam.
    const hx = c.x - Math.sin(yaw) * 12;
    const hz = c.z - Math.cos(yaw) * 12;
    box(mesh, new THREE.Vector3(hx, c.y + 2.4, hz), new THREE.Vector3(13, 5.6, 28), yaw, new THREE.Color('#aebcc2'));
    box(mesh, new THREE.Vector3(hx, c.y + 5.6, hz), new THREE.Vector3(14.5, 0.9, 30), yaw, MONORAIL_CONCRETE);
  }
  return tracks;
}

// ---------- piers ----------
const PILE_SPACING = 4;
/** A fixed pier's guardrail on its edges over the water: posts this far apart (m), a timber bull rail at the deck edge, two steel rails. */
const RAIL_POST = 2.5;
const BULL_RAIL = { inner: 0.4, outer: 0.05, height: 0.25 };
const RAIL_HEIGHTS = [0.55, 1.05];
const RAIL_SIZE = 0.07;
const POST_SIZE = 0.1;
/** The rail's line, in from the deck edge (m): on the bull rail. */
const RAIL_INSET = 0.22;
function piers(mesh: MeshData, piers: { ring: Ring; tags: Tags }[], terrain: Float32Array, canStand: (x: number, z: number) => boolean): number {
  const deck = new THREE.Color('#a39b8d');
  const edge = new THREE.Color('#6e675c');
  const pile = new THREE.Color('#4a4038');
  const timber = new THREE.Color('#6b5a48');
  const steel = new THREE.Color('#3f4b4f');
  const decks = piers.filter(({ ring }) => ring.length >= 3).map(({ ring }) => ring);
  let railed = 0;
  for (const { ring, tags } of piers) {
    // Fixed piers meet the promenade at street level; floating docks ride just above the water.
    const floating = tags.floating === 'yes';
    const deckY = floating ? 1.5 : PROMENADE + 0.15;
    const footY = floating ? 0.3 : -2;
    const closed = ring.length >= 3 && Math.abs(signedArea(ring)) > 120;
    // Each edge with the unit normal pointing off the deck.
    const edges: [number, number, number, number, number, number][] = [];
    if (closed) {
      const contour = (signedArea(ring) < 0 ? ring : ring.slice().reverse()).map(([x, z]) => new THREE.Vector2(x, z));
      const base = contour.map((p) => mesh.vert(p.x, deckY, p.y, deck));
      for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(contour, [])) {
        const [pa, pb, pc] = [contour[a], contour[b], contour[c]];
        const up = (pb.y - pa.y) * (pc.x - pa.x) - (pb.x - pa.x) * (pc.y - pa.y);
        if (up >= 0) mesh.tri(base[a], base[b], base[c]);
        else mesh.tri(base[a], base[c], base[b]);
      }
      for (let i = 0; i < contour.length; i++) {
        const p = contour[i];
        const q = contour[(i + 1) % contour.length];
        const len = Math.hypot(q.x - p.x, q.y - p.y) || 1;
        let nx = -(q.y - p.y) / len, nz = (q.x - p.x) / len;
        if (pointInRing((p.x + q.x) / 2 + nx * 0.3, (p.y + q.y) / 2 + nz * 0.3, ring)) { nx = -nx; nz = -nz; }
        edges.push([p.x, p.y, q.x, q.y, nx, nz]);
      }
    } else {
      // Open way: a deck strip along the pier's centerline.
      const half = Math.min(38, Math.max(9, (osmLength(tags.width) || 30) / 2));
      const pts = ring;
      for (let i = 1; i < pts.length; i++) {
        const [ax, az] = pts[i - 1];
        const [bx, bz] = pts[i];
        const len = Math.hypot(bx - ax, bz - az) || 1;
        const ux = -(bz - az) / len, uz = (bx - ax) / len;
        const nx = ux * half, nz = uz * half;
        mesh.quad(
          mesh.vert(ax + nx, deckY, az + nz, deck), mesh.vert(bx + nx, deckY, bz + nz, deck),
          mesh.vert(bx - nx, deckY, bz - nz, deck), mesh.vert(ax - nx, deckY, az - nz, deck),
        );
        edges.push([ax + nx, az + nz, bx + nx, bz + nz, ux, uz], [bx - nx, bz - nz, ax - nx, az - nz, -ux, -uz]);
      }
    }
    // A fixed pier on the central waterfront keeps a guardrail where its edge stands over the bay,
    // as Seattle's public piers and Colman Dock do: not where it meets land or another pier's deck,
    // and not across a road running off it (a ferry slip's apron).
    const rails = !floating && tags.man_made === 'pier' && centralWaterfront(ring[0][0], ring[0][1]);
    // Fascia under the deck edge, and timber piles along it where the edge stands over water.
    for (const [ax, az, bx, bz, nx, nz] of edges) {
      // Edges resting on the promenade have no fascia: it would poke out of the paving.
      if (sampleGrid(terrain, (ax + bx) / 2, (az + bz) / 2) > deckY - 1) continue;
      mesh.quad(
        mesh.vert(ax, deckY, az, edge), mesh.vert(bx, deckY, bz, edge),
        mesh.vert(bx, deckY - 0.7, bz, edge), mesh.vert(ax, deckY - 0.7, az, edge),
      );
      const len = Math.hypot(bx - ax, bz - az);
      if (rails) railed += pierRail(mesh, ax, az, bx, bz, nx, nz, deckY, (x, z) =>
        sampleGrid(terrain, x + nx, z + nz) < deckY - 1 && canStand(x, z) && !decks.some((r) => r !== ring && pointInRing(x + nx * 0.75, z + nz * 0.75, r)), timber, steel);
      if (floating) continue;
      for (let d = PILE_SPACING / 2; d < len; d += PILE_SPACING) {
        const px = ax + ((bx - ax) * d) / len, pz = az + ((bz - az) * d) / len;
        if (sampleGrid(terrain, px, pz) > 0.5) continue;
        rod(mesh, new THREE.Vector3(px, footY, pz), new THREE.Vector3(px, deckY - 0.6, pz), 0.22, pile, 6);
      }
    }
  }
  return railed;
}

/**
 * The guardrail along one deck edge a→b (`n` off the deck): stations every RAIL_POST where `open`
 * says the edge drops to water, a post at each, and between neighbouring stations the bull rail and
 * the steel rails. It all collides. Returns the meters railed.
 */
function pierRail(mesh: MeshData, ax: number, az: number, bx: number, bz: number, nx: number, nz: number, deckY: number,
  open: (x: number, z: number) => boolean, timber: THREE.Color, steel: THREE.Color): number {
  const len = Math.hypot(bx - ax, bz - az);
  const n = Math.max(1, Math.round(len / RAIL_POST));
  const ex = (bx - ax) / len, ez = (bz - az) / len;
  const at = (s: number, off: number): [number, number] => [ax + ex * s - nx * off, az + ez * s - nz * off];
  const keep: boolean[] = [];
  for (let k = 0; k <= n; k++) keep.push(open(...at((len * k) / n, 0)));
  let meters = 0;
  for (let k = 0; k <= n; k++) {
    if (!keep[k]) continue;
    const s = (len * k) / n;
    const p = POST_SIZE / 2;
    railBox(mesh, at(s - p, RAIL_INSET), at(s + p, RAIL_INSET), ex, ez, nx, nz, p, deckY + BULL_RAIL.height, deckY + RAIL_HEIGHTS[1] + RAIL_SIZE, steel, true);
    if (k === n || !keep[k + 1]) continue;
    const s1 = (len * (k + 1)) / n;
    meters += s1 - s;
    const mid = (BULL_RAIL.inner + BULL_RAIL.outer) / 2, half = (BULL_RAIL.inner - BULL_RAIL.outer) / 2;
    railBox(mesh, at(s, mid), at(s1, mid), ex, ez, nx, nz, half, deckY, deckY + BULL_RAIL.height, timber, false);
    for (const h of RAIL_HEIGHTS) railBox(mesh, at(s, RAIL_INSET), at(s1, RAIL_INSET), ex, ez, nx, nz, RAIL_SIZE / 2, deckY + h, deckY + h + RAIL_SIZE, steel, false);
  }
  return meters;
}

/** A box from a to b (its centreline in plan), `half` either side along (nx, nz), y0..y1; top and sides, ends with `ends`, wound outward. */
function railBox(mesh: MeshData, [ax, az]: [number, number], [bx, bz]: [number, number], ex: number, ez: number, nx: number, nz: number,
  half: number, y0: number, y1: number, color: THREE.Color, ends: boolean) {
  const c = (x: number, z: number, side: number, y: number) => new THREE.Vector3(x + nx * half * side, y, z + nz * half * side);
  const face = (p: THREE.Vector3[], out: THREE.Vector3) => {
    const normal = p[1].clone().sub(p[0]).cross(p[2].clone().sub(p[0]));
    const v = p.map((q) => mesh.vert(q.x, q.y, q.z, color));
    if (normal.dot(out) >= 0) mesh.quad(v[0], v[1], v[2], v[3]);
    else mesh.quad(v[0], v[3], v[2], v[1]);
  };
  face([c(ax, az, 1, y1), c(bx, bz, 1, y1), c(bx, bz, -1, y1), c(ax, az, -1, y1)], new THREE.Vector3(0, 1, 0));
  for (const side of [1, -1]) face([c(ax, az, side, y0), c(bx, bz, side, y0), c(bx, bz, side, y1), c(ax, az, side, y1)], new THREE.Vector3(nx * side, 0, nz * side));
  if (!ends) return;
  face([c(ax, az, 1, y0), c(ax, az, -1, y0), c(ax, az, -1, y1), c(ax, az, 1, y1)], new THREE.Vector3(-ex, 0, -ez));
  face([c(bx, bz, 1, y0), c(bx, bz, -1, y0), c(bx, bz, -1, y1), c(bx, bz, 1, y1)], new THREE.Vector3(ex, 0, ez));
}

// ---------- massings ----------
/**
 * A building whose defining shape OSM's extruded footprints can't express. city.ts lofts these
 * sections in place of the footprint's prism, with the building's own facade and colours.
 */
export interface Massing {
  name: string;
  /** Reference for the shape and dimensions. */
  source: string;
  /** OSM way (outline or building:part) the massing stands in for. */
  way: number;
  /** Compass bearing of the frame's u axis; v points 90° left of it. */
  bearing: number;
  /** The building's other OSM parts are dropped (they only approximate what the massing draws). */
  replacesParts: boolean;
  /** Walls drawn as glass behind a diamond steel net instead of the building's usual facade. */
  diagrid?: boolean;
  /** Lidar roof elevation (NAVD88 m, the game's y): the sections are scaled to meet it. */
  roof?: number;
  /**
   * Horizontal sections, bottom to top: meters above the building's ground and a box as fractions
   * [u0, u1, v0, v1] of the footprint's oriented box (outside 0–1 overhangs it).
   */
  sections: { y: number; box: [number, number, number, number] }[];
}

export const MASSINGS: Massing[] = [
  {
    // An 11-storey, 37 m concrete pedestal that tapers toward the ground like a golf tee, under a
    // tower twice its width (OSM: pedestal part 21 m square, tower part 42 m square, same center).
    name: 'Rainier Tower pedestal',
    source: 'https://en.wikipedia.org/wiki/Rainier_Tower',
    way: 686348091,
    bearing: 58,
    replacesParts: false,
    sections: [
      { y: 0, box: [0, 1, 0, 1] },
      { y: 24, box: [-0.2, 1.2, -0.2, 1.2] },
      { y: 37, box: [-0.48, 1.48, -0.48, 1.48] },
    ],
  },
  {
    // OMA's stacked, shifted platforms (lobby, living room, meeting floors, book spiral, reading
    // room) wrapped in one faceted glass skin, 11 storeys and 56.9 m tall. u runs from 4th Ave to
    // 5th Ave (bearing 58°), v from Madison St to Spring St. OSM traces the roof-view outline, so
    // the widest platforms reach the footprint's edges and the lower ones sit inside it. The
    // 56.9 m counts from the low Fourth Avenue corner; the USGS 3DEP 2021 lidar puts the reading
    // room's roof at 99.0 m NAVD88 (51 m over Fourth Avenue), so the platforms are scaled to it
    // rather than stacked 56.9 m over the sloping block's mean ground.
    name: 'Seattle Central Library',
    source: 'https://en.wikipedia.org/wiki/Seattle_Central_Library, https://www.oma.com/projects/seattle-central-library',
    way: 37056442,
    bearing: 58,
    replacesParts: true,
    diagrid: true,
    roof: 99,
    sections: [
      { y: 0, box: [0.1, 0.92, 0.06, 0.94] },
      { y: 8, box: [0.04, 0.96, 0.02, 0.98] },
      { y: 15, box: [0.04, 0.96, 0.02, 0.98] },
      { y: 21, box: [0.16, 0.86, 0.1, 0.9] },
      { y: 26, box: [0.16, 0.86, 0.1, 0.9] },
      { y: 30, box: [0.08, 1, 0, 1] },
      { y: 44, box: [0.08, 1, 0, 1] },
      { y: 48, box: [0, 0.88, 0.04, 0.96] },
      { y: 56.9, box: [0, 0.88, 0.04, 0.96] },
    ],
  },
];

// ---------- shaped glass landmarks (drawn by city.ts in the building mesh, for its facades) ----------
/** A glass sphere standing on one of a building's OSM parts. */
export interface Dome {
  /** OSM building:part whose footprint center the sphere stands on. */
  part: number;
  radius: number;
  /** Crown height above the building's ground; the sphere is cut off where it meets the ground. */
  height: number;
}

/**
 * Amazon's Spheres: three intersecting glass domes clad in pentagonal-hexecontahedron steel panels,
 * 80–95 ft (24–29 m) tall; the largest is about 130 ft (40 m) across. OSM has a 5-storey outline and
 * three flat glass parts (15.5, 19, 27.5 m) for the three domes.
 */
export const SPHERES = {
  name: 'Amazon Spheres',
  source: 'https://en.wikipedia.org/wiki/Amazon_Spheres, https://www.nbbj.com/work/amazon-spheres',
  way: 868099742,
  /** lon, lat: a build whose bounds miss this skips the spheres (lib/city.ts). */
  site: [-122.3395, 47.6156] as [number, number],
  domes: [
    { part: 491817111, radius: 20, height: 28 },
    { part: 398816077, radius: 14.5, height: 24.5 },
    { part: 491817110, radius: 12, height: 21 },
  ] satisfies Dome[],
};

/**
 * Climate Pledge Arena keeps the landmarked 1962 Washington State Coliseum roof (Paul Thiry): a
 * hyperbolic-paraboloid saddle over a square plan, peaking at the north and south edges and
 * swooping down at the east and west, over glass curtain walls. OSM's roof part (a square ~124 m
 * a side) gives the plan; the 35 m tagged height is the peak.
 */
export const ARENA = {
  name: 'Climate Pledge Arena',
  source: 'https://en.wikipedia.org/wiki/Climate_Pledge_Arena',
  way: 25123756,
  /** lon, lat: a build whose bounds miss this skips the roof (lib/city.ts). */
  site: [-122.354, 47.6221] as [number, number],
  roofPart: 411521517,
  /** Roof height above ground at the N/S edge peaks, the four corners, and the E/W low points. */
  peak: 35,
  corner: 22,
  low: 10,
  /** The roof reaches past the glass walls by this fraction of the half-width. */
  overhang: 0.07,
};

/** Fountain dome way (a 3 m stub in OSM): the International Fountain is drawn whole here. */
const FOUNTAIN_DOME_WAY = 394955907;

/** The park and campus OSM outlines that stand in for their hand-built versions below. */
export const PARK_LANDMARK_WAYS = { conservatory: 40790435, waterTower: 40790430, chapel: 117996773, cemetery: 14386126 };

/** OSM buildings drawn by hand (here or by city.ts), never extruded from OSM; their parts go too. */
export const LANDMARK_WAYS = new Set([SPHERES.way, ARENA.way, FOUNTAIN_DOME_WAY, ...Object.values(PARK_LANDMARK_WAYS)]);

// ---------- north of the Ship Canal ----------
/**
 * The new area's hand-built sites, at their OSM coordinates. OSM ids are in each comment so a
 * data move upstream is traceable. `northSites()` resolves the outlines that need the OSM
 * geometry (Suzzallo, Red Square, the bridges); when the fetched area does not reach a site yet
 * the builders skip it, so the old map still builds.
 */
const NORTH_SITE = {
  /** OSM node 2485251324: under the Aurora Bridge's north end. */
  troll: project(-122.347234, 47.6510483),
  /** OSM node 1300908709, at 3526 Fremont Pl N. */
  lenin: project(-122.350947, 47.65136),
  /** OSM node 1855132272, N 35th St at Evanston Ave N. */
  rocket: project(-122.351184, 47.6506264),
  /** OSM node 1322649036, N 34th St at Fremont Ave N. */
  interurban: project(-122.3494782, 47.6494562),
  /** OSM node 9331087056 "Kite Hill" and the 1978 sundial (node 31096103). */
  kiteHill: project(-122.336509, 47.645318),
  /** OSM way 4835090 "Gas Works Structure": the fenced generator cluster. */
  gasTowers: project(-122.334904, 47.64513),
  /** OSM relation 5636648 centroid; the OSM extract carries no stadium areas, so this is fixed by source. */
  husky: project(-122.301836, 47.650374),
  /** OSM relation 2955450, the Suzzallo/Allen quadrangle. */
  suzzallo: project(-122.308074, 47.655779),
  /** OSM relation 7779519, Central Plaza ("Red Square"). */
  redSquare: project(-122.309407, 47.656045),
  /** OSM way 8097377, the fountain basin. */
  drumheller: project(-122.307805, 47.653811),
} as const;

/**
 * Red Square's OSM outline is a place=square relation whose member ways carry no tags, so the
 * core Overpass query (tagged ways only) does not fetch it. This is the relation's outer ring
 * (way 1491155049), Douglas-Peucker-simplified to 2 m in game coordinates, kept as a documented
 * data override so the plaza paves even though the relation itself is absent.
 */
const RED_SQUARE_FALLBACK: Ring = [
  [1846.9, -4740.3], [1863.0, -4747.8], [1866.6, -4757.1], [1871.5, -4757.0], [1874.1, -4772.4],
  [1868.6, -4773.1], [1864.1, -4779.6], [1868.5, -4799.6], [1876.9, -4802.6], [1882.7, -4826.9],
  [1869.1, -4838.1], [1862.8, -4831.4], [1855.6, -4832.8], [1857.0, -4840.6], [1853.9, -4841.0],
  [1847.6, -4828.6], [1805.3, -4850.6], [1812.4, -4864.1], [1807.4, -4866.7], [1807.5, -4877.4],
  [1787.2, -4877.5], [1786.9, -4860.4], [1778.7, -4860.5], [1778.4, -4823.3], [1772.1, -4817.0],
  [1767.6, -4817.0], [1767.0, -4751.9], [1840.4, -4741.5],
];

/** The Suzzallo/Allen relation, skipped by the extruder because the whole library is hand-built. */
export const SUZZALLO_RELATION = 2955450;
LANDMARK_WAYS.add(SUZZALLO_RELATION);
/**
 * The Gas Works generators and scrubbers are mapped as `building=yes` circles. The hand-built
 * towers replace them, so their footprints must not also be extruded as little houses inside the
 * works. These are the tower/scrubber/chimney ways inside the fenced yard (labels in the OSM
 * inspector: the 17-node circles at x -75..-106, z -3560..-3628).
 */
const GAS_TOWER_WAYS = [
  191328724, 191328729, 191328731, 191328732, 191328734, 191328736,
  449626306, 449626307, 449626308, 449626309, 449626310, 449626311, 449626312, 449626313, 449626314, 449626315,
  986412515,
];
for (const id of GAS_TOWER_WAYS) LANDMARK_WAYS.add(id);

/** The International Fountain's dome (Wikipedia's coordinates, on OSM's dome way). */
const [FOUNTAIN_X, FOUNTAIN_Z] = project(-122.352032, 47.622519);

/**
 * The Seattle Japanese Garden's timber gate, at the garden's north entrance by its parking lot
 * (1075 Lake Washington Blvd E). The garden's OSM outline (way 56176615) puts the entrance on
 * its south-east corner; the gate faces the lot.
 */
const [GARDEN_GATE_X, GARDEN_GATE_Z] = project(-122.29654, 47.62895);
const GARDEN_GATE_YAW = Math.atan2(98, 75); // toward the parking lot, 98 m east and 75 m south

/** Open ground around hand-built landmarks where no tree is scattered or planted. */
export const LANDMARK_CLEARINGS = [
  { x: FOUNTAIN_X, z: FOUNTAIN_Z, r: FOUNTAIN_R + 3 },
  // Black Sun stands on the reservoir's east lawn; keep the scatter off its granite pad.
  { x: BLACK_SUN_POS[0], z: BLACK_SUN_POS[1], r: 5 },
  { x: GARDEN_GATE_X, z: GARDEN_GATE_Z, r: 7 },
  // Volunteer Park Reservoir's walkway and parapet (OSM way 160552456, centre of its ring).
  // The water ring itself is blocked in build-map; this clears the concrete rim and the fence.
  { x: 1289.4, z: -1856.6, r: 88 },
  // The north area's sculptures and plazas (see NORTH_SITE): no tree inside the works, the
  // stadium bowl, the library, Red Square or the fountain.
  { x: NORTH_SITE.troll[0], z: NORTH_SITE.troll[1], r: 9 },
  { x: NORTH_SITE.lenin[0], z: NORTH_SITE.lenin[1], r: 8 },
  { x: NORTH_SITE.rocket[0], z: NORTH_SITE.rocket[1], r: 7 },
  { x: NORTH_SITE.interurban[0], z: NORTH_SITE.interurban[1], r: 10 },
  { x: NORTH_SITE.gasTowers[0], z: NORTH_SITE.gasTowers[1], r: 46 },
  { x: NORTH_SITE.kiteHill[0], z: NORTH_SITE.kiteHill[1], r: 40 },
  { x: NORTH_SITE.husky[0], z: NORTH_SITE.husky[1], r: 150 },
  { x: NORTH_SITE.suzzallo[0], z: NORTH_SITE.suzzallo[1], r: 70 },
  { x: NORTH_SITE.redSquare[0], z: NORTH_SITE.redSquare[1], r: 80 },
  { x: NORTH_SITE.drumheller[0], z: NORTH_SITE.drumheller[1], r: 40 },
];

// ---------- registry ----------
const at = (lon: number, lat: number) => project(lon, lat);

// ---------- Japanese Garden ----------
const GATE_TIMBER = new THREE.Color('#4b3a2c');
const GATE_TIMBER_DARK = new THREE.Color('#33261d');
const GATE_STONE = new THREE.Color('#9a978c');

/**
 * A timber garden gate: two round posts, a nuki tie beam and a slightly upswept kasagi lintel,
 * the silhouette at the entrance to the Seattle Japanese Garden. Stylised from the garden's
 * entrance photos (Seattle Parks: https://www.seattle.gov/parks/allparks/seattle-japanese-garden).
 */
function japaneseGardenGate(mesh: MeshData, x: number, z: number, ground: number, yaw: number) {
  // Local frame: +u is across the gate, +v is the direction a visitor walks through it.
  const ux = Math.cos(yaw), uz = -Math.sin(yaw);
  const vx = Math.sin(yaw), vz = Math.cos(yaw);
  const at3 = (u: number, v: number, y: number) => new THREE.Vector3(x + ux * u + vx * v, ground + y, z + uz * u + vz * v);
  const beam = (u: number, y: number, width: number, height: number, depth: number, colour: THREE.Color) =>
    box(mesh, at3(u, 0, y), new THREE.Vector3(width, height, depth), yaw, colour);
  // Stone landing under the opening.
  beam(0, 0.08, 4.6, 0.16, 2.2, GATE_STONE);
  for (const u of [-1.95, 1.95]) {
    box(mesh, at3(u, 0, 2.05), new THREE.Vector3(0.3, 4.1, 0.3), yaw, GATE_TIMBER);
    box(mesh, at3(u, 0, 0.28), new THREE.Vector3(0.48, 0.56, 0.48), yaw, GATE_TIMBER_DARK);
  }
  // Nuki (tie beam) and the two-part kasagi, the upper one a touch wider and higher.
  beam(0, 3.35, 4.35, 0.24, 0.34, GATE_TIMBER);
  beam(0, 4.18, 4.9, 0.26, 0.5, GATE_TIMBER);
  beam(0, 4.48, 5.5, 0.2, 0.62, GATE_TIMBER_DARK);
  for (const u of [-2.55, 2.55]) box(mesh, at3(u, 0, 4.58), new THREE.Vector3(0.5, 0.16, 0.56), yaw, GATE_TIMBER_DARK);
  // Gakuzuka: the short centre strut between nuki and kasagi.
  box(mesh, at3(0, 0, 3.78), new THREE.Vector3(0.22, 0.72, 0.24), yaw, GATE_TIMBER);
  // A dark name board on the right post, in the garden's own muted voice.
  const right = new THREE.Vector3(ux, 0, uz);
  const up = new THREE.Vector3(0, 1, 0);
  const facing = new THREE.Vector3(vx, 0, vz);
  const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, up, facing));
  const board = at3(1.95, 0.18, 2.5);
  box(mesh, board, new THREE.Vector3(0.9, 1.5, 0.1), yaw, GATE_TIMBER_DARK);
  const px = 0.075;
  const width = ('GARDEN'.length * 4 - 1) * px;
  blockText(mesh, 'GARDEN', board.clone().addScaledVector(right, -width / 2).addScaledVector(facing, 0.07).addScaledVector(up, -0.32), { right, up, q }, px, 0.04, GATE_STONE);
}

// ---------- north of the Ship Canal: site resolution ----------
/** The playable box in game metres, so a builder can skip before the map grows north. */
const AREA_BOX = (() => {
  const [w, n] = project(AREA.west, AREA.north);
  const [e, s] = project(AREA.east, AREA.south);
  return { x0: Math.min(w, e), x1: Math.max(w, e), z0: Math.min(n, s), z1: Math.max(n, s) };
})();
/** Whether game-metre (x, z) lies inside this build's AREA (the core, or a lattice square plus its halo). */
export const inArea = (x: number, z: number) => x >= AREA_BOX.x0 && x <= AREA_BOX.x1 && z >= AREA_BOX.z0 && z <= AREA_BOX.z1;

/** A bascule bridge's deck at its two piers, enough to stand towers on the piers. */
export interface BridgeSite {
  /** Deck height at the middle of the span. */
  deck: number;
  /** Unit vector along the deck. */
  dx: number;
  dz: number;
  /** Curb-to-curb width. */
  width: number;
  /** The bascule's two piers: plan position and deck height at each. */
  piers: { x: number; z: number; y: number }[];
}

/** The OSM outlines and bridge decks the north builders need; any missing item skips its builder. */
export interface NorthSites {
  troll: TrollSite;
  lenin: [number, number];
  rocket: [number, number];
  interurban: [number, number];
  gasWorks: Ring | null;
  suzzallo: { outer: Ring; inner: Ring | null } | null;
  redSquare: Ring | null;
  drumheller: Ring | null;
  husky: [number, number];
  fremont: BridgeSite | null;
  montlake: BridgeSite | null;
  /** Fare stops with a hand-built look (Link entrances, theatre marquees, campus signs). */
  fronts: VenueFront[];
}

const largestRing = (rings: Ring[]): Ring | null =>
  rings.reduce<Ring | null>((best, ring) => (!best || Math.abs(signedArea(ring)) > Math.abs(signedArea(best)) ? ring : best), null);

/** A named artwork node, or its published coordinate when OSM has no node for it. */
function namedNode(osm: OsmData, name: string): [number, number] | null {
  for (const [id, tags] of osm.nodeTags) {
    if (tags.name !== name) continue;
    const p = osm.nodes.get(id);
    if (p) return p;
  }
  return null;
}

/**
 * One bridge's bascule span from the core road set. OSM splits a bridge into short ways (movable
 * leaves, approaches, lane changes), so no single way spans the cut: every bridge-classed road
 * point within 150 m is collected, the principal axis gives the deck direction, and the piers
 * stand `halfSpan` either side of the chain's midpoint. `halfSpan` is the published bascule
 * half-span (Fremont 37 m for its 74 m main span, Montlake 23 m for 46 m).
 */
function bridgeSite(roads: Road[], lon: number, lat: number, halfSpan: number): BridgeSite | null {
  const [ax, az] = project(lon, lat);
  const points: { x: number; z: number; y: number }[] = [];
  let width = 0;
  for (const r of roads) {
    if (!r.bridge || r.rank < 2) continue;
    if (/Cheshiahud|trail|loop|foot/i.test(r.name)) continue;
    let near = false;
    for (const [x, z] of r.pts) {
      if (Math.hypot(x - ax, z - az) < 150) { near = true; break; }
    }
    if (!near) continue;
    width = Math.max(width, r.width);
    for (let i = 0; i < r.pts.length; i++) points.push({ x: r.pts[i][0], z: r.pts[i][1], y: r.heights[i] });
  }
  if (points.length < 4 || width === 0) return null;
  let cx = 0, cz = 0;
  for (const p of points) { cx += p.x; cz += p.z; }
  cx /= points.length;
  cz /= points.length;
  let sxx = 0, szz = 0, sxz = 0;
  for (const p of points) {
    sxx += (p.x - cx) ** 2;
    szz += (p.z - cz) ** 2;
    sxz += (p.x - cx) * (p.z - cz);
  }
  const angle = 0.5 * Math.atan2(2 * sxz, sxx - szz);
  const dx = Math.cos(angle), dz = Math.sin(angle);
  let lo = Infinity, hi = -Infinity, perp = 0;
  for (const p of points) {
    const s = p.x * dx + p.z * dz;
    lo = Math.min(lo, s);
    hi = Math.max(hi, s);
    perp += -p.x * dz + p.z * dx;
  }
  perp /= points.length;
  const mid = (lo + hi) / 2;
  const centre = { x: mid * dx - perp * dz, z: mid * dz + perp * dx };
  const span = Math.max(8, Math.min(halfSpan, (hi - lo) / 2 - 4));
  const pier = (side: number) => {
    const x = centre.x + dx * side * span, z = centre.z + dz * side * span;
    let best = points[0], bestD = Infinity;
    for (const p of points) {
      const d = (p.x - x) ** 2 + (p.z - z) ** 2;
      if (d < bestD) { bestD = d; best = p; }
    }
    return { x, z, y: best.y };
  };
  const a = pier(-1);
  const b = pier(1);
  return { deck: (a.y + b.y) / 2, dx, dz, width, piers: [a, b] };
}

/**
 * Resolve the north sites against the fetched OSM and the solved street decks. The artworks and
 * the two campus buildings are keyed by name; the bridge deck heights come from the street
 * solver, so the towers sit exactly on the deck the car drives.
 */
export function northSites(osm: OsmData, roads: Road[]): NorthSites {
  const byId = new Map(osm.ways.map((w) => [w.id, w]));
  const relationRing = (name: string, role: 'outer' | 'inner' = 'outer', extra?: (tags: Tags) => boolean): Ring | null => {
    const rel = osm.relations.find((r) => r.tags.name === name && (!extra || extra(r.tags)));
    return rel ? largestRing(relationRings(rel, byId, osm.nodes, role)) : null;
  };
  const gasWorks = relationRing('Gas Works Park');
  const suzOuter = relationRing('Suzzallo Library');
  const suzInner = relationRing('Suzzallo Library', 'inner');
  const drumWay = osm.ways.find((w) => w.tags.name === 'Drumheller Fountain');
  const [trollX, trollZ] = namedNode(osm, 'Fremont Troll') ?? NORTH_SITE.troll;
  return {
    troll: { x: trollX, z: trollZ, ceiling: deckUnderside(roads, trollX, trollZ - TROLL_CROWN_NORTH, TROLL_CROWN), streets: streetEdges(roads, trollX, trollZ, TROLL_SITE) },
    lenin: namedNode(osm, 'Lenin') ?? NORTH_SITE.lenin,
    rocket: namedNode(osm, 'Fremont Rocket') ?? NORTH_SITE.rocket,
    interurban: namedNode(osm, 'Waiting for the Interurban') ?? NORTH_SITE.interurban,
    gasWorks,
    suzzallo: suzOuter ? { outer: suzOuter, inner: suzInner } : null,
    redSquare: relationRing('Red Square', 'outer', (t) => t.place === 'square') ?? RED_SQUARE_FALLBACK,
    drumheller: drumWay ? wayRing(drumWay, osm.nodes) : null,
    husky: NORTH_SITE.husky,
    fremont: bridgeSite(roads, -122.34976, 47.6483, 37),
    montlake: bridgeSite(roads, -122.30462, 47.64729, 23),
    fronts: venueFronts(roads),
  };
}

// ---------- north of the Ship Canal: Fremont's street art ----------
const BRONZE = new THREE.Color('#3e4a42');
const BRONZE_DARK = new THREE.Color('#2c3630');
const ROCKET_SILVER = new THREE.Color('#b7bcc0');
const ROCKET_RED = new THREE.Color('#a63a2c');
const PERGOLA_GREEN = new THREE.Color('#2f9e44');
const PERGOLA_DARK = new THREE.Color('#1f6b30');
const CAST_ALUMINIUM = [new THREE.Color('#7c8078'), new THREE.Color('#71756d'), new THREE.Color('#858980')];

/** A quad drawn both ways, for a top or side surface a low camera can see from either side. */
function quadBoth(mesh: MeshData, a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3, color: THREE.Color) {
  const v = [a, b, c, d].map((p) => mesh.vert(p.x, p.y, p.z, color));
  mesh.quad(v[0], v[1], v[2], v[3]);
  mesh.quad(v[0], v[3], v[2], v[1]);
}

/** A tapered cylinder between two arbitrary points (rocket fuselage, fin roots). */
function cylinderBetween(mesh: MeshData, a: THREE.Vector3, b: THREE.Vector3, r0: number, r1: number, color: THREE.Color, segments = 12) {
  const d = b.clone().sub(a);
  const len = d.length();
  if (len < 0.01) return;
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize());
  mesh.append(
    new THREE.CylinderGeometry(r1, r0, len, segments, 1, false),
    new THREE.Matrix4().compose(a.clone().add(b).multiplyScalar(0.5), q, new THREE.Vector3(1, 1, 1)),
    color,
  );
}

/**
 * Lowest underside (m) of the bridge decks over a square of half-size `half` around (x, z), or
 * Infinity. Each sample point reads the deck whose ribbon covers it at its nearest station: a
 * curving deck's other segments (its lower end a dozen metres off) do not roof the point.
 */
function deckUnderside(roads: Road[], x: number, z: number, half: number): number {
  let low = Infinity;
  for (const r of roads) {
    if (!r.bridge || r.heights.length !== r.pts.length) continue;
    for (const [px, pz] of [-1, 0, 1].flatMap((i) => [-1, 0, 1].map((j) => [x + i * half, z + j * half]))) {
      let gap = Infinity, h = 0;
      for (let i = 1; i < r.pts.length; i++) {
        const [ax, az] = r.pts[i - 1];
        const dx = r.pts[i][0] - ax, dz = r.pts[i][1] - az;
        const t = Math.min(1, Math.max(0, ((px - ax) * dx + (pz - az) * dz) / (dx * dx + dz * dz || 1)));
        const d = Math.hypot(px - ax - dx * t, pz - az - dz * t);
        if (d < gap) { gap = d; h = r.heights[i - 1] + (r.heights[i] - r.heights[i - 1]) * t; }
      }
      if (gap <= r.width / 2) low = Math.min(low, h - DECK_FASCIA);
    }
  }
  return low;
}

/** The troll's crown: its centre this far north of the OSM node and its half-size, under the deck; and the streets its regraded bank stops at. */
const TROLL_CROWN_NORTH = 0.2;
const TROLL_CROWN = 1.2;
const TROLL_SITE = 14;

/**
 * The Statue of Lenin: a 16 ft (5 m) bronze by Emil Venkov, standing at 3526 Fremont Pl N since
 * 1996 amid his own angular relief of flames and guns. It faces Fremont Place N.
 * https://en.wikipedia.org/wiki/Statue_of_Lenin_(Seattle)
 */
function leninStatue(mesh: MeshData, terrain: Float32Array, x: number, z: number) {
  const g = sampleGrid(terrain, x, z);
  const yaw = -1.95;
  const fx = Math.sin(yaw), fz = Math.cos(yaw);
  const rx = Math.cos(yaw), rz = -Math.sin(yaw);
  const P = (a: number, b: number, y: number) => new THREE.Vector3(x + rx * a + fx * b, g + y, z + rz * a + fz * b);
  box(mesh, new THREE.Vector3(x, g + 0.25, z), new THREE.Vector3(3.0, 0.5, 3.0), yaw, new THREE.Color('#8b8880'));
  // The relief: seven leaning plates of stylised flames and rifles behind the figure.
  for (let i = 0; i < 7; i++) {
    const h = 2.3 + (i % 3) * 0.45;
    box(mesh, P(-1.5 + i * 0.5, -0.55, 0.5 + h / 2), new THREE.Vector3(0.52, h, 0.2), yaw + (i % 2 ? 0.13 : -0.13), BRONZE_DARK);
  }
  // Coat, torso and shoulders: a vertical tapered mass, as Venkov's striding figure reads at 200 m.
  frustum(mesh, x, z, g + 0.5, g + 2.1, 0.85, 0.6, BRONZE, 12);
  frustum(mesh, x, z, g + 2.1, g + 3.45, 0.6, 0.5, BRONZE, 12);
  box(mesh, P(0, 0, 3.4), new THREE.Vector3(1.15, 0.26, 0.55), yaw, BRONZE);
  // Head, cap, brim and nose.
  mesh.append(new THREE.SphereGeometry(0.31, 12, 9), new THREE.Matrix4().makeTranslation(x + fx * 0.05, g + 3.87, z + fz * 0.05), BRONZE);
  mesh.append(new THREE.CylinderGeometry(0.34, 0.34, 0.2, 12), new THREE.Matrix4().makeTranslation(x + fx * 0.03, g + 4.16, z + fz * 0.03), BRONZE_DARK);
  mesh.append(new THREE.CylinderGeometry(0.42, 0.42, 0.05, 12), new THREE.Matrix4().makeTranslation(x + fx * 0.08, g + 4.06, z + fz * 0.08), BRONZE_DARK);
  box(mesh, P(0, 0.32, 3.87), new THREE.Vector3(0.16, 0.18, 0.24), yaw, BRONZE);
  // Right arm at his side, left arm held slightly out and forward.
  rod(mesh, P(-0.55, 0, 3.3), P(-0.76, 0.12, 2.2), 0.16, BRONZE, 7);
  rod(mesh, P(0.55, 0, 3.3), P(0.86, 0.8, 2.5), 0.16, BRONZE, 7);
  const hand = P(0.9, 0.86, 2.42);
  mesh.append(new THREE.SphereGeometry(0.18, 8, 6), new THREE.Matrix4().makeTranslation(hand.x, hand.y, hand.z), BRONZE);
}

/**
 * The Fremont Rocket: a 16 m (53 ft) Cold War surplus tail boom from a C-119, bought for $750,
 * erected at N 35th St & Evanston Ave N in 1994 and bolted to the corner of the building.
 * https://en.wikipedia.org/wiki/Fremont_Rocket
 */
function fremontRocket(mesh: MeshData, terrain: Float32Array, x: number, z: number) {
  const g = sampleGrid(terrain, x, z);
  const tilt = 0.18;
  const lean = -2.25; // toward N 35th and a little west
  const dir = new THREE.Vector3(Math.sin(tilt) * Math.sin(lean), Math.cos(tilt), Math.sin(tilt) * Math.cos(lean)).normalize();
  const base = new THREE.Vector3(x, g + 7.6, z);
  const at = (s: number) => base.clone().addScaledVector(dir, s);
  // Fuselage: a slightly swelling body, then a long nose cone and a red tip.
  const stations: [s: number, r: number][] = [[0, 0.78], [1.2, 0.92], [4, 0.88], [7.5, 0.76], [10.5, 0.6], [12, 0.5]];
  for (let i = 1; i < stations.length; i++) {
    cylinderBetween(mesh, at(stations[i - 1][0]), at(stations[i][0]), stations[i - 1][1], stations[i][1], ROCKET_SILVER, 14);
  }
  cylinderBetween(mesh, at(12), at(15.5), 0.5, 0.04, ROCKET_SILVER, 14);
  cylinderBetween(mesh, at(15.4), at(16), 0.09, 0.0, ROCKET_RED, 8);
  // Three swept fins and two darker bands.
  for (let k = 0; k < 3; k++) {
    const angle = k * (Math.PI * 2) / 3 + 0.4;
    const side = new THREE.Vector3(Math.cos(angle), 0, Math.sin(angle));
    const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(side, dir, new THREE.Vector3().crossVectors(side, dir)));
    mesh.append(
      new THREE.BoxGeometry(0.1, 3.2, 1.35),
      new THREE.Matrix4().compose(at(2.2).addScaledVector(side, 1.05), q, new THREE.Vector3(1, 1, 1)),
      ROCKET_RED,
    );
  }
  for (const s of [2.4, 8.6]) {
    cylinderBetween(mesh, at(s - 0.1), at(s + 0.1), 0.95, 0.95, new THREE.Color('#6f7478'), 14);
  }
  // The "neon laser pods": three small raygun pods near the nose, bright even in daylight.
  const podColours = [new THREE.Color('#e045b8'), new THREE.Color('#45c8e0'), new THREE.Color('#e0c045')];
  for (let k = 0; k < 3; k++) {
    const angle = k * (Math.PI * 2) / 3;
    const side = new THREE.Vector3(Math.cos(angle), 0, Math.sin(angle));
    const p = at(12.8).addScaledVector(side, 0.62);
    mesh.append(new THREE.SphereGeometry(0.16, 8, 6), new THREE.Matrix4().makeTranslation(p.x, p.y, p.z), podColours[k]);
    rod(mesh, at(12.3).addScaledVector(side, 0.48), p, 0.05, new THREE.Color('#4a4f53'), 5);
  }
  // The mounting bracket into the building, and the hidden lower mast.
  cylinderBetween(mesh, base.clone().add(new THREE.Vector3(0, -2.4, 0)), base, 0.14, 0.14, new THREE.Color('#3f4448'), 8);
  rod(mesh, base.clone().add(new THREE.Vector3(0, 1.8, 0)), base.clone().add(new THREE.Vector3(-1.8, 2.4, 0.7)), 0.1, new THREE.Color('#3f4448'), 6);
}

/**
 * "Waiting for the Interurban": six cast-aluminium commuters and a dog under a green steel
 * pergola at N 34th St & Fremont Ave N, facing the street. Richard Beyer, 1978; the figures are
 * periodically dressed by the neighbourhood, which the model declines to comment on.
 * https://en.wikipedia.org/wiki/Waiting_for_the_Interurban
 */
function interurban(mesh: MeshData, terrain: Float32Array, x: number, z: number) {
  const g = sampleGrid(terrain, x, z);
  const plinth = 0.16;
  box(mesh, new THREE.Vector3(x, g + plinth / 2, z), new THREE.Vector3(10.2, plinth, 5.0), 0, new THREE.Color('#b9b4aa'));
  const top = g + plinth;
  // Pergola: four posts with curved brackets, a lattice roof and hanging white globes.
  for (const px of [-4.5, 4.5]) {
    for (const pz of [-2.05, 2.05]) {
      box(mesh, new THREE.Vector3(x + px, top + 2.2, z + pz), new THREE.Vector3(0.2, 4.4, 0.2), 0, PERGOLA_GREEN);
      for (const sx of [-1, 1]) {
        rod(mesh, new THREE.Vector3(x + px + sx * 0.1, top + 3.5, z + pz), new THREE.Vector3(x + px + sx * 0.95, top + 4.15, z + pz), 0.055, PERGOLA_GREEN, 5);
      }
      for (const sz of [-1, 1]) {
        rod(mesh, new THREE.Vector3(x + px, top + 3.5, z + pz + sz * 0.1), new THREE.Vector3(x + px, top + 4.15, z + pz + sz * 0.95), 0.055, PERGOLA_GREEN, 5);
      }
    }
  }
  for (const pz of [-2.05, 2.05]) box(mesh, new THREE.Vector3(x, top + 4.32, z + pz), new THREE.Vector3(10.4, 0.16, 0.2), 0, PERGOLA_GREEN);
  for (const px of [-4.5, 4.5]) box(mesh, new THREE.Vector3(x + px, top + 4.32, z), new THREE.Vector3(0.2, 0.16, 4.4), 0, PERGOLA_GREEN);
  for (let px = -4.3; px <= 4.31; px += 0.55) {
    box(mesh, new THREE.Vector3(x + px, top + 4.42, z), new THREE.Vector3(0.12, 0.12, 4.5), 0, PERGOLA_DARK);
  }
  for (const px of [-3.4, 3.4]) {
    for (const pz of [-1.2, 1.2]) {
      rod(mesh, new THREE.Vector3(x + px, top + 4.2, z + pz), new THREE.Vector3(x + px, top + 3.95, z + pz), 0.03, PERGOLA_DARK, 4);
      mesh.append(new THREE.SphereGeometry(0.24, 10, 8), new THREE.Matrix4().makeTranslation(x + px, top + 3.72, z + pz), WHITE);
    }
  }
  // The group: adults, a child, a bag, and the dog whose face is said to be a local politician.
  const people: [px: number, pz: number, h: number, idx: number][] = [
    [-2.9, 0.3, 1.82, 0], [-1.8, -0.35, 1.9, 1], [-0.6, 0.25, 1.74, 2],
    [0.5, -0.3, 1.86, 0], [1.55, 0.3, 1.66, 1], [0.35, -0.95, 1.3, 2],
  ];
  for (const [px, pz, h, idx] of people) {
    const colour = CAST_ALUMINIUM[idx];
    const fx = x + px, fz = z + pz;
    for (const s of [-0.11, 0.11]) rod(mesh, new THREE.Vector3(fx + s, top, fz), new THREE.Vector3(fx + s, top + h * 0.48, fz + 0.04), 0.072, colour, 6);
    mesh.append(new THREE.CylinderGeometry(0.23, 0.3, h * 0.4, 8), new THREE.Matrix4().makeTranslation(fx, top + h * 0.68, fz), colour);
    mesh.append(new THREE.SphereGeometry(0.145, 9, 7), new THREE.Matrix4().makeTranslation(fx, top + h * 0.92, fz + 0.02), colour);
    rod(mesh, new THREE.Vector3(fx - 0.24, top + h * 0.8, fz), new THREE.Vector3(fx - 0.33, top + h * 0.5, fz + 0.08), 0.06, colour, 5);
    rod(mesh, new THREE.Vector3(fx + 0.24, top + h * 0.8, fz), new THREE.Vector3(fx + 0.3, top + h * 0.52, fz + 0.1), 0.06, colour, 5);
    // A hat on one, a shoulder bag on another, a coat hem on all.
    if (idx === 1) mesh.append(new THREE.CylinderGeometry(0.18, 0.18, 0.08, 10), new THREE.Matrix4().makeTranslation(fx, top + h * 1.02, fz), colour);
    if (idx === 2 && h > 1.5) box(mesh, new THREE.Vector3(fx + 0.32, top + 0.85, fz - 0.08), new THREE.Vector3(0.26, 0.4, 0.18), 0, colour);
  }
  // The dog, sitting at the east end and facing the street.
  const dx = x + 2.75, dz = z + 0.45;
  box(mesh, new THREE.Vector3(dx, top + 0.42, dz), new THREE.Vector3(0.62, 0.36, 0.3), 0, CAST_ALUMINIUM[1]);
  mesh.append(new THREE.SphereGeometry(0.17, 9, 7), new THREE.Matrix4().makeTranslation(dx - 0.3, top + 0.66, dz), CAST_ALUMINIUM[1]);
  for (const sx of [-0.22, 0.22]) rod(mesh, new THREE.Vector3(dx + sx, top + 0.05, dz), new THREE.Vector3(dx + sx, top + 0.3, dz), 0.05, CAST_ALUMINIUM[1], 5);
  rod(mesh, new THREE.Vector3(dx + 0.3, top + 0.5, dz), new THREE.Vector3(dx + 0.48, top + 0.68, dz), 0.045, CAST_ALUMINIUM[1], 5);
}

// ---------- Gas Works Park ----------
const GAS_RUST = new THREE.Color('#4a3a30');
const GAS_RUST_DARK = new THREE.Color('#30261f');
const GAS_RUST_LIGHT = new THREE.Color('#6b4a34');
const GAS_STEEL = new THREE.Color('#585b5b');
const GAS_CONCRETE = new THREE.Color('#a8a294');
const MOUND_GRASS = new THREE.Color('#4d7a3b');
const MOUND_GRASS_TOP = new THREE.Color('#5f8c48');
const MOUND_PATH = new THREE.Color('#b8a98c');
const SUNDIAL_CONCRETE = new THREE.Color('#b4ab99');

/**
 * One gas generator: a steel shell on a concrete pedestal, vertical seams, two catwalk rings,
 * a ladder and an open top. Dimensions from the park's National Register nomination: Towers 1
 * and 2 are 80 ft (24 m) and 75 ft (23 m); Towers 3-6 are 50 ft (15 m) with a 22 ft (6.7 m)
 * outside diameter; the scrubbers are 48 ft and 68 ft.
 * https://www.tclf.org/sites/default/files/2025-10/GAS%20WORKS%20PARK%20NATIONAL%20REGISTER%20NOMINATION.pdf
 */
function gasTower(mesh: MeshData, x: number, z: number, g: number, h: number, r: number, color: THREE.Color) {
  frustum(mesh, x, z, g - 0.5, g + 0.9, r + 0.65, r + 0.5, GAS_CONCRETE, 16);
  frustum(mesh, x, z, g + 0.9, g + h, r, r * 0.96, color, 16);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    rod(
      mesh,
      new THREE.Vector3(x + Math.cos(a) * (r + 0.03), g + 1.1, z + Math.sin(a) * (r + 0.03)),
      new THREE.Vector3(x + Math.cos(a) * (r * 0.97 + 0.03), g + h - 0.4, z + Math.sin(a) * (r * 0.97 + 0.03)),
      0.055,
      GAS_RUST_DARK,
      4,
    );
  }
  for (const y of [g + h * 0.55, g + h - 1.3]) {
    mesh.append(
      new THREE.TorusGeometry(r + 0.28, 0.09, 4, 22),
      new THREE.Matrix4().makeRotationX(Math.PI / 2).setPosition(x, y, z),
      GAS_STEEL,
    );
  }
  mesh.append(
    new THREE.CylinderGeometry(r * 0.86, r * 0.86, 0.12, 16),
    new THREE.Matrix4().makeTranslation(x, g + h - 0.25, z),
    GAS_RUST_DARK,
  );
  // A ladder up the south face: two rails and rungs, the park's most-litigated catwalk detail.
  const lx = x + r * 0.98;
  for (const s of [-0.22, 0.22]) rod(mesh, new THREE.Vector3(lx, g + 1, z + s), new THREE.Vector3(lx, g + h, z + s), 0.05, GAS_STEEL, 4);
  for (let y = g + 2; y < g + h - 1; y += 2) rod(mesh, new THREE.Vector3(lx, y, z - 0.22), new THREE.Vector3(lx, y, z + 0.22), 0.035, GAS_STEEL, 4);
}

/**
 * The Gas Works cluster and the Great Mound. Tower heights, diameters and the 35 ft (10.7 m)
 * mound are from the National Register nomination; the layout is the real fenced generator yard
 * south of the mound, on Lake Union's north shore.
 */
function gasWorks(mesh: MeshData, terrain: Float32Array) {
  const [cx, cz] = NORTH_SITE.gasTowers;
  const g = sampleGrid(terrain, cx, cz);
  // [dx, dz, height, radius] in metres; +z is south, toward the lake, where the tallest pair is.
  const towers: [number, number, number, number][] = [
    [-9, 12, 24, 4.2], [4, 14, 23, 4.05],
    [-10, 2, 15, 3.3], [2, 4, 15, 3.3],
    [-10, -9, 15, 3.3], [2, -11, 15, 3.3],
    [11, 5, 15, 1.8], [14, -5, 21, 1.9],
    [-18, -3, 24, 2.7], [-16, -15, 12, 2.1],
  ];
  for (const [dx, dz, h, r] of towers) {
    const x = cx + dx, z = cz + dz;
    gasTower(mesh, x, z, sampleGrid(terrain, x, z), h, r, h > 20 ? GAS_RUST : GAS_RUST_DARK);
  }
  // Interconnecting mains: thick welded pipe runs at 4-8 m, the horizontal rust-brown lines that
  // make the cluster read from across the lake.
  const pipes: [number, number, number, number, number][] = [
    [-9, 12, 4, 14, 6.5], [-10, 2, 2, 4, 5.5], [-10, -9, 2, -11, 5],
    [4, 14, 11, 5, 6], [11, 5, 14, -5, 7.2], [-18, -3, 14, -5, 8],
    [-9, 12, -18, -3, 7], [-16, -15, 14, -5, 5.2],
  ];
  for (const [x1, z1, x2, z2, y] of pipes) {
    rod(mesh, new THREE.Vector3(cx + x1, g + y, cz + z1), new THREE.Vector3(cx + x2, g + y, cz + z2), 0.34, GAS_RUST_LIGHT, 8);
    for (const [x, z] of [[x1, z1], [x2, z2]] as const) {
      rod(mesh, new THREE.Vector3(cx + x, g + 1.2, cz + z), new THREE.Vector3(cx + x, g + y, cz + z), 0.26, GAS_RUST, 8);
    }
  }
  // The chain-link fence around the works: posts, two rails, and a gate gap on the north side.
  const fence = (ax: number, az: number, bx: number, bz: number, gate: boolean) => {
    const len = Math.hypot(bx - ax, bz - az);
    const steps = Math.max(1, Math.round(len / 5));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      if (gate && t > 0.42 && t < 0.58) continue;
      rod(mesh, new THREE.Vector3(cx + ax + (bx - ax) * t, g - 0.2, cz + az + (bz - az) * t), new THREE.Vector3(cx + ax + (bx - ax) * t, g + 2.1, cz + az + (bz - az) * t), 0.05, GAS_STEEL, 4);
    }
    for (const y of [1.0, 2.05]) rod(mesh, new THREE.Vector3(cx + ax, g + y, cz + az), new THREE.Vector3(cx + bx, g + y, cz + bz), 0.035, GAS_STEEL, 4);
  };
  fence(-28, 31, 28, 31, false);
  fence(-28, -31, 28, -31, false);
  fence(-28, -31, -28, 31, true);
  fence(28, -31, 28, 31, true);
}

/**
 * The Great Mound: 35 ft (10.7 m) of rubble and topsoil with paths spiralling to Chuck Greening
 * and Kim Lazare's 1978 sundial (27 ft 9 in across, its gnomon the visitor's own shadow).
 * 3DEP is bare earth and the mound is ground, so the DEM usually already carries the hill; the
 * cone is only drawn when the lidar under the site is flat, never stacked on top of it.
 */
function greatMound(mesh: MeshData, terrain: Float32Array) {
  const [x, z] = NORTH_SITE.kiteHill;
  const g = sampleGrid(terrain, x, z);
  let ring = 0;
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    ring += sampleGrid(terrain, x + Math.cos(a) * 30, z + Math.sin(a) * 30);
  }
  const rise = g - ring / 8;
  const build = rise < 6;
  const summit = build ? g + 10.7 : g;
  if (build) {
    frustum(mesh, x, z, g - 1.2, summit, 31, 7, MOUND_GRASS, 40);
    frustum(mesh, x, z, summit - 0.15, summit + 0.02, 7.1, 7.1, MOUND_GRASS_TOP, 24);
    // Spiral path, 1.8 m wide, from the base to the summit plateau.
    let prev: THREE.Vector3 | null = null;
    for (let i = 0; i <= 28; i++) {
      const t = i / 28;
      const r = 31 - 24 * t;
      const a = -1.1 + t * Math.PI * 3.4;
      const p = new THREE.Vector3(x + Math.cos(a) * r, g + 10.7 * ((31 - r) / 24) + 0.06, z + Math.sin(a) * r);
      if (prev) {
        const tx = p.x - prev.x, tz = p.z - prev.z;
        const len = Math.hypot(tx, tz) || 1;
        const nx = (-tz / len) * 0.9, nz = (tx / len) * 0.9;
        quadBoth(
          mesh,
          new THREE.Vector3(prev.x + nx, prev.y, prev.z + nz),
          new THREE.Vector3(p.x + nx, p.y, p.z + nz),
          new THREE.Vector3(p.x - nx, p.y, p.z - nz),
          new THREE.Vector3(prev.x - nx, prev.y, prev.z - nz),
          MOUND_PATH,
        );
      }
      prev = p;
    }
  }
  // The sundial: an 8.46 m concrete disc with twelve marker stones around a central gnomon.
  mesh.append(
    new THREE.CylinderGeometry(4.23, 4.23, 0.18, 28),
    new THREE.Matrix4().makeTranslation(x, summit + 0.08, z),
    SUNDIAL_CONCRETE,
  );
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    box(
      mesh,
      new THREE.Vector3(x + Math.cos(a) * 3.55, summit + 0.2, z + Math.sin(a) * 3.55),
      new THREE.Vector3(0.34, 0.22, 0.9),
      -a,
      new THREE.Color(i % 3 ? '#8f887a' : '#6f6a5f'),
    );
  }
  box(mesh, new THREE.Vector3(x, summit + 0.55, z), new THREE.Vector3(0.38, 0.95, 0.38), 0, new THREE.Color('#6a5f4d'));
}

// ---------- University of Washington ----------
/** Red Square's brick: one tone, each terrain cell shaded within a few percent of it. */
const RED_BRICK = new THREE.Color('#8e5a4e');
const BENCH_BLACK = new THREE.Color('#22252a');

/**
 * Red Square (Central Plaza): 116 x 137 m of brick paving on the slope between Suzzallo and
 * Kane Hall, at the OSM pedestrian square's outline. The paving follows the terrain in 5 m
 * cells, so the slope never clips through a flat slab.
 * https://en.wikipedia.org/wiki/Red_Square_(University_of_Washington)
 */
function redSquare(mesh: MeshData, terrain: Float32Array, ring: Ring) {
  const xs = ring.map((p) => p[0]);
  const zs = ring.map((p) => p[1]);
  const [x0, x1, z0, z1] = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)];
  // Cells sit on the terrain's own 2 m vertices, so the terrain between corners can never rise
  // above the paving (a 4 m off-grid quad let it poke through as dark triangles).
  const c0 = Math.ceil((x0 - X0) / CELL), c1 = Math.floor((x1 - X0) / CELL);
  const r0 = Math.ceil((z0 - Z0) / CELL), r1 = Math.floor((z1 - Z0) / CELL);
  const y = (x: number, z: number) => sampleGrid(terrain, x, z) + 0.08;
  for (let r = r0; r < r1; r++) {
    for (let c = c0; c < c1; c++) {
      const x = X0 + c * CELL, z = Z0 + r * CELL;
      const corners: [number, number][] = [[x, z], [x + CELL, z], [x + CELL, z + CELL], [x, z + CELL]];
      if (!corners.every(([px, pz]) => pointInRing(px, pz, ring))) continue;
      const colour = RED_BRICK.clone().multiplyScalar(0.96 + hash01(c * 7919 + r) * 0.07);
      // One upward winding only: quadBoth shares the vertices between both windings, so their
      // normals cancel and the toon ramp speckles the plaza light and dark.
      const v = corners.map(([px, pz]) => mesh.vert(px, y(px, pz), pz, colour));
      mesh.quad(v[0], v[3], v[2], v[1]);
    }
  }
  // The black granite benches along the library edge.
  for (let i = 0; i < 7; i++) {
    const bx = x0 + 7.5;
    const bz = z0 + ((i + 1) / 8) * (z1 - z0);
    if (!pointInRing(bx, bz, ring)) continue;
    box(mesh, new THREE.Vector3(bx, y(bx, bz) + 0.22, bz), new THREE.Vector3(0.8, 0.44, 3.0), 0, BENCH_BLACK);
  }
}

// ---------- Suzzallo Library and the UW campus ----------
const SANDSTONE = new THREE.Color('#c2ad92');
const SANDSTONE_DARK = new THREE.Color('#a58f76');
const SANDSTONE_LIGHT = new THREE.Color('#d6c4a9');
const SLATE = new THREE.Color('#3f4a55');
const GOTHIC_DARK = new THREE.Color('#24282c');
const ENTRANCE_STONE = new THREE.Color('#cdbb9f');

/**
 * A dark pointed window recess on a wall whose tangent is (tx, tz) and outward normal (nx, nz),
 * centred at (x, z), spanning y0..y1; both windings so it reads from the plaza at any angle.
 */
function pointedWindow(
  mesh: MeshData, x: number, z: number, y0: number, y1: number, width: number,
  yaw: number, tx: number, tz: number, nx: number, nz: number, color: THREE.Color,
) {
  const rectTop = y0 + (y1 - y0) * 0.76;
  box(mesh, new THREE.Vector3(x + nx * 0.03, (y0 + rectTop) / 2, z + nz * 0.03), new THREE.Vector3(width, rectTop - y0, 0.14), yaw, color);
  const hw = width / 2;
  const a = mesh.vert(x - tx * hw + nx * 0.12, rectTop, z - tz * hw + nz * 0.12, color);
  const b = mesh.vert(x + nx * 0.12, y1, z + nz * 0.12, color);
  const c = mesh.vert(x + tx * hw + nx * 0.12, rectTop, z + tz * hw + nz * 0.12, color);
  mesh.tri(a, b, c);
  mesh.tri(a, c, b);
}

/**
 * Suzzallo Library: the 1926 Collegiate Gothic west front along Red Square, the 250 ft (76 m)
 * Graduate Reading Room behind it and the Allen wing around the courtyard. OSM relation 2955450
 * gives the 104 x 92 m quadrangle and its 22 x 23 m court; the extruder is told to skip it.
 * https://en.wikipedia.org/wiki/Suzzallo_Library
 */
function suzzallo(mesh: MeshData, terrain: Float32Array, outer: Ring, inner: Ring | null) {
  // The library stands on the Red Square side of a slope. Use the highest ground in the west
  // band (the plaza) as the architectural base, and carry a foundation down to the lowest ground
  // so the east wing never floats over the hillside. This is what makes the Gothic front sit at
  // eye level from Red Square instead of half-buried below it.
  const minX = Math.min(...outer.map(([x]) => x));
  const gMin = Math.min(...outer.map(([x, z]) => sampleGrid(terrain, x, z)));
  const g = Math.max(...outer.filter(([x]) => x < minX + 30).map(([x, z]) => sampleGrid(terrain, x, z)));
  const WALL = g + 21.2;
  // Three stone bands around the whole quadrangle: rusticated base, ashlar middle, cornice.
  for (let i = 0; i < outer.length; i++) {
    const p = outer[i], q = outer[(i + 1) % outer.length];
    alsoSides(mesh, p, q, gMin - 0.8, g + 2.2, SANDSTONE_DARK, SANDSTONE_DARK);
    alsoSides(mesh, p, q, g + 2.2, g + 19.6, SANDSTONE, SANDSTONE);
    alsoSides(mesh, p, q, g + 19.6, WALL, SANDSTONE_LIGHT, SANDSTONE_LIGHT);
  }
  if (inner) {
    for (let i = 0; i < inner.length; i++) alsoSides(mesh, inner[i], inner[(i + 1) % inner.length], g, g + 18, SANDSTONE_DARK, SANDSTONE);
    const court = (signedArea(inner) < 0 ? inner : inner.slice().reverse()).map(([x, z]) => new THREE.Vector2(x, z));
    const cv = court.map((p) => mesh.vert(p.x, g + 0.06, p.y, new THREE.Color('#557046')));
    for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(court, [])) {
      mesh.tri(cv[a], cv[b], cv[c]);
      mesh.tri(cv[a], cv[c], cv[b]);
    }
  }
  // Flat roof, with the courtyard left open.
  const contour = (signedArea(outer) < 0 ? outer : outer.slice().reverse()).map(([x, z]) => new THREE.Vector2(x, z));
  const rv = contour.map((p) => mesh.vert(p.x, WALL + 0.12, p.y, SLATE));
  for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(contour, [])) {
    const cx = (contour[a].x + contour[b].x + contour[c].x) / 3;
    const cz = (contour[a].y + contour[b].y + contour[c].y) / 3;
    if (inner && pointInRing(cx, cz, inner)) continue;
    mesh.tri(rv[a], rv[b], rv[c]);
    mesh.tri(rv[a], rv[c], rv[b]);
  }
  // The Red Square front: the longest run of consecutive ring edges facing west. Each edge's outward
  // normal is tested 1 m off its own midpoint (unambiguous, unlike a corner), and a run continues
  // while the normals stay within ~20 degrees. The OSM quadrangle is rotated (the facade runs
  // NNW-SSE), so every detail below is placed on this wall's tangent (tx, tz) and normal (nx, nz).
  const edges = outer.map((p, i) => {
    const q = outer[(i + 1) % outer.length];
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
    let enx = -(q[1] - p[1]) / len, enz = (q[0] - p[0]) / len;
    if (pointInRing((p[0] + q[0]) / 2 + enx, (p[1] + q[1]) / 2 + enz, outer)) { enx = -enx; enz = -enz; }
    return { p, q, len, nx: enx, nz: enz };
  });
  // A run may not bend more than ~16 degrees from its first edge either, or a short wing turned off
  // the reading room (OSM's north end) drags the chord off the real wall. Every west-facing edge
  // starts a candidate run; the ring is ~35 edges, so trying them all is free.
  const SAME_WALL = 0.96;
  const dot = (a: { nx: number; nz: number }, b: { nx: number; nz: number }) => a.nx * b.nx + a.nz * b.nz;
  let best: { from: number; to: number; len: number } | null = null;
  for (let i = 0; i < edges.length; i++) {
    if (edges[i].nx > -0.6) continue;
    let j = i, len = edges[i].len;
    while (true) {
      const next = edges[(j + 1) % edges.length];
      const cur = edges[j % edges.length];
      if ((j + 1) % edges.length === i || next.nx > -0.6 || dot(next, cur) <= SAME_WALL || dot(next, edges[i]) <= SAME_WALL) break;
      j++;
      len += next.len;
    }
    if (!best || len > best.len) best = { from: i, to: j % edges.length, len };
  }
  if (!best) return;
  const wp0: [number, number] = [edges[best.from].p[0], edges[best.from].p[1]];
  const wp1: [number, number] = [edges[best.to].q[0], edges[best.to].q[1]];
  const wallLen = Math.max(8, Math.hypot(wp1[0] - wp0[0], wp1[1] - wp0[1]));
  const tx = (wp1[0] - wp0[0]) / wallLen;
  const tz = (wp1[1] - wp0[1]) / wallLen;
  let nx = -tz, nz = tx;
  if (nx * edges[best.from].nx + nz * edges[best.from].nz < 0) { nx = -nx; nz = -nz; }
  const yaw = -Math.atan2(tz, tx);
  // The run bends slightly (OSM: up to ~1 m off the chord), so every detail rides on the real wall:
  // its offset from the chord at t, maxed over a window's half-width so flat panels never sink in.
  const runPts: [number, number][] = [wp0];
  for (let k = best.from; ; k = (k + 1) % edges.length) {
    runPts.push(edges[k].q);
    if (k === best.to) break;
  }
  const prof = runPts
    .map(([x, z]) => [(x - wp0[0]) * tx + (z - wp0[1]) * tz, (x - wp0[0]) * nx + (z - wp0[1]) * nz] as const)
    .sort((a, b) => a[0] - b[0]);
  const offAt = (t: number) => {
    if (t <= prof[0][0]) return prof[0][1];
    for (let k = 1; k < prof.length; k++) {
      if (t <= prof[k][0]) {
        const [s0, d0] = prof[k - 1], [s1, d1] = prof[k];
        return d0 + ((d1 - d0) * (t - s0)) / Math.max(1e-6, s1 - s0);
      }
    }
    return prof[prof.length - 1][1];
  };
  const wallOff = (t: number) => Math.max(offAt(t - 1.3), offAt(t), offAt(t + 1.3));
  // The entrance bay is one flat block: its doors, window and statues share the bay's offset.
  const ENTRANCE_HALF = 5.6;
  const wallAt = (t: number, out = 0): [number, number] => {
    const o = out + wallOff(Math.abs(t - wallLen / 2) <= ENTRANCE_HALF ? wallLen / 2 : t);
    return [wp0[0] + tx * t + nx * o, wp0[1] + tz * t + nz * o];
  };
  const V = (p: [number, number], y: number) => new THREE.Vector3(p[0], y, p[1]);
  const midT = wallLen / 2;
  const bays = Math.max(4, Math.round(wallLen / 6.2));
  const step = wallLen / bays;
  const central = Math.floor(bays / 2);

  // The reading-room roof: a 16 m slate gable behind the west parapet, ridge 6.3 m above the wall.
  const eave = WALL, apex = WALL + 6.3;
  const outEave0 = wallAt(-0.6, 0.5), outEave1 = wallAt(wallLen + 0.6, 0.5);
  const ridge0 = wallAt(-0.6, -7.75), ridge1 = wallAt(wallLen + 0.6, -7.75);
  const inEave0 = wallAt(-0.6, -16), inEave1 = wallAt(wallLen + 0.6, -16);
  quadBoth(mesh, V(outEave0, eave), V(outEave1, eave), V(ridge1, apex), V(ridge0, apex), SLATE);
  quadBoth(mesh, V(ridge0, apex), V(ridge1, apex), V(inEave1, eave), V(inEave0, eave), SLATE);
  for (const [a, b, c] of [[outEave0, ridge0, inEave0], [outEave1, ridge1, inEave1]]) {
    const v = [V(a, eave), V(b, apex), V(c, eave)].map((p) => mesh.vert(p.x, p.y, p.z, SANDSTONE_DARK));
    mesh.tri(v[0], v[1], v[2]);
    mesh.tri(v[0], v[2], v[1]);
  }
  rod(mesh, V(ridge0, apex + 0.05), V(ridge1, apex + 0.05), 0.13, new THREE.Color('#2d343b'), 6);

  // Buttresses, windows, coats of arms and merlons down the west front, on the wall basis.
  for (let i = 0; i <= bays; i++) {
    const p = wallAt(i * step, 0.35);
    box(mesh, V(p, g + 10.4), new THREE.Vector3(0.9, 19.2, 1.4), yaw, SANDSTONE_DARK);
    mesh.append(
      new THREE.ConeGeometry(0.72, 1.7, 4).rotateY(Math.PI / 4),
      new THREE.Matrix4().makeTranslation(p[0], g + 20.75, p[1]),
      SANDSTONE_DARK,
    );
  }
  for (let i = 0; i < bays; i++) {
    if (i === central) continue;
    const t = (i + 0.5) * step;
    const w = wallAt(t, 0.02);
    pointedWindow(mesh, w[0], w[1], g + 7.6, g + 16.6, 2.35, yaw, tx, tz, nx, nz, GOTHIC_DARK);
    const transom = wallAt(t, 0.04);
    box(mesh, V(transom, g + 9.7), new THREE.Vector3(2.35, 0.18, 0.16), yaw, SANDSTONE_LIGHT);
    box(mesh, V(transom, g + 13.3), new THREE.Vector3(2.35, 0.18, 0.16), yaw, SANDSTONE_LIGHT);
    box(mesh, V(transom, g + 12.0), new THREE.Vector3(0.16, 8.9, 0.18), yaw, SANDSTONE_LIGHT);
    const low = wallAt(t, 0.03);
    box(mesh, V(low, g + 4.6), new THREE.Vector3(1.5, 2.5, 0.12), yaw, GOTHIC_DARK);
    const crest = wallAt(t, 0.06);
    box(mesh, V(crest, g + 18.5), new THREE.Vector3(0.8, 1.1, 0.1), yaw, SANDSTONE_LIGHT);
  }
  for (let t = 1.4; t < wallLen - 1; t += 2.7) {
    const p = wallAt(t, 0.15);
    box(mesh, V(p, WALL + 0.45), new THREE.Vector3(1.15, 0.9, 0.8), yaw, SANDSTONE_LIGHT);
  }
  for (const t of [0, wallLen]) {
    const p = wallAt(t, 0.35);
    box(mesh, V(p, WALL + 1.6), new THREE.Vector3(1.7, 3.2, 1.7), yaw, SANDSTONE_DARK);
    mesh.append(new THREE.ConeGeometry(1.25, 2.6, 8), new THREE.Matrix4().makeTranslation(p[0], WALL + 4.5, p[1]), SANDSTONE_LIGHT);
  }

  // The main entrance: a projecting bay with three arched doors, the great window, and the three
  // cast-stone figures (Thought, Inspiration and Mastery) above.
  const bayMid = wallAt(midT, 0.85);
  box(mesh, V(bayMid, g + 10.6), new THREE.Vector3(10.8, 21.6, 1.7), yaw, ENTRANCE_STONE);
  for (const dt of [-3.2, 0, 3.2]) {
    const door = wallAt(midT + dt, 1.68);
    box(mesh, V(door, g + 2.2), new THREE.Vector3(2.0, 4.0, 0.14), yaw, GOTHIC_DARK);
    const a = wallAt(midT + dt - 1.0, 1.78), b = wallAt(midT + dt, 1.78), c = wallAt(midT + dt + 1.0, 1.78);
    const va = mesh.vert(a[0], g + 4.2, a[1], GOTHIC_DARK);
    const vb = mesh.vert(b[0], g + 5.4, b[1], GOTHIC_DARK);
    const vc = mesh.vert(c[0], g + 4.2, c[1], GOTHIC_DARK);
    mesh.tri(va, vb, vc);
    mesh.tri(va, vc, vb);
  }
  const great = wallAt(midT, 1.72);
  pointedWindow(mesh, great[0], great[1], g + 7.0, g + 17.4, 5.4, yaw, tx, tz, nx, nz, GOTHIC_DARK);
  for (const dt of [-1.8, 0, 1.8]) {
    const m = wallAt(midT + dt, 1.76);
    box(mesh, V(m, g + 12.2), new THREE.Vector3(0.18, 9.2, 0.18), yaw, SANDSTONE_LIGHT);
  }
  for (const y of [10.5, 13.8]) {
    const m = wallAt(midT, 1.76);
    box(mesh, V(m, g + y), new THREE.Vector3(5.4, 0.18, 0.18), yaw, SANDSTONE_LIGHT);
  }
  for (const dt of [-2.6, 0, 2.6]) {
    const s = wallAt(midT + dt, 1.8);
    mesh.append(new THREE.CylinderGeometry(0.34, 0.44, 1.85, 8), new THREE.Matrix4().makeTranslation(s[0], g + 18.9, s[1]), SANDSTONE_LIGHT);
    mesh.append(new THREE.SphereGeometry(0.2, 8, 6), new THREE.Matrix4().makeTranslation(s[0], g + 19.95, s[1]), SANDSTONE_LIGHT);
    box(mesh, V(s, g + 20.55), new THREE.Vector3(0.9, 0.2, 1.0), yaw, SANDSTONE_DARK);
  }
  for (let i = 0; i < 3; i++) {
    const s = wallAt(midT, 2.4 + i * 0.5);
    box(mesh, V(s, g + 0.12 + i * 0.16), new THREE.Vector3(11.0, 0.24, 1.0), yaw, new THREE.Color('#aaa397'));
  }
}

/**
 * Drumheller Fountain ("Frosh Pond"): a 60 m basin on the Rainier Vista with a stone centre bowl
 * and its tall jet. The basin and curb are drawn by the pool pass from the OSM water way; this
 * adds the bowl and the water column the aerial photos lead with.
 * https://en.wikipedia.org/wiki/Drumheller_Fountain
 */
function drumhellerFountain(mesh: MeshData, terrain: Float32Array, ring: Ring) {
  const x = ring.reduce((s, p) => s + p[0], 0) / ring.length;
  const z = ring.reduce((s, p) => s + p[1], 0) / ring.length;
  const water = Math.max(...ring.map(([px, pz]) => sampleGrid(terrain, px, pz))) + 0.09;
  const stone = new THREE.Color('#a8a294');
  const pale = new THREE.Color('#c7c2b5');
  const jet = new THREE.Color('#dcebed');
  frustum(mesh, x, z, water - 0.2, water + 0.95, 4.8, 4.3, stone, 24);
  frustum(mesh, x, z, water + 0.95, water + 1.2, 4.3, 3.7, pale, 24);
  frustum(mesh, x, z, water + 1.2, water + 9.6, 0.3, 0.12, jet, 8);
  mesh.append(new THREE.SphereGeometry(0.7, 10, 8), new THREE.Matrix4().makeTranslation(x, water + 9.7, z), jet);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const px = x + Math.cos(a) * 3.1, pz = z + Math.sin(a) * 3.1;
    rod(mesh, new THREE.Vector3(px, water + 1.3, pz), new THREE.Vector3(x + Math.cos(a) * 2.2, water + 3.2, z + Math.sin(a) * 2.2), 0.07, jet, 5);
  }
}

// ---------- Husky Stadium ----------
const STADIUM_CONCRETE = new THREE.Color('#b9b6ab');
const STADIUM_GLASS = new THREE.Color('#435a68');
const STADIUM_STEEL = new THREE.Color('#4a5158');
const STADIUM_UNDERSIDE = new THREE.Color('#c3c8cc');
const STADIUM_PURPLE = new THREE.Color('#3b2d5c');
const STADIUM_GOLD = new THREE.Color('#b99748');
const TURF = new THREE.Color('#3c6b43');

/**
 * Husky Stadium: the 1920 bowl at the southeast corner of campus, its long axis 18.167° south of
 * due east, with the 1987 cantilevered steel roofs over the north and south stands and the open
 * east end to Union Bay. Capacity 70,138 after the 2013 renovation.
 * https://en.wikipedia.org/wiki/Husky_Stadium
 */
function huskyStadium(mesh: MeshData, terrain: Float32Array, x: number, z: number) {
  const bearing = (108.167 * Math.PI) / 180;
  const ux = Math.sin(bearing), uz = -Math.cos(bearing);
  const vx = -uz, vz = ux;
  const g = sampleGrid(terrain, x, z);
  const field = g + 0.2;
  const P = (u: number, v: number, y: number) => new THREE.Vector3(x + ux * u + vx * v, y, z + uz * u + vz * v);
  // The field, 110 x 49 m, with gold end zones and white yard lines. The DEM already carries the
  // graded field surface, so it is lifted 20 cm rather than dug below the lidar.
  const FU = 55, FV = 24.5;
  quadBoth(mesh, P(-FU, -FV, field), P(FU, -FV, field), P(FU, FV, field), P(-FU, FV, field), TURF);
  for (const s of [-1, 1]) quadBoth(mesh, P(s * FU, -FV, field + 0.02), P(s * (FU - 9), -FV, field + 0.02), P(s * (FU - 9), FV, field + 0.02), P(s * FU, FV, field + 0.02), STADIUM_GOLD);
  for (let u = -FU + 5; u < FU - 4.9; u += 4.572) {
    quadBoth(mesh, P(u, -FV, field + 0.03), P(u + 0.12, -FV, field + 0.03), P(u + 0.12, FV, field + 0.03), P(u, FV, field + 0.03), WHITE);
  }
  // Bowl: a 48-segment ellipse. The east 57° sector is the open end to the lake, kept low.
  const A = 110, B = 84, ia = 64, ib = 30;
  const N = 48;
  for (let i = 0; i < N; i++) {
    const a0 = (i / N) * Math.PI * 2, a1 = ((i + 1) / N) * Math.PI * 2;
    const open0 = Math.cos(a0) > 0.55, open1 = Math.cos(a1) > 0.55;
    const o0 = [Math.cos(a0) * A, Math.sin(a0) * B] as const;
    const o1 = [Math.cos(a1) * A, Math.sin(a1) * B] as const;
    const i0 = [Math.cos(a0) * ia, Math.sin(a0) * ib] as const;
    const i1 = [Math.cos(a1) * ia, Math.sin(a1) * ib] as const;
    // Outer concourse wall, glass and cap.
    quadBoth(mesh, P(o0[0], o0[1], g - 1.5), P(o1[0], o1[1], g - 1.5), P(o1[0], o1[1], g + 9), P(o0[0], o0[1], g + 9), STADIUM_CONCRETE);
    quadBoth(mesh, P(o0[0], o0[1], g + 9), P(o1[0], o1[1], g + 9), P(o1[0], o1[1], g + 12), P(o0[0], o0[1], g + 12), STADIUM_GLASS);
    quadBoth(mesh, P(o0[0], o0[1], g + 12), P(o1[0], o1[1], g + 12), P(o1[0], o1[1], g + 13.5), P(o0[0], o0[1], g + 13.5), STADIUM_CONCRETE);
    if (open0 && open1) continue;
    // Seating: from the field edge up to the concourse, purple with two gold bands.
    quadBoth(mesh, P(i0[0], i0[1], g), P(i1[0], i1[1], g), P(o1[0] * 0.93, o1[1] * 0.93, g + 12.5), P(o0[0] * 0.93, o0[1] * 0.93, g + 12.5), STADIUM_PURPLE);
    for (const [t, y] of [[0.38, 5.6], [0.72, 9.4]] as const) {
      const ax = i0[0] + (o0[0] * 0.93 - i0[0]) * t, az = i0[1] + (o0[1] * 0.93 - i0[1]) * t;
      const bx = i1[0] + (o1[0] * 0.93 - i1[0]) * t, bz = i1[1] + (o1[1] * 0.93 - i1[1]) * t;
      quadBoth(mesh, P(ax, az, g + y), P(bx, bz, g + y), P(bx, bz, g + y + 0.5), P(ax, az, g + y + 0.5), STADIUM_GOLD);
    }
  }
  // The two cantilevered roofs: back edge over the concourse, leading edge 6.5 m higher and 21 m
  // toward the field, so the folded plates read from Montlake Blvd and from the water.
  for (const s of [-1, 1]) {
    const back = s * 76, front = s * 55, yBack = g + 20, yFront = g + 26.5;
    quadBoth(mesh, P(-92, back, yBack), P(86, back, yBack), P(86, front, yFront), P(-92, front, yFront), STADIUM_STEEL);
    quadBoth(mesh, P(-92, back, yBack - 0.7), P(86, back, yBack - 0.7), P(86, front, yFront - 0.7), P(-92, front, yFront - 0.7), STADIUM_UNDERSIDE);
    quadBoth(mesh, P(-92, front, yFront - 0.7), P(86, front, yFront - 0.7), P(86, front, yFront), P(-92, front, yFront), STADIUM_STEEL);
    for (let u = -88; u <= 82; u += 14) {
      rod(mesh, P(u, back, yBack - 0.7), P(u, front, yFront - 0.7), 0.18, STADIUM_STEEL, 5);
      rod(mesh, P(u, back, yBack - 0.7), P(u + 7, front, yFront - 0.7), 0.1, STADIUM_STEEL, 4);
    }
  }
  // Press box on the south roof, the HuskyTron at the open east end, four corner light masts.
  box(mesh, P(30, 65, g + 26.5), new THREE.Vector3(34, 6, 7), -Math.atan2(uz, ux), STADIUM_CONCRETE);
  box(mesh, P(30, 61.4, g + 27.0), new THREE.Vector3(34, 2.2, 0.2), -Math.atan2(uz, ux), STADIUM_GLASS);
  for (const v of [-8, 8]) rod(mesh, P(112, v, g), P(112, v, g + 20), 0.55, STADIUM_STEEL, 6);
  box(mesh, P(112, 0, g + 25.4), new THREE.Vector3(0.6, 11, 22), -Math.atan2(uz, ux), new THREE.Color('#1b2025'));
  box(mesh, P(111.6, 0, g + 25.4), new THREE.Vector3(0.3, 9.4, 20.2), -Math.atan2(uz, ux), new THREE.Color('#2d3a44'));
  for (const u of [-100, 100]) {
    for (const v of [-74, 74]) {
      rod(mesh, P(u, v, g), P(u, v, g + 38), 0.45, STADIUM_STEEL, 6);
      box(mesh, P(u, v, g + 39.2), new THREE.Vector3(0.7, 2.0, 6.0), -Math.atan2(uz, ux), STADIUM_STEEL);
    }
  }
}

// ---------- the two bascules ----------
const FREMONT_BLUE = new THREE.Color('#1d4f9e');
const FREMONT_BLUE_LIGHT = new THREE.Color('#3f79c8');
const FREMONT_ORANGE = new THREE.Color('#c2552b');
const MONTLAKE_GREEN = new THREE.Color('#2f6b45');
const MONTLAKE_GREEN_DARK = new THREE.Color('#245236');

/**
 * The Fremont Bridge's bascule: four blue steel towers on the piers, orange bascule trusses and
 * counterweights, blue railings, and the neon Rapunzel and elephant that hang on the north
 * towers. 502 ft (153 m) total, 242 ft (74 m) main span, 30 ft (9.1 m) clearance; painted blue
 * and orange since a 1985 street-fair vote.
 * https://en.wikipedia.org/wiki/Fremont_Bridge_(Seattle)
 */
function fremontBridgeLook(mesh: MeshData, site: BridgeSite) {
  const { dx, dz, width, piers } = site;
  const nx = -dz, nz = dx;
  const yawX = -Math.atan2(dz, dx);
  const yawN = -Math.atan2(nz, nx);
  const half = width / 2 + 1.5;
  const span = Math.hypot(piers[1].x - piers[0].x, piers[1].z - piers[0].z);
  const s = span / 9;
  for (const [pi, pier] of piers.entries()) {
    for (const side of [-1, 1]) {
      const x = pier.x + nx * side * half, z = pier.z + nz * side * half, y = pier.y;
      box(mesh, new THREE.Vector3(x, y + 4.9, z), new THREE.Vector3(1.7, 11.2, 1.7), yawX, FREMONT_BLUE);
      box(mesh, new THREE.Vector3(x, y + 10.65, z), new THREE.Vector3(2.1, 0.55, 2.1), yawX, FREMONT_BLUE_LIGHT);
      mesh.append(new THREE.ConeGeometry(1.45, 1.2, 4).rotateY(Math.PI / 4), new THREE.Matrix4().makeTranslation(x, y + 11.5, z), FREMONT_BLUE_LIGHT);
      for (const along of [-0.55, 0.55]) {
        box(
          mesh,
          new THREE.Vector3(x - nx * side * 0.86 + dx * along, y + 5.4, z - nz * side * 0.86 + dz * along),
          new THREE.Vector3(0.18, 9.4, 0.34),
          yawX,
          new THREE.Color('#6f9bda'),
        );
      }
      box(mesh, new THREE.Vector3(x - nx * side * 1.0, y + 6.6, z - nz * side * 1.0), new THREE.Vector3(0.12, 1.2, 0.9), yawX, new THREE.Color('#1a2430'));
      // The counterweight arm, a thick orange box under the deck, inboard toward the span centre.
      const inward = pi === 0 ? 1 : -1;
      box(mesh, new THREE.Vector3(x + dx * inward * 4, y - 3.4, z + dz * inward * 4), new THREE.Vector3(1.0, 5.6, 1.3), yawX, FREMONT_ORANGE);
    }
    // The top beam across the pair, and the neon figures on the two north towers.
    box(mesh, new THREE.Vector3(pier.x, pier.y + 9.7, pier.z), new THREE.Vector3(width + 3.2, 0.5, 0.55), yawN, FREMONT_BLUE);
    if (pi === 0) {
      const x = pier.x + nx * half, z = pier.z + nz * half;
      let prev = new THREE.Vector3(x - nx * 0.9, pier.y + 8.3, z - nz * 0.9);
      for (let i = 0; i < 5; i++) {
        const next = new THREE.Vector3(x - nx * (0.9 + (i % 2) * 0.25) + dx * (i - 2) * 0.35, pier.y + 8.1 - i * 0.55, z - nz * (0.9 + (i % 2) * 0.25) + dz * (i - 2) * 0.35);
        rod(mesh, prev, next, 0.05, new THREE.Color('#e06bb5'), 4);
        prev = next;
      }
    } else {
      const x = pier.x + nx * half, z = pier.z + nz * half;
      const curve = new THREE.Color('#6bcf9a');
      let prev = new THREE.Vector3(x - nx * 0.9, pier.y + 7.4, z - nz * 0.9);
      for (let i = 0; i < 4; i++) {
        const next = new THREE.Vector3(x - nx * (0.9 + i * 0.35) + dx * (i + 1) * 0.25, pier.y + 6.9 - i * 0.18, z - nz * (0.9 + i * 0.35) + dz * (i + 1) * 0.25);
        rod(mesh, prev, next, 0.06, curve, 4);
        prev = next;
      }
    }
  }
  for (const side of [-1, 1]) {
    const ox = nx * side * (width / 2 + 0.35), oz = nz * side * (width / 2 + 0.35);
    // Orange bascule truss between the piers, with blue railing above.
    for (let i = 0; i < 9; i++) {
      const ax = piers[0].x + dx * s * i + ox, az = piers[0].z + dz * s * i + oz;
      const bx = piers[0].x + dx * s * (i + 1) + ox, bz = piers[0].z + dz * s * (i + 1) + oz;
      const ya = piers[0].y + (i % 2 ? 0.2 : 0.9), yb = piers[0].y + ((i + 1) % 2 ? 0.2 : 0.9);
      rod(mesh, new THREE.Vector3(ax, ya, az), new THREE.Vector3(bx, yb, bz), 0.16, FREMONT_ORANGE, 5);
      rod(mesh, new THREE.Vector3(ax, piers[0].y + 1.0, az), new THREE.Vector3(ax, piers[0].y - 1.4, az), 0.13, FREMONT_ORANGE, 4);
    }
    rod(mesh, new THREE.Vector3(piers[0].x + ox, piers[0].y - 1.3, piers[0].z + oz), new THREE.Vector3(piers[1].x + ox, piers[1].y - 1.3, piers[1].z + oz), 0.3, FREMONT_ORANGE, 6);
    box(
      mesh,
      new THREE.Vector3((piers[0].x + piers[1].x) / 2 + ox, piers[0].y + 1.35, (piers[0].z + piers[1].z) / 2 + oz),
      new THREE.Vector3(span, 0.75, 0.12),
      yawX,
      FREMONT_BLUE,
    );
    box(
      mesh,
      new THREE.Vector3((piers[0].x + piers[1].x) / 2 + ox, piers[0].y + 1.78, (piers[0].z + piers[1].z) / 2 + oz),
      new THREE.Vector3(span, 0.12, 0.16),
      yawX,
      FREMONT_ORANGE,
    );
  }
}

/**
 * The Montlake Bridge's Collegiate Gothic towers: four light concrete piers with green pyramid
 * caps at the bascule span, and the green steel through-truss and railing between them. 344 ft
 * (105 m) long, 46 ft (14 m) clearance, 1925, designed to match Carl Gould's campus.
 * https://en.wikipedia.org/wiki/Montlake_Bridge
 */
function montlakeBridgeLook(mesh: MeshData, site: BridgeSite) {
  const { dx, dz, width, piers } = site;
  const nx = -dz, nz = dx;
  const yawX = -Math.atan2(dz, dx);
  const half = width / 2 + 1.7;
  const span = Math.hypot(piers[1].x - piers[0].x, piers[1].z - piers[0].z);
  const s = span / 8;
  const base = LAKE_LEVEL - 1.2;
  for (const pier of piers) {
    for (const side of [-1, 1]) {
      const x = pier.x + nx * side * half, z = pier.z + nz * side * half;
      const top = pier.y + 10.2;
      box(mesh, new THREE.Vector3(x, (base + top) / 2, z), new THREE.Vector3(3.8, top - base, 3.8), yawX, new THREE.Color('#b9b5aa'));
      box(mesh, new THREE.Vector3(x, top - 0.4, z), new THREE.Vector3(4.2, 0.8, 4.2), yawX, new THREE.Color('#cbc6b9'));
      mesh.append(new THREE.ConeGeometry(2.7, 2.5, 4).rotateY(Math.PI / 4), new THREE.Matrix4().makeTranslation(x, top + 1.25, z), MONTLAKE_GREEN);
      box(mesh, new THREE.Vector3(x, top + 2.7, z), new THREE.Vector3(0.25, 0.9, 0.25), yawX, MONTLAKE_GREEN_DARK);
      // The pointed niche on the outward face, and a narrow window above the deck.
      const ox = x + nx * side * 1.95, oz = z + nz * side * 1.95;
      box(mesh, new THREE.Vector3(ox, pier.y + 5.0, oz), new THREE.Vector3(0.16, 4.0, 1.5), 0, new THREE.Color('#3f4642'));
      const a = mesh.vert(ox, pier.y + 7.0, oz - 0.75, new THREE.Color('#3f4642'));
      const b = mesh.vert(ox, pier.y + 8.3, oz, new THREE.Color('#3f4642'));
      const c = mesh.vert(ox, pier.y + 7.0, oz + 0.75, new THREE.Color('#3f4642'));
      mesh.tri(a, b, c);
      mesh.tri(a, c, b);
      box(mesh, new THREE.Vector3(ox, pier.y + 1.5, oz), new THREE.Vector3(0.14, 1.4, 0.9), 0, new THREE.Color('#3f4642'));
    }
  }
  for (const side of [-1, 1]) {
    const ox = nx * side * (width / 2 + 0.3), oz = nz * side * (width / 2 + 0.3);
    // Green through-truss: a gently arched top chord over verticals and zig-zag diagonals.
    const chord = (i: number) => piers[0].y + 3.4 + Math.sin((i / 8) * Math.PI) * 1.0;
    for (let i = 0; i < 8; i++) {
      const ax = piers[0].x + dx * s * i + ox, az = piers[0].z + dz * s * i + oz;
      const bx = piers[0].x + dx * s * (i + 1) + ox, bz = piers[0].z + dz * s * (i + 1) + oz;
      rod(mesh, new THREE.Vector3(ax, chord(i), az), new THREE.Vector3(bx, chord(i + 1), bz), 0.16, MONTLAKE_GREEN, 5);
      rod(mesh, new THREE.Vector3(ax, piers[0].y + 0.4, az), new THREE.Vector3(bx, piers[0].y + 0.4, bz), 0.12, MONTLAKE_GREEN_DARK, 4);
      rod(mesh, new THREE.Vector3(ax, piers[0].y + 0.4, az), new THREE.Vector3(ax, chord(i), az), 0.1, MONTLAKE_GREEN, 4);
      rod(mesh, new THREE.Vector3(ax, piers[0].y + 0.4, az), new THREE.Vector3(bx, chord(i + 1) - 0.2, bz), 0.07, MONTLAKE_GREEN_DARK, 4);
    }
    box(
      mesh,
      new THREE.Vector3((piers[0].x + piers[1].x) / 2 + ox, piers[0].y + 1.1, (piers[0].z + piers[1].z) / 2 + oz),
      new THREE.Vector3(span, 0.9, 0.1),
      yawX,
      MONTLAKE_GREEN,
    );
  }
}

export interface LandmarkResult {
  mesh: MeshData;
  names: string[];
  /** Monorail beam tops (x, y, z per point), one polyline per track, for the animated trains. */
  monorail: number[][];
}

/** Everything that must not be auto-extruded from OSM because we build it by hand. */
export const LANDMARK_BUILDING_NAMES = ['Space Needle'];

export interface PikeCorner {
  /** Where Pike Street meets Pike Place. */
  x: number;
  z: number;
  /** Unit vector from that corner up Pike Street (toward 1st Ave). */
  dx: number;
  dz: number;
}

// ---------- Pioneer Square ----------
// The 1909 cast-iron and glass pergola (Julian Everett): a curved trolley shelter, its glass roof
// on slender ornamental columns about 4 m up. Plan from OSM; https://en.wikipedia.org/wiki/Pioneer_Square_pergola
const PERGOLA_HEIGHT = 4.2;
const PERGOLA_IRON = new THREE.Color('#2f3d35');
const PERGOLA_GLASS = new THREE.Color('#b9c8c2');
function pergola(mesh: MeshData, ring: Ring, terrain: Float32Array) {
  const ground = Math.min(...ring.map(([x, z]) => sampleGrid(terrain, x, z)));
  const top = ground + PERGOLA_HEIGHT;
  const contour = (signedArea(ring) < 0 ? ring : ring.slice().reverse()).map(([x, z]) => new THREE.Vector2(x, z));
  // Glass roof with an iron fascia band, seen from below and above.
  for (const y of [top, top + 0.35]) {
    const v = contour.map((p) => mesh.vert(p.x, y, p.y, y === top ? PERGOLA_IRON : PERGOLA_GLASS));
    for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(contour, [])) { mesh.tri(v[a], v[b], v[c]); mesh.tri(v[a], v[c], v[b]); }
  }
  for (let i = 0; i < contour.length; i++) {
    const p = contour[i], q = contour[(i + 1) % contour.length];
    const f = [mesh.vert(p.x, top, p.y, PERGOLA_IRON), mesh.vert(q.x, top, q.y, PERGOLA_IRON), mesh.vert(q.x, top + 0.35, q.y, PERGOLA_IRON), mesh.vert(p.x, top + 0.35, p.y, PERGOLA_IRON)];
    mesh.quad(f[0], f[1], f[2], f[3]); mesh.quad(f[0], f[3], f[2], f[1]);
    // Columns every ~2.4 m along the edge.
    const len = p.distanceTo(q);
    for (let d = 0; d < len; d += 2.4) {
      const x = p.x + ((q.x - p.x) * d) / len, z = p.y + ((q.y - p.y) * d) / len;
      rod(mesh, new THREE.Vector3(x, ground, z), new THREE.Vector3(x, top, z), 0.09, PERGOLA_IRON, 6);
    }
  }
}

// Tlingit totem poles (Pioneer Square's is 50 ft, 15.2 m): stacked carved figures in black, red,
// teal and white on cedar, wings spread near the top. https://en.wikipedia.org/wiki/Pioneer_Square_totem_pole
const TOTEM_HEIGHT = 15.2;
const TOTEM_COLORS = ['#7a4a30', '#1d1d1f', '#b2332a', '#2f7f86', '#e8e2d4'].map((c) => new THREE.Color(c));
function totemPole(mesh: MeshData, x: number, z: number, ground: number) {
  const figures = 6;
  const h = TOTEM_HEIGHT / figures;
  for (let i = 0; i < figures; i++) {
    const y0 = ground + i * h;
    rod(mesh, new THREE.Vector3(x, y0, z), new THREE.Vector3(x, y0 + h, z), 0.62 - i * 0.03, TOTEM_COLORS[0], 10);
    // Each figure: a painted brow-and-eyes band, a white muzzle and a coloured chest panel.
    box(mesh, new THREE.Vector3(x, y0 + h * 0.66, z + 0.5), new THREE.Vector3(1.05, 0.36, 0.3), 0, TOTEM_COLORS[1 + (i % 3)]);
    box(mesh, new THREE.Vector3(x, y0 + h * 0.42, z + 0.56), new THREE.Vector3(0.55, 0.3, 0.34), 0, TOTEM_COLORS[4]);
    box(mesh, new THREE.Vector3(x, y0 + h * 0.15, z + 0.46), new THREE.Vector3(0.9, 0.3, 0.26), 0, TOTEM_COLORS[1 + ((i + 1) % 3)]);
  }
  // Thunderbird's wings near the top.
  box(mesh, new THREE.Vector3(x, ground + TOTEM_HEIGHT - h * 0.8, z), new THREE.Vector3(4.2, 0.7, 0.3), 0, TOTEM_COLORS[3]);
}

// ---------- pools ----------
// Reflecting pools, ponds and fountain basins on land (Cal Anderson's reservoir pool, Seattle
// Center's ponds, Volunteer Park's reservoir): OSM natural=water away from the bay. A concrete
// curb around pale green water, level with the highest ground under it so the hillside never
// pokes through. Inland water sits above the bay's dark tint; it is not a piece of Puget Sound.
const POOL_WATER = new THREE.Color('#4a7f8b');
const POOL_CURB = new THREE.Color('#b9b4aa');
const POOL_CURB_WIDTH = 0.45;
const POOL_CURB_HEIGHT = 0.35;

/** One inland water polygon; the Volunteer Park basin gets the real reservoir treatment. */
export interface PoolRing {
  ring: Ring;
  reservoir: boolean;
}

/** OSM way 160552456: Volunteer Park Reservoir, 22 ft (6.7 m) deep. */
export const RESERVOIR_WAY = 160552456;
/** The reservoir's true basin depth: 22 ft, the figure the park's own plaque gives. */
const RESERVOIR_DEPTH = 6.7;
/** Concrete walkway between the water and the parapet. */
const RESERVOIR_WALK = 2.6;
/** Reveal from waterline to the walkway: enough that the basin reads as a hole, not a slab. */
const RESERVOIR_REVEAL = 0.75;
const RESERVOIR_PARAPET = 0.9;
const RESERVOIR_PARAPET_THICK = 0.32;
const RESERVOIR_WATER_DEEP = new THREE.Color('#24555f');
const RESERVOIR_WATER_MID = new THREE.Color('#3f7d86');
const RESERVOIR_WATER_EDGE = new THREE.Color('#7fb0b2');
const RESERVOIR_BASIN = new THREE.Color('#3d4a4b');
const RESERVOIR_WALK_COLOR = new THREE.Color('#b9b4aa');
const RESERVOIR_WALK_EDGE = new THREE.Color('#8f897f');
const RESERVOIR_PARAPET_COLOR = new THREE.Color('#c9c3b6');
const RESERVOIR_PARAPET_TOP = new THREE.Color('#a8a49a');

/**
 * Volunteer Park Reservoir: a concrete parapet walkway around a 22-ft basin. The water surface
 * is a three-band vertex gradient (deep teal centre, pale shallow rim) instead of one flat slab;
 * the inner basin wall runs the full 6.7 m down to a floor, and the walkway/parapet stand proud
 * of the lawn so the whole thing reads as a reservoir from 15th and from the park paths.
 * Dimensions: 22 ft depth from the park's interpretation panel; rim/walkway from the visible
 * concrete coping and the fence line in the Olmsted plan.
 */
function reservoir(mesh: MeshData, ring: Ring, terrain: Float32Array) {
  const n = ring.length;
  if (n < 3) return;
  const hs = ring.map(([x, z]) => sampleGrid(terrain, x, z));
  const high = Math.max(...hs);
  const low = Math.min(...hs);
  const water = high + 0.15;
  const walkTop = water + RESERVOIR_REVEAL + 0.2;
  const floor = water - RESERVOIR_DEPTH;
  const [cx, cz] = ring.reduce((s, p) => [s[0] + p[0] / n, s[1] + p[1] / n], [0, 0]);

  // Outward normal of one edge, tested against the ring so a reversed OSM winding cannot turn
  // the walkway inside out.
  const edgeNormal = (ax: number, az: number, bx: number, bz: number): [number, number] => {
    const len = Math.hypot(bx - ax, bz - az) || 1;
    let nx = (bz - az) / len;
    let nz = -(bx - ax) / len;
    if (pointInRing((ax + bx) / 2 + nx * 0.5, (az + bz) / 2 + nz * 0.5, ring)) { nx = -nx; nz = -nz; }
    return [nx, nz];
  };
  const edged = ring.map((p, i) => {
    const q = ring[(i + 1) % n];
    return edgeNormal(p[0], p[1], q[0], q[1]);
  });
  // Miter the per-vertex normals so adjacent offset quads meet without a wedge gap.
  const normals = ring.map((_, i) => {
    const a = edged[(i - 1 + n) % n];
    const b = edged[i];
    let nx = a[0] + b[0];
    let nz = a[1] + b[1];
    const len = Math.hypot(nx, nz) || 1;
    nx /= len;
    nz /= len;
    const scale = 1 / Math.max(0.55, nx * b[0] + nz * b[1]);
    return [nx * scale, nz * scale] as [number, number];
  });
  const offset = (p: [number, number], d: number, i: number): [number, number] => [p[0] + normals[i][0] * d, p[1] + normals[i][1] * d];

  // Water: a deep centre, a mid band and a pale green edge, so the surface reads as depth
  // rather than one flat slab. Both windings: the surface is viewed from above and from the rim.
  const center = mesh.vert(cx, water, cz, RESERVOIR_WATER_DEEP);
  const mids = ring.map((p) => {
    const m = [cx + (p[0] - cx) * 0.58, cz + (p[1] - cz) * 0.58];
    return mesh.vert(m[0], water, m[1], RESERVOIR_WATER_MID);
  });
  const rims = ring.map((p) => mesh.vert(p[0], water, p[1], RESERVOIR_WATER_EDGE));
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    mesh.tri(center, mids[i], mids[j]); mesh.tri(center, mids[j], mids[i]);
    mesh.tri(mids[i], rims[i], rims[j]); mesh.tri(mids[i], rims[j], rims[i]);
  }
  // Basin floor at -6.7 m, closed so the inner wall reads as a wall and not a floating skirt.
  const floorCenter = mesh.vert(cx, floor, cz, RESERVOIR_BASIN.clone().multiplyScalar(0.7));
  const floorRim = ring.map((p) => mesh.vert(p[0], floor, p[1], RESERVOIR_BASIN));
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    mesh.tri(floorCenter, floorRim[i], floorRim[j]); mesh.tri(floorCenter, floorRim[j], floorRim[i]);
  }

  // Walkway ring, parapet ring and their faces.
  const walk = ring.map((p, i) => offset(p, RESERVOIR_WALK, i));
  const wall = walk.map((p, i) => offset(p, RESERVOIR_PARAPET_THICK, i));
  const top = walkTop + RESERVOIR_PARAPET;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const [p, q] = [ring[i], ring[j]];
    const [wp, wq] = [walk[i], walk[j]];
    const [kp, kq] = [wall[i], wall[j]];
    // Inner basin wall, from the floor up through the water to the walkway lip.
    alsoSides(mesh, p, q, floor, walkTop, RESERVOIR_BASIN, RESERVOIR_WALK_EDGE);
    // Walkway: top, inner face above the waterline, outer face down to the lawn.
    bothSurface(mesh, [p[0], walkTop, p[1]], [q[0], walkTop, q[1]], [wq[0], walkTop, wq[1]], [wp[0], walkTop, wp[1]], RESERVOIR_WALK_COLOR);
    alsoSides(mesh, p, q, water + RESERVOIR_REVEAL, walkTop, RESERVOIR_WALK_EDGE, RESERVOIR_WALK_COLOR);
    alsoSides(mesh, wp, wq, low - 0.4, walkTop, RESERVOIR_WALK_EDGE, RESERVOIR_WALK_COLOR);
    // Parapet: inner face, top cap, outer face. The outer face drops to the lawn so no gap shows.
    alsoSides(mesh, wp, wq, walkTop, top, RESERVOIR_PARAPET_COLOR, RESERVOIR_PARAPET_TOP);
    bothSurface(mesh, [wp[0], top, wp[1]], [wq[0], top, wq[1]], [kq[0], top, kq[1]], [kp[0], top, kp[1]], RESERVOIR_PARAPET_TOP);
    alsoSides(mesh, kp, kq, low - 0.4, top, RESERVOIR_PARAPET_COLOR, RESERVOIR_PARAPET_COLOR);
  }
}

/** A flat quad drawn both ways, so a top surface never disappears from a low camera. */
function bothSurface(mesh: MeshData, a: number[], b: number[], c: number[], d: number[], color: THREE.Color) {
  const v = [a, b, c, d].map((p) => mesh.vert(p[0], p[1], p[2], color));
  mesh.quad(v[0], v[1], v[2], v[3]);
  mesh.quad(v[0], v[3], v[2], v[1]);
}

/** A vertical quad between two plan points, drawn both ways with a top and bottom colour. */
function alsoSides(mesh: MeshData, a: [number, number], b: [number, number], y0: number, y1: number, bottom: THREE.Color, top: THREE.Color) {
  const v = [
    mesh.vert(a[0], y0, a[1], bottom), mesh.vert(b[0], y0, b[1], bottom),
    mesh.vert(b[0], y1, b[1], top), mesh.vert(a[0], y1, a[1], top),
  ];
  mesh.quad(v[0], v[1], v[2], v[3]);
  mesh.quad(v[0], v[3], v[2], v[1]);
}

function pools(mesh: MeshData, rings: PoolRing[], terrain: Float32Array) {
  const both = (color: THREE.Color, ...p: number[]) => {
    const k = [0, 3, 6, 9].map((o) => mesh.vert(p[o], p[o + 1], p[o + 2], color));
    mesh.quad(k[0], k[1], k[2], k[3]); mesh.quad(k[0], k[3], k[2], k[1]);
  };
  for (const { ring, reservoir: isReservoir } of rings) {
    if (isReservoir) {
      reservoir(mesh, ring, terrain);
      continue;
    }
    const hs = ring.map(([x, z]) => sampleGrid(terrain, x, z));
    const low = Math.min(...hs), high = Math.max(...hs);
    const water = high + 0.08;
    const top = water + POOL_CURB_HEIGHT - 0.08;
    const contour = (signedArea(ring) < 0 ? ring : ring.slice().reverse()).map(([x, z]) => new THREE.Vector2(x, z));
    const v = contour.map((p) => mesh.vert(p.x, water, p.y, POOL_WATER));
    for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(contour, [])) { mesh.tri(v[a], v[b], v[c]); mesh.tri(v[a], v[c], v[b]); }
    // Curb: inner face, cap, and an outer face down to the lowest ground.
    for (let i = 0; i < contour.length; i++) {
      const p = contour[i], q = contour[(i + 1) % contour.length];
      const len = p.distanceTo(q) || 1;
      const ox = ((q.y - p.y) / len) * POOL_CURB_WIDTH, oz = (-(q.x - p.x) / len) * POOL_CURB_WIDTH;
      both(POOL_CURB, p.x, top, p.y, q.x, top, q.y, q.x + ox, top, q.y + oz, p.x + ox, top, p.y + oz);
      both(POOL_CURB, p.x + ox, low - 0.3, p.y + oz, q.x + ox, low - 0.3, q.y + oz, q.x + ox, top, q.y + oz, p.x + ox, top, p.y + oz);
      both(POOL_CURB, p.x, water - 0.05, p.y, q.x, water - 0.05, q.y, q.x, top, q.y, p.x, top, p.y);
    }
  }
}

/** The newly-core park and campus pieces, at the OSM outlines they replace (null if absent). */
export interface ParkLandmarks {
  conservatory: Ring | null;
  waterTower: Ring | null;
  blackSun: [number, number] | null;
  chapel: Ring | null;
  cemetery: Ring | null;
}

// ---------- fare-stop signage: Link entrances, theatre marquees, campus signs ----------
/** A venue's hand-built look, by kind. */
type VenueLook =
  | { kind: 'link'; station: string }
  | { kind: 'theatre'; marquee: string; blade?: string; bladePx?: number; board: string; letters: string }
  | { kind: 'campus'; text: string; colors: string[]; base: string };
/**
 * Fare stops whose OSM building is a generic box, given the look that names them from the road.
 * `lon`/`lat` is the door (an OSM node or outline centroid); the sign goes on the back of the
 * named street's sidewalk nearest it, on the door's side, facing the street.
 */
const VENUE_LOOKS: { name: string; source: string; lon: number; lat: number; street: string; look: VenueLook }[] = [
  // Link light rail: every 1 Line entrance has a canopy and a station-name band, and a pylon with
  // the green "1" line bullet (Sound Transit's 1 Line colour) over the word LINK.
  // https://www.soundtransit.org/ride-with-us/stops-stations, Sound Transit wayfinding standards.
  { name: 'Westlake Station', source: 'OSM node 8511481742; entrances on Pine St at Westlake Park', lon: -122.336191, lat: 47.611775, street: 'Pine Street', look: { kind: 'link', station: 'WESTLAKE' } },
  { name: 'Symphony Station', source: 'OSM node 8511481743; 3rd Ave & University St entrance', lon: -122.335938, lat: 47.607737, street: '3rd Avenue', look: { kind: 'link', station: 'SYMPHONY' } },
  { name: 'Pioneer Square Station', source: 'OSM node 8511481744; 3rd Ave & James St entrance', lon: -122.331349, lat: 47.602719, street: '3rd Avenue', look: { kind: 'link', station: 'PIONEER SQUARE' } },
  { name: 'Capitol Hill Station', source: 'OSM node 8511481732; Broadway entrance', lon: -122.32021, lat: 47.619176, street: 'Broadway East', look: { kind: 'link', station: 'CAPITOL HILL' } },
  { name: 'U District Station', source: 'OSM way 746277336, south entrance at Brooklyn Ave NE & NE 43rd St', lon: -122.314061, lat: 47.659976, street: 'Brooklyn Avenue Northeast', look: { kind: 'link', station: 'U DISTRICT' } },
  { name: 'UW Station', source: 'OSM node 8511481731, Montlake Blvd NE by Husky Stadium', lon: -122.303762, lat: 47.64985, street: 'Montlake Boulevard Northeast', look: { kind: 'link', station: 'UNIVERSITY OF WASHINGTON' } },
  // Theatres: their real marquees and vertical blade signs (Wikipedia / Wikimedia Commons photos).
  {
    name: 'Paramount Theatre', source: 'https://en.wikipedia.org/wiki/Paramount_Theatre_(Seattle): marquee and vertical PARAMOUNT blade on Pine St; OSM way 115042486',
    lon: -122.331255, lat: 47.613115, street: 'Pine Street', look: { kind: 'theatre', marquee: 'PARAMOUNT', blade: 'PARAMOUNT', bladePx: 0.3, board: '#8c1d1d', letters: '#f6e7b0' },
  },
  {
    name: 'Moore Theatre', source: 'https://en.wikipedia.org/wiki/Moore_Theatre: blade sign and marquee over 2nd Ave; OSM node 1999270661',
    lon: -122.34142, lat: 47.61173, street: '2nd Avenue', look: { kind: 'theatre', marquee: 'MOORE', blade: 'MOORE', bladePx: 0.34, board: '#1c1c1c', letters: '#ff4b3a' },
  },
  {
    name: 'The Showbox', source: 'https://en.wikipedia.org/wiki/The_Showbox: the SHOWBOX marquee over 1st Ave; OSM node 2397493611',
    lon: -122.339473, lat: 47.60851, street: '1st Avenue', look: { kind: 'theatre', marquee: 'THE SHOWBOX', board: '#151515', letters: '#ff5a8a' },
  },
  {
    name: 'Neptune Theatre', source: 'https://en.wikipedia.org/wiki/Neptune_Theatre_(Seattle): NEPTUNE blade and marquee at NE 45th St & Brooklyn Ave NE; OSM node 31368542',
    lon: -122.314034, lat: 47.661136, street: 'Northeast 45th Street', look: { kind: 'theatre', marquee: 'NEPTUNE', blade: 'NEPTUNE', bladePx: 0.26, board: '#173a5e', letters: '#ffffff' },
  },
  {
    name: '5th Avenue Theatre', source: 'https://en.wikipedia.org/wiki/5th_Avenue_Theatre: 5TH AVENUE blade and marquee on 5th Ave; OSM node 2404244806',
    lon: -122.33399, lat: 47.609167, street: '5th Avenue', look: { kind: 'theatre', marquee: '5TH AVENUE', blade: '5TH AVENUE', bladePx: 0.28, board: '#2a1f14', letters: '#f2c14e' },
  },
  {
    name: 'The Crocodile', source: 'https://en.wikipedia.org/wiki/The_Crocodile: green marquee at 1st Ave & Wall St (2505 1st Ave); OSM node 2968389933',
    lon: -122.349077, lat: 47.614644, street: '1st Avenue', look: { kind: 'theatre', marquee: 'THE CROCODILE', board: '#1d4d2b', letters: '#f3f0e0' },
  },
  // Campuses: the wordmark on a monument at the street, in the brand's own colours.
  {
    name: 'Google South Lake Union', source: 'Google wordmark colours (Google brand guidelines); OSM way 562328269, 1021 Valley St',
    lon: -122.336311, lat: 47.625174, street: 'Valley Street', look: { kind: 'campus', text: 'GOOGLE', colors: ['#4285f4', '#ea4335', '#fbbc05', '#4285f4', '#34a853', '#ea4335'], base: '#f1f1ee' },
  },
  {
    name: 'Google Fremont', source: 'Google wordmark colours; 601 N 34th St',
    lon: -122.350463, lat: 47.649219, street: 'North 34th Street', look: { kind: 'campus', text: 'GOOGLE', colors: ['#4285f4', '#ea4335', '#fbbc05', '#4285f4', '#34a853', '#ea4335'], base: '#f1f1ee' },
  },
  {
    name: 'Meta Dexter Station', source: 'Meta wordmark blue #0866FF (Meta brand resources); OSM way 328504370 "Meta Dexter"',
    lon: -122.343048, lat: 47.62896, street: 'Dexter Avenue North', look: { kind: 'campus', text: 'META', colors: ['#0866ff'], base: '#f4f6f8' },
  },
  {
    name: 'Meta Westlake', source: 'Meta wordmark blue #0866FF; OSM way 338546128 "Meta Westlake"',
    lon: -122.341447, lat: 47.629158, street: 'Westlake Avenue North', look: { kind: 'campus', text: 'META', colors: ['#0866ff'], base: '#f4f6f8' },
  },
  {
    name: 'Amazon Day 1', source: 'Amazon wordmark and smile orange #FF9900; OSM way 398816073 "Amazon.com Day 1", 2121 7th Ave',
    lon: -122.3401, lat: 47.615983, street: '7th Avenue', look: { kind: 'campus', text: 'AMAZON', colors: ['#232f3e'], base: '#ff9900' },
  },
  {
    name: 'Zillow HQ', source: 'Zillow brand blue #006AFF; 1301 2nd Ave',
    lon: -122.3375, lat: 47.6076, street: '2nd Avenue', look: { kind: 'campus', text: 'ZILLOW', colors: ['#006aff'], base: '#f4f6f8' },
  },
  {
    name: 'Tableau Software', source: 'Tableau wordmark navy; 1621 N 34th St',
    lon: -122.338384, lat: 47.647615, street: 'North 34th Street', look: { kind: 'campus', text: 'TABLEAU', colors: ['#1f457e'], base: '#eef0f2' },
  },
  {
    name: 'Adobe Fremont', source: 'Adobe red #FA0F00; 801 N 34th St',
    lon: -122.348032, lat: 47.648043, street: 'North 34th Street', look: { kind: 'campus', text: 'ADOBE', colors: ['#fa0f00'], base: '#f2f2f0' },
  },
];

/** A venue look resolved onto its street: the back of the sidewalk, and the way to the street. */
export interface VenueFront {
  name: string;
  look: VenueLook;
  /** Back of the sidewalk (the building line) nearest the door. */
  x: number;
  z: number;
  /** Unit vector from the building line toward the street. */
  nx: number;
  nz: number;
  /** Sidewalk width there (m). */
  sidewalk: number;
}

/** How far from its door a venue's street may be. */
const VENUE_STREET_REACH = 120;

/** Resolve each VENUE_LOOKS entry onto the nearest stretch of its named street. */
function venueFronts(roads: Road[]): VenueFront[] {
  const fronts: VenueFront[] = [];
  for (const v of VENUE_LOOKS) {
    const [ax, az] = project(v.lon, v.lat);
    if (!inArea(ax, az)) continue;
    let best: { road: Road; qx: number; qz: number; dx: number; dz: number; d: number } | null = null;
    for (const road of roads) {
      if (road.name !== v.street || road.bridge) continue;
      for (let i = 1; i < road.pts.length; i++) {
        const [x0, z0] = road.pts[i - 1];
        const [x1, z1] = road.pts[i];
        const len = Math.hypot(x1 - x0, z1 - z0);
        if (len < 1e-3) continue;
        const dx = (x1 - x0) / len, dz = (z1 - z0) / len;
        const t = THREE.MathUtils.clamp((ax - x0) * dx + (az - z0) * dz, 0, len);
        const qx = x0 + dx * t, qz = z0 + dz * t;
        const d = Math.hypot(ax - qx, az - qz);
        if (d < VENUE_STREET_REACH && (!best || d < best.d)) best = { road, qx, qz, dx, dz, d };
      }
    }
    if (!best) {
      console.log(`landmarks: no ${v.street} within ${VENUE_STREET_REACH} m of ${v.name}, its look is skipped`);
      continue;
    }
    // The door's side of the street; a door on the centreline (a station node) takes the left side.
    const px = -best.dz, pz = best.dx;
    const side = (ax - best.qx) * px + (az - best.qz) * pz >= 0 ? 1 : -1;
    const out = best.road.width / 2 + best.road.sidewalk;
    fronts.push({
      name: v.name, look: v.look,
      x: best.qx + px * side * out, z: best.qz + pz * side * out,
      nx: -px * side, nz: -pz * side, sidewalk: best.road.sidewalk,
    });
  }
  return fronts;
}

/** Screen axes for a face looking along `n`: right as seen by a viewer facing it, and its rotation. */
function faceBasis(nx: number, nz: number) {
  const facing = new THREE.Vector3(nx, 0, nz);
  const up = new THREE.Vector3(0, 1, 0);
  const right = new THREE.Vector3(nz, 0, -nx);
  return { right, up, facing, q: new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, up, facing)) };
}

/** Text centred on a face at `center` (its middle), `px` per font pixel, in one colour or one per letter. */
function faceText(mesh: MeshData, text: string, center: THREE.Vector3, nx: number, nz: number, px: number, colors: THREE.Color[]) {
  const basis = faceBasis(nx, nz);
  const width = (text.length * 4 - 1) * px;
  const origin = center.clone().addScaledVector(basis.right, -width / 2).addScaledVector(basis.up, -2.5 * px);
  if (colors.length === 1) { blockText(mesh, text, origin, basis, px, 0.06, colors[0]); return; }
  for (let i = 0; i < text.length; i++) {
    blockText(mesh, text[i], origin.clone().addScaledVector(basis.right, i * 4 * px), basis, px, 0.06, colors[i % colors.length]);
  }
}

/** Letters stacked top to bottom on a face, `px` per font pixel, from `top` down. */
function stackedText(mesh: MeshData, text: string, top: THREE.Vector3, nx: number, nz: number, px: number, color: THREE.Color) {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ' ') continue;
    faceText(mesh, text[i], top.clone().setY(top.y - (i * 6 + 2.5) * px), nx, nz, px, [color]);
  }
}

const LINK_GREEN = new THREE.Color('#3f9f45');
const LINK_GREY = new THREE.Color('#2c3136');
const LINK_GLASS = new THREE.Color('#a9c9d3');
const LINK_STEEL = new THREE.Color('#6d757b');
const CANOPY_HEIGHT = 3.3;

/**
 * A Link station entrance at the back of the sidewalk: a glass canopy on two steel posts with the
 * station name on its street-side band, and a pylon beside it showing the green 1 Line bullet
 * over LINK to traffic coming either way.
 */
function linkEntrance(mesh: MeshData, terrain: Float32Array, f: VenueFront, station: string) {
  const { right } = faceBasis(f.nx, f.nz);
  const yaw = Math.atan2(f.nx, f.nz);
  const g = sampleGrid(terrain, f.x + f.nx * 1.5, f.z + f.nz * 1.5);
  const depth = THREE.MathUtils.clamp(f.sidewalk - 0.9, 1.6, 2.8);
  const cols = station.length * 4 - 1;
  const length = Math.max(7, cols * 0.13 + 1.2);
  const at = (along: number, out: number, y: number) => new THREE.Vector3(f.x + right.x * along + f.nx * out, y, f.z + right.z * along + f.nz * out);
  box(mesh, at(0, depth / 2, g + CANOPY_HEIGHT), new THREE.Vector3(length, 0.16, depth), yaw, LINK_GLASS);
  box(mesh, at(0, depth, g + CANOPY_HEIGHT + 0.12), new THREE.Vector3(length, 0.62, 0.14), yaw, LINK_GREY);
  faceText(mesh, station, at(0, depth + 0.08, g + CANOPY_HEIGHT + 0.12), f.nx, f.nz, Math.min(0.09, (length - 0.8) / cols), [new THREE.Color('#ffffff')]);
  for (const s of [-1, 1]) box(mesh, at(s * (length / 2 - 0.3), depth - 0.2, g + CANOPY_HEIGHT / 2), new THREE.Vector3(0.14, CANOPY_HEIGHT, 0.14), yaw, LINK_STEEL);
  // The pylon stands past the canopy's right end, broad faces up and down the street.
  const pylon = at(length / 2 + 0.9, depth - 0.5, g + 2.3);
  box(mesh, pylon, new THREE.Vector3(0.3, 4.6, 0.9), yaw, LINK_GREY);
  for (const s of [-1, 1]) {
    const fx = right.x * s, fz = right.z * s;
    const face = pylon.clone().addScaledVector(right, s * 0.16);
    const bullet = face.clone().setY(g + 3.9);
    mesh.append(
      new THREE.CylinderGeometry(0.34, 0.34, 0.04, 20),
      new THREE.Matrix4().compose(bullet, new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(fx, 0, fz)), new THREE.Vector3(1, 1, 1)),
      LINK_GREEN,
    );
    faceText(mesh, '1', bullet.clone().addScaledVector(right, s * 0.03), fx, fz, 0.08, [new THREE.Color('#ffffff')]);
    stackedText(mesh, 'LINK', face.clone().setY(g + 3.3), fx, fz, 0.11, new THREE.Color('#ffffff'));
  }
}

/** Lights trim on a marquee's edges: bulbs read as a warm strip at toon-shader scale. */
const BULBS = new THREE.Color('#ffe9a8');

/**
 * A theatre's marquee projecting over the sidewalk above the doors, its name on the street face,
 * bulb strips along the top and bottom; and, where the real one has it, a vertical blade sign
 * above, its letters stacked and readable from both directions along the street.
 */
function theatreSigns(mesh: MeshData, terrain: Float32Array, f: VenueFront, look: Extract<VenueLook, { kind: 'theatre' }>) {
  const { right } = faceBasis(f.nx, f.nz);
  const yaw = Math.atan2(f.nx, f.nz);
  const board = new THREE.Color(look.board);
  const letters = new THREE.Color(look.letters);
  const g = sampleGrid(terrain, f.x + f.nx * 1.5, f.z + f.nz * 1.5);
  const depth = THREE.MathUtils.clamp(f.sidewalk - 0.6, 1.5, 3.2);
  const px = 0.2;
  const width = (look.marquee.length * 4 - 1) * px + 1.4;
  const height = 5 * px + 0.7;
  const bottom = g + 3.7;
  const at = (along: number, out: number, y: number) => new THREE.Vector3(f.x + right.x * along + f.nx * out, y, f.z + right.z * along + f.nz * out);
  box(mesh, at(0, depth / 2, bottom + height / 2), new THREE.Vector3(width, height, depth), yaw, board);
  faceText(mesh, look.marquee, at(0, depth + 0.01, bottom + height / 2), f.nx, f.nz, px, [letters]);
  for (const y of [bottom + 0.05, bottom + height - 0.05]) box(mesh, at(0, depth + 0.03, y), new THREE.Vector3(width, 0.1, 0.1), yaw, BULBS);
  for (const s of [-1, 1]) box(mesh, at(s * (width / 2 + 0.03), depth / 2, bottom + height - 0.05), new THREE.Vector3(0.1, 0.1, depth), yaw, BULBS);
  if (!look.blade) return;
  const bpx = look.bladePx ?? 0.28;
  const span = 3 * bpx + 1.0;
  const tall = look.blade.length * 6 * bpx + 0.8;
  const base = bottom + height + 0.8;
  const center = at(-width / 2 + 0.4, 0.3 + span / 2, base + tall / 2);
  box(mesh, center, new THREE.Vector3(0.36, tall, span), yaw, board);
  for (const y of [base + 0.05, base + tall - 0.05]) box(mesh, center.clone().setY(y), new THREE.Vector3(0.44, 0.1, span), yaw, BULBS);
  for (const s of [-1, 1]) {
    const face = center.clone().addScaledVector(right, s * 0.19).setY(base + tall - 0.4);
    stackedText(mesh, look.blade, face, right.x * s, right.z * s, bpx, letters);
  }
}

/**
 * A campus monument sign at the building line: a low slab with the company wordmark on its
 * street face in the brand's colours (one per letter for Google), the same on the back.
 */
function campusSign(mesh: MeshData, terrain: Float32Array, f: VenueFront, text: string, colors: string[], base: string) {
  const yaw = Math.atan2(f.nx, f.nz);
  const px = 0.26;
  const width = (text.length * 4 - 1) * px + 1.2;
  const height = 5 * px + 0.7;
  const x = f.x + f.nx * 0.5, z = f.z + f.nz * 0.5;
  const g = sampleGrid(terrain, x, z);
  const center = new THREE.Vector3(x, g + height / 2, z);
  box(mesh, center, new THREE.Vector3(width, height + 0.3, 0.5), yaw, new THREE.Color(base));
  const tint = colors.map((c) => new THREE.Color(c));
  faceText(mesh, text, center.clone().add(new THREE.Vector3(f.nx * 0.26, 0.1, f.nz * 0.26)), f.nx, f.nz, px, tint);
  faceText(mesh, text, center.clone().add(new THREE.Vector3(-f.nx * 0.26, 0.1, -f.nz * 0.26)), -f.nx, -f.nz, px, tint);
}

export function buildLandmarks(
  terrain: Float32Array,
  rings: { ring: Ring; tags: Tags }[],
  monorailLines: [number, number][][],
  canStand: (x: number, z: number) => boolean,
  pioneer: { pergola: Ring | null; totems: [number, number][] },
  poolRings: PoolRing[],
  park: ParkLandmarks,
  north: NorthSites,
  /** Landmarks that light themselves through the building shader (the troll's baked light), and 3DEP bare earth. */
  lit: { mesh: MeshData; dem: (x: number, z: number) => number },
): LandmarkResult {
  const mesh = new MeshData();
  const names: string[] = [];

  const [sx, sz] = at(-122.349277, 47.620506);
  spaceNeedle(mesh, sx, sz, sampleGrid(terrain, sx, sz));
  names.push('Space Needle');

  const [wx, wz] = at(-122.342549, 47.606213);
  greatWheel(mesh, wx, wz);
  names.push('Seattle Great Wheel');

  const tracks = monorail(mesh, monorailLines, terrain, canStand);
  names.push('Seattle Center Monorail');

  // Sinks the bowl into the terrain (only paths cross it; nothing built so far stands there).
  internationalFountain(mesh, terrain, FOUNTAIN_X, FOUNTAIN_Z);
  names.push('International Fountain');

  if (park.conservatory) {
    conservatory(mesh, park.conservatory, terrain);
    names.push('Volunteer Park Conservatory');
  }
  if (park.waterTower) {
    waterTower(mesh, park.waterTower, terrain);
    names.push('Volunteer Park Water Tower');
  }
  if (park.blackSun) {
    const [bx, bz] = park.blackSun;
    blackSun(mesh, bx, bz, sampleGrid(terrain, bx, bz), [sx, sz]);
    names.push('Black Sun');
  }
  if (park.chapel) {
    chapel(mesh, park.chapel, terrain);
    names.push('Chapel of St. Ignatius');
  }
  if (park.cemetery) {
    headstones(mesh, park.cemetery, terrain, canStand);
    names.push('Lake View headstones');
  }
  japaneseGardenGate(mesh, GARDEN_GATE_X, GARDEN_GATE_Z, sampleGrid(terrain, GARDEN_GATE_X, GARDEN_GATE_Z), GARDEN_GATE_YAW);
  names.push('Japanese Garden gate');

  const railed = piers(mesh, rings, terrain, canStand);
  names.push(`waterfront piers (${Math.round(railed)} m of guardrail)`);

  if (pioneer.pergola) { pergola(mesh, pioneer.pergola, terrain); names.push('Pioneer Square Pergola'); }
  for (const [tx, tz] of pioneer.totems) totemPole(mesh, tx, tz, sampleGrid(terrain, tx, tz));
  if (pioneer.totems.length) names.push(`${pioneer.totems.length} totem poles`);
  pools(mesh, poolRings, terrain);
  names.push(`${poolRings.length} pools`);

  // North of the Ship Canal. Every site is gated on AREA, so the old map builds unchanged until
  // the fetch and the terrain reach these places; a missing outline skips only its own builder.
  const ringInside = (ring: Ring) => {
    let x = 0, z = 0;
    for (const p of ring) { x += p[0]; z += p[1]; }
    return inArea(x / ring.length, z / ring.length);
  };
  if (inArea(north.troll.x, north.troll.z)) { fremontTroll(lit.mesh, terrain, lit.dem, north.troll); names.push('Fremont Troll'); }
  if (inArea(north.lenin[0], north.lenin[1])) { leninStatue(mesh, terrain, north.lenin[0], north.lenin[1]); names.push('Lenin statue'); }
  if (inArea(north.rocket[0], north.rocket[1])) { fremontRocket(mesh, terrain, north.rocket[0], north.rocket[1]); names.push('Fremont Rocket'); }
  if (inArea(north.interurban[0], north.interurban[1])) { interurban(mesh, terrain, north.interurban[0], north.interurban[1]); names.push('Waiting for the Interurban'); }
  if (north.gasWorks && ringInside(north.gasWorks)) {
    gasWorks(mesh, terrain);
    greatMound(mesh, terrain);
    names.push('Gas Works towers', 'Great Mound');
  }
  if (north.suzzallo && ringInside(north.suzzallo.outer)) {
    suzzallo(mesh, terrain, north.suzzallo.outer, north.suzzallo.inner);
    names.push('Suzzallo Library');
  }
  if (north.redSquare && ringInside(north.redSquare)) { redSquare(mesh, terrain, north.redSquare); names.push('Red Square'); }
  if (north.drumheller && ringInside(north.drumheller)) { drumhellerFountain(mesh, terrain, north.drumheller); names.push('Drumheller Fountain'); }
  if (inArea(north.husky[0], north.husky[1])) { huskyStadium(mesh, terrain, north.husky[0], north.husky[1]); names.push('Husky Stadium'); }
  if (north.fremont && inArea(north.fremont.piers[0].x, north.fremont.piers[0].z)) {
    fremontBridgeLook(mesh, north.fremont);
    names.push('Fremont Bridge bascule');
  }
  if (north.montlake && inArea(north.montlake.piers[0].x, north.montlake.piers[0].z)) {
    montlakeBridgeLook(mesh, north.montlake);
    names.push('Montlake Bridge towers');
  }
  for (const front of north.fronts) {
    const { look } = front;
    if (look.kind === 'link') linkEntrance(mesh, terrain, front, look.station);
    else if (look.kind === 'theatre') theatreSigns(mesh, terrain, front, look);
    else campusSign(mesh, terrain, front, look.text, look.colors, look.base);
    names.push(`${front.name} (${look.kind})`);
  }
  const round = (v: number) => Math.round(v * 100) / 100;
  return { mesh, names, monorail: tracks.map((t) => t.flatMap((p) => [round(p.x), round(p.y), round(p.z)])) };
}
