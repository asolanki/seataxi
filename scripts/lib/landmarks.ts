/**
 * Hand-built landmarks. These are stylized, procedural reads of real places —
 * silhouettes and colors sampled from reference photos, no imported art.
 * Each is keyed to real coordinates so the city reads as Seattle from the road.
 */
import * as THREE from 'three';
import { MeshData, project, sampleGrid, type OsmWay, type Ring, type Tags, signedArea, SEABED } from './mapdata.ts';

const STEEL = new THREE.Color('#dde1e4');
const WHITE = new THREE.Color('#f2f2ee');
const INK = new THREE.Color('#1d2226');
const RED = new THREE.Color('#b3222a');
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

/** Emit a text plane centered on (cx,cy,cz) facing `normal`, at `px` meters per pixel. */
function pixelText(
  mesh: MeshData,
  text: string,
  cx: number,
  cy: number,
  cz: number,
  yaw: number,
  px: number,
  color: THREE.Color,
) {
  const width = (text.length * 4 - 1) * px;
  const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
  const n = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));
  const origin = new THREE.Vector3(cx, cy, cz);
  const at = (px0: number, py0: number) =>
    origin.clone()
      .addScaledVector(right, px0 * px - width / 2)
      .addScaledVector(new THREE.Vector3(0, 1, 0), -py0 * px + (5 * px) / 2)
      .addScaledVector(n, 0.0);
  for (let ch = 0; ch < text.length; ch++) {
    const glyph = FONT[text[ch].toUpperCase()] ?? FONT[' '];
    for (let row = 0; row < 5; row++) {
      for (let col = 0; col < 3; col++) {
        if (glyph[row][col] !== '1') continue;
        const x0 = ch * 4 + col;
        const a = mesh.vert(...at(x0, row).toArray(), color);
        const b = mesh.vert(...at(x0 + 1, row).toArray(), color);
        const c = mesh.vert(...at(x0 + 1, row + 1).toArray(), color);
        const d = mesh.vert(...at(x0, row + 1).toArray(), color);
        mesh.quad(a, b, c, d);
      }
    }
  }
}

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
function pikePlaceSign(mesh: MeshData, x: number, z: number, ground: number) {
  const yaw = Math.PI / 2; // faces east, down Pike toward 1st Ave — the postcard approach
  const panelY = ground + 11.5; // clears the Market arcade roofs from every approach
  const width = 15;
  const height = 2.05;
  const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
  const n = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));
  const c = new THREE.Vector3(x, panelY, z);

  // Steel frame: two posts and a header beam.
  for (const s of [-1, 1]) {
    const p = c.clone().addScaledVector(right, (s * width) / 2.4).addScaledVector(n, 0.9);
    rod(mesh, new THREE.Vector3(p.x, ground, p.z), new THREE.Vector3(p.x, panelY + 3.6, p.z), 0.11, INK);
  }
  box(mesh, c.clone().addScaledVector(new THREE.Vector3(0, 1, 0), height / 2 + 0.35).addScaledVector(n, 0.9), new THREE.Vector3(width * 0.86, 0.16, 0.16), yaw, INK);

  // Panel + lettering on both faces.
  box(mesh, c, new THREE.Vector3(width, height, 0.28), yaw, RED);
  for (const side of [1, -1]) {
    pixelText(
      mesh,
      'PUBLIC MARKET CENTER',
      x + n.x * 0.22 * side,
      panelY - 0.25,
      z + n.z * 0.22 * side,
      side > 0 ? yaw : yaw + Math.PI,
      0.2,
      WHITE,
    );
  }

  // Clock above the panel.
  const clockY = panelY + height / 2 + 2.4;
  const clock = new THREE.Mesh();
  void clock;
  frustum(mesh, x, z, clockY - 0.35, clockY + 0.35, 1.25, 1.25, WHITE, 24);
  const faceGeo = new THREE.CylinderGeometry(1.1, 1.1, 0.06, 24);
  for (const side of [1, -1]) {
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);
    const dir = side > 0 ? yaw : yaw + Math.PI;
    const m = new THREE.Matrix4().compose(
      c.clone().add(new THREE.Vector3(0, clockY - panelY, 0)).addScaledVector(n, 0.34 * side),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), dir).multiply(q.clone().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2)),
      new THREE.Vector3(1, 1, 1),
    );
    mesh.append(faceGeo, m, WHITE);
  }
  // Hands at ten past ten.
  for (const [ang, len] of [[-1.05, 0.75], [0.5, 0.55]] as const) {
    const a = c.clone().add(new THREE.Vector3(0, clockY - panelY, 0)).addScaledVector(n, 0.4);
    const b = a.clone().addScaledVector(right, Math.sin(ang) * len).add(new THREE.Vector3(0, Math.cos(ang) * len, 0));
    rod(mesh, a, b, 0.05, INK, 5);
  }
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
function monorail(mesh: MeshData, points: [number, number][], terrain: Float32Array) {
  const deck = 8.4;
  const beamColor = new THREE.Color('#cfd3d4');
  const stripe = new THREE.Color('#2f6f9f');
  for (let i = 1; i < points.length; i++) {
    const [ax, az] = points[i - 1];
    const [bx, bz] = points[i];
    const len = Math.hypot(bx - ax, bz - az);
    const yaw = Math.atan2(bx - ax, bz - az);
    const mid = new THREE.Vector3((ax + bx) / 2, sampleGrid(terrain, ax, az) + deck, (az + bz) / 2);
    box(mesh, mid, new THREE.Vector3(3.4, 1.5, len + 0.4), yaw, beamColor);
    box(mesh, mid.clone().add(new THREE.Vector3(0, -0.9, 0)), new THREE.Vector3(3.5, 0.5, len + 0.4), yaw, stripe);
    // Columns every ~28 m.
    const n = Math.max(1, Math.round(len / 28));
    for (let k = 0; k < n; k++) {
      const t = (k + 0.5) / n;
      const px = ax + (bx - ax) * t;
      const pz = az + (bz - az) * t;
      const g = sampleGrid(terrain, px, pz);
      if (g < SEABED + 0.5) continue;
      rod(mesh, new THREE.Vector3(px, g, pz), new THREE.Vector3(px, sampleGrid(terrain, ax, az) + deck - 0.7, pz), 0.7, beamColor, 8);
    }
  }
  // Stations: a glazed hall at each end.
  for (const [px, pz] of [points[0], points[points.length - 1]]) {
    const g = sampleGrid(terrain, px, pz);
    box(mesh, new THREE.Vector3(px, g + 9, pz), new THREE.Vector3(16, 7, 30), 0.35, new THREE.Color('#b9c4c8'));
    box(mesh, new THREE.Vector3(px, g + 13.2, pz), new THREE.Vector3(17, 1.4, 31), 0.35, beamColor);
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

// ---------- registry ----------
const at = (lon: number, lat: number) => project(lon, lat);

export interface LandmarkResult { mesh: MeshData; names: string[] }

/** Everything that must not be auto-extruded from OSM because we build it by hand. */
export const LANDMARK_BUILDING_NAMES = ['Space Needle'];

export function buildLandmarks(
  terrain: Float32Array,
  nodes: Map<number, [number, number]>,
  ways: OsmWay[],
  rings: { ring: Ring; tags: Tags }[],
): LandmarkResult {
  const mesh = new MeshData();
  const names: string[] = [];

  const [sx, sz] = at(-122.349277, 47.620506);
  spaceNeedle(mesh, sx, sz, sampleGrid(terrain, sx, sz));
  names.push('Space Needle');

  const [wx, wz] = at(-122.342549, 47.606213);
  greatWheel(mesh, wx, wz, -3);
  names.push('Seattle Great Wheel');

  const [px, pz] = at(-122.34142, 47.60918); // where Pike St dead-ends into Pike Place
  pikePlaceSign(mesh, px, pz, sampleGrid(terrain, px, pz));
  names.push('Pike Place Market sign');

  const monorailPts = [
    at(-122.33747, 47.61137),
    at(-122.34180, 47.61460),
    at(-122.34600, 47.61760),
    at(-122.34900, 47.62020),
    at(-122.35095, 47.62168),
  ];
  monorail(mesh, monorailPts, terrain);
  names.push('Seattle Center Monorail');

  piers(mesh, rings, terrain);
  names.push('waterfront piers');

  void nodes;
  void ways;
  return { mesh, names };
}
