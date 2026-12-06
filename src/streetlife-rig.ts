import * as THREE from 'three';
import { NIGHT, WET } from './materials';

/**
 * Street-life figures: the shared rigged geometry and the vertex shaders that pose it. Every
 * person (walkers and riders) is one instance of a ~350-triangle body (or a ~60-triangle
 * silhouette past the LOD radius); everything per person (where, gait, colours, outfit add-ons)
 * is a handful of per-instance floats, and the walk, reactions and rain gear are posed on the GPU.
 * Vehicles (scooter, bicycle, delivery robot) share one more geometry; soft blob shadows are a
 * third instanced quad draw instead of shadow-map casters.
 */

/** Colour slots (aRig.x): 0 keeps the baked vertex colour, the rest read the instance palette. */
const enum Slot {
  Fixed = 0,
  Top = 1,
  Bottom = 2,
  Skin = 3,
  Hair = 4,
  /** Top of the head: hood, hat or hair. */
  Crown = 5,
  /** Upper sides and back of the head: hood, beanie or hair. */
  Band = 6,
  /** Long sleeves or bare forearm. */
  Forearm = 7,
  /** Trousers or bare shin (shorts). */
  Shin = 8,
  Gear = 9,
  Accent = 10,
  Hat = 11,
}

/** Rig segments (aRig.y); pivots live in the shader. */
const enum Seg {
  Pelvis = 0,
  LegL = 1,
  LegR = 2,
  ArmL = 3,
  ArmR = 4,
  Torso = 5,
  Head = 6,
}

/** Toggled add-ons (aRig.z): 0 is always drawn; see slShown. */
const enum Part {
  Body = 0,
  Backpack = 1,
  Tote = 2,
  Brim = 3,
  Hood = 4,
  Umbrella = 5,
  Puffer = 6,
  Lanyard = 7,
  LongHair = 8,
}

/** Outfit bits packed into iPalB.w (with pose, rain threshold and scale above them). */
export const FLAG = {
  backpack: 1,
  tote: 2,
  cap: 4,
  /** Beanie or helmet: crown and band in the hat colour. */
  beanie: 8,
  /** Hood goes up when the streets are wet. */
  hoodie: 16,
  /** Umbrella opens when the streets are wet (tourists: locals just get wet). */
  umbrella: 32,
  /** Puffer or fleece vest: a bulkier torso shell. */
  puffer: 64,
  lanyard: 128,
  longSleeves: 256,
  longHair: 512,
  /** Accent glows at night (glow-stick necklaces). */
  glow: 1024,
  shorts: 2048,
} as const;

/** Walkers and riders, and people sitting on the sidewalk (legs out, back to a wall: sitters.ts). */
export const POSE = { walk: 0, jog: 1, scooter: 2, cyclist: 3, sit: 4 } as const;

/** Pack the outfit word: flags, pose (3 bits), rain threshold step 0..15, scale step 0..15 (0.9 + 0.01 * step). */
export function packLook(flags: number, pose: number, rainStep: number, scaleStep: number) {
  return flags | (pose << 12) | (rainStep << 15) | (scaleStep << 19);
}

/** Shared uniforms: the taxi (xyz, w = how much it draws looks 0..1), plus the game's night and wet values. */
export const STREETLIFE_UNIFORMS = {
  slTaxi: { value: new THREE.Vector4() },
  slNight: NIGHT,
  slWet: WET,
};

// ---------------------------------------------------------------- GLSL

const COMMON_GLSL = /* glsl */ `
attribute vec4 aRig;
attribute vec4 iPos;
uniform vec4 slTaxi;
uniform float slNight;
uniform float slWet;
mat3 slRx(float a) { float c = cos(a); float s = sin(a); return mat3(1.0, 0.0, 0.0, 0.0, c, s, 0.0, -s, c); }
mat3 slRy(float a) { float c = cos(a); float s = sin(a); return mat3(c, 0.0, -s, 0.0, 1.0, 0.0, s, 0.0, c); }
mat3 slRz(float a) { float c = cos(a); float s = sin(a); return mat3(c, s, 0.0, -s, c, 0.0, 0.0, 0.0, 1.0); }
// Compose p -> R (p - c) + c onto the running transform p -> M p + T.
void slStage(inout mat3 M, inout vec3 T, mat3 R, vec3 c) { M = R * M; T = R * (T - c) + c; }
vec3 slUnpack(float v) {
  float r = floor(v / 65536.0);
  float g = floor((v - r * 65536.0) / 256.0);
  float b = v - r * 65536.0 - g * 256.0;
  return pow(vec3(r, g, b) / 255.0, vec3(2.2));
}
`;

/** Umbrella hand (torso space): the right hand with the arm at UMBRELLA_ARM. */
const UMBRELLA_ARM = -0.5;
const SHOULDER = [0.205, 1.42] as const;
const ARM_LENGTH = 0.6;
const UMB_HAND: [number, number, number] = [SHOULDER[0] + 0.01, SHOULDER[1] - ARM_LENGTH * Math.cos(UMBRELLA_ARM), -ARM_LENGTH * Math.sin(UMBRELLA_ARM)];

const HUMAN_GLSL = /* glsl */ `
attribute vec4 iAnim; // gait phase, leg swing, dodge 0..1, roll
attribute vec4 iPalA; // top, bottom, skin, hair (packed sRGB)
attribute vec4 iPalB; // hat, gear, accent, outfit word
int slFlags() { return int(iPalB.w + 0.5); }
bool slHas(int f, int bits) { return (f & bits) != 0; }
float slRain(int f) {
  float thr = 0.12 + float((f >> 15) & 15) * 0.045;
  return smoothstep(thr, thr + 0.1, slWet);
}
bool slShown(int f, float part, float rain) {
  if (part < 0.5) return true;
  if (part < 1.5) return slHas(f, ${FLAG.backpack});
  if (part < 2.5) return slHas(f, ${FLAG.tote});
  if (part < 3.5) return slHas(f, ${FLAG.cap}) && !(slHas(f, ${FLAG.hoodie}) && rain > 0.5);
  if (part < 4.5) return slHas(f, ${FLAG.hoodie}) && rain > 0.5;
  if (part < 5.5) return slHas(f, ${FLAG.umbrella}) && rain > 0.02;
  if (part < 6.5) return slHas(f, ${FLAG.puffer});
  if (part < 7.5) return slHas(f, ${FLAG.lanyard});
  return slHas(f, ${FLAG.longHair}) && !(slHas(f, ${FLAG.hoodie}) && rain > 0.5);
}
void slPose(out mat3 M, out vec3 T) {
  int f = slFlags();
  float rain = slRain(f);
  M = mat3(1.0);
  T = vec3(0.0);
  if (!slShown(f, aRig.z, rain)) { M = mat3(0.0); T = iPos.xyz; return; }
  int pose = (f >> 12) & 7;
  float seg = aRig.y;
  float side = aRig.w;
  float ph = iAnim.x;
  float amp = iAnim.y;
  float up = iAnim.z;
  float sw = sin(ph);
  float legBase = 0.0;
  float armBase = 0.0;
  float armAmp = amp * 0.8;
  float pitch = 0.0;
  float lift = 0.0;
  float back = 0.0;
  if (pose == 1) { armBase = -0.5; armAmp = amp * 1.12; pitch = 0.08; }
  else if (pose == 2) { armBase = -0.85; armAmp = 0.0; pitch = 0.06; lift = 0.15; }
  else if (pose == 3) { legBase = -0.1; armBase = -1.15; armAmp = 0.0; pitch = 0.3; lift = 0.1; back = 0.45; }
  // Sitting on the pavement: legs straight out, hands in the lap, leaning back on the wall.
  else if (pose == 4) { legBase = -1.5; armBase = -0.5; armAmp = 0.0; pitch = -0.12; lift = -0.8; }
  bool walk = pose < 2;
  // Shoulders counter-rotate against the hips.
  float tw = walk ? sw * 0.28 * amp : 0.0;
  float umb = slHas(f, ${FLAG.umbrella}) ? rain : 0.0;
  if (aRig.z > 4.5 && aRig.z < 5.5) slStage(M, T, mat3(umb), vec3(${UMB_HAND.map((x) => x.toFixed(4)).join(', ')}));
  if (aRig.z > 6.5 && aRig.z < 7.5 && slHas(f, ${FLAG.puffer})) T.z += 0.045;
  if (seg > 0.5 && seg < 2.5) {
    // Legs hinge at the hip; a dodge kicks them out into a star jump.
    float a = legBase - sw * amp * side;
    slStage(M, T, slRx(a) * slRz(side * up * 0.35), vec3(side * 0.088, 0.9, 0.0));
  } else if (seg > 2.5 && seg < 4.5) {
    float base = armBase;
    float aa = armAmp;
    if (side > 0.0) { base = mix(base, ${UMBRELLA_ARM.toFixed(2)}, umb); aa *= 1.0 - umb; }
    float a = mix(base + sw * aa * side, -2.6, up);
    slStage(M, T, slRx(a) * slRz(side * up * 0.45), vec3(side * ${SHOULDER[0].toFixed(3)}, ${SHOULDER[1].toFixed(2)}, 0.0));
  } else if (seg > 5.5) {
    // Heads turn toward a taxi that is close and moving (and always mid-dodge).
    vec3 d = slTaxi.xyz - iPos.xyz;
    float cy = cos(iPos.w);
    float sy = sin(iPos.w);
    float lx = cy * d.x - sy * d.z;
    float lz = sy * d.x + cy * d.z;
    float dist = length(d.xz) + 0.001;
    float w = slTaxi.w * smoothstep(16.0, 7.0, dist) * smoothstep(-0.55, 0.25, lz / dist);
    w = max(w, up);
    float look = clamp(atan(lx, lz), -1.1, 1.1) * w - tw;
    float nod = walk ? 0.06 * amp * cos(2.0 * ph) : 0.0;
    slStage(M, T, slRy(look) * slRx(nod - 0.15 * up), vec3(0.0, 1.56, 0.0));
  }
  if (seg > 2.5) slStage(M, T, slRy(tw) * slRx(-0.2 * up), vec3(0.0, 0.95, 0.0));
  else slStage(M, T, slRy(-tw), vec3(0.0, 0.9, 0.0));
  // Hips drop as the legs spread, so the feet stay on the pavement.
  float la = amp * sw;
  float bob = walk ? -0.9 * (1.0 - cos(la)) * (pose == 1 ? 0.45 : 0.85) : 0.0;
  float scale = 0.9 + float((f >> 19) & 15) * 0.01;
  mat3 B = slRy(iPos.w) * slRx(pitch) * slRz(iAnim.w) * scale;
  M = B * M;
  T = B * T + iPos.xyz + vec3(-sin(iPos.w) * back, lift + bob * scale, -cos(iPos.w) * back);
}
`;

const HUMAN_COLOR = /* glsl */ `
vColor = vec4(color, 1.0);
if (aRig.x > 0.5) {
  int f = slFlags();
  bool hood = slHas(f, ${FLAG.hoodie}) && slRain(f) > 0.5;
  float slot = aRig.x;
  float v;
  if (slot < 1.5) v = iPalA.x;
  else if (slot < 2.5) v = iPalA.y;
  else if (slot < 3.5) v = iPalA.z;
  else if (slot < 4.5) v = iPalA.w;
  else if (slot < 5.5) v = hood ? iPalA.x : slHas(f, ${FLAG.cap | FLAG.beanie}) ? iPalB.x : iPalA.w;
  else if (slot < 6.5) v = hood ? iPalA.x : slHas(f, ${FLAG.beanie}) ? iPalB.x : iPalA.w;
  else if (slot < 7.5) v = slHas(f, ${FLAG.longSleeves}) ? iPalA.x : iPalA.z;
  else if (slot < 8.5) v = slHas(f, ${FLAG.shorts}) ? iPalA.z : iPalA.y;
  else if (slot < 9.5) v = iPalB.y;
  else if (slot < 10.5) v = iPalB.z;
  else v = iPalB.x;
  vec3 c = slUnpack(v);
  if (slot > 9.5 && slot < 10.5 && slHas(f, ${FLAG.glow})) c *= 1.0 + 2.5 * slNight;
  vColor.rgb *= c;
}
`;

const VEHICLE_GLSL = /* glsl */ `
attribute vec4 iVeh; // roll, kind, frame colour (packed sRGB), unused
void slPose(out mat3 M, out vec3 T) {
  if (abs(aRig.w - iVeh.y) > 0.5) { M = mat3(0.0); T = iPos.xyz; return; }
  M = slRy(iPos.w) * slRz(iVeh.x);
  T = iPos.xyz;
}
`;

const VEHICLE_COLOR = /* glsl */ `
vColor = vec4(color, 1.0);
if (aRig.x > 0.5) vColor.rgb *= slUnpack(iVeh.z);
`;

export function rigMaterial(gradient: THREE.Texture, human: boolean) {
  const material = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: gradient });
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, STREETLIFE_UNIFORMS);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${COMMON_GLSL}\n${human ? HUMAN_GLSL : VEHICLE_GLSL}`)
      .replace('#include <color_vertex>', human ? HUMAN_COLOR : VEHICLE_COLOR)
      .replace('#include <beginnormal_vertex>', 'mat3 slM;\nvec3 slT;\nslPose(slM, slT);\nvec3 objectNormal = slM * normal;')
      .replace('#include <begin_vertex>', 'vec3 transformed = slM * position + slT;');
  };
  material.customProgramCacheKey = () => (human ? 'streetlife-human-rig' : 'streetlife-vehicle-rig');
  return material;
}

// ---------------------------------------------------------------- geometry

type SlotFn = (x: number, y: number, z: number) => number;

/** Merges posed primitives into one rigged geometry (position, normal, color, aRig). */
class RigBuilder {
  private readonly pos: number[] = [];
  private readonly nor: number[] = [];
  private readonly col: number[] = [];
  private readonly rig: number[] = [];
  private readonly idx: number[] = [];
  private readonly color = new THREE.Color();
  tris = 0;

  /**
   * `slot` may be per triangle (by centroid), which unshares the vertices. `w` is the limb side
   * (-1 left, +1 right) for people and the vehicle kind for vehicles.
   */
  add(geo: THREE.BufferGeometry, slot: number | SlotFn, seg = 0, part = 0, w = 0, fixed = 0) {
    if (!geo.getAttribute('normal')) geo.computeVertexNormals();
    if (typeof slot === 'function' && geo.index) geo = geo.toNonIndexed();
    const base = this.pos.length / 3;
    const p = geo.getAttribute('position');
    const n = geo.getAttribute('normal');
    for (let i = 0; i < p.count; i++) {
      let s: number;
      if (typeof slot === 'function') {
        const t = i - (i % 3);
        s = slot((p.getX(t) + p.getX(t + 1) + p.getX(t + 2)) / 3, (p.getY(t) + p.getY(t + 1) + p.getY(t + 2)) / 3, (p.getZ(t) + p.getZ(t + 1) + p.getZ(t + 2)) / 3);
      } else s = slot;
      if (s === Slot.Fixed) this.color.setHex(fixed);
      else this.color.setRGB(1, 1, 1);
      this.pos.push(p.getX(i), p.getY(i), p.getZ(i));
      this.nor.push(n.getX(i), n.getY(i), n.getZ(i));
      this.col.push(this.color.r, this.color.g, this.color.b);
      this.rig.push(s, seg, part, w);
    }
    const count = geo.index ? geo.index.count : p.count;
    if (geo.index) for (let i = 0; i < count; i++) this.idx.push(base + geo.index.getX(i));
    else for (let i = 0; i < count; i++) this.idx.push(base + i);
    this.tris += count / 3;
    geo.dispose();
  }

  box(w: number, h: number, d: number, x: number, y: number, z: number, slot: number, seg = 0, part = 0, side = 0, fixed = 0) {
    this.add(new THREE.BoxGeometry(w, h, d).translate(x, y, z), slot, seg, part, side, fixed);
  }

  /** A square bar of thickness t from a to b. */
  beam(a: readonly number[], b: readonly number[], t: number, slot: number, tag: number, fixed = 0) {
    const v = new THREE.Vector3(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const len = v.length();
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), v.normalize());
    const m = new THREE.Matrix4().compose(new THREE.Vector3((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2), q, new THREE.Vector3(1, 1, 1));
    this.add(new THREE.BoxGeometry(t, t, len).applyMatrix4(m), slot, 0, 0, tag, fixed);
  }

  build(): THREE.InstancedBufferGeometry {
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geo.setAttribute('aRig', new THREE.Float32BufferAttribute(this.rig, 4));
    geo.setIndex(this.idx);
    geo.instanceCount = 0;
    return geo;
  }
}

/** [y, half width x, half depth z, centre x, centre z] */
type Ring = readonly [number, number, number, number?, number?];

/** A closed tube through elliptical rings (bottom to top), smooth normals, optional end caps. */
function loft(rings: readonly Ring[], sides: number, capBottom: boolean, capTop: boolean, phase = 0): THREE.BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  for (const [y, rx, rz, cx = 0, cz = 0] of rings) {
    for (let i = 0; i < sides; i++) {
      const a = phase + (i / sides) * Math.PI * 2;
      pos.push(cx + Math.cos(a) * rx, y, cz + Math.sin(a) * rz);
    }
  }
  for (let r = 0; r + 1 < rings.length; r++) {
    for (let i = 0; i < sides; i++) {
      const a = r * sides + i;
      const b = r * sides + ((i + 1) % sides);
      idx.push(a, a + sides, b, b, a + sides, b + sides);
    }
  }
  const cap = (ring: Ring, r: number, up: boolean) => {
    const c = pos.length / 3;
    pos.push(ring[3] ?? 0, ring[0], ring[4] ?? 0);
    for (let i = 0; i < sides; i++) {
      const a = r * sides + i;
      const b = r * sides + ((i + 1) % sides);
      if (up) idx.push(c, b, a);
      else idx.push(c, a, b);
    }
  };
  if (capBottom) cap(rings[0], 0, false);
  if (capTop) cap(rings[rings.length - 1], rings.length - 1, true);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

/** A flat quad through four points (counter-clockwise seen from the front); two-sided gets its own back vertices. */
function quad(pts: readonly (readonly number[])[], twoSided: boolean): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(twoSided ? [...pts.flat(), ...pts.flat()] : pts.flat(), 3));
  geo.setIndex(twoSided ? [0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6] : [0, 1, 2, 0, 2, 3]);
  geo.computeVertexNormals();
  return geo;
}

const HEAD_Y = 1.66;
const HEAD_R = [0.105, 0.125, 0.115] as const;
const SHOE = 0x262626;
const DARK = 0x1a1a1e;

/** Hair line on the head sphere, by triangle centroid. */
function headSlot(_x: number, y: number, z: number) {
  const v = (y - HEAD_Y) / HEAD_R[1];
  const d = z / HEAD_R[2];
  if (v > 0.8) return Slot.Crown;
  if (v > 0.45 || (v > -0.45 && d < -0.3)) return Slot.Band;
  return Slot.Skin;
}

/** A person facing +Z, feet at y = 0, about 1.78 m; ~245 triangles of body and ~100 of add-ons. */
export function humanGeometry(): { geometry: THREE.InstancedBufferGeometry; triangles: number; bodyTriangles: number } {
  const b = new RigBuilder();
  // Head, eyes, neck.
  b.add(new THREE.SphereGeometry(1, 6, 5).scale(HEAD_R[0], HEAD_R[1], HEAD_R[2]).translate(0, HEAD_Y, 0), headSlot, Seg.Head);
  for (const x of [-0.037, 0.037]) {
    b.add(quad([[x - 0.012, 1.66, 0.1], [x + 0.012, 1.66, 0.1], [x + 0.012, 1.69, 0.098], [x - 0.012, 1.69, 0.098]], false), Slot.Fixed, Seg.Head, Part.Body, 0, DARK);
  }
  b.add(loft([[1.47, 0.05, 0.05], [1.58, 0.045, 0.045]], 5, false, false), Slot.Skin, Seg.Torso);
  // Tapered torso: hips, waist, chest, shoulders, collar.
  b.add(loft([[0.93, 0.155, 0.105], [1.08, 0.145, 0.1], [1.3, 0.19, 0.118], [1.42, 0.208, 0.112], [1.5, 0.1, 0.075]], 6, false, true), Slot.Top, Seg.Torso);
  // Pelvis (trousers), legs come out of it.
  b.add(loft([[0.8, 0.125, 0.09], [0.97, 0.148, 0.1]], 6, true, false), Slot.Bottom, Seg.Pelvis);
  for (const side of [-1, 1]) {
    const leg = side < 0 ? Seg.LegL : Seg.LegR;
    const x = side * 0.088;
    b.add(loft([[0.5, 0.058, 0.062, x], [0.92, 0.075, 0.08, x]], 5, false, false), Slot.Bottom, leg, Part.Body, side);
    b.add(loft([[0.09, 0.045, 0.05, x], [0.5, 0.058, 0.062, x]], 5, false, false), Slot.Shin, leg, Part.Body, side);
    const shoe = new THREE.BoxGeometry(0.095, 0.08, 0.2).translate(x, 0.04, 0.03);
    b.add(shoe, Slot.Fixed, leg, Part.Body, side, SHOE);
    // Arms: upper (sleeve), forearm (sleeve or skin), hand.
    const arm = side < 0 ? Seg.ArmL : Seg.ArmR;
    const sx = side * SHOULDER[0];
    b.add(loft([[1.15, 0.046, 0.048, sx + side * 0.01], [1.46, 0.056, 0.058, sx]], 4, false, false, Math.PI / 4), Slot.Top, arm, Part.Body, side);
    b.add(loft([[0.88, 0.036, 0.038, sx + side * 0.017], [1.15, 0.046, 0.048, sx + side * 0.01]], 4, false, false, Math.PI / 4), Slot.Forearm, arm, Part.Body, side);
    b.add(new THREE.OctahedronGeometry(1, 0).scale(0.035, 0.055, 0.04).translate(sx + side * 0.018, 0.84, 0), Slot.Skin, arm, Part.Body, side);
  }
  const bodyTriangles = b.tris;
  // ---- add-ons ----
  // Puffer / fleece: a bulkier shell over the torso.
  b.add(loft([[0.9, 0.18, 0.135], [1.2, 0.215, 0.155], [1.44, 0.235, 0.135], [1.54, 0.11, 0.09]], 6, false, false), Slot.Top, Seg.Torso, Part.Puffer);
  // Lanyard (or glow-stick necklace) and badge.
  b.add(quad([[-0.008, 1.26, 0.106], [0.008, 1.26, 0.106], [-0.055, 1.47, 0.085], [-0.075, 1.47, 0.085]], false), Slot.Accent, Seg.Torso, Part.Lanyard);
  b.add(quad([[-0.008, 1.26, 0.106], [0.008, 1.26, 0.106], [0.075, 1.47, 0.085], [0.055, 1.47, 0.085]], false), Slot.Accent, Seg.Torso, Part.Lanyard);
  b.add(quad([[-0.04, 1.15, 0.1], [0.04, 1.15, 0.1], [0.04, 1.26, 0.108], [-0.04, 1.26, 0.108]], false), Slot.Accent, Seg.Torso, Part.Lanyard);
  b.box(0.28, 0.38, 0.13, 0, 1.22, -0.21, Slot.Gear, Seg.Torso, Part.Backpack);
  // Tote on the right shoulder, hanging at the hip outside the swinging arm.
  b.box(0.06, 0.3, 0.27, 0.3, 1.0, 0.02, Slot.Gear, Seg.Torso, Part.Tote);
  b.add(quad([[0.28, 1.15, 0.02], [0.3, 1.15, 0.02], [0.2, 1.48, 0.02], [0.17, 1.47, 0.02]], true), Slot.Gear, Seg.Torso, Part.Tote);
  // Cap brim.
  b.add(quad([[-0.085, 1.76, 0.07], [0.085, 1.76, 0.07], [0.08, 1.735, 0.19], [-0.08, 1.735, 0.19]], true), Slot.Hat, Seg.Head, Part.Brim);
  // Hood up: a rim framing the face (the head's crown and band take the jacket colour).
  b.add(loft([[-0.03, 0.145, 0.165], [0.08, 0.13, 0.15]], 6, false, false, Math.PI / 2).rotateX(-Math.PI / 2).translate(0, HEAD_Y + 0.015, 0), Slot.Top, Seg.Head, Part.Hood);
  // Umbrella in the right hand: shaft and canopy (opens about the hand).
  const [hx, hy, hz] = UMB_HAND;
  const top = [0.1, 2.02, 0.08] as const;
  b.add(loft([[hy, 0.012, 0.012, hx, hz], [top[1], 0.012, 0.012, top[0], top[2]]], 3, false, false), Slot.Fixed, Seg.Torso, Part.Umbrella, 0, DARK);
  b.add(new THREE.ConeGeometry(0.56, 0.2, 8, 1, false).translate(top[0], top[1] + 0.02, top[2]), Slot.Accent, Seg.Torso, Part.Umbrella);
  // Long hair down the back.
  b.add(quad([[0.07, 1.46, -0.1], [-0.07, 1.46, -0.1], [-0.1, 1.72, -0.108], [0.1, 1.72, -0.108]], true), Slot.Hair, Seg.Head, Part.LongHair);
  return { geometry: b.build(), triangles: b.tris, bodyTriangles };
}

/** The same person as a ~60-triangle silhouette for distance (past the LOD radius). */
export function humanFarGeometry(): { geometry: THREE.InstancedBufferGeometry; triangles: number } {
  const b = new RigBuilder();
  b.add(new THREE.OctahedronGeometry(1, 0).scale(0.11, 0.13, 0.11).translate(0, HEAD_Y, 0), (_x, y) => (y > HEAD_Y ? Slot.Crown : Slot.Skin), Seg.Head);
  b.add(loft([[0.95, 0.16, 0.1], [1.42, 0.2, 0.1], [1.56, 0.08, 0.06]], 4, false, true, Math.PI / 4), Slot.Top, Seg.Torso);
  b.add(loft([[0.8, 0.13, 0.09], [0.97, 0.15, 0.1]], 4, true, false, Math.PI / 4), Slot.Bottom, Seg.Pelvis);
  for (const side of [-1, 1]) {
    b.add(loft([[0.02, 0.06, 0.07, side * 0.088], [0.9, 0.075, 0.08, side * 0.088]], 3, false, false), Slot.Bottom, side < 0 ? Seg.LegL : Seg.LegR, Part.Body, side);
    b.add(loft([[0.85, 0.04, 0.04, side * 0.22], [1.45, 0.055, 0.055, side * 0.205]], 3, false, false), Slot.Top, side < 0 ? Seg.ArmL : Seg.ArmR, Part.Body, side);
  }
  b.add(new THREE.ConeGeometry(0.56, 0.2, 4, 1, true).translate(0.1, 2.04, 0.08), Slot.Accent, Seg.Torso, Part.Umbrella);
  b.box(0.28, 0.38, 0.13, 0, 1.22, -0.21, Slot.Gear, Seg.Torso, Part.Backpack);
  return { geometry: b.build(), triangles: b.tris };
}

/** Scooter (tag 1), bicycle (tag 2) and delivery robot (tag 3), all facing +Z, in one geometry. */
export function vehicleGeometry(): THREE.InstancedBufferGeometry {
  const b = new RigBuilder();
  const tyre = 0x1c1c1e;
  const LIME = 0x5fd400;
  const fixed = (geo: THREE.BufferGeometry, color: number, tag: number) => b.add(geo, Slot.Fixed, 0, 0, tag, color);
  // ---- Lime scooter ----
  fixed(new THREE.BoxGeometry(0.16, 0.06, 0.82).translate(0, 0.12, 0), LIME, 1);
  b.beam([0, 0.12, 0.38], [0, 1.0, 0.44], 0.05, Slot.Fixed, 1, LIME);
  fixed(new THREE.BoxGeometry(0.48, 0.04, 0.04).translate(0, 1.0, 0.44), 0x2b2b2b, 1);
  fixed(new THREE.BoxGeometry(0.06, 0.12, 0.08).translate(0, 0.75, 0.43), 0xffffff, 1);
  for (const z of [-0.38, 0.42]) fixed(new THREE.CylinderGeometry(0.1, 0.1, 0.05, 10).rotateZ(Math.PI / 2).translate(0, 0.1, z), tyre, 1);
  // ---- bicycle ----
  for (const z of [-0.52, 0.52]) fixed(new THREE.TorusGeometry(0.33, 0.035, 4, 14).rotateY(Math.PI / 2).translate(0, 0.34, z), tyre, 2);
  const seat = [0, 0.86, -0.18] as const;
  const head = [0, 0.84, 0.36] as const;
  const crank = [0, 0.32, 0.02] as const;
  const frame = (a: readonly number[], c: readonly number[]) => b.beam(a, c, 0.045, Slot.Top, 2);
  frame(seat, head);
  frame(head, crank);
  frame(seat, crank);
  frame(crank, [0, 0.34, -0.52]);
  frame(seat, [0, 0.34, -0.52]);
  frame(head, [0, 0.34, 0.52]);
  fixed(new THREE.BoxGeometry(0.12, 0.05, 0.24).translate(0, 0.92, -0.2), DARK, 2);
  fixed(new THREE.BoxGeometry(0.52, 0.04, 0.04).translate(0, 1.0, 0.4), DARK, 2);
  b.beam([0, 0.84, 0.36], [0, 1.0, 0.4], 0.04, Slot.Fixed, 2, DARK);
  // ---- six-wheeled sidewalk delivery robot with its tall safety flag ----
  fixed(new THREE.BoxGeometry(0.58, 0.36, 0.72).translate(0, 0.42, 0), 0xf4f4f0, 3);
  fixed(new THREE.BoxGeometry(0.54, 0.06, 0.66).translate(0, 0.63, 0), 0xdcdcd6, 3);
  fixed(new THREE.BoxGeometry(0.4, 0.06, 0.02).translate(0, 0.5, 0.365), 0x22262c, 3);
  for (const x of [-0.32, 0.32]) {
    for (const z of [-0.26, 0, 0.26]) fixed(new THREE.CylinderGeometry(0.12, 0.12, 0.08, 10).rotateZ(Math.PI / 2).translate(x, 0.12, z), 0x2a2d33, 3);
  }
  fixed(new THREE.BoxGeometry(0.025, 1.45, 0.025).translate(0.2, 1.36, -0.3), 0xdddddd, 3);
  fixed(new THREE.BoxGeometry(0.015, 0.22, 0.34).translate(0.2, 1.96, -0.47), 0xff6a00, 3);
  return b.build();
}

// ---------------------------------------------------------------- instance buffers and meshes

/** Per-instance float attributes of one draw; write the arrays, then `commit(count)`. */
export class InstanceSet {
  readonly arrays: Float32Array[];
  private readonly attrs: THREE.InstancedBufferAttribute[];

  constructor(readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry>, layout: Record<string, number>, capacity: number) {
    this.attrs = Object.entries(layout).map(([name, size]) => {
      const attr = new THREE.InstancedBufferAttribute(new Float32Array(capacity * size), size);
      attr.setUsage(THREE.DynamicDrawUsage);
      mesh.geometry.setAttribute(name, attr);
      return attr;
    });
    this.arrays = this.attrs.map((a) => a.array as Float32Array);
  }

  /** Upload only the live instances. */
  commit(count: number) {
    this.mesh.geometry.instanceCount = count;
    this.mesh.visible = count > 0;
    if (count === 0) return;
    for (const attr of this.attrs) {
      attr.clearUpdateRanges();
      attr.addUpdateRange(0, count * attr.itemSize);
      attr.needsUpdate = true;
    }
  }
}

export function rigMesh(geometry: THREE.InstancedBufferGeometry, material: THREE.Material, name: string) {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.receiveShadow = true;
  mesh.visible = false;
  mesh.name = name;
  return mesh;
}

/** Blob shadows fade out beyond this camera distance (they are a pixel or two by then). */
const BLOB_RANGE = 140;

/** Soft contact shadows: one instanced quad per agent, iBlob = (x, ground y, z, yaw), iBlobSize = (half width, half length). */
export function blobMesh(): THREE.Mesh<THREE.InstancedBufferGeometry> {
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1], 3));
  geo.setIndex([0, 3, 2, 0, 2, 1]);
  geo.instanceCount = 0;
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
    uniforms: { slNight: NIGHT },
    vertexShader: /* glsl */ `
      attribute vec4 iBlob;
      attribute vec2 iBlobSize;
      varying vec2 vUv;
      void main() {
        vUv = position.xz;
        float c = cos(iBlob.w);
        float s = sin(iBlob.w);
        vec2 l = position.xz * iBlobSize;
        vec3 w = vec3(iBlob.x + c * l.x + s * l.y, iBlob.y + 0.06, iBlob.z - s * l.x + c * l.y);
        gl_Position = distance(cameraPosition, w) > ${BLOB_RANGE.toFixed(1)} ? vec4(2.0, 2.0, 2.0, 1.0) : projectionMatrix * viewMatrix * vec4(w, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float slNight;
      varying vec2 vUv;
      void main() {
        float r = length(vUv);
        float a = (1.0 - smoothstep(0.15, 1.0, r)) * (0.38 - 0.16 * slNight);
        gl_FragColor = vec4(0.03, 0.035, 0.05, a);
      }`,
  });
  const mesh = new THREE.Mesh(geo, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 1;
  mesh.visible = false;
  mesh.name = 'streetlife-blobs';
  return mesh;
}
