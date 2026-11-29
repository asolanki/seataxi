/**
 * Lumen Field and T-Mobile Park: the two SoDo stadiums on the I-90 exit streets, inside the core
 * map since it grew south to S Lander St. OSM extrusion would leave them as plain blocks
 * (T-Mobile Park's `building:part`s) or nothing at all (the relations' outer rings are not
 * buildings). Both are built here, on the core terrain, as one deferred region layer,
 * 'stadiums', which also collides and draws to 8 km; the core building pass and the far field
 * skip every OSM building on their sites.
 *
 * Footprints: OSM, simplified to 0.5 m (relation 2305831 Lumen Field: outer ways 172697827 +
 * 390277267, field opening 172697828, roofs 635152550/635152551, Event Center way 25791508;
 * relation 3008332 T-Mobile Park: outer way 226281211, parked roof way 1451834522, infield
 * 158755976 and pitcher's mound 158756587 for home plate and the line to centre field).
 * Shapes and heights: the sources cited at each builder. Colours: Wikimedia Commons photos.
 */
import * as THREE from 'three';
import { blockText, box, rod } from './landmarks.ts';
import { MeshData, pointInRing, project, smoothstep, type Ring } from './mapdata.ts';

type LonLat = [number, number][];
const ring = (pts: LonLat): Ring => pts.map(([lon, lat]) => project(lon, lat));
const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
const C = (hex: string) => new THREE.Color(hex);

// ---------- footprints (OSM) ----------
const LUMEN_OUTER = ring([[-122.3322490, 47.5962696], [-122.3324631, 47.5962034], [-122.3326613, 47.5961180], [-122.3328399, 47.5960151], [-122.3329957, 47.5958968], [-122.3331259, 47.5957652], [-122.3331625, 47.5956765], [-122.3331558, 47.5945773], [-122.3330406, 47.5944550], [-122.3329038, 47.5943433], [-122.3327475, 47.5942440], [-122.3325740, 47.5941585], [-122.3323862, 47.5940882], [-122.3321869, 47.5940341], [-122.3319792, 47.5939972], [-122.3317663, 47.5939780], [-122.3315515, 47.5939768], [-122.3313381, 47.5939935], [-122.3313257, 47.5939956], [-122.3313114, 47.5940474], [-122.3311295, 47.5940280], [-122.3309288, 47.5940798], [-122.3307392, 47.5941479], [-122.3305637, 47.5942314], [-122.3304048, 47.5943289], [-122.3302652, 47.5944390], [-122.3301659, 47.5947215], [-122.3301247, 47.5949599], [-122.3301161, 47.5950099], [-122.3301168, 47.5953002], [-122.3301678, 47.5955885], [-122.3302694, 47.5958703], [-122.3303795, 47.5959621], [-122.3305064, 47.5960480], [-122.3306463, 47.5961244], [-122.3307975, 47.5961905], [-122.3310215, 47.5962633], [-122.3310209, 47.5960933], [-122.3311342, 47.5960929], [-122.3312268, 47.5962810], [-122.3320315, 47.5962828], [-122.3321313, 47.5960890], [-122.3322504, 47.5960885]]);
const LUMEN_OPENING = ring([[-122.3320205, 47.5946091], [-122.3316833, 47.5945849], [-122.3314572, 47.5945896], [-122.3312333, 47.5946110], [-122.3312268, 47.5945888], [-122.3311810, 47.5945811], [-122.3311140, 47.5948567], [-122.3310895, 47.5951356], [-122.3311077, 47.5954146], [-122.3311686, 47.5956909], [-122.3313211, 47.5957106], [-122.3316304, 47.5957264], [-122.3317856, 47.5957225], [-122.3320923, 47.5956912], [-122.3321320, 47.5955340], [-122.3321580, 47.5953750], [-122.3321704, 47.5952152], [-122.3321690, 47.5950553], [-122.3321540, 47.5948956], [-122.3321253, 47.5947368], [-122.3320831, 47.5945794], [-122.3320260, 47.5945868]]);
const LUMEN_ROOFS = [
  ring([[-122.3323947, 47.5961538], [-122.3324524, 47.5961538], [-122.3325771, 47.5960923], [-122.3327474, 47.5960039], [-122.3328610, 47.5959203], [-122.3329928, 47.5957441], [-122.3330679, 47.5955840], [-122.3331296, 47.5953896], [-122.3331596, 47.5952033], [-122.3331590, 47.5950947], [-122.3331055, 47.5948442], [-122.3330049, 47.5946046], [-122.3328694, 47.5944065], [-122.3327487, 47.5943142], [-122.3326835, 47.5942757], [-122.3324041, 47.5941433], [-122.3323592, 47.5947180], [-122.3323405, 47.5951447], [-122.3323533, 47.5955838]]),
  ring([[-122.3308723, 47.5941499], [-122.3309416, 47.5951743], [-122.3309362, 47.5955787], [-122.3308974, 47.5961547], [-122.3308373, 47.5961586], [-122.3306197, 47.5960547], [-122.3305372, 47.5960071], [-122.3304025, 47.5959100], [-122.3302979, 47.5957617], [-122.3302174, 47.5955917], [-122.3301300, 47.5953573], [-122.3301168, 47.5953002], [-122.3301161, 47.5950099], [-122.3301571, 47.5948465], [-122.3302120, 47.5947108], [-122.3304105, 47.5943907], [-122.3305822, 47.5942785], [-122.3308197, 47.5941654]]),
];
const EVENT_CENTER = ring([[-122.3317231, 47.5925344], [-122.3329590, 47.5925460], [-122.3329848, 47.5940568], [-122.3327334, 47.5940081], [-122.3313668, 47.5938467]]);
/** Centre of the OSM pitch (way 174251770, axis-aligned north-south like the bowl around it). */
const LUMEN_CENTRE = project(-122.3316317, 47.5951489);

const TMP_OUTER = ring([[-122.3308432, 47.5922800], [-122.3313819, 47.5904481], [-122.3336773, 47.5904517], [-122.3336777, 47.5904702], [-122.3337229, 47.5904589], [-122.3338186, 47.5904562], [-122.3339078, 47.5904796], [-122.3339452, 47.5905001], [-122.3339975, 47.5905542], [-122.3340130, 47.5906180], [-122.3339892, 47.5906805], [-122.3339301, 47.5907299], [-122.3339782, 47.5907300], [-122.3339753, 47.5921601], [-122.3337389, 47.5921599], [-122.3337397, 47.5917593], [-122.3337763, 47.5917593], [-122.3337764, 47.5917480], [-122.3336826, 47.5917229], [-122.3334511, 47.5920990], [-122.3333881, 47.5921194], [-122.3334093, 47.5921382], [-122.3332933, 47.5922000], [-122.3332307, 47.5921536], [-122.3331311, 47.5922127], [-122.3332557, 47.5922148], [-122.3332508, 47.5922711]]);
/** Home plate: 60.5 ft behind the mound's centre (way 158756587) on the line from the infield arc (way 158755976). */
const TMP_HOME = project(-122.3329095, 47.5911162);
/** Home plate to centre field, degrees clockwise from north, from the same two ways. */
const TMP_CF_BEARING = 49.84;
/** The parked roof's OSM bounds (way 1451834522): west/east lon, north/south lat. */
const TMP_ROOF_PARK = { west: project(-122.33161, 47.5922792)[0], east: project(-122.3301341, 47.5922792)[0], north: project(-122.33161, 47.5922792)[1], south: project(-122.33161, 47.5904109)[1] };

// ---------- colours (Wikimedia Commons / MKA / Seattle Times photos) ----------
const SALMON = C('#c39883'); // Lumen's salmon-coloured precast
const SALMON_DARK = C('#a87d6a');
const BRICK = C('#8a4a3a');
const BRICK_TMP = C('#93503d');
const STONE = C('#cdc4b2');
const GLASS = C('#4f6b7a');
const GLASS_EAST = C('#6f93a6'); // Lumen's east curtain wall toward the International District
const STOREFRONT = C('#33383c');
const LUMEN_SEAT = C('#2b4057');
const LUMEN_AISLE = C('#56677a');
const CONCRETE = C('#b7b1a6');
const CONCRETE_LIGHT = C('#cbc6bb');
const ROOF_BLUE = C('#2f4f7a'); // repainted blue in 2010
const ROOF_UNDER = C('#c9ced2');
const ARCH_WHITE = C('#e9edef');
const TURF = C('#3c7a43');
const TURF_DARK = C('#356c3b');
const END_ZONE = C('#1f2f4a');
const LINE = C('#f2f2ee');
const BOARD = C('#1b2227');
const BOARD_FRAME = C('#40474d');
const DISC_WHITE = C('#eeeeea');
const DISC_GOLD = C('#d7b13a');
const DISC_GREEN = C('#6ab04c');
const FLAG_BLUE = C('#1f3d7a');
const TMP_SEAT = C('#2f5a4a');
const TMP_AISLE = C('#55776a');
const TMP_STEEL = C('#4a6b60'); // the green-grey steel of the runways, frames and roof trusses
const TMP_STEEL_LIGHT = C('#6a887d');
const TMP_OPEN = C('#2c3a36'); // the open concourses behind the steel frame
const MEMBRANE = C('#b9bec0');
const MEMBRANE_UNDER = C('#8f979b');
const RUNWAY = C('#a9a59c');
const DIRT = C('#b07a4e');
const LAMP = C('#f4f0d8');
const MAGENTA = C('#e20074'); // T-Mobile magenta

// ---------- primitives ----------
/** One flat quad with its own four vertices: the region layer's normals stay crisp. */
function quad(mesh: MeshData, a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3, color: THREE.Color) {
  const i = mesh.vert(a.x, a.y, a.z, color);
  mesh.vert(b.x, b.y, b.z, color);
  mesh.vert(c.x, c.y, c.z, color);
  mesh.vert(d.x, d.y, d.z, color);
  mesh.quad(i, i + 1, i + 2, i + 3);
}

/** Box with its long side along (dx, dz). */
const yawAlong = (dx: number, dz: number) => Math.atan2(dx, dz) - Math.PI / 2;

/** Distance along a ray from `c` to the nearest (or farthest) crossing of `r`. */
function rayHit(c: [number, number], dx: number, dz: number, r: Ring, farthest: boolean): number {
  let best = farthest ? 0 : Infinity;
  for (let i = 0; i < r.length; i++) {
    const [ax, az] = r[i];
    const [bx, bz] = r[(i + 1) % r.length];
    const ex = bx - ax, ez = bz - az;
    const den = dx * ez - dz * ex;
    if (Math.abs(den) < 1e-9) continue;
    const t = ((ax - c[0]) * ez - (az - c[1]) * ex) / den;
    const s = ((ax - c[0]) * dz - (az - c[1]) * dx) / den;
    if (t > 0 && s >= 0 && s <= 1) best = farthest ? Math.max(best, t) : Math.min(best, t);
  }
  return best;
}

/** The two crossings of the line z = const with a ring, west to east (none: null). */
function spanAtZ(r: Ring, z: number): [number, number] | null {
  let x0 = Infinity, x1 = -Infinity;
  for (let i = 0; i < r.length; i++) {
    const [ax, az] = r[i];
    const [bx, bz] = r[(i + 1) % r.length];
    if ((az > z) === (bz > z)) continue;
    const x = ax + ((z - az) / (bz - az)) * (bx - ax);
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
  }
  return x1 > x0 ? [x0, x1] : null;
}

const bounds = (r: Ring) => {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const [x, z] of r) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
  return { x0, x1, z0, z1 };
};

/** Lowest and highest ground under a ring (edges sampled every ~4 m, plus its centroid). */
function groundRange(r: Ring, groundAt: (x: number, z: number) => number): { lo: number; hi: number } {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < r.length; i++) {
    const [ax, az] = r[i];
    const [bx, bz] = r[(i + 1) % r.length];
    const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 4));
    for (let k = 0; k < n; k++) {
      const g = groundAt(ax + ((bx - ax) * k) / n, az + ((bz - az) * k) / n);
      lo = Math.min(lo, g);
      hi = Math.max(hi, g);
    }
  }
  return { lo, hi };
}

// ---------- the seating bowl ----------
/** A stand cross-section: [t from the field edge (0) to the outer wall (1), metres above the field]. */
type Profile = [number, number][];

/** Blend profiles of equal length point by point. */
function blend(parts: [Profile, number][]): Profile {
  const total = parts.reduce((s, [, w]) => s + w, 0);
  return parts[0][0].map((_, k) => {
    let t = 0, h = 0;
    for (const [p, w] of parts) { t += (p[k][0] * w) / total; h += (p[k][1] * w) / total; }
    return [t, h] as [number, number];
  });
}

type Band = [number, number, THREE.Color]; // y0, y1 (Infinity: to the wall top), colour
interface BowlSpec {
  centre: [number, number];
  inner: Ring;
  outer: Ring;
  segments: number;
  field: number;
  base: number;
  profile(dx: number, dz: number): Profile;
  seat: THREE.Color;
  aisle: THREE.Color;
  /** Outer wall bands for a segment with outward normal (nx, nz). */
  facade(nx: number, nz: number, i: number): Band[];
  /** A round building the stands wrap behind (T-Mobile Park's home plate rotunda). */
  notch?: { x: number; z: number; r: number };
}

/**
 * Stands between the field edge and the outer wall, sampled on rays from the field centre: each
 * profile strip is seats when it rakes up, a riser when it stands, a concourse when it is flat.
 * Returns the field-edge points, for the turf.
 */
function bowl(mesh: MeshData, b: BowlSpec): [number, number][] {
  const rays = Array.from({ length: b.segments }, (_, i) => {
    const a = (i / b.segments) * Math.PI * 2;
    const dx = Math.cos(a), dz = Math.sin(a);
    const ri = rayHit(b.centre, dx, dz, b.inner, false);
    let ro = rayHit(b.centre, dx, dz, b.outer, true);
    if (b.notch) {
      const ox = b.centre[0] - b.notch.x, oz = b.centre[1] - b.notch.z;
      const half = dx * ox + dz * oz;
      const disc = half * half - (ox * ox + oz * oz - b.notch.r * b.notch.r);
      if (disc > 0 && -half - Math.sqrt(disc) > ri) ro = Math.min(ro, -half - Math.sqrt(disc) - 0.3);
    }
    return { dx, dz, ri, ro, prof: b.profile(dx, dz) };
  });
  const at = (r: (typeof rays)[number], k: number) => {
    const [t, h] = r.prof[k];
    const d = r.ri + (r.ro - r.ri) * t;
    return V(b.centre[0] + r.dx * d, b.field + h, b.centre[1] + r.dz * d);
  };
  for (let i = 0; i < b.segments; i++) {
    const r0 = rays[i], r1 = rays[(i + 1) % b.segments];
    const run = (r0.ro - r0.ri + r1.ro - r1.ri) / 2;
    for (let k = 0; k + 1 < r0.prof.length; k++) {
      const dt = (r0.prof[k + 1][0] - r0.prof[k][0] + r1.prof[k + 1][0] - r1.prof[k][0]) / 2;
      const dh = (r0.prof[k + 1][1] - r0.prof[k][1] + r1.prof[k + 1][1] - r1.prof[k][1]) / 2;
      const flat = dt * run;
      const last = k + 2 === r0.prof.length;
      const color = flat < 0.4 ? CONCRETE : last ? CONCRETE_LIGHT : dh / flat > 0.22 ? (i % 8 === 0 ? b.aisle : b.seat) : CONCRETE;
      quad(mesh, at(r0, k), at(r1, k), at(r1, k + 1), at(r0, k + 1), color);
    }
    // The outer wall, in bands from below the ground to each ray's own top.
    const top0 = b.field + r0.prof[r0.prof.length - 1][1];
    const top1 = b.field + r1.prof[r1.prof.length - 1][1];
    const p0 = at(r0, r0.prof.length - 1), p1 = at(r1, r1.prof.length - 1);
    let nx = p1.z - p0.z, nz = -(p1.x - p0.x);
    const nl = Math.hypot(nx, nz) || 1;
    nx /= nl; nz /= nl;
    if (nx * (p0.x - b.centre[0]) + nz * (p0.z - b.centre[1]) < 0) { nx = -nx; nz = -nz; }
    for (const [y0, y1, color] of b.facade(nx, nz, i)) {
      const a0 = Math.min(Math.max(y0, b.base), top0), c0 = Math.min(y1, top0);
      const a1 = Math.min(Math.max(y0, b.base), top1), c1 = Math.min(y1, top1);
      if (c0 - a0 < 0.05 && c1 - a1 < 0.05) continue;
      quad(mesh, V(p0.x, a0, p0.z), V(p1.x, a1, p1.z), V(p1.x, c1, p1.z), V(p0.x, c0, p0.z), color);
    }
  }
  return rays.map((r) => [b.centre[0] + r.dx * r.ri, b.centre[1] + r.dz * r.ri]);
}

/** A flat fan over a ring of points around `c`. */
function fan(mesh: MeshData, c: [number, number], pts: [number, number][], y: number, color: THREE.Color) {
  const ci = mesh.vert(c[0], y, c[1], color);
  const first = mesh.pos.length / 3;
  for (const [x, z] of pts) mesh.vert(x, y, z, color);
  for (let i = 0; i < pts.length; i++) mesh.tri(ci, first + i, first + ((i + 1) % pts.length));
}

/** Straight walls and a flat roof over a footprint, in bands. */
function hall(mesh: MeshData, r: Ring, base: number, bands: Band[], top: number, roof: THREE.Color) {
  for (let i = 0; i < r.length; i++) {
    const [ax, az] = r[i];
    const [bx, bz] = r[(i + 1) % r.length];
    for (const [y0, y1, color] of bands) {
      const lo = Math.max(y0, base), hi = Math.min(y1, top);
      if (hi > lo) quad(mesh, V(ax, lo, az), V(bx, lo, bz), V(bx, hi, bz), V(ax, hi, az), color);
    }
  }
  const cx = r.reduce((s, p) => s + p[0], 0) / r.length;
  const cz = r.reduce((s, p) => s + p[1], 0) / r.length;
  fan(mesh, [cx, cz], r, top, roof);
}

/** Text facing `n` (toward the viewer), centred on `c` at its baseline. */
function sign(mesh: MeshData, text: string, c: THREE.Vector3, n: THREE.Vector3, px: number, depth: number, color: THREE.Color): number {
  const up = V(0, 1, 0);
  const right = V(n.z, 0, -n.x);
  const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, up, n));
  const w = (text.length * 4 - 1) * px;
  return blockText(mesh, text, c.clone().addScaledVector(right, -w / 2), { right, up, q }, px, depth, color);
}

// ---------- Lumen Field ----------
/**
 * Lumen Field (2002, Ellerbe Becket with LMN): a U-shaped bowl open to the north, where the
 * 3,000-seat Hawks' Nest bleachers sit below a 13-storey tower carrying the vertical scoreboard;
 * two roof sections over the sideline stands (19,000 m², 70% of the seats) span 720 ft (219 m)
 * between concrete pylons at the north and south ends, each held by a truss arch that rises
 * 200 ft (61 m) over the field; the field itself is open. East side: a glass curtain wall; west
 * side partly red brick; salmon precast elsewhere; the roof painted blue since 2010. The Event
 * Center's exhibition halls adjoin the stadium's south plaza.
 * https://en.wikipedia.org/wiki/Lumen_Field (Design, Event Center)
 */
const LUMEN_ARCH_TOP = 61;
const LUMEN_ARCH_SPAN = 219.5; // 720 ft between the pylons
const LUMEN_PYLON = 42; // the arches spring from the pylon tops, level with the roof ends
const LUMEN_TOWER = 50; // 13 storeys
const LUMEN_EVENT_CENTER = 16; // the exhibition hall's flat roof: an estimate from aerial photos
const LUMEN_SIDE: Profile = [[0, 0], [0, 3], [0.3, 15], [0.34, 15], [0.34, 19], [0.4, 19], [0.84, 37], [0.9, 37], [1, 40]];
const LUMEN_SOUTH: Profile = [[0, 0], [0, 3], [0.3, 14], [0.34, 14], [0.34, 18], [0.42, 18], [0.86, 33], [0.92, 33], [1, 36]];
const LUMEN_NORTH: Profile = [[0, 0], [0, 2], [0.42, 15], [0.46, 15], [0.46, 9], [0.6, 9], [0.8, 9], [0.9, 9], [1, 10]];

function lumenField(mesh: MeshData, groundAt: (x: number, z: number) => number): string {
  const [cx, cz] = LUMEN_CENTRE;
  const fieldGround = groundRange(LUMEN_OPENING, groundAt);
  const outerGround = groundRange(LUMEN_OUTER, groundAt);
  const f = Math.max(fieldGround.hi, groundAt(cx, cz)) + 0.4;
  const base = outerGround.lo - 1.5;
  const edge = bowl(mesh, {
    centre: LUMEN_CENTRE,
    inner: LUMEN_OPENING,
    outer: LUMEN_OUTER,
    segments: 144,
    field: f,
    base,
    profile(_dx, dz) {
      const north = smoothstep(0.84, 0.93, -dz);
      const south = smoothstep(0.84, 0.93, dz);
      return blend([[LUMEN_SIDE, Math.max(0.001, 1 - north - south)], [LUMEN_NORTH, north], [LUMEN_SOUTH, south]]);
    },
    seat: LUMEN_SEAT,
    aisle: LUMEN_AISLE,
    facade(nx, _nz, i) {
      if (nx > 0.55) return [[-Infinity, f + 5, STOREFRONT], [f + 5, f + 34, GLASS_EAST], [f + 34, Infinity, SALMON]];
      if (nx < -0.55) return [[-Infinity, f + 5, STOREFRONT], [f + 5, f + 18, i % 3 === 0 ? SALMON_DARK : BRICK], [f + 18, f + 20, SALMON], [f + 20, f + 24, GLASS], [f + 24, Infinity, SALMON]];
      return [[-Infinity, f + 5, STOREFRONT], [f + 5, f + 12, SALMON], [f + 12, f + 16, GLASS], [f + 16, Infinity, SALMON]];
    },
  });
  fan(mesh, LUMEN_CENTRE, edge, f, TURF);
  // The football field: 120 x 53.3 yd, navy end zones, yard lines every 5 yd.
  const FL = 54.86, FW = 24.38, EZ = 9.14;
  for (const s of [-1, 1]) {
    const z0 = cz + s * FL, z1 = cz + s * (FL - EZ);
    quad(mesh, V(cx - FW, f + 0.04, z0), V(cx + FW, f + 0.04, z0), V(cx + FW, f + 0.04, z1), V(cx - FW, f + 0.04, z1), END_ZONE);
  }
  for (let k = -10; k <= 10; k++) {
    const z = cz + k * 4.572;
    quad(mesh, V(cx - FW, f + 0.05, z - 0.08), V(cx + FW, f + 0.05, z - 0.08), V(cx + FW, f + 0.05, z + 0.08), V(cx - FW, f + 0.05, z + 0.08), LINE);
  }
  for (const s of [-1, 1]) {
    const x = cx + s * FW;
    quad(mesh, V(x - 0.15, f + 0.05, cz - FL), V(x + 0.15, f + 0.05, cz - FL), V(x + 0.15, f + 0.05, cz + FL), V(x - 0.15, f + 0.05, cz + FL), LINE);
  }

  // The two roofs and their arches.
  let archSpan = 0;
  let archTop = -Infinity;
  for (const roof of LUMEN_ROOFS) {
    const { z0, z1 } = bounds(roof);
    const west = (bounds(roof).x0 + bounds(roof).x1) / 2 < cx;
    const N = 22;
    const zs: number[] = [];
    for (let k = 0; k <= N; k++) zs.push(z0 + 0.6 + ((z1 - z0 - 1.2) * k) / N);
    const zm = (z0 + z1) / 2, half = (z1 - z0) / 2;
    const edgeY = (z: number) => f + LUMEN_PYLON + 5 * (1 - ((z - zm) / half) ** 2);
    const backY = f + 41.2;
    const spans = zs.map((z) => spanAtZ(roof, z)!);
    const inner = (k: number) => (west ? spans[k][1] : spans[k][0]);
    const outer = (k: number) => (west ? spans[k][0] : spans[k][1]);
    const out = west ? -1 : 1;
    for (let k = 0; k < N; k++) {
      const [za, zb] = [zs[k], zs[k + 1]];
      const ia = V(inner(k), edgeY(za), za), ib = V(inner(k + 1), edgeY(zb), zb);
      const oa = V(outer(k), backY, za), ob = V(outer(k + 1), backY, zb);
      quad(mesh, ia, ib, ob, oa, ROOF_BLUE);
      const d = V(0, -1.2, 0);
      quad(mesh, ia.clone().add(d), ib.clone().add(d), ob.clone().add(d), oa.clone().add(d), ROOF_UNDER);
      // Leading-edge truss: a white beam 2.5 m deep under the roof's field edge.
      quad(mesh, ia, ib, V(ib.x, ib.y - 2.5, ib.z), V(ia.x, ia.y - 2.5, ia.z), ARCH_WHITE);
      quad(mesh, V(ia.x, ia.y - 2.5, ia.z), V(ib.x, ib.y - 2.5, ib.z), V(ib.x + out * 3, ib.y - 2.5, ib.z), V(ia.x + out * 3, ia.y - 2.5, ia.z), ARCH_WHITE);
    }
    for (const k of [0, N]) {
      const z = zs[k];
      quad(mesh, V(inner(k), edgeY(z), z), V(outer(k), backY, z), V(outer(k), backY - 1.2, z), V(inner(k), edgeY(z) - 2.5, z), ROOF_UNDER);
    }
    // Pylons at both ends of the arch, and the arch: two chords 3 m apart over the leading edge,
    // posts down to the edge truss at every station, a diagonal in every bay.
    const pz = [(z0 + z1) / 2 - LUMEN_ARCH_SPAN / 2, (z0 + z1) / 2 + LUMEN_ARCH_SPAN / 2];
    const px = (inner(0) + inner(N)) / 2;
    for (const z of pz) box(mesh, V(px + out * 2, (base + f + LUMEN_PYLON + 1) / 2, z), V(8, f + LUMEN_PYLON + 1 - base, 8), 0, SALMON_DARK);
    archSpan = Math.max(archSpan, pz[1] - pz[0]);
    const pm = (pz[0] + pz[1]) / 2, ph = (pz[1] - pz[0]) / 2;
    const archY = (z: number) => f + LUMEN_PYLON + 1 + (LUMEN_ARCH_TOP - LUMEN_PYLON - 1) * (1 - ((z - pm) / ph) ** 2);
    archTop = Math.max(archTop, archY(pm));
    const chord = (z: number, xo: number) => V(z <= zs[0] ? inner(0) : z >= zs[N] ? inner(N) : inner(zs.findIndex((s) => s >= z)), archY(z), z).add(V(xo, 0, 0));
    const stations = [pz[0], ...zs.filter((z) => z > pz[0] + 1 && z < pz[1] - 1), pz[1]];
    for (let k = 0; k + 1 < stations.length; k++) {
      for (const xo of [-1.5, 1.5]) rod(mesh, chord(stations[k], xo), chord(stations[k + 1], xo), 0.9, ARCH_WHITE, 5);
    }
    for (let k = 0; k <= N; k++) {
      const z = zs[k];
      const e = V(inner(k), edgeY(z), z);
      if (archY(z) - e.y > 1.5) {
        for (const xo of [-1.5, 1.5]) rod(mesh, e, chord(z, xo), 0.35, ARCH_WHITE, 4);
        if (k < N && archY(zs[k + 1]) - edgeY(zs[k + 1]) > 1.5) rod(mesh, e, chord(zs[k + 1], 0), 0.25, ARCH_WHITE, 4);
      }
      if (k % 2 === 0 && z > pz[0] && z < pz[1]) rod(mesh, chord(z, -1.5), chord(z, 1.5), 0.3, ARCH_WHITE, 4);
    }
  }

  // North end: the 13-storey tower with the vertical scoreboard facing the field, its north face
  // carrying the round panels seen from the plaza, the Hawks' Nest bleachers in front of it.
  const north = bounds(LUMEN_OUTER).z0;
  const tz = north + 11;
  box(mesh, V(cx, (base + f + LUMEN_TOWER) / 2, tz), V(14, f + LUMEN_TOWER - base, 9), 0, SALMON);
  box(mesh, V(cx, f + LUMEN_TOWER + 0.6, tz), V(15, 1.2, 10), 0, SALMON_DARK);
  box(mesh, V(cx, f + 33, tz + 4.7), V(11, 24, 0.6), 0, BOARD);
  box(mesh, V(cx, f + 33, tz + 4.55), V(12, 25, 0.4), 0, BOARD_FRAME);
  [DISC_WHITE, DISC_GOLD, DISC_GREEN, DISC_WHITE].forEach((color, k) => {
    mesh.append(new THREE.CylinderGeometry(3.3, 3.3, 0.6, 16).rotateX(Math.PI / 2), new THREE.Matrix4().makeTranslation(cx, f + 42 - k * 8, tz - 4.8), color);
  });
  // South end: the main scoreboard (84 x 24 ft) over the end-zone stands, the 12 Flag beside it.
  const south = bounds(LUMEN_OUTER).z1;
  const sz = south - 9;
  for (const x of [cx - 10, cx + 10]) box(mesh, V(x, f + 37, sz), V(1.2, 6, 1.2), 0, BOARD_FRAME);
  box(mesh, V(cx, f + 43.5, sz), V(25.6, 7.3, 1.2), 0, BOARD);
  box(mesh, V(cx, f + 43.5, sz + 0.5), V(27, 8.6, 0.6), 0, BOARD_FRAME);
  const flag = V(cx + 22, f + 36, sz);
  rod(mesh, flag, flag.clone().setY(f + 58), 0.25, ARCH_WHITE, 5);
  box(mesh, V(flag.x + 3.4, f + 55.5, flag.z), V(6.4, 4.2, 0.2), 0, FLAG_BLUE);
  sign(mesh, '12', V(flag.x + 3.4, f + 54.2, flag.z - 0.15), V(0, 0, -1), 0.5, 0.12, LINE);
  sign(mesh, '12', V(flag.x + 3.4, f + 54.2, flag.z + 0.15), V(0, 0, 1), 0.5, 0.12, LINE);

  // The Event Center: exhibition halls on the OSM footprint, glass along the plaza, a skylight ridge.
  const ec = groundRange(EVENT_CENTER, groundAt);
  const eb = ec.lo - 1.5, et = ec.lo + LUMEN_EVENT_CENTER;
  hall(mesh, EVENT_CENTER, eb, [[-Infinity, ec.lo + 4, STOREFRONT], [ec.lo + 4, ec.lo + 8, GLASS], [ec.lo + 8, Infinity, SALMON]], et, CONCRETE_LIGHT);
  const eB = bounds(EVENT_CENTER);
  box(mesh, V((eB.x0 + eB.x1) / 2 - 8, et + 1.2, (eB.z0 + eB.z1) / 2 + 4), V(10, 2.4, (eB.z1 - eB.z0) * 0.7), 0, GLASS);

  const ob = bounds(LUMEN_OUTER);
  return `stadiums: Lumen Field at ${cx.toFixed(0)},${cz.toFixed(0)}: footprint ${(ob.x1 - ob.x0).toFixed(0)} x ${(ob.z1 - ob.z0).toFixed(0)} m (OSM relation 2305831), `
    + `field ${f.toFixed(1)} m (ground ${fieldGround.lo.toFixed(1)}..${fieldGround.hi.toFixed(1)}), walls from ${base.toFixed(1)}; `
    + `arches ${archSpan.toFixed(0)} m pylon to pylon (source 720 ft = 219 m), top ${(archTop - f).toFixed(1)} m over the field (source 200 ft = 61 m); `
    + `stands ${LUMEN_SIDE[LUMEN_SIDE.length - 1][1]} m at the sidelines, Hawks' Nest end ${LUMEN_NORTH[LUMEN_NORTH.length - 1][1]} m, tower ${LUMEN_TOWER} m (13 storeys); `
    + `Event Center ${LUMEN_EVENT_CENTER} m on way 25791508`;
}

// ---------- T-Mobile Park ----------
/**
 * T-Mobile Park (1999, NBBJ): a brick-faced ballpark (styled on SoDo's warehouses) with home
 * plate at 1st Ave S and Edgar Martinez Dr S; foul lines 331 ft (LF) and 326 ft (RF), 401 ft to
 * centre. Its three-segment retractable roof (655 x 610 ft, ~9 acres) rolls east-west on two
 * concrete runways bookending the park north and south - the only places it touches down - and
 * when open nests over the BNSF tracks east of the park, part of it over the right-field stands.
 * Roof top 269 ft (82 m) above the field, bottom 217 ft (66 m). The left-field clock tower and
 * sign and the rooftop illuminated letters were refitted for the 2019 rename; the big video board
 * is 201 x 57 ft.
 * https://en.wikipedia.org/wiki/T-Mobile_Park (Roof, Dimensions)
 * https://www.mka.com/projects/t-mobile-park/ (roof 655 x 610 ft, three segments)
 * https://www.seattletimes.com/pacific-nw-magazine/see-inside-t-mobile-parks-retractable-roof-the-city-block-that-moves/
 * https://jones1910.com/case-studies/t-mobile-park (rooftop letters, left-field tower and sign)
 * https://pcad.lib.washington.edu/building/4552 (brick facade after the warehouses)
 */
const TMP_FENCE: [number, number][] = [[-45, 100.9], [-22.5, 115.2], [0, 122.2], [22.5, 116.1], [45, 99.4]]; // degrees off centre field, m
const TMP_BACKSTOP = 21; // 69 ft
const TMP_FOUL = 14; // foul ground from the lines to the field wall
const TMP_RUNWAY_TOP = 46; // OSM runway parts 1451834510/1451834511
const TMP_ROOF_TOP = 82;
const TMP_ROOF_BOTTOM = 66;
const TMP_INFIELD: Profile = [[0, 0], [0, 1.5], [0.3, 10], [0.34, 10], [0.34, 15], [0.5, 21], [0.54, 24], [0.88, 36], [0.94, 36], [1, 38]];
const TMP_OUTFIELD: Profile = [[0, 0], [0, 3], [0.3, 9], [0.34, 9], [0.34, 10], [0.5, 11], [0.54, 11], [0.88, 12], [0.94, 12], [1, 14]];

const bearingDir = (deg: number): [number, number] => [Math.sin((deg * Math.PI) / 180), -Math.cos((deg * Math.PI) / 180)];

function tmobilePark(mesh: MeshData, groundAt: (x: number, z: number) => number): string {
  const H = TMP_HOME;
  const at = (deg: number, r: number): [number, number] => {
    const [dx, dz] = bearingDir(TMP_CF_BEARING + deg);
    return [H[0] + dx * r, H[1] + dz * r];
  };
  const fenceR = (deg: number) => {
    for (let k = 0; k + 1 < TMP_FENCE.length; k++) {
      const [a0, r0] = TMP_FENCE[k], [a1, r1] = TMP_FENCE[k + 1];
      if (deg <= a1) return r0 + (r1 - r0) * (0.5 - 0.5 * Math.cos(((deg - a0) / (a1 - a0)) * Math.PI));
    }
    return TMP_FENCE[TMP_FENCE.length - 1][1];
  };
  // The field wall: the outfield fence, down the right-field line, round the backstop, up the left-field line.
  const wall: Ring = [];
  for (let d = -45; d <= 45; d += 5) wall.push(at(d, fenceR(d)));
  const off = (deg: number, r: number, side: number): [number, number] => {
    const p = at(deg, r);
    const [nx, nz] = bearingDir(TMP_CF_BEARING + deg + side * 90);
    return [p[0] + nx * TMP_FOUL, p[1] + nz * TMP_FOUL];
  };
  wall.push(off(45, 99.4, 1), off(45, 35, 1));
  for (let d = 135; d <= 225; d += 15) wall.push(at(d, TMP_BACKSTOP));
  wall.push(off(-45, 35, -1), off(-45, 100.9, -1));
  const centre = at(0, 55);
  const fieldGround = groundRange(wall, groundAt);
  const outerGround = groundRange(TMP_OUTER, groundAt);
  const f = Math.max(fieldGround.hi, groundAt(centre[0], centre[1])) + 0.4;
  const base = outerGround.lo - 1.5;
  const [cfx, cfz] = bearingDir(TMP_CF_BEARING);
  // Home plate entrance: the brick rotunda filling the southwest corner (1st Ave S and Edgar
  // Martinez Dr S) in front of the stands.
  const ob = bounds(TMP_OUTER);
  const RR = 13, RT = f + 25, RS = 24;
  const rc = V(ob.x0 + RR, 0, ob.z1 - RR);
  const edge = bowl(mesh, {
    centre,
    inner: wall,
    outer: TMP_OUTER,
    segments: 160,
    notch: { x: rc.x, z: rc.z, r: RR },
    field: f,
    base,
    profile(dx, dz) {
      const out = smoothstep(0.15, 0.55, dx * cfx + dz * cfz);
      return blend([[TMP_INFIELD, Math.max(0.001, 1 - out)], [TMP_OUTFIELD, out]]);
    },
    seat: TMP_SEAT,
    aisle: TMP_AISLE,
    facade(_nx, _nz, i) {
      return [[-Infinity, f + 4, STOREFRONT], [f + 4, f + 20, i % 3 === 1 ? GLASS : BRICK_TMP], [f + 20, f + 21.2, STONE], [f + 21.2, f + 24, TMP_STEEL],
        [f + 24, f + 33, i % 2 ? TMP_OPEN : TMP_STEEL], [f + 33, Infinity, TMP_STEEL_LIGHT]];
    },
  });
  fan(mesh, centre, edge, f, TURF);
  // Warning track, the dirt infield (95 ft arc round the mound), the grass square, the mound.
  const track: [number, number][] = [];
  for (let d = -45; d <= 45; d += 5) track.push(at(d, fenceR(d)), at(d, fenceR(d) - 4.6));
  for (let k = 0; k + 3 < track.length; k += 2) {
    const [a, b, c, d] = [track[k], track[k + 2], track[k + 3], track[k + 1]];
    quad(mesh, V(a[0], f + 0.04, a[1]), V(b[0], f + 0.04, b[1]), V(c[0], f + 0.04, c[1]), V(d[0], f + 0.04, d[1]), DIRT);
  }
  const mound = at(0, 18.44);
  const infield: [number, number][] = [];
  for (let d = -71.7; d <= 71.71; d += 7.17) {
    const [dx, dz] = bearingDir(TMP_CF_BEARING + d);
    infield.push([mound[0] + dx * 28.96, mound[1] + dz * 28.96]);
  }
  infield.push(at(45, 3), at(135, 3), at(180, 3), at(225, 3), at(-45, 3));
  fan(mesh, mound, infield, f + 0.05, DIRT);
  const grass = [at(0, 2.5), at(45, 24), at(0, 36.3), at(-45, 24)];
  fan(mesh, at(0, 19.4), grass, f + 0.07, TURF_DARK);
  mesh.append(new THREE.CylinderGeometry(2.7, 2.9, 0.3, 12), new THREE.Matrix4().makeTranslation(mound[0], f + 0.2, mound[1]), DIRT);

  // The runways: concrete decks along the north and south edges, from over the third- and
  // first-base stands to past the tracks, on green-grey steel frames down to the street.
  const roofW = TMP_ROOF_PARK.west, roofE = TMP_ROOF_PARK.east;
  const runN = TMP_ROOF_PARK.north + 3, runS = TMP_ROOF_PARK.south - 3;
  const runW = roofE - 255;
  const deck = f + TMP_RUNWAY_TOP;
  for (const [z, side] of [[runN, -1], [runS, 1]] as const) {
    box(mesh, V((runW + roofE) / 2, deck - 1.5, z), V(roofE - runW, 3, 10), 0, RUNWAY);
    box(mesh, V((runW + roofE) / 2, deck + 0.6, z + side * 4.6), V(roofE - runW, 1.2, 0.5), 0, RUNWAY);
    const bays = Math.round((roofE - runW) / 15);
    const colZ = z + side * 4.2;
    for (let k = 0; k <= bays; k++) {
      const x = runW + ((roofE - runW) * k) / bays;
      const g = groundAt(x, colZ) - 1;
      box(mesh, V(x, (g + deck - 3) / 2, colZ), V(1.6, deck - 3 - g, 1.6), 0, TMP_STEEL);
      if (k < bays) {
        const x1 = runW + ((roofE - runW) * (k + 1)) / bays;
        rod(mesh, V(x, f + 22, colZ), V(x1, deck - 3, colZ), 0.35, TMP_STEEL_LIGHT, 4);
        rod(mesh, V(x1, f + 22, colZ), V(x, deck - 3, colZ), 0.35, TMP_STEEL_LIGHT, 4);
        box(mesh, V((x + x1) / 2, f + 22, colZ), V(x1 - x, 0.8, 0.8), 0, TMP_STEEL);
      }
      // Light banks along the runway's field edge.
      if (k % 2 === 1 && x < roofW) box(mesh, V(x, deck + 2.2, z - side * 4), V(9, 2.2, 0.6), 0, LAMP);
    }
  }

  // The roof, parked: three barrel panels arched north-south between the runways, nested over
  // the tracks with the highest to the east. Each carries a lattice arch truss on its west edge
  // (the easternmost on both), so four arches read from above as in the satellite view.
  const spanM = (runN + runS) / 2, spanH = (runS - runN) / 2;
  const endY = deck + 3;
  const panelW = 75;
  const crowns = [TMP_ROOF_BOTTOM + 4, TMP_ROOF_TOP - 6 - 3, TMP_ROOF_TOP - 6];
  const NP = 24;
  for (let p = 0; p < 3; p++) {
    const x0 = roofW + ((roofE - panelW - roofW) * p) / 2, x1 = x0 + panelW;
    const yTop = (z: number) => endY + (crowns[p] - endY) * (1 - ((z - spanM) / spanH) ** 2);
    for (let k = 0; k < NP; k++) {
      const za = runN + ((runS - runN) * k) / NP, zb = runN + ((runS - runN) * (k + 1)) / NP;
      const ya = yTop(za), yb = yTop(zb);
      quad(mesh, V(x0, ya, za), V(x1, ya, za), V(x1, yb, zb), V(x0, yb, zb), MEMBRANE);
      quad(mesh, V(x0, ya - 3.5, za), V(x1, ya - 3.5, za), V(x1, yb - 3.5, zb), V(x0, yb - 3.5, zb), MEMBRANE_UNDER);
      for (const x of [x0, x1]) quad(mesh, V(x, ya - 3.5, za), V(x, yb - 3.5, zb), V(x, yb, zb), V(x, ya, za), TMP_STEEL);
    }
    for (const z of [runN, runS]) {
      quad(mesh, V(x0, endY - 3.5, z), V(x1, endY - 3.5, z), V(x1, endY, z), V(x0, endY, z), TMP_STEEL);
      for (const x of [x0 + 4, x1 - 4]) box(mesh, V(x, deck + 1.5, z), V(6, 3, 6), 0, TMP_STEEL);
    }
    for (const x of p === 2 ? [x0, x1] : [x0]) {
      const chord = (z: number) => V(x, yTop(z) + 6, z);
      for (let k = 0; k < NP; k++) {
        const za = runN + ((runS - runN) * k) / NP, zb = runN + ((runS - runN) * (k + 1)) / NP;
        rod(mesh, chord(za), chord(zb), 0.7, TMP_STEEL_LIGHT, 4);
        rod(mesh, V(x, yTop(za), za), chord(za), 0.3, TMP_STEEL_LIGHT, 4);
        rod(mesh, V(x, yTop(za), za), chord(zb), 0.25, TMP_STEEL_LIGHT, 4);
      }
      rod(mesh, V(x, yTop(runS), runS), chord(runS), 0.3, TMP_STEEL_LIGHT, 4);
    }
  }

  // The rotunda, the rooftop T-MOBILE PARK letters in magenta across its top, the T diamond above.
  for (let k = 0; k < RS; k++) {
    const a0 = (k / RS) * Math.PI * 2, a1 = ((k + 1) / RS) * Math.PI * 2;
    const p0 = V(rc.x + Math.cos(a0) * RR, 0, rc.z + Math.sin(a0) * RR), p1 = V(rc.x + Math.cos(a1) * RR, 0, rc.z + Math.sin(a1) * RR);
    const bands: Band[] = [[base, f + 4, STOREFRONT], [f + 4, f + 17, k % 2 ? GLASS : BRICK_TMP], [f + 17, f + 18.2, STONE], [f + 18.2, RT, BRICK_TMP]];
    for (const [y0, y1, color] of bands) quad(mesh, V(p0.x, y0, p0.z), V(p1.x, y0, p1.z), V(p1.x, y1, p1.z), V(p0.x, y1, p0.z), color);
  }
  const rim: [number, number][] = [];
  for (let k = 0; k < RS; k++) rim.push([rc.x + Math.cos((k / RS) * Math.PI * 2) * RR, rc.z + Math.sin((k / RS) * Math.PI * 2) * RR]);
  fan(mesh, [rc.x, rc.z], rim, RT, STONE);
  const facing = V(-1, 0, 1).normalize();
  const signC = rc.clone().addScaledVector(facing, RR * 0.55).setY(RT + 0.4);
  const signW = sign(mesh, 'T-MOBILE PARK', signC, facing, 0.5, 0.5, MAGENTA);
  for (const s of [-0.35, 0.35]) rod(mesh, signC.clone().addScaledVector(V(facing.z, 0, -facing.x), s * signW).setY(RT), signC.clone().addScaledVector(V(facing.z, 0, -facing.x), s * signW).setY(RT + 2.5), 0.1, TMP_STEEL, 4);
  const logo = signC.clone().setY(RT + 5.6);
  const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(V(facing.z, 0, -facing.x), V(0, 1, 0), facing));
  q.multiply(new THREE.Quaternion().setFromAxisAngle(V(0, 0, 1), Math.PI / 4));
  mesh.append(new THREE.BoxGeometry(2.6, 2.6, 0.4), new THREE.Matrix4().compose(logo, q, new THREE.Vector3(1, 1, 1)), MAGENTA);
  sign(mesh, 'T', logo.clone().setY(logo.y - 1.1).addScaledVector(facing, 0.25), facing, 0.42, 0.1, LINE);

  // Left field: the steel clock tower carrying the 201 x 57 ft video board, the T-MOBILE PARK
  // sign and the lamp bank on top, all facing home plate.
  const tower = at(-22, 128);
  const tn = V(H[0] - tower[0], 0, H[1] - tower[1]).normalize();
  const tr = V(tn.z, 0, -tn.x);
  const tc = V(tower[0], 0, tower[1]);
  const tg = groundAt(tower[0], tower[1]) - 1;
  for (const s of [-1, 1]) {
    for (const d of [0, -4]) {
      const leg = tc.clone().addScaledVector(tr, s * 24).addScaledVector(tn, d);
      rod(mesh, leg.clone().setY(tg), leg.clone().setY(f + 44), 0.6, TMP_STEEL, 5);
    }
  }
  for (const y of [f + 32, f + 38, f + 44]) box(mesh, tc.clone().setY(y).addScaledVector(tn, -2), V(50, 0.8, 4.5), yawAlong(tr.x, tr.z), TMP_STEEL);
  box(mesh, tc.clone().setY(f + 22).addScaledVector(tn, 0.4), V(61.4, 17.3, 1.2), yawAlong(tr.x, tr.z), BOARD);
  box(mesh, tc.clone().setY(f + 22), V(63, 18.8, 0.8), yawAlong(tr.x, tr.z), BOARD_FRAME);
  sign(mesh, 'T-MOBILE PARK', tc.clone().setY(f + 33.2).addScaledVector(tn, 0.6), tn, 0.7, 0.5, MAGENTA);
  box(mesh, tc.clone().setY(f + 46).addScaledVector(tn, -1), V(48, 3.2, 1.0), yawAlong(tr.x, tr.z), LAMP);
  return `stadiums: T-Mobile Park at ${centre[0].toFixed(0)},${centre[1].toFixed(0)}: footprint ${(ob.x1 - ob.x0).toFixed(0)} x ${(ob.z1 - ob.z0).toFixed(0)} m (OSM relation 3008332), `
    + `field ${f.toFixed(1)} m (ground ${fieldGround.lo.toFixed(1)}..${fieldGround.hi.toFixed(1)}), walls from ${base.toFixed(1)}; home plate to centre field ${TMP_CF_BEARING}°, `
    + `fences ${TMP_FENCE.map(([, r]) => r.toFixed(0)).join('/')} m; stands ${TMP_INFIELD[TMP_INFIELD.length - 1][1]} m (OSM part 1451834523: 38 m); `
    + `runways ${(runS - runN).toFixed(0)} m apart at ${TMP_RUNWAY_TOP} m, ${(roofE - runW).toFixed(0)} m long; roof parked over x ${roofW.toFixed(0)}..${roofE.toFixed(0)} `
    + `(OSM way 1451834522), three ${panelW} m panels, bottom ${TMP_ROOF_BOTTOM} m, top ${TMP_ROOF_TOP} m (source 217/269 ft)`;
}

// ---------- the layer ----------
/** Where the stadiums stand: the far field drops every OSM building whose centroid is on a site. */
const SITES: Ring[] = [
  LUMEN_OUTER,
  EVENT_CENTER,
  TMP_OUTER,
  [[TMP_ROOF_PARK.west, TMP_ROOF_PARK.north], [TMP_ROOF_PARK.east, TMP_ROOF_PARK.north], [TMP_ROOF_PARK.east, TMP_ROOF_PARK.south], [TMP_ROOF_PARK.west, TMP_ROOF_PARK.south]],
];

export function onStadiumSite(x: number, z: number): boolean {
  return SITES.some((r) => pointInRing(x, z, r));
}

/** Draw distance: they replace far-field masses, which draw to 8 km. */
const STADIUM_RANGE = 8000;

export interface StadiumRoad {
  name: string;
  pts: [number, number][];
  heights: number[];
  width: number;
}

export interface StadiumBuild {
  layer: { name: string; pos: Float32Array; col: Uint8Array; idx: Uint32Array; tiles: Float32Array; range: number; receiveShadow: boolean };
  /** Every tile collides: the shells are solid where the far-field blocks stood. */
  collideTiles: number[];
  summary: string;
}

/**
 * Both stadiums as one region layer, a tile (and trimesh collider) each. `roads` are the drivable
 * roads around them: the build reports any stadium vertex inside a road's clearance envelope.
 */
export function buildStadiums(groundAt: (x: number, z: number) => number, roads: StadiumRoad[]): StadiumBuild {
  const parts = [
    { name: 'Lumen Field', mesh: new MeshData(), build: lumenField },
    { name: 'T-Mobile Park', mesh: new MeshData(), build: tmobilePark },
  ];
  const lines: string[] = [];
  for (const p of parts) lines.push(p.build(p.mesh, groundAt));
  const verts = parts.reduce((n, p) => n + p.mesh.pos.length / 3, 0);
  const pos = new Float32Array(verts * 3);
  const col = new Uint8Array(verts * 3);
  const idx = new Uint32Array(parts.reduce((n, p) => n + p.mesh.idx.length, 0));
  const tiles: number[] = [];
  let base = 0, at = 0;
  for (const p of parts) {
    pos.set(p.mesh.pos, base * 3);
    col.set(p.mesh.col, base * 3);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < p.mesh.pos.length; i++) {
      min[i % 3] = Math.min(min[i % 3], p.mesh.pos[i]);
      max[i % 3] = Math.max(max[i % 3], p.mesh.pos[i]);
    }
    const start = at;
    for (const v of p.mesh.idx) idx[at++] = base + v;
    tiles.push(start, at - start, ...min, ...max, STADIUM_RANGE);
    lines.push(`stadiums: ${p.name}: ${(p.mesh.idx.length / 3 / 1000).toFixed(1)}k tris, ${p.mesh.pos.length / 3} verts, `
      + `box x ${min[0].toFixed(0)}..${max[0].toFixed(0)} y ${min[1].toFixed(1)}..${max[1].toFixed(1)} z ${min[2].toFixed(0)}..${max[2].toFixed(0)}`);
    base += p.mesh.pos.length / 3;
  }
  lines.push(`stadiums: road clearance: ${clearance(pos, roads)}`);
  return {
    layer: { name: 'stadiums', pos, col, idx, tiles: new Float32Array(tiles), range: STADIUM_RANGE, receiveShadow: true },
    collideTiles: parts.map((_, i) => i),
    summary: lines.join('\n'),
  };
}

/**
 * Stadium vertices at a road's level (its deck to 5.5 m over it) and how close they come to its
 * edge: any within 0.5 m count as intruding. Roads within 150 m of the stadiums are checked.
 */
function clearance(pos: Float32Array, roads: StadiumRoad[]): string {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (let i = 0; i < pos.length; i += 3) { x0 = Math.min(x0, pos[i]); x1 = Math.max(x1, pos[i]); z0 = Math.min(z0, pos[i + 2]); z1 = Math.max(z1, pos[i + 2]); }
  const segs: { name: string; ax: number; az: number; bx: number; bz: number; ha: number; hb: number; half: number }[] = [];
  for (const road of roads) {
    for (let i = 1; i < road.pts.length; i++) {
      const [ax, az] = road.pts[i - 1], [bx, bz] = road.pts[i];
      if (Math.max(ax, bx) < x0 - 150 || Math.min(ax, bx) > x1 + 150 || Math.max(az, bz) < z0 - 150 || Math.min(az, bz) > z1 + 150) continue;
      segs.push({ name: road.name, ax, az, bx, bz, ha: road.heights[i - 1], hb: road.heights[i], half: road.width / 2 });
    }
  }
  let hits = 0;
  let nearest = Infinity;
  let nearestName = '';
  for (let i = 0; i < pos.length; i += 3) {
    const [x, y, z] = [pos[i], pos[i + 1], pos[i + 2]];
    for (const s of segs) {
      const dx = s.bx - s.ax, dz = s.bz - s.az;
      const len = dx * dx + dz * dz;
      const t = len ? Math.max(0, Math.min(1, ((x - s.ax) * dx + (z - s.az) * dz) / len)) : 0;
      const h = s.ha + (s.hb - s.ha) * t;
      if (y < h - 0.2 || y > h + 5.5) continue;
      const edge = Math.hypot(s.ax + dx * t - x, s.az + dz * t - z) - s.half;
      if (edge < nearest) { nearest = edge; nearestName = s.name || 'an unnamed road'; }
      if (edge < 0.5) { hits++; break; }
    }
  }
  return `${segs.length} road segments within 150 m, ${hits} vertices within 0.5 m of a lane at its level`
    + (nearestName ? `; nearest ${nearest.toFixed(1)} m from the edge of ${nearestName}` : '');
}
