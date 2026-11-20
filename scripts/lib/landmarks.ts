/**
 * Hand-built landmarks. These are stylized, procedural reads of real places —
 * silhouettes and colors sampled from reference photos, no imported art.
 * Each is keyed to real coordinates so the city reads as Seattle from the road.
 */
import * as THREE from 'three';
import { CELL, COLS, MeshData, mulberry32, pointInRing, project, ROWS, sampleGrid, type Ring, type Tags, signedArea, SEABED, smoothstep, X0, Z0 } from './mapdata.ts';
import { PROMENADE } from './waterfront.ts';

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
};

function box(mesh: MeshData, center: THREE.Vector3, size: THREE.Vector3, yaw: number, color: THREE.Color) {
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
function rod(mesh: MeshData, a: THREE.Vector3, b: THREE.Vector3, radius: number, color: THREE.Color, segments = 6) {
  const dir = b.clone().sub(a);
  const len = dir.length();
  const geo = new THREE.CylinderGeometry(radius, radius, len, segments, 1, false);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  mesh.append(geo, new THREE.Matrix4().compose(a.clone().add(b).multiplyScalar(0.5), q, new THREE.Vector3(1, 1, 1)), color);
}

// ---------- Pike Place Market sign ----------
const NEON = new THREE.Color('#e3342c');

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
  const cols = text.length * 4 - 1;
  const box = new THREE.BoxGeometry(1, 1, 1);
  const m = new THREE.Matrix4();
  for (let row = 0; row < 5; row++) {
    let run = -1;
    for (let col = 0; col <= cols; col++) {
      const ch = Math.floor(col / 4);
      const glyph = FONT[text[ch]?.toUpperCase()] ?? FONT[' '];
      const lit = col < cols && col % 4 !== 3 && glyph[row][col % 4] === '1';
      if (lit && run < 0) run = col;
      if (!lit && run >= 0) {
        const center = origin.clone()
          .addScaledVector(basis.right, ((run + col) / 2) * px)
          .addScaledVector(basis.up, (4.5 - row) * px);
        m.compose(center, basis.q, new THREE.Vector3((col - run) * px * 0.96, px * 0.9, depth));
        mesh.append(box, m, color);
        run = -1;
      }
    }
  }
  return cols * px;
}

/**
 * "PUBLIC MARKET CENTER" in red neon on a black truss with the clock at its left,
 * standing on the Market roof at the foot of Pike Street and facing up Pike (`facing`).
 */
function pikePlaceSign(mesh: MeshData, x: number, z: number, ground: number, facing: THREE.Vector3) {
  const n = facing.clone().setY(0).normalize();
  const up = new THREE.Vector3(0, 1, 0);
  const right = new THREE.Vector3(n.z, 0, -n.x); // screen-right for a viewer looking at the sign
  const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, up, n));
  const basis = { right, up, q };
  const base = ground + 12.5;

  const bigPx = 0.5;
  const smallPx = 0.28;
  const bigW = ('PUBLIC MARKET'.length * 4 - 1) * bigPx;
  const centerW = ('CENTER'.length * 4 - 1) * smallPx;
  const clockR = 2.0;
  const total = clockR * 2 + 0.8 + bigW + 0.6 + centerW;
  const left = new THREE.Vector3(x, base, z).addScaledVector(right, -total / 2);

  // Truss: two chords, posts every ~2.4 m, legs down into the roof.
  const chordY = [base + 0.25, base + 3.2];
  for (const y of chordY) {
    const c = new THREE.Vector3(x, y, z).addScaledVector(n, -0.25);
    box(mesh, c, new THREE.Vector3(total + 0.4, 0.14, 0.14), Math.atan2(right.x, right.z) - Math.PI / 2, INK);
  }
  for (let t = 0; t <= total + 0.01; t += total / Math.round(total / 2.4)) {
    const p = left.clone().addScaledVector(right, t).addScaledVector(n, -0.25);
    rod(mesh, new THREE.Vector3(p.x, base - 6, p.z), new THREE.Vector3(p.x, base + 3.35, p.z), 0.07, INK, 4);
  }

  // Clock: red ring, white face, black hands.
  const clockC = left.clone().addScaledVector(right, clockR).add(new THREE.Vector3(0, 1.75, 0));
  const disc = (r: number, d: number, color: THREE.Color, offset: number) =>
    mesh.append(
      new THREE.CylinderGeometry(r, r, d, 28).rotateX(Math.PI / 2),
      new THREE.Matrix4().compose(clockC.clone().addScaledVector(n, offset), q, new THREE.Vector3(1, 1, 1)),
      color,
    );
  disc(clockR, 0.3, NEON, 0);
  disc(clockR * 0.84, 0.32, WHITE, 0.02);
  for (const [ang, len] of [[-1.05, 1.25], [0.6, 0.9]] as const) {
    const a = clockC.clone().addScaledVector(n, 0.2);
    const b = a.clone().addScaledVector(right, Math.sin(ang) * len).addScaledVector(up, Math.cos(ang) * len);
    rod(mesh, a, b, 0.06, INK, 4);
  }

  // Letters.
  const bigOrigin = left.clone().addScaledVector(right, clockR * 2 + 0.8).add(new THREE.Vector3(0, 0.5, 0));
  blockText(mesh, 'PUBLIC MARKET', bigOrigin, basis, bigPx, 0.22, NEON);
  const centerOrigin = bigOrigin.clone().addScaledVector(right, bigW + 0.6);
  blockText(mesh, 'CENTER', centerOrigin, basis, smallPx, 0.22, NEON);

  // "FARMERS MARKET" panel hung below on the facade.
  const fmPx = 0.24;
  const fmW = ('FARMERS MARKET'.length * 4 - 1) * fmPx;
  const panelC = new THREE.Vector3(x, base - 1.6, z).addScaledVector(n, 0.05);
  box(mesh, panelC, new THREE.Vector3(fmW + 0.8, 5 * fmPx + 0.5, 0.12), Math.atan2(right.x, right.z) - Math.PI / 2, WHITE);
  blockText(mesh, 'FARMERS MARKET', panelC.clone().addScaledVector(right, -fmW / 2).add(new THREE.Vector3(0, -2.5 * fmPx, 0)).addScaledVector(n, 0.1), basis, fmPx, 0.08, NEON);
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

/**
 * Seattle Center Monorail along its real OSM alignment, from Westlake Center through MoPOP to the
 * Seattle Center station. Each track is its own slender beam; columns stand every ~21 m where they're
 * clear of every roadway (so a beam simply spans an intersection), with one Y head under both
 * beams where the tracks run as a pair and a one-armed head where they split. Returns the beam
 * tops, one polyline per track, for the trains that run on them.
 */
function monorail(mesh: MeshData, lines: [number, number][][], terrain: Float32Array, canStand: (x: number, z: number) => boolean): THREE.Vector3[][] {
  const tracks = joinTracks(lines).map((l) => beamProfile(l, terrain)).filter((t) => t.length >= 2);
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
function piers(mesh: MeshData, piers: { ring: Ring; tags: Tags }[], terrain: Float32Array) {
  const deck = new THREE.Color('#a39b8d');
  const edge = new THREE.Color('#6e675c');
  const pile = new THREE.Color('#4a4038');
  for (const { ring, tags } of piers) {
    // Fixed piers meet the promenade at street level; floating docks ride just above the water.
    const floating = tags.floating === 'yes';
    const deckY = floating ? 1.5 : PROMENADE + 0.15;
    const footY = floating ? 0.3 : -2;
    const closed = ring.length >= 3 && Math.abs(signedArea(ring)) > 120;
    const edges: [number, number, number, number][] = [];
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
        edges.push([p.x, p.y, q.x, q.y]);
      }
    } else {
      // Open way: a deck strip along the pier's centerline.
      const half = Math.min(38, Math.max(9, (parseFloat(tags.width ?? '') || 30) / 2));
      const pts = ring;
      for (let i = 1; i < pts.length; i++) {
        const [ax, az] = pts[i - 1];
        const [bx, bz] = pts[i];
        const len = Math.hypot(bx - ax, bz - az) || 1;
        const nx = (-(bz - az) / len) * half;
        const nz = ((bx - ax) / len) * half;
        mesh.quad(
          mesh.vert(ax + nx, deckY, az + nz, deck), mesh.vert(bx + nx, deckY, bz + nz, deck),
          mesh.vert(bx - nx, deckY, bz - nz, deck), mesh.vert(ax - nx, deckY, az - nz, deck),
        );
        edges.push([ax + nx, az + nz, bx + nx, bz + nz], [bx - nx, bz - nz, ax - nx, az - nz]);
      }
    }
    // Fascia under the deck edge, and timber piles along it where the edge stands over water.
    for (const [ax, az, bx, bz] of edges) {
      // Edges resting on the promenade have no fascia: it would poke out of the paving.
      if (sampleGrid(terrain, (ax + bx) / 2, (az + bz) / 2) > deckY - 1) continue;
      mesh.quad(
        mesh.vert(ax, deckY, az, edge), mesh.vert(bx, deckY, bz, edge),
        mesh.vert(bx, deckY - 0.7, bz, edge), mesh.vert(ax, deckY - 0.7, az, edge),
      );
      if (floating) continue;
      const len = Math.hypot(bx - ax, bz - az);
      for (let d = PILE_SPACING / 2; d < len; d += PILE_SPACING) {
        const px = ax + ((bx - ax) * d) / len, pz = az + ((bz - az) * d) / len;
        if (sampleGrid(terrain, px, pz) > 0.5) continue;
        rod(mesh, new THREE.Vector3(px, footY, pz), new THREE.Vector3(px, deckY - 0.6, pz), 0.22, pile, 6);
      }
    }
  }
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
    // the widest platforms reach the footprint's edges and the lower ones sit inside it.
    name: 'Seattle Central Library',
    source: 'https://en.wikipedia.org/wiki/Seattle_Central_Library, https://www.oma.com/projects/seattle-central-library',
    way: 37056442,
    bearing: 58,
    replacesParts: true,
    diagrid: true,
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

export function buildLandmarks(
  terrain: Float32Array,
  rings: { ring: Ring; tags: Tags }[],
  pike: PikeCorner,
  monorailLines: [number, number][][],
  canStand: (x: number, z: number) => boolean,
  pioneer: { pergola: Ring | null; totems: [number, number][] },
  poolRings: PoolRing[],
  park: ParkLandmarks,
): LandmarkResult {
  const mesh = new MeshData();
  const names: string[] = [];

  const [sx, sz] = at(-122.349277, 47.620506);
  spaceNeedle(mesh, sx, sz, sampleGrid(terrain, sx, sz));
  names.push('Space Needle');

  const [wx, wz] = at(-122.342549, 47.606213);
  greatWheel(mesh, wx, wz);
  names.push('Seattle Great Wheel');

  // The sign stands on the Market roof just across Pike Place from the foot of Pike Street.
  const sx2 = pike.x - pike.dx * 9;
  const sz2 = pike.z - pike.dz * 9;
  pikePlaceSign(mesh, sx2, sz2, sampleGrid(terrain, pike.x, pike.z), new THREE.Vector3(pike.dx, 0, pike.dz));
  names.push('Pike Place Market sign');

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

  piers(mesh, rings, terrain);
  names.push('waterfront piers');

  if (pioneer.pergola) { pergola(mesh, pioneer.pergola, terrain); names.push('Pioneer Square Pergola'); }
  for (const [tx, tz] of pioneer.totems) totemPole(mesh, tx, tz, sampleGrid(terrain, tx, tz));
  if (pioneer.totems.length) names.push(`${pioneer.totems.length} totem poles`);
  pools(mesh, poolRings, terrain);
  names.push(`${poolRings.length} pools`);
  const round = (v: number) => Math.round(v * 100) / 100;
  return { mesh, names, monorail: tracks.map((t) => t.flatMap((p) => [round(p.x), round(p.y), round(p.z)])) };
}
