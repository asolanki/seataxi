/**
 * Downtown sites: Victor Steinbrueck Park's two totem poles at the lip of the Market bluff, and
 * Naramore Fountain's concrete pad beside Freeway Park. (Freeway Park's lid, the Canyon and the
 * Cascades are not drawn: the game's terrain has I-5 open there, so a deck would close the freeway.)
 */
import { sampleGrid } from './mapdata.ts';
import { nodeAt, ringOf } from './parkbeds.ts';
import { fillPolygon, hex, Kit, tint, wall } from './parkgeo.ts';
import { type ParkContext, markRing } from './parktypes.ts';

// ---------- Victor Steinbrueck Park ----------
// 2001 Western Ave, the Market's north-end overlook (OSM way 14026690): a lawn on a garage roof,
// and at the viewpoint two cedar poles on square concrete plinths, 50 ft tall and about 35 in
// across, designed by Marvin Oliver and carved by James Bender in 1984. The "Farmer's Pole"
// (OSM node 3211770167, "smooth pole topped with two eight foot high figures of a farming
// couple back to back") and the untitled Haida-style pole (OSM node 3211770169: from the bottom,
// bear, killer whale, human and raven, in red and black stain on natural cedar). The poles came
// down for restoration in 2023 and were due back in the fall of 2026; the map data still lists
// both, so they stand here. Which way each faces is a guess (toward the lawn).
// Sources: the OSM nodes' city public-art inventory tags, https://www.tclf.org/victor-steinbrueck-park,
// https://www.seattle.gov/parks/parks/victor-steinbrueck-park
const STEINBRUECK = { farmer: 3211770167, haida: 3211770169 };
const CEDAR = hex('#a1714a');
const CEDAR_DARK = hex('#7e5435');
const STAIN_RED = hex('#a63427');
const STAIN_BLACK = hex('#1f1d1c');
const BONE = hex('#e5dfd0');
const CONCRETE = hex('#b4b0a6');

/** A square concrete plinth 1.2 m tall and the bottom of the log; the shaft is 0.9 m across, tapering a little. */
function pole(k: Kit, top: number) {
  k.box(0, 0.55, 0, 1.6, 1.1, 1.6, CONCRETE);
  k.box(0, 1.15, 0, 1.35, 0.1, 1.35, hex('#c6c2b8'));
  k.cyl(0, 0, 1.2, top, 0.46, 0.4, CEDAR, 12);
}

/** 15.2 m in all: a smooth shaft to 12.8 m, then two 2.4 m figures back to back. */
function farmersPole(k: Kit) {
  pole(k, 12.8);
  k.cyl(0, 0, 12.8, 12.95, 0.5, 0.5, CEDAR_DARK, 12);
  for (const [i, s] of [-1, 1].entries()) {
    // Stylised: the pair in two shades of cedar, a carved head on each and a brimmed hat on the farmer.
    const coat = i === 0 ? hex('#7a4b33') : hex('#9a7545');
    k.box(0, 13.8, s * 0.2, 0.62, 1.7, 0.34, coat);
    k.ball(0, 14.95, s * 0.2, 0.22, 0.3, 0.2, CEDAR, 8);
    if (i === 0) k.cyl(0, s * 0.2, 15.12, 15.2, 0.34, 0.34, STAIN_BLACK, 10);
  }
}

/** Bear, killer whale, human, raven: 3 m of pole each, carved faces standing out of the front. */
function haidaPole(k: Kit) {
  pole(k, 14.2);
  // Bear: black muzzle and ears, red lips, paws folded on its chest.
  k.box(0, 2.9, 0.42, 0.72, 0.5, 0.34, STAIN_BLACK);
  k.box(0, 2.5, 0.5, 0.58, 0.14, 0.2, STAIN_RED);
  k.box(0, 3.5, 0.3, 0.8, 0.5, 0.28, CEDAR_DARK);
  for (const s of [-1, 1]) {
    k.ball(s * 0.34, 3.7, 0.32, 0.16, 0.16, 0.14, STAIN_BLACK, 6);
    k.box(s * 0.46, 1.9, 0.32, 0.2, 1.1, 0.26, STAIN_BLACK);
  }
  // Killer whale: a black head, red mouth line, and the tall fin standing off the front.
  k.box(0, 5.8, 0.42, 0.8, 0.7, 0.32, STAIN_BLACK);
  k.box(0, 5.35, 0.5, 0.6, 0.12, 0.2, STAIN_RED);
  k.box(0, 7.0, 0.5, 0.12, 1.3, 0.55, BONE, 0, -0.2);
  // Human: the natural cedar face, painted brow and eyes.
  k.ball(0, 8.9, 0.36, 0.4, 0.46, 0.22, CEDAR, 9);
  k.box(0, 9.25, 0.52, 0.62, 0.1, 0.1, STAIN_BLACK);
  k.box(0, 8.55, 0.5, 0.3, 0.1, 0.1, STAIN_RED);
  // Raven at the top, wings spread either side and the long beak out front.
  k.box(0, 11.4, 0.42, 0.7, 1.6, 0.44, STAIN_BLACK);
  k.box(0, 11.9, 1.0, 0.16, 0.2, 1.0, STAIN_BLACK);
  for (const s of [-1, 1]) {
    k.box(s * 0.85, 12.6, 0.1, 1.1, 1.5, 0.12, STAIN_BLACK, 0, 0, s * 0.22);
    k.box(s * 0.7, 11.7, 0.1, 0.5, 0.45, 0.14, STAIN_RED, 0, 0, s * 0.22);
  }
}

function victorSteinbrueck(ctx: ParkContext) {
  const farmer = nodeAt(ctx, STEINBRUECK.farmer);
  const haida = nodeAt(ctx, STEINBRUECK.haida);
  if (!farmer || !haida) {
    ctx.log.push('site Victor Steinbrueck: pole nodes missing, skipped');
    return;
  }
  // Both poles face the lawn (east, a little north), their backs to the bay.
  const yaw = Math.atan2(1, -0.25);
  farmersPole(new Kit(ctx.solids, farmer[0], sampleGrid(ctx.terrain, farmer[0], farmer[1]), farmer[1], yaw));
  haidaPole(new Kit(ctx.solids, haida[0], sampleGrid(ctx.terrain, haida[0], haida[1]), haida[1], yaw));
  for (const [x, z] of [farmer, haida]) markRing(ctx.blocked, [[x - 3, z - 3], [x + 3, z - 3], [x + 3, z + 3], [x - 3, z + 3]]);
  ctx.log.push('site Victor Steinbrueck Park: two cedar totem poles on plinths');
}

// ---------- Naramore Fountain ----------
// 6th Ave at Seneca St (OSM way 332946377, Tsutakawa, 1967): a circular concrete splash pad with
// a ramp of Cascade stones, in the Great Box Garden's wrap of board-formed planter boxes. The
// bronze tower was stolen and removed in 2025, so only the pad and its stone ring are drawn.
// https://pauldorpat.com/2009/12/05/seattle-now-then-the-naramore-fountain, the Freeway Park landmark
// report https://seattle.gov/documents/departments/neighborhoods/historicpreservation/landmarks/relateddocuments/desrpt_freewaypark.pdf
function naramore(ctx: ParkContext) {
  const ring = ringOf(ctx, 332946377);
  if (!ring) return;
  const pad = hex('#b6b2a7');
  fillPolygon(ctx.marks, ctx.terrain, ring, [], (x, z) => tint(pad, Math.round(x * 3 + z * 5), 0.03), 0.05, 60);
  wall(ctx.marks, ctx.terrain, [...ring, ring[0]], 0.32, 0.5, hex('#a8a498'), hex('#bdb9ad'), { sink: 0.1, step: 1.5 });
  markRing(ctx.blocked, ring);
  ctx.log.push('site Naramore Fountain: concrete pad and stone ring');
}

export function buildDowntownSites(ctx: ParkContext) {
  victorSteinbrueck(ctx);
  naramore(ctx);
}
