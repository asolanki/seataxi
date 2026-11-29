/**
 * Small neighbourhood parks with one thing a local would name: Plymouth Pillars Park's four
 * columns, Louisa Boren Park's rust-brown steel, Tashkent Park's bird. Each stands at its OSM
 * geometry; the source of every detail is beside it.
 */
import { pointInRing, sampleGrid, type Ring } from './mapdata.ts';
import { claimPaths, facade, nodeAt, ringOf } from './parkbeds.ts';
import { fillPolygon, hex, Kit, tint } from './parkgeo.ts';
import { type ParkContext, markRing } from './parktypes.ts';

// ---------- Plymouth Pillars Park ----------
// 1050 Pike St at Boren Ave (OSM relation 933974). Way 60007124 is the triangular plot above I-5
// where four limestone Ionic columns stand; way 60007127 is the long strip along Boren Ave, a
// crushed-rock off-leash area with a drinking fountain, benches and a paved walk.
// The columns carried the portico of Plymouth Congregational Church (John Graham Sr., 1911-12, 6th
// Ave and University St); the church was damaged in 1965, the columns were saved by John Hauberg
// and stood here in April 1967. Sources: https://pcad.lib.washington.edu/building/5373,
// https://en.wikipedia.org/wiki/Plymouth_Pillars_Park, https://www.seattle.gov/parks/parks/plymouth-pillars-park.
// Their height is not published; a photograph (PCAD image 1720) puts them near eight metres beside
// a park bench, in a line with unequal gaps, so the shaft here is 7 m on a 0.9 m base.
const PILLARS = { plot: 60007124, strip: 60007127 };
const LIMESTONE = hex('#a29c8d');
const LIMESTONE_DARK = hex('#8b867a');

function ionicColumn(k: Kit) {
  k.box(0, 0.1, 0, 1.3, 0.2, 1.3, LIMESTONE_DARK);
  k.cyl(0, 0, 0.2, 7.0, 0.5, 0.42, LIMESTONE, 14);
  k.cyl(0, 0, 7.0, 7.25, 0.44, 0.52, LIMESTONE_DARK, 14);
  k.box(0, 7.45, 0, 1.12, 0.3, 1.12, LIMESTONE_DARK);
  for (const s of [-1, 1]) k.cyl(s * 0.55, 0, 7.3, 7.6, 0.17, 0.17, LIMESTONE, 8);
  k.box(0, 7.72, 0, 1.3, 0.14, 1.3, LIMESTONE);
}

function plymouthPillars(ctx: ParkContext) {
  const plot = ringOf(ctx, PILLARS.plot);
  const strip = ringOf(ctx, PILLARS.strip);
  if (!plot || !strip) {
    ctx.log.push('site Plymouth Pillars: outline missing, skipped');
    return;
  }
  claimPaths(ctx, plot);
  claimPaths(ctx, strip);
  // The plot: paved, a view over the freeway to the west.
  fillPolygon(ctx.marks, ctx.terrain, plot, [], (x, z) => tint(hex('#aaa59a'), Math.round(x * 3 + z * 5), 0.03), 0.045, 40);
  markRing(ctx.blocked, plot);
  // The strip: crushed rock with the paved walk down its middle (OSM footways are claimed above).
  fillPolygon(ctx.marks, ctx.terrain, strip, [], (x, z) => tint(hex('#b9ad98'), Math.round(x * 4 + z * 3), 0.04), 0.045, 60);
  // The columns stand in a line along the plot's freeway edge, a few metres in from it.
  const cx = plot.reduce((s, p) => s + p[0], 0) / plot.length;
  const cz = plot.reduce((s, p) => s + p[1], 0) / plot.length;
  const edge = facade(plot, [cx - 600, cz + 40]);
  if (!edge) return;
  const tx = -edge.nz, tz = edge.nx;
  const gaps = [0, 3.0, 6.6, 9.4];
  for (const [i, g] of gaps.entries()) {
    for (const inset of [6, 5, 4, 3]) {
      const x = edge.x - edge.nx * inset + tx * (g - 4.5);
      const z = edge.z - edge.nz * inset + tz * (g - 4.5);
      if (!pointInRing(x, z, plot)) continue;
      ionicColumn(new Kit(ctx.solids, x, sampleGrid(ctx.terrain, x, z), z, i * 0.7));
      break;
    }
  }
  ctx.log.push('site Plymouth Pillars: four Ionic columns, paved plot, crushed-rock strip');
}

// ---------- Louisa Boren Park ----------
// 1606 15th Ave E (OSM way 50536573), the grassy shelf above Interlaken. Lee Kelly's untitled
// sculpture, 1975-76, ten interlocking blocks of welded Cor-Ten steel rusted to a rich brown,
// 19 x 14 x 10 ft (OSM node 3211770239, from the city's public-art inventory); wooden benches
// around the lookout. https://en.wikipedia.org/wiki/Untitled_(Lee_Kelly,_1975)
const BOREN = { sculpture: 3211770239 };
const CORTEN = hex('#7b4a2f');
const CORTEN_DARK = hex('#5e3825');

function leeKelly(ctx: ParkContext, x: number, z: number) {
  const k = new Kit(ctx.solids, x, sampleGrid(ctx.terrain, x, z), z, 0.35);
  // Ten blocks in a stepped mass: about 5.8 m long, 4.3 m wide, 3.0 m high, the lower ones the widest.
  const blocks: [number, number, number, number, number, number][] = [
    [0, 0.5, 0, 5.6, 1.0, 3.6], [-0.8, 1.45, 0.3, 3.2, 0.9, 3.0], [1.2, 1.4, -0.4, 2.6, 0.8, 3.4], [-1.4, 2.25, -0.2, 1.6, 0.8, 2.4],
    [0.6, 2.2, 0.5, 2.2, 0.7, 2.0], [2.0, 2.0, 0.8, 1.4, 1.2, 1.6], [-2.1, 1.0, 0.9, 1.3, 1.9, 2.0], [0.1, 2.85, 0.0, 1.5, 0.5, 1.7],
    [-0.2, 1.95, -1.1, 1.8, 1.0, 1.0], [1.6, 0.95, 1.2, 1.1, 1.0, 1.1],
  ];
  for (const [i, [u, h, w, sx, sy, sz]] of blocks.entries()) k.box(u, h, w, sx, sy, sz, i % 3 === 0 ? CORTEN_DARK : CORTEN, i * 0.12);
}

function louisaBoren(ctx: ParkContext) {
  const p = nodeAt(ctx, BOREN.sculpture);
  if (!p) {
    ctx.log.push('site Louisa Boren: sculpture node missing, skipped');
    return;
  }
  leeKelly(ctx, p[0], p[1]);
  markRing(ctx.blocked, [[p[0] - 5, p[1] - 5], [p[0] + 5, p[1] - 5], [p[0] + 5, p[1] + 5], [p[0] - 5, p[1] + 5]]);
  ctx.log.push('site Louisa Boren Park: Lee Kelly Cor-Ten sculpture');
}

// ---------- Tashkent Park ----------
// 511 Boylston Ave E (OSM way 66218128): a small shaded park named for Seattle's Soviet sister city
// (1973); in its centre stands "Semurg" (Bird of Happiness) by the Uzbek sculptor Jacob Shapiro, a
// 1988 gift from Tashkent, on a stone plaza laid in the 2015-16 renovation.
// https://www.atlasobscura.com/places/tashkent-park, https://seattle-tashkent.org/renovations-and-improvements-to-tashkent-park-in-seattle
// Its size is not published; it is drawn about three metres tall on a low plinth.
const TASHKENT = { statue: 12021367127, park: 66218128 };

function tashkent(ctx: ParkContext) {
  const p = nodeAt(ctx, TASHKENT.statue);
  const ring: Ring | null = ringOf(ctx, TASHKENT.park);
  if (!p || !ring) {
    ctx.log.push('site Tashkent Park: statue or outline missing, skipped');
    return;
  }
  const stone = hex('#b9b3a6');
  const bird = hex('#8b7a52');
  // Stone plaza around the statue, as the 2015-16 renovation made it.
  const plaza: Ring = Array.from({ length: 16 }, (_, i) => [p[0] + Math.cos((i / 16) * Math.PI * 2) * 4.2, p[1] + Math.sin((i / 16) * Math.PI * 2) * 4.2] as [number, number]);
  fillPolygon(ctx.marks, ctx.terrain, plaza, [], (x, z) => tint(stone, Math.round(x * 5 + z * 7), 0.04), 0.05);
  markRing(ctx.blocked, plaza);
  const k = new Kit(ctx.solids, p[0], sampleGrid(ctx.terrain, p[0], p[1]), p[1], 0.6);
  k.cyl(0, 0, 0, 0.5, 1.1, 1.0, stone, 10);
  k.cyl(0, 0, 0.5, 1.2, 0.55, 0.45, stone, 10);
  // A stylised simurgh: a long-tailed bird with raised wings and a crested head.
  k.ball(0, 1.9, 0, 0.42, 0.5, 0.9, bird, 9);
  k.ball(0, 2.75, 0.55, 0.22, 0.26, 0.26, bird, 8);
  k.rod([0, 2.0, 0.5], [0, 2.7, 0.62], 0.13, bird, 6);
  k.rod([0, 2.85, 0.5], [0, 3.25, 0.3], 0.05, bird, 5);
  k.box(0, 2.9, 0.82, 0.1, 0.1, 0.4, bird);
  for (const s of [-1, 1]) {
    k.rod([s * 0.3, 2.1, 0.1], [s * 1.5, 3.1, -0.15], 0.1, bird, 6);
    k.rod([s * 1.5, 3.1, -0.15], [s * 2.0, 3.0, -0.7], 0.07, bird, 5);
  }
  for (const o of [-0.25, 0, 0.25]) k.rod([o, 1.6, -0.6], [o * 2.4, 1.0, -2.0], 0.06, bird, 5);
  ctx.log.push('site Tashkent Park: Semurg on a stone plaza');
}

export function buildSmallParkSites(ctx: ParkContext) {
  plymouthPillars(ctx);
  louisaBoren(ctx);
  tashkent(ctx);
}
