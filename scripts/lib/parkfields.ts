/**
 * Courts, fields and playgrounds: the sports surfaces OSM maps as leisure=pitch (basketball,
 * tennis, soccer, baseball, volleyball, skate) drawn with their markings, and every
 * leisure=playground with a recognisable kit. The rectangle of each polygon is found from its own
 * outline, so a court on a diagonal block lies the way the real one does.
 */
import * as THREE from 'three';
import { hash01, pointInRing, sampleGrid, type Ring, type Tags } from './mapdata.ts';
import { fillPolygon, hex, LOOSE, ribbon, tint, type P2 } from './parkgeo.ts';
import { type Area, type ParkContext, Prop, areaOf, cellAt, markRing } from './parktypes.ts';

/** The smallest rectangle (any rotation) around a ring: centre, yaw of the long side, long and short side. */
export function boundingRect(ring: Ring): { x: number; z: number; yaw: number; w: number; d: number } {
  let best: { area: number; ax: number; az: number; u0: number; u1: number; v0: number; v1: number } | null = null;
  for (let i = 0; i < ring.length; i++) {
    const [x1, z1] = ring[i];
    const [x2, z2] = ring[(i + 1) % ring.length];
    const len = Math.hypot(x2 - x1, z2 - z1);
    if (len < 0.5) continue;
    const ax = (x2 - x1) / len, az = (z2 - z1) / len;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const [x, z] of ring) {
      const u = x * ax + z * az;
      const v = -x * az + z * ax;
      u0 = Math.min(u0, u); u1 = Math.max(u1, u);
      v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best.area) best = { area, ax, az, u0, u1, v0, v1 };
  }
  if (!best) return { x: ring[0][0], z: ring[0][1], yaw: 0, w: 1, d: 1 };
  let { ax, az } = best;
  let w = best.u1 - best.u0, d = best.v1 - best.v0;
  const cu = (best.u0 + best.u1) / 2, cv = (best.v0 + best.v1) / 2;
  const x = cu * ax - cv * az;
  const z = cu * az + cv * ax;
  // Make the local x axis the long one.
  if (d > w) {
    [ax, az] = [-az, ax];
    [w, d] = [d, w];
  }
  return { x, z, yaw: Math.atan2(-az, ax), w, d };
}

const WHITE = hex('#ebe8de');
const LINE = 0.16;
const SURFACE_LIFT = 0.05;
const LINE_LIFT = 0.068;

const COURT_COLORS: Record<string, string> = {
  asphalt: '#5e6267', concrete: '#a9a59b', acrylic: '#4d7f69', tartan: '#a2503e', artificial_turf: '#4b9b49', grass: '#5f9a4e',
  sand: '#d8c78f', clay: '#b0603d', rubber: '#8a4a3a', paving_stones: '#a79d92', gravel: '#b6a688', dirt: '#99805b',
};

/** A line on a court: local (u, v) metres from the centre, u along the long side. */
class CourtFrame {
  readonly c: number;
  readonly s: number;
  constructor(private readonly ctx: ParkContext, readonly x: number, readonly z: number, readonly yaw: number) {
    this.c = Math.cos(yaw);
    this.s = Math.sin(yaw);
  }

  at(u: number, v: number): P2 { return [this.x + u * this.c + v * this.s, this.z - u * this.s + v * this.c]; }

  line(u0: number, v0: number, u1: number, v1: number, width = LINE, color = WHITE) {
    ribbon(this.ctx.marks, this.ctx.terrain, [this.at(u0, v0), this.at(u1, v1)], width, () => color, LINE_LIFT);
  }

  rect(u0: number, v0: number, u1: number, v1: number, width = LINE) {
    this.line(u0, v0, u1, v0, width); this.line(u1, v0, u1, v1, width); this.line(u1, v1, u0, v1, width); this.line(u0, v1, u0, v0, width);
  }

  circle(u: number, v: number, r: number, width = LINE, from = 0, to = Math.PI * 2) {
    const n = Math.max(8, Math.round(((to - from) * r) / 0.8));
    const pts: P2[] = [];
    for (let i = 0; i <= n; i++) pts.push(this.at(u + Math.cos(from + ((to - from) * i) / n) * r, v + Math.sin(from + ((to - from) * i) / n) * r));
    ribbon(this.ctx.marks, this.ctx.terrain, pts, width, () => WHITE, LINE_LIFT, 3);
  }

  prop(kind: Prop, u: number, v: number, facing: number, s: number) {
    const [px, pz] = this.at(u, v);
    // `facing` is a local direction angle (0 = +u); the world yaw puts the prop's front along it.
    const fu = Math.cos(facing), fv = Math.sin(facing);
    const fx = fu * this.c + fv * this.s;
    const fz = -fu * this.s + fv * this.c;
    placeProp(this.ctx, kind, px, pz, Math.atan2(fx, fz), s);
  }
}

/** Place one instanced prop if the spot is clear of walls, water and roadway. Returns whether it went in. */
export function placeProp(ctx: ParkContext, kind: Prop, x: number, z: number, r: number, s = 1, force = false): boolean {
  const k = cellAt(x, z);
  if (k < 0) return false;
  if (!force && (ctx.footprints[k] === 1 || ctx.poolAt(x, z) || ctx.streetIndex.clearance(x, z, -1) < 0.2)) return false;
  ctx.props.push({ kind, x, y: sampleGrid(ctx.terrain, x, z), z, r, s });
  return true;
}

/** Surface colour for a pitch: the tag, else what the sport implies. */
function surfaceColor(tags: Tags, fallback: string): THREE.Color {
  const key = (tags.surface ?? '').split(';')[0].replace(/^fine_/, '').replace(/^artificial_turf$/, 'artificial_turf');
  return hex(COURT_COLORS[key] ?? COURT_COLORS[tags.surface ?? ''] ?? fallback);
}

/** Dimensions the court actually uses of its polygon: OSM often traces the fence, not the lines. */
function fitCourt(rect: { w: number; d: number }, wantW: number, wantD: number) {
  // A polygon much larger than the court is the fenced run-off around it: centre the real court in it.
  if (rect.w > wantW * 1.25 && rect.d > wantD * 1.25) return { w: wantW, d: wantD };
  const k = Math.min(rect.w / wantW, rect.d / wantD);
  return { w: wantW * Math.min(1, k), d: wantD * Math.min(1, k) };
}

/** Paint one leisure=pitch (or a turf playfield): surface, markings, goals, hoops and nets. */
export function drawPitch(ctx: ParkContext, area: Area) {
  const { tags, ring } = area;
  const sport = (tags.sport ?? '').split(';')[0];
  const size = areaOf(ring);
  if (size < 20 || size > 30000) return;
  const rect = boundingRect(ring);
  const id = area.id;
  const v0 = ctx.marks.pos.length / 3;
  const { marks, terrain } = ctx;
  const f = new CourtFrame(ctx, rect.x, rect.z, rect.yaw);
  const base = (fallback: string, stripes = false) => {
    const c = surfaceColor(tags, fallback);
    // A hard court gets a generous budget (a few hundred triangles to follow a stepped pad); a big
    // field on ground too broken to lay a surface on (a terraced skate park, a lid) keeps the lawn.
    const budget = size <= 1500 ? 60 + size / 6 : 10 + size / 120;
    fillPolygon(marks, terrain, ring, [], (x, z) => tint(c, Math.round(x * 3 + z * 7), 0.025), SURFACE_LIFT, budget, LOOSE);
    if (stripes) {
      // Lighter mowing bands across the long axis, kept inside the outline.
      const light = c.clone().multiplyScalar(1.09);
      for (let u = -rect.w / 2 + 1; u + 4.5 < rect.w / 2 - 1; u += 9) {
        const band: Ring = [f.at(u, -rect.d / 2 + 1), f.at(u + 4.5, -rect.d / 2 + 1), f.at(u + 4.5, rect.d / 2 - 1), f.at(u, rect.d / 2 - 1)];
        if (band.every(([x, z]) => pointInRing(x, z, ring))) fillPolygon(marks, terrain, band, [], () => light, SURFACE_LIFT + 0.006, 12, LOOSE);
      }
    }
    markRing(ctx.blocked, ring);
  };

  switch (sport) {
    case 'basketball': {
      base('#5e6267');
      const full = rect.w >= 21 && (tags.hoops !== '1');
      const L = full ? Math.min(rect.w - 1.2, 28.65) : Math.min(rect.w - 1.2, 14.3);
      const W = Math.min(rect.d - 1.2, full ? 15.24 : 15.24);
      if (full) {
        f.rect(-L / 2, -W / 2, L / 2, W / 2);
        f.line(0, -W / 2, 0, W / 2);
        f.circle(0, 0, Math.min(1.83, W * 0.12));
        for (const e of [-1, 1]) {
          f.rect(e * L / 2, -2.45, e * (L / 2 - 5.8 * (L / 28.65)), 2.45);
          f.prop(Prop.Hoop, e * (L / 2 + 0.9), 0, e > 0 ? Math.PI : 0, 1);
        }
      } else {
        // Half court: the hoop at the end that has the keyed side, the free-throw lane in front.
        f.rect(-L / 2, -W / 2, L / 2, W / 2);
        f.rect(L / 2, -2.45, L / 2 - 5.8, 2.45);
        f.prop(Prop.Hoop, L / 2 + 0.9, 0, Math.PI, 1);
      }
      break;
    }
    case 'tennis':
    case 'pickleball': {
      const pick = sport === 'pickleball';
      base(pick ? '#4a7a8c' : '#4d7f69');
      const { w, d } = fitCourt(rect, pick ? 13.4 : 23.77, pick ? 6.1 : 10.97);
      const hl = w / 2, hd = d / 2;
      f.rect(-hl, -hd, hl, hd);
      const single = hd * (8.23 / 10.97);
      f.line(-hl, -single, hl, -single); f.line(-hl, single, hl, single);
      const service = hl * (6.4 / 11.885);
      f.line(-service, -single, -service, single); f.line(service, -single, service, single);
      f.line(-service, 0, service, 0);
      f.prop(Prop.Net, 0, 0, Math.PI / 2, d);
      break;
    }
    case 'soccer':
    case 'football':
    case 'american_football':
    case 'rugby_union':
    case 'rugby':
    case 'field_hockey':
    case 'lacrosse':
    case 'ultimate':
    case 'ultimate_frisbee': {
      base('#58994d', true);
      const L = rect.w * 0.96, W = rect.d * 0.96;
      f.rect(-L / 2, -W / 2, L / 2, W / 2);
      f.line(0, -W / 2, 0, W / 2);
      f.circle(0, 0, Math.min(9.15, L * 0.087));
      const soccer = sport === 'soccer' || sport === 'football';
      for (const e of [-1, 1]) {
        if (soccer) {
          f.rect(e * L / 2, -W * 0.296, e * (L / 2 - L * 0.157), W * 0.296);
          f.rect(e * L / 2, -W * 0.135, e * (L / 2 - L * 0.052), W * 0.135);
          f.prop(Prop.Goal, e * L / 2, 0, e > 0 ? Math.PI : 0, THREE.MathUtils.clamp(W * 0.108, 3, 7.32));
        } else if (sport === 'american_football') {
          f.prop(Prop.Goal, e * (L / 2 + 1), 0, e > 0 ? Math.PI : 0, 5.6);
        }
      }
      break;
    }
    case 'baseball':
    case 'softball': {
      const turf = surfaceColor(tags, '#5c9a4e');
      fillPolygon(marks, terrain, ring, [], (x, z) => tint(turf, Math.round(x * 5 + z * 3), 0.03), SURFACE_LIFT, 10 + size / 120, LOOSE);
      markRing(ctx.blocked, ring);
      drawDiamond(ctx, f, ring, rect, sport === 'softball' ? 0.72 : 1);
      break;
    }
    case 'volleyball':
    case 'beachvolleyball': {
      base('#d8c78f');
      const { w, d } = fitCourt(rect, 16, 8);
      f.rect(-w / 2, -d / 2, w / 2, d / 2, 0.07);
      f.prop(Prop.Net, 0, 0, Math.PI / 2, d);
      break;
    }
    case 'skateboard':
      base('#a5a299');
      break;
    case 'chess':
    case 'checkers': {
      base('#9d998f');
      f.prop(Prop.Chess, 0, 0, 0, 1);
      break;
    }
    case 'running':
    case 'athletics':
      base('#a4503f');
      break;
    default:
      // Unknown or multi-sport: a plain surface when OSM says what it is, otherwise leave the lawn alone.
      if (tags.surface && COURT_COLORS[tags.surface.split(';')[0]] !== undefined) base('#5e6267');
      break;
  }
  ctx.log.push(`pitch ${sport || 'unknown'} ${id}: ${size.toFixed(0)} m², ${ctx.marks.pos.length / 3 - v0} decal verts`);
}

/**
 * A baseball or softball diamond at the narrow end of the field: the dirt infield fan, the grass
 * diamond inside the base paths, the bases, the mound and a backstop behind home.
 */
function drawDiamond(ctx: ParkContext, f: CourtFrame, ring: Ring, rect: { w: number; d: number }, scale: number) {
  // Home is at whichever end of the long axis the polygon is narrower: outfields flare, backstops do not.
  const chord = (u: number) => {
    let n = 0;
    for (let k = -8; k <= 8; k++) {
      const [px, pz] = f.at(u, (k * rect.d) / 16);
      if (pointInRing(px, pz, ring)) n++;
    }
    return n;
  };
  const dir = chord(-rect.w * 0.4) + chord(-rect.w * 0.3) <= chord(rect.w * 0.4) + chord(rect.w * 0.3) ? -1 : 1;
  const toward = -dir;
  const home = dir * (rect.w / 2 - 4);
  // Base path length: 90 ft for baseball, less when the field is small.
  const side = Math.min(27.43 * scale, (rect.w - 10) / 1.5, rect.d / 1.5);
  if (side < 10) return;
  const k = side * Math.SQRT1_2;
  const at = (d: number, v = 0) => f.at(home + toward * d, v);
  const dirt = hex('#b88a5c');
  const turf = hex('#5f9d4f');
  const marks = ctx.marks;
  // Dirt: a 100 degree fan from home plate out to the infield arc.
  const fan: Ring = [at(0)];
  const half = (50 * Math.PI) / 180;
  for (let i = 0; i <= 14; i++) {
    const a = -half + (2 * half * i) / 14;
    fan.push(at(Math.cos(a) * side * 1.55, Math.sin(a) * side * 1.55));
  }
  fillPolygon(marks, ctx.terrain, fan, [], (x, z) => tint(dirt, Math.round(x * 9 + z * 5), 0.035), 0.057, 40, LOOSE);
  // Grass diamond, pulled in from the base paths.
  const shrink = (k - 1.3) / k;
  const corner = (du: number, v: number): [number, number] => at(k + (du - k) * shrink, v * shrink);
  const grass: Ring = [corner(0, 0), corner(k, k), corner(2 * k, 0), corner(k, -k)];
  fillPolygon(marks, ctx.terrain, grass, [], (x, z) => tint(turf, Math.round(x * 7 + z * 11), 0.03), 0.064, 30, LOOSE);
  // Mound and bases.
  const mound = at(18.44 * (side / 27.43));
  fillPolygon(marks, ctx.terrain, Array.from({ length: 10 }, (_, i) => [mound[0] + Math.cos((i / 10) * Math.PI * 2) * 1.6, mound[1] + Math.sin((i / 10) * Math.PI * 2) * 1.6] as [number, number]), [], () => dirt, 0.07, 12, LOOSE);
  const base = hex('#f1efe6');
  for (const [bx, bz] of [at(0), at(k, k), at(2 * k, 0), at(k, -k)]) {
    const y = sampleGrid(ctx.terrain, bx, bz) + 0.09;
    const q = [[-0.19, -0.19], [-0.19, 0.19], [0.19, 0.19], [0.19, -0.19]].map(([dx, dz]) => marks.vert(bx + dx, y, bz + dz, base));
    marks.quad(q[0], q[1], q[2], q[3]);
  }
  f.prop(Prop.Backstop, home - toward * 0.8, 0, toward > 0 ? 0 : Math.PI, 1);
}

const SCHEMES = 4;

/**
 * A playground: soft surface inside its outline with a curb, and a kit scaled to its size.
 * Equipment OSM maps individually (playground=slide, swing, ...) replaces the stock layout.
 */
export function drawPlayground(ctx: ParkContext, area: Area) {
  const { ring, tags } = area;
  const size = areaOf(ring);
  const v0 = ctx.marks.pos.length / 3;
  if (size < 25 || size > 9000) return;
  const rubber = /rubber|tartan|synthetic|acrylic|poured|artificial/.test(tags.surface ?? '');
  const scheme = Math.floor(hash01(area.id * 13 + 7) * SCHEMES);
  const surface = hex(rubber ? ['#3f6f8f', '#4f8a5a', '#a3604a', '#6a5a8e'][scheme] : '#a38a66');
  fillPolygon(ctx.marks, ctx.terrain, ring, [], (x, z) => tint(surface, Math.round(x * 5 + z * 9), 0.04), 0.052, 8 + size / 40, LOOSE);
  // The curb that holds the chips in.
  ribbon(ctx.marks, ctx.terrain, [...ring, ring[0]], 0.28, () => hex('#8d8a82'), 0.075);
  markRing(ctx.blocked, ring);

  const rect = boundingRect(ring);
  const f = new CourtFrame(ctx, rect.x, rect.z, rect.yaw);
  const inside = (u: number, v: number, margin: number) => {
    for (const [du, dv] of [[0, 0], [margin, 0], [-margin, 0], [0, margin], [0, -margin]]) {
      const [px, pz] = f.at(u + du, v + dv);
      if (!pointInRing(px, pz, ring)) return false;
    }
    return true;
  };

  // Mapped equipment: use it as it stands.
  const mapped = mappedEquipment(ctx, ring);
  if (mapped.length) {
    for (const piece of mapped) placeProp(ctx, piece.kind, piece.x, piece.z, hash01(piece.id) * Math.PI * 2, scheme, true);
    ctx.log.push(`playground ${area.id}: ${mapped.length} mapped pieces, ${ctx.marks.pos.length / 3 - v0} decal verts`);
    return;
  }

  // Stock layout by size, laid along the long axis. Each slot is a spot the kit tries in order.
  type Slot = { kind: Prop; u: number; v: number; margin: number; s: number; face: number };
  const slots: Slot[] = [];
  const hw = rect.w / 2, hd = rect.d / 2;
  slots.push({ kind: Prop.Tower, u: -hw * 0.35, v: -hd * 0.1, margin: 2.2, s: scheme, face: Math.PI / 2 });
  if (size >= 110) slots.push({ kind: Prop.Rider, u: hw * 0.15, v: hd * 0.45, margin: 0.9, s: scheme, face: 0 });
  if (size >= 260) slots.push({ kind: Prop.Swings, u: hw * 0.5, v: -hd * 0.1, margin: 2.4, s: 2, face: 0 });
  if (size >= 650) slots.push({ kind: Prop.Tower, u: hw * 0.05, v: -hd * 0.5, margin: 2.2, s: (scheme + 1) % SCHEMES, face: -Math.PI / 2 });
  if (size >= 900) slots.push({ kind: Prop.Rider, u: hw * 0.3, v: hd * 0.5, margin: 0.9, s: (scheme + 2) % SCHEMES, face: 0 });
  if (size >= 1500) slots.push({ kind: Prop.Swings, u: -hw * 0.15, v: hd * 0.5, margin: 2.4, s: 3, face: 0 });
  let placed = 0;
  for (const slot of slots) {
    // Slide a rejected slot toward the centre until the kit fits inside the outline.
    for (const k of [1, 0.8, 0.6, 0.4, 0.2, 0]) {
      if (!inside(slot.u * k, slot.v * k, slot.margin)) continue;
      f.prop(slot.kind, slot.u * k, slot.v * k, slot.face, slot.s);
      placed++;
      break;
    }
  }
  ctx.log.push(`playground ${area.id}: ${placed} stock pieces on ${size.toFixed(0)} m², ${ctx.marks.pos.length / 3 - v0} decal verts`);
}

/** OSM playground=* equipment (nodes, or the centre of a way) inside the ring, as props. */
function mappedEquipment(ctx: ParkContext, ring: Ring): { kind: Prop; x: number; z: number; id: number }[] {
  const out: { kind: Prop; x: number; z: number; id: number }[] = [];
  const kindOf = (t: string): Prop | null => {
    if (/^(swing|basketswing|baby_swing|swingset)$/.test(t)) return Prop.Swings;
    if (/^(slide|structure|climbingframe|playhouse|tower|activitypanel|climbing_wall|treehouse|zipwire|balancebeam|bridge|tunnel_tube|net_climber|rope_ladder)$/.test(t)) return Prop.Tower;
    if (/^(springy|spring_rider|rocker|seesaw|roundabout|cone_climber)$/.test(t)) return Prop.Rider;
    return null;
  };
  for (const [id, tags] of ctx.osm.nodeTags) {
    if (!tags.playground) continue;
    const p = ctx.osm.nodes.get(id);
    const k = kindOf(tags.playground);
    if (p && k !== null && pointInRing(p[0], p[1], ring)) out.push({ kind: k, x: p[0], z: p[1], id });
  }
  for (const w of ctx.osm.ways) {
    const k = w.tags.playground ? kindOf(w.tags.playground) : null;
    if (k === null || !w.tags.playground) continue;
    const pts = w.nodes.map((n) => ctx.osm.nodes.get(n)).filter((p): p is [number, number] => !!p);
    if (!pts.length) continue;
    const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
    const cz = pts.reduce((s, p) => s + p[1], 0) / pts.length;
    if (pointInRing(cx, cz, ring)) out.push({ kind: k, x: cx, z: cz, id: w.id });
  }
  return out;
}
