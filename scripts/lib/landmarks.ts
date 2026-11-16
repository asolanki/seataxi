/**
 * Hand-built landmarks. These are stylized, procedural reads of real places —
 * silhouettes and colors sampled from reference photos, no imported art.
 * Each is keyed to real coordinates so the city reads as Seattle from the road.
 */
import * as THREE from 'three';
import { MeshData, project, sampleGrid, type Ring, type Tags, signedArea, SEABED } from './mapdata.ts';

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
function blockText(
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
function greatWheel(mesh: MeshData, x: number, z: number, water: number) {
  const deckY = Math.max(water, 0) + 3.2;
  const hubY = deckY + 30;
  const radius = 26;
  const yaw = 0.35;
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
function spaceNeedle(mesh: MeshData, x: number, z: number, ground: number) {
  // 184 m total: legs to 60 m, shaft to the saucer at 148 m, spire to the top.
  const top = ground + 184;
  const shaftTop = ground + 148;
  const legTop = ground + 60;
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2 + 0.4;
    const foot = new THREE.Vector3(x + Math.cos(a) * 16, ground + 1, z + Math.sin(a) * 16);
    const knee = new THREE.Vector3(x + Math.cos(a) * 4.2, legTop, z + Math.sin(a) * 4.2);
    rod(mesh, foot, knee, 1.4, STEEL, 8);
    const sibling = (i + 1) % 3;
    rod(
      mesh,
      foot,
      new THREE.Vector3(x + Math.cos((sibling / 3) * Math.PI * 2 + 0.4) * 8, ground + 30, z + Math.sin((sibling / 3) * Math.PI * 2 + 0.4) * 8),
      0.55,
      STEEL,
      6,
    );
  }
  frustum(mesh, x, z, legTop, shaftTop, 3.6, 2.9, STEEL, 20);
  // Saucer: flared rim, gold observation band, tapering back to the spire.
  frustum(mesh, x, z, shaftTop, shaftTop + 3, 6.5, 17, STEEL, 28);
  frustum(mesh, x, z, shaftTop + 3, shaftTop + 7.5, 17, 17.6, GOLD, 28);
  frustum(mesh, x, z, shaftTop + 7.5, shaftTop + 12, 17.6, 11, STEEL, 28);
  frustum(mesh, x, z, shaftTop + 12, shaftTop + 20, 11, 3.4, STEEL, 24);
  frustum(mesh, x, z, shaftTop + 20, top - ground + ground, 1.8, 0.15, STEEL, 10);
  // Ground-level pavilion.
  frustum(mesh, x, z, ground, ground + 4.5, 15, 13, new THREE.Color('#cfd6d8'), 16);
}

// ---------- monorail ----------
/**
 * Seattle Center Monorail along its real OSM alignment. The guideway is resampled every
 * 12 m and held a constant height above the street; columns only stand where they're clear
 * of every roadway, so the beam simply spans over intersections.
 */
function monorail(mesh: MeshData, line: [number, number][], terrain: Float32Array, canStand: (x: number, z: number) => boolean) {
  const DECK = 9;
  const STEP = 12;
  const beamColor = new THREE.Color('#cfd3d4');
  const stripe = new THREE.Color('#2f6f9f');
  const pts: THREE.Vector3[] = [];
  for (let i = 1; i < line.length; i++) {
    const [ax, az] = line[i - 1];
    const [bx, bz] = line[i];
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / STEP));
    for (let k = i === 1 ? 0 : 1; k <= n; k++) {
      const x = ax + ((bx - ax) * k) / n;
      const z = az + ((bz - az) * k) / n;
      pts.push(new THREE.Vector3(x, sampleGrid(terrain, x, z) + DECK, z));
    }
  }
  // Smooth the deck profile so the beam glides instead of following every bump.
  for (let pass = 0; pass < 4; pass++) for (let i = 1; i < pts.length - 1; i++) pts[i].y = (pts[i - 1].y + 2 * pts[i].y + pts[i + 1].y) / 4;
  const segment = (a: THREE.Vector3, b: THREE.Vector3, w: number, h: number, drop: number, color: THREE.Color) => {
    const dir = b.clone().sub(a);
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir.clone().normalize());
    const c = a.clone().add(b).multiplyScalar(0.5).add(new THREE.Vector3(0, -drop, 0));
    mesh.append(new THREE.BoxGeometry(w, h, dir.length() + 0.3), new THREE.Matrix4().compose(c, q, new THREE.Vector3(1, 1, 1)), color);
  };
  let sinceColumn = 99;
  for (let i = 1; i < pts.length; i++) {
    segment(pts[i - 1], pts[i], 3.4, 1.5, 0, beamColor);
    segment(pts[i - 1], pts[i], 3.5, 0.5, 0.9, stripe);
    sinceColumn += STEP;
    const p = pts[i];
    if (sinceColumn >= 30 && canStand(p.x, p.z)) {
      const g = sampleGrid(terrain, p.x, p.z);
      if (g > SEABED + 0.5) {
        rod(mesh, new THREE.Vector3(p.x, g, p.z), new THREE.Vector3(p.x, p.y - 0.7, p.z), 0.75, beamColor, 8);
        sinceColumn = 0;
      }
    }
  }
  // Stations: an elevated glazed hall at each end, clear of the street below.
  for (const p of [pts[0], pts[pts.length - 1]]) {
    const yaw = Math.atan2(pts[1].x - pts[0].x, pts[1].z - pts[0].z);
    box(mesh, new THREE.Vector3(p.x, p.y + 2.6, p.z), new THREE.Vector3(14, 6, 28), yaw, new THREE.Color('#b9c4c8'));
    box(mesh, new THREE.Vector3(p.x, p.y + 6.2, p.z), new THREE.Vector3(15, 1.2, 29), yaw, beamColor);
  }
}

// ---------- piers ----------
function piers(mesh: MeshData, piers: { ring: Ring; tags: Tags }[], terrain: Float32Array) {
  const deck = new THREE.Color('#8f8577');
  const edge = new THREE.Color('#6e675c');
  const DECK_Y = 2.6;
  for (const { ring, tags } of piers) {
    const closed = ring.length >= 3 && Math.abs(signedArea(ring)) > 120;
    if (closed) {
      const contour = (signedArea(ring) < 0 ? ring : ring.slice().reverse()).map(([x, z]) => new THREE.Vector2(x, z));
      const base = contour.map((p) => mesh.vert(p.x, DECK_Y, p.y, deck));
      for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(contour, [])) {
        const [pa, pb, pc] = [contour[a], contour[b], contour[c]];
        const up = (pb.y - pa.y) * (pc.x - pa.x) - (pb.x - pa.x) * (pc.y - pa.y);
        if (up >= 0) mesh.tri(base[a], base[b], base[c]);
        else mesh.tri(base[a], base[c], base[b]);
      }
      for (let i = 0; i < contour.length; i++) {
        const p = contour[i];
        const q = contour[(i + 1) % contour.length];
        mesh.quad(
          mesh.vert(p.x, DECK_Y, p.y, edge), mesh.vert(q.x, DECK_Y, q.y, edge),
          mesh.vert(q.x, -2, q.y, edge), mesh.vert(p.x, -2, p.y, edge),
        );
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
          mesh.vert(ax + nx, DECK_Y, az + nz, deck), mesh.vert(bx + nx, DECK_Y, bz + nz, deck),
          mesh.vert(bx - nx, DECK_Y, bz - nz, deck), mesh.vert(ax - nx, DECK_Y, az - nz, deck),
        );
        for (const s of [1, -1]) {
          mesh.quad(
            mesh.vert(ax + nx * s, DECK_Y, az + nz * s, edge), mesh.vert(bx + nx * s, DECK_Y, bz + nz * s, edge),
            mesh.vert(bx + nx * s, -2, bz + nz * s, edge), mesh.vert(ax + nx * s, -2, az + nz * s, edge),
          );
        }
      }
    }
  }
  void terrain;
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

// ---------- registry ----------
const at = (lon: number, lat: number) => project(lon, lat);

export interface LandmarkResult { mesh: MeshData; names: string[] }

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

export function buildLandmarks(
  terrain: Float32Array,
  rings: { ring: Ring; tags: Tags }[],
  pike: PikeCorner,
  monorailLines: [number, number][][],
  canStand: (x: number, z: number) => boolean,
): LandmarkResult {
  const mesh = new MeshData();
  const names: string[] = [];

  const [sx, sz] = at(-122.349277, 47.620506);
  spaceNeedle(mesh, sx, sz, sampleGrid(terrain, sx, sz));
  names.push('Space Needle');

  const [wx, wz] = at(-122.342549, 47.606213);
  greatWheel(mesh, wx, wz, -3);
  names.push('Seattle Great Wheel');

  // The sign stands on the Market roof just across Pike Place from the foot of Pike Street.
  const sx2 = pike.x - pike.dx * 9;
  const sz2 = pike.z - pike.dz * 9;
  pikePlaceSign(mesh, sx2, sz2, sampleGrid(terrain, pike.x, pike.z), new THREE.Vector3(pike.dx, 0, pike.dz));
  names.push('Pike Place Market sign');

  for (const line of monorailLines) if (line.length >= 2) monorail(mesh, line, terrain, canStand);
  names.push('Seattle Center Monorail');

  piers(mesh, rings, terrain);
  names.push('waterfront piers');
  return { mesh, names };
}
