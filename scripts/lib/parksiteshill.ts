/**
 * Hill and lake sites: the cone of Cal Anderson's fountain, Volunteer Park's museum camels,
 * Seward and Burke memorials, and the planted heart of Denny Park. Each stands at its OSM geometry.
 */
import { sampleGrid, hash01, type Ring } from './mapdata.ts';
import { facade, nodeAt, plantingBed, ringOf } from './parkbeds.ts';
import { fillPolygon, hex, Kit, tint } from './parkgeo.ts';
import { type ParkContext, markRing } from './parktypes.ts';

// ---------- Cal Anderson Park ----------
// Waterworks, "The Source", by Douglas Hollis (2005; OSM node 1726088109, from the city's
// public-art inventory): an asymmetrical cone of granite cobbles about 35 ft (10.7 m) across and
// 12 ft (3.7 m) high; water flows out of the top over the cobbles, and the cone's centre is offset
// so the north side slopes more gently. Bobby Morris Playfield (OSM way 159118037) is the park's
// lighted artificial-turf field. https://en.wikipedia.org/wiki/Waterworks_(Hollis),
// https://www.seattle.gov/parks/parks/cal-anderson-park
const CAL = { source: 1726088109, playfield: 159118037 };

function waterworks(ctx: ParkContext, x: number, z: number) {
  const m = ctx.solids;
  const base = sampleGrid(ctx.terrain, x, z);
  const R = 5.35, topR = 1.7, H = 3.7, offsetZ = 1.7, rings = 9, around = 28;
  const cobble = [hex('#908b81'), hex('#847f76'), hex('#9b968b'), hex('#767168')];
  const idx: number[][] = [];
  for (let i = 0; i <= rings; i++) {
    const t = i / rings;
    const r = topR + (R - topR) * Math.pow(1 - t, 1.1);
    const cz = z + offsetZ * Math.pow(t, 1.3);
    const y = base + H * Math.pow(t, 0.9) - 0.15;
    const row: number[] = [];
    for (let a = 0; a < around; a++) {
      const ang = (a / around) * Math.PI * 2;
      row.push(m.vert(x + Math.cos(ang) * r, y, cz + Math.sin(ang) * r, tint(cobble[(a * 3 + i * 5) % cobble.length], a * 31 + i * 7, 0.06)));
    }
    idx.push(row);
  }
  for (let i = 0; i < rings; i++) {
    for (let a = 0; a < around; a++) {
      const b = (a + 1) % around;
      // Outward and up: lower ring, upper ring, upper next, lower next.
      m.quad(idx[i][a], idx[i + 1][a], idx[i + 1][b], idx[i][b]);
    }
  }
  // The water on top, and a darker wet band where it spills.
  const water = hex('#9bc7d2');
  const cz = z + offsetZ;
  const top = m.vert(x, base + H + 0.02, cz, water);
  const ring = Array.from({ length: around }, (_, a) => {
    const ang = (a / around) * Math.PI * 2;
    return m.vert(x + Math.cos(ang) * topR * 0.92, base + H + 0.02, cz + Math.sin(ang) * topR * 0.92, water);
  });
  for (let a = 0; a < around; a++) m.tri(top, ring[(a + 1) % around], ring[a]);
  markRing(ctx.blocked, Array.from({ length: 16 }, (_, a) => [x + Math.cos((a / 16) * Math.PI * 2) * (R + 1.5), z + Math.sin((a / 16) * Math.PI * 2) * (R + 1.5)] as [number, number]));
}

function calAnderson(ctx: ParkContext) {
  const src = nodeAt(ctx, CAL.source);
  if (src) {
    waterworks(ctx, src[0], src[1]);
    ctx.log.push('site Cal Anderson: Waterworks cobble cone');
  }
  // The playfield's turf lies a hair under the pitch surfaces drawn on it (parkfields.ts, lift 0.05).
  const field = ringOf(ctx, CAL.playfield);
  if (field) {
    const turf = hex('#4f9d4c');
    fillPolygon(ctx.marks, ctx.terrain, field, [], (x, z) => tint(turf, Math.round(x * 3 + z * 5), 0.03), 0.035, 70, [0.03, 0.06, 0.1]);
    markRing(ctx.blocked, field);
    ctx.log.push('site Cal Anderson: Bobby Morris artificial-turf field');
  }
}

// ---------- Volunteer Park ----------
// The Seattle Asian Art Museum (Carl Gould, 1933; OSM way 36839785) faces west across the
// reservoir; two seated stone Bactrian camels flank its entry. William H. Seward (Richard Brooks,
// 1909, bronze on a granite pedestal, OSM node 3211770232) stands at the north end of the Concourse
// in front of the Conservatory. The Thomas Burke memorial (Alonzo Victor Lewis, 1929, a 13 ft
// granite column with his profile in bronze, OSM node 3211770226) stands south-east of the reservoir.
// Lee Kelly's "Untitled Bird-Bath", a 24 in Cor-Ten cube with a blue enamel top (OSM node 3211770230).
// Sources: Volunteer Park landmark nomination
// https://www.seattle.gov/Documents/Departments/Neighborhoods/HistoricPreservation/Landmarks/CurrentNominations/LPBCurrentNom_Volunteer%20Park%20Landmark%20Nomination.pdf,
// https://www.seattleartmuseum.org/ (SAAM), the OSM nodes' public-art inventory descriptions.
const VOLUNTEER = { museum: 36839785, reservoir: 160552456, seward: 3211770232, burke: 3211770226, birdBath: 3211770230 };
const CAMEL_STONE = hex('#b3a78d');
const CAMEL_DARK = hex('#968a72');
const GRANITE = hex('#a3a4a6');
const GRANITE_DARK = hex('#7f8083');
const BRONZE = hex('#3f4a42');

function camel(k: Kit) {
  k.box(0, 0.2, 0, 1.3, 0.4, 2.9, CAMEL_DARK);
  // A seated camel: folded legs, two humps, a long neck raised to a small head.
  k.ball(0, 1.0, 0, 0.62, 0.48, 1.15, CAMEL_STONE, 10);
  k.ball(0, 1.62, -0.35, 0.3, 0.42, 0.34, CAMEL_STONE, 8);
  k.ball(0, 1.62, 0.4, 0.3, 0.42, 0.34, CAMEL_STONE, 8);
  for (const s of [-1, 1]) {
    k.box(s * 0.52, 0.62, 0.15, 0.24, 0.4, 1.5, CAMEL_STONE);
    k.box(s * 0.45, 0.62, -0.72, 0.3, 0.4, 0.6, CAMEL_DARK);
  }
  k.rod([0, 1.1, 0.95], [0, 1.95, 1.3], 0.2, CAMEL_STONE, 8);
  k.ball(0, 2.05, 1.45, 0.2, 0.22, 0.38, CAMEL_STONE, 8);
}

function seward(k: Kit) {
  k.cyl(0, 0, 0, 0.45, 1.35, 1.1, GRANITE_DARK, 16);
  k.cyl(0, 0, 0.45, 3.1, 1.0, 0.88, GRANITE, 16);
  k.cyl(0, 0, 3.1, 3.25, 0.95, 0.95, GRANITE_DARK, 16);
  // The statesman, standing: legs, a long coat, one arm at his side, a bare head.
  k.box(-0.13, 3.8, 0, 0.22, 1.0, 0.3, BRONZE);
  k.box(0.13, 3.8, 0, 0.22, 1.0, 0.3, BRONZE);
  k.box(0, 4.75, 0, 0.62, 1.05, 0.4, BRONZE);
  k.box(0.38, 4.7, 0, 0.14, 0.8, 0.22, BRONZE);
  k.box(-0.38, 4.7, 0.05, 0.14, 0.7, 0.22, BRONZE);
  k.ball(0, 5.5, 0, 0.17, 0.2, 0.18, BRONZE, 8);
}

function burke(k: Kit) {
  k.box(0, 0.15, 0, 4.6, 0.3, 2.4, GRANITE_DARK);
  k.box(0, 2.3, 0, 0.95, 4.0, 0.95, GRANITE);
  k.box(0, 4.45, 0, 1.1, 0.3, 1.1, GRANITE_DARK);
  k.cyl(0, 0.5, 2.8, 3.5, 0.3, 0.3, BRONZE, 10);
  for (const s of [-1, 1]) {
    // The two flanking figures on low pedestals, in pale stone.
    k.box(s * 1.9, 0.5, 0.2, 0.9, 0.5, 0.9, GRANITE);
    k.box(s * 1.9, 1.45, 0.2, 0.55, 1.5, 0.4, CAMEL_STONE);
    k.ball(s * 1.9, 2.4, 0.2, 0.16, 0.2, 0.16, CAMEL_STONE, 7);
  }
}

function birdBath(k: Kit) {
  k.box(0, 0.3, 0, 0.61, 0.6, 0.61, hex('#7b4a2f'));
  k.box(0, 0.61, 0, 0.5, 0.03, 0.5, hex('#2f5fa0'));
}

function volunteerPark(ctx: ParkContext) {
  const museum = ringOf(ctx, VOLUNTEER.museum);
  const reservoir = ringOf(ctx, VOLUNTEER.reservoir);
  if (museum && reservoir) {
    const rc: [number, number] = [reservoir.reduce((s, p) => s + p[0], 0) / reservoir.length, reservoir.reduce((s, p) => s + p[1], 0) / reservoir.length];
    const front = facade(museum, rc);
    if (front) {
      const tx = -front.nz, tz = front.nx;
      for (const s of [-1, 1]) {
        const x = front.x + front.nx * 4 + tx * s * 4.6;
        const z = front.z + front.nz * 4 + tz * s * 4.6;
        camel(new Kit(ctx.solids, x, sampleGrid(ctx.terrain, x, z), z, Math.atan2(front.nx, front.nz)));
        markRing(ctx.blocked, [[x - 1.6, z - 1.6], [x + 1.6, z - 1.6], [x + 1.6, z + 1.6], [x - 1.6, z + 1.6]]);
      }
      ctx.log.push('site Volunteer Park: two seated camels at the museum entry');
    }
  }
  const s = nodeAt(ctx, VOLUNTEER.seward);
  if (s) {
    // Seward faces south, down the Concourse.
    seward(new Kit(ctx.solids, s[0], sampleGrid(ctx.terrain, s[0], s[1]), s[1], 0));
    markRing(ctx.blocked, [[s[0] - 3, s[1] - 3], [s[0] + 3, s[1] - 3], [s[0] + 3, s[1] + 3], [s[0] - 3, s[1] + 3]]);
    ctx.log.push('site Volunteer Park: Seward on his granite pedestal');
  }
  const b = nodeAt(ctx, VOLUNTEER.burke);
  if (b) {
    // The memorial faces the reservoir, to the north-west.
    burke(new Kit(ctx.solids, b[0], sampleGrid(ctx.terrain, b[0], b[1]), b[1], Math.atan2(-99, -23)));
    markRing(ctx.blocked, [[b[0] - 4, b[1] - 4], [b[0] + 4, b[1] - 4], [b[0] + 4, b[1] + 4], [b[0] - 4, b[1] + 4]]);
    ctx.log.push('site Volunteer Park: Burke memorial column');
  }
  const bb = nodeAt(ctx, VOLUNTEER.birdBath);
  if (bb) birdBath(new Kit(ctx.solids, bb[0], sampleGrid(ctx.terrain, bb[0], bb[1]), bb[1], 0.4));
}

// ---------- Denny Park ----------
// Seattle's oldest park (1884; OSM way 25788265): axial paths meet at a central circle, the
// closed footway OSM way 1137977930 (19 m across). The circle is paved (new paving, bistro
// tables and string lights in 2017) around a planted bed with a mature American witch-hazel, and
// hydrangea, dogwood and rhododendron beds line the paths, under an "arboretum in miniature" of
// plane, elm, maple, cedar and a giant sequoia planted in 1932. The bed's size is estimated.
// https://www.tclf.org/landscapes/denny-park, https://www.seattle.gov/parks/parks/denny-park,
// https://www.seattletimes.com/seattle-news/once-a-cemetery-denny-park-seattles-oldest-gets-a-modern-makeover/
const DENNY = { circle: 1137977930 };

function dennyPark(ctx: ParkContext) {
  const circle: Ring | null = ringOf(ctx, DENNY.circle);
  if (!circle) return;
  const cx = circle.reduce((s, p) => s + p[0], 0) / circle.length;
  const cz = circle.reduce((s, p) => s + p[1], 0) / circle.length;
  const bed = circle.map(([x, z]) => [cx + (x - cx) * 0.38, cz + (z - cz) * 0.38] as [number, number]);
  const paving = hex('#aaa59b');
  fillPolygon(ctx.marks, ctx.terrain, circle, [bed], (x, z) => tint(paving, Math.round(x * 3 + z * 5), 0.03), 0.045, 40);
  plantingBed(ctx, bed, 700, { spacing: 1.0, size: 0.42 });
  // The witch-hazel at its heart: a gold-leaved tree (it flowers yellow in November).
  ctx.trees.push({ x: cx, y: sampleGrid(ctx.terrain, cx, cz), z: cz, s: 0.8, t: 0, r: hash01(77) * 6.28, c: 3 });
  markRing(ctx.blocked, circle);
  ctx.log.push('site Denny Park: paved central circle, planted bed, witch-hazel');
}

export function buildHillSites(ctx: ParkContext) {
  calAnderson(ctx);
  volunteerPark(ctx);
  dennyPark(ctx);
}
